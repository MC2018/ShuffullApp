import TrackPlayer, { State } from "react-native-track-player";
import { create } from "zustand";
import { GenericDb } from "../db/GenericDb";
import DbQueries from "../db/queries";
import { MediaManager } from "../media-manager";
import { AuditionController, useActiveSong } from "../media-manager/mediaManager";
import { loadDeclinedArtistSkips, loadQuickSkips, saveDeclinedArtistSkips, saveQuickSkips } from "./quickSkipStore";
import { AuditionPort, AuditionSession, AuditionSnapshot } from "@/app/tools/auditionSession";
import { log } from "@/app/tools/log";

// Audition mode's one live session (ShuffullApp#125), between the deck screen and the player. The rules live in
// tools/auditionSession; this file only plugs the real player into them and keeps the screen's copy current.

interface AuditionModeState {
    snapshot: AuditionSnapshot | undefined;
}

export const useAuditionMode = create<AuditionModeState>(() => ({ snapshot: undefined }));

type Active = {
    session: AuditionSession;
    controller: AuditionController;
    timer: ReturnType<typeof setInterval>;
    unsubscribe: () => void;
};

let active: Active | undefined;
// Bumped by every start and stop, so a start that is still reading the deck when the screen closes gives up.
let generation = 0;

// The player functions that do NOT route back into the deck: the routed ones (play, skip, previous) would call
// the session again and wait on themselves.
const playerPort: Omit<AuditionPort, "rememberQuickSkips" | "findArtistSkips" | "declineArtistSkips"> = {
    load: (songId, start) => MediaManager.playAuditionSong(songId, start),
    endListen: reason => MediaManager.endAuditionListen(reason),
    resume: () => MediaManager.auditionResume(),
    pause: () => MediaManager.auditionPause(),
    seekTo: seconds => MediaManager.seekTo(seconds),
    rate: (songId, likeStatus) => MediaManager.applyLikeStatus(songId, likeStatus),
    keep: songId => MediaManager.keepSong(songId),
    markHeard: songId => MediaManager.markAuditionHeard(songId),
    prefetch: songIds => void MediaManager.prefetchAudition(songIds).catch(e => log.warn("audition", "prefetch failed", e)),
    inForeground: () => MediaManager.isAppInForeground(),
};

/**
 * Deals out `playlistId`'s unheard songs and starts the first. Returns the session, or undefined if superseded.
 *
 * `signal` is the caller's "the screen is gone", checked after every wait. A stop only cancels a start once it has
 * taken its generation, so a screen that closes before that (before this is even called, or while it stops the last
 * deck) must abort it, or the deck starts with no screen to end it and keeps driving the player (ShuffullApp#187).
 */
export async function startAuditionMode(db: GenericDb, playlistId: string, signal: AbortSignal): Promise<AuditionSession | undefined> {
    if (signal.aborted) {
        return undefined;
    }
    await stopAuditionMode();
    const myGeneration = ++generation;
    const superseded = () => signal.aborted || myGeneration !== generation;
    if (superseded()) {
        return undefined;
    }

    const sessionData = await DbQueries.getActiveLocalSessionData(db);
    if (!sessionData || superseded()) {
        return undefined;
    }
    const { userId } = sessionData;
    const [songIds, quickSkipped] = await Promise.all([
        DbQueries.getAuditionDeckSongIds(db, userId, playlistId),
        loadQuickSkips(userId, playlistId),
    ]);
    if (superseded()) {
        return undefined;
    }

    const port: AuditionPort = {
        ...playerPort,
        rememberQuickSkips: ids => saveQuickSkips(userId, playlistId, ids),
        findArtistSkips: async () =>
            DbQueries.getArtistSkips(db, userId, playlistId, await loadDeclinedArtistSkips(userId, playlistId)),
        declineArtistSkips: artistIds => saveDeclinedArtistSkips(userId, playlistId, artistIds),
    };
    const session = new AuditionSession(songIds, port, Date.now, quickSkipped);
    const controller: AuditionController = {
        resume: () => session.resume(),
        next: () => session.next(),
        previous: () => session.previous(),
        rate: likeStatus => session.rateFromRemote(likeStatus),
        keep: () => session.keep(),
        onPlaybackState: playing => session.onPlaybackState(playing),
        onEnded: songId => session.onEnded(songId),
    };
    const unsubscribe = session.subscribe(() => useAuditionMode.setState({ snapshot: session.snapshot() }));
    const timer = setInterval(() => void tick(session), 1000);
    active = { session, controller, timer, unsubscribe };
    useAuditionMode.setState({ snapshot: session.snapshot() });

    await MediaManager.beginAuditionMode(playlistId, controller);
    await session.start();
    return session;
}

/** Gives the player back to the normal shuffle. Safe to call when no session is running. */
export async function stopAuditionMode(): Promise<void> {
    generation++;
    const current = active;
    if (current == undefined) {
        return;
    }
    active = undefined;
    clearInterval(current.timer);
    current.unsubscribe();
    // Settles the clock of the song on screen, so time heard right up to leaving still counts.
    current.session.onPlaybackState(false);
    current.session.tick();
    // An artist skip left on screen without Undo stands.
    current.session.close();
    useAuditionMode.setState({ snapshot: undefined });
    await MediaManager.endAuditionMode(current.controller);
}

async function tick(session: AuditionSession) {
    try {
        const [{ duration }, { state }] = await Promise.all([TrackPlayer.getProgress(), TrackPlayer.getPlaybackState()]);
        session.tick(duration, state === State.Playing, useActiveSong.getState().songId);
    } catch (e) {
        log.warn("audition", "tick failed", e);
    }
}
