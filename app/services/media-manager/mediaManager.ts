import { GenericDb } from "../db/GenericDb";
import TrackPlayer, {
    Capability,
    Event,
    PlaybackActiveTrackChangedEvent,
    PlaybackState,
    RemoteSeekEvent,
    State,
    usePlaybackState,
} from "react-native-track-player";
import { ListenContext, ListenEndReason, RecentlyPlayedSong, Song } from "../db/models";
import DbQueries from "../db/queries";
import { shouldSkipOnDislike } from "../../tools/promotion";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { STORAGE_KEYS } from "../../constants/storageKeys";
import { generateRange, generateId } from "../../tools/utils";
import { LikeStatus } from "../../enums";
import { getPlaybackState } from "react-native-track-player/lib/src/trackPlayer";
import { Downloader } from "../downloader/Downloader";
import { create } from "zustand";
import path from "path-browserify";
import { SongFilters, SongFilterType } from "../../types/SongFilters";
import { asIfJustPlayed, selectNextSong } from "../../tools/shuffle";
import { isShuffleEligible as isEligibleForShuffle, shufflePool, ShuffleSource } from "../../tools/offlineShuffle";
import { Lookahead } from "../../tools/lookahead";
import { prefetcher } from "../prefetch/Prefetcher";
import { loadPrefetchSetting, savePrefetchSetting, usePrefetchSetting } from "../prefetch/prefetchSetting";
import { addNetworkStateListener } from "expo-network";
import {
    classifyPlaybackError,
    decidePlaybackRecovery,
    PlaybackErrorLike,
} from "../../tools/playbackFailure";
import { AppState, Platform } from "react-native";
import { createSerialLock } from "../../tools/serialLock";
import { auditionStartSeconds, AuditionStart } from "../../tools/auditionSession";
import { auditionScopePlaylistId } from "../../tools/audition";
import { loadDeclinedArtistSkips } from "../audition/quickSkipStore";
import { withPlayNextFirst } from "../../tools/playNext";
import { playerSetupOptions } from "../../tools/playerSetup";
import { isStagedAlready, movedOnWhileAway, planStage, samePlan, shouldAdopt, StagedTrack } from "../../tools/stageNext";
import { isBackground, waitForDuration, watchForeground } from "../../tools/foregroundWatch";
import { SongDetails } from "../db/types";
import { ListenRecorder } from "../listens/listenRecorder";
import { openListenIfPlaying, recoverListensAfterRestart, ResumeListenInput } from "../listens/resumeListen";
import { listenContext, listenPlatform } from "../../tools/listens";
import { desktopShell } from "../desktopShell";
import { deviceIdOrNull } from "../device";
import { isServerUnreachable, useServerReachability } from "../connectivity/serverReachability";
import { log } from "../../tools/log";

let queue: string[] = [];
let db: GenericDb;
let trackPlayerInitialized = false;
// Whether this JS context has added the player's event listeners (setupEventListeners). Module state, so a fresh JS
// context starts without them.
let eventListenersAdded = false;
// Whether setup() has closed (or carried on) the listens the last JS context left open (recoverListensForRestart).
// Until then a transition to Playing opens nothing: that would open a second listen for the play recovery carries on.
let listensRecovered = false;
// ── failure recovery ─────────────────────────────────────────────────────────────────────────────────────
// A track that fails to load is NOT automatically a track worth skipping - see tools/playbackFailure.ts for
// why the two mistakes here are not symmetric. This module holds the state that decision needs; the decision
// itself is pure and lives there so it can be tested.

// Whether the track currently handed to the player came off local storage rather than the network. The
// strongest signal available for classifying a failure, and worth more than any error code: a file already on
// disk cannot fail because the connection did.
let activeSourceIsLocal = false;
// The URL the current track is streaming from, when it is not local. Probed after an inconclusive failure to
// learn the HTTP status the error event does not carry.
let activeStreamUrl: string | undefined;
// The user has paused, and nothing automatic may start audio again until they press play. Recovery used to
// override this: a retry already in flight, or the next failure event, would restart or skip the song seconds
// after the user had stopped it, which made a stall impossible to get out of without closing the app.
let userPaused = false;
// Failed attempts at the CURRENT track since it last played. Cleared whenever a track starts or plays.
let trackRetryAttempts = 0;
// The song the player is stalled on, waiting out a fault that looks environmental. Set for as long as we are
// prepared to resume it - INCLUDING after the retry timer has given up, because connectivity returning is
// still a good reason to carry on, and that can happen long after the last scheduled attempt.
let stalledSongId: string | undefined;
// Cancellation token for a scheduled retry. Every track change and every user action bumps it, so a timer
// that fires late cannot restart a song the user has already moved on from.
let recoveryEpoch = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let networkRecoverySubscribed = false;
// play, pause, skip, previous and every other track change run one at a time through this (ShuffullApp#22). Each
// reads the current song and playback state, then awaits the database and the player several times before it
// writes; two at once interleave at every await. Two quick skips both read the same current song and both rewrite
// the recently-played rows, and a pause during a skip is undone when that skip starts the next track. Every
// transport call returns once playback is REQUESTED (native RNTP, and the web shim's requestPlay), so nothing
// holds the lock while a stream buffers. The exported functions take the lock; code already holding it calls the
// `...Locked` bodies, since it isn't re-entrant.
const transportLock = createSerialLock({ name: "player" });
// The next songs skip() will play, decided while the current one plays so the prefetcher can fetch them first
// (ShuffullApp#124). Off (the setting, or a platform with no prefetcher), nothing is reserved and skip() shuffles at
// the moment of the skip, exactly as it always has.
const lookahead = new Lookahead({
    current: () => useActiveSong.getState().songId,
    queue: () => queue,
    forwardHistory: async (limit) => (await DbQueries.getNextRecentlyPlayedSongs(db, limit)).map(x => x.songId),
    pick: (played) => pickShuffleSong(played),
    isEligible: (songId) => isShuffleEligible(songId),
});
// How many times a whole-library pick re-rolls to avoid a song already lined up, before taking it anyway.
const LIBRARY_PICK_ATTEMPTS = 3;
let lookaheadRefreshRunning = false;
let lookaheadRefreshAgain = false;
// The song lined up in the native player behind the current one, so it starts with no JS in the gap
// (ShuffullApp#242, tools/stageNext.ts). Undefined when nothing is staged. Cleared with the player's tracks
// (clearSong); set and replaced only by stageNext, and taken by adoptStagedLocked once it plays.
let staged: StagedTrack | undefined;
// A wake lock held while JS moves on after a song ends, in case the song after it wasn't staged. Released when the
// next song has been asked to play, or after this long at most: the native lock has no timeout of its own.
const ENDED_WAKE_LOCK_MAX_MS = 60_000;
// One listen per play, synced to the server (ShuffullApp#57). The player only tells it when a song starts or ends
// and when playback state changes; it never affects playback. Every track change ends the open listen before the
// next song's track is loaded, with the reason it ended (startNewSong's `endReason`).
const listenRecorder = new ListenRecorder({
    trackDuration: async songId => (await TrackPlayer.getActiveTrack())?.id === songId
        ? (await TrackPlayer.getProgress()).duration
        : undefined,
});

/**
 * Audition mode (ShuffullApp#125) while its screen is open. The deck decides what plays next, so every way of moving
 * the player on - next, previous, play, a song ending, the notification's buttons - goes to it instead of to the
 * shuffle. The shuffle's skip() would start the next song through startNewSong, which stamps it as played at once:
 * the very thing audition mode exists not to do.
 */
export interface AuditionController {
    resume(): Promise<void>;
    next(): Promise<void>;
    previous(): Promise<void>;
    rate(likeStatus: LikeStatus): Promise<void>;
    keep(): Promise<void>;
    onPlaybackState(playing: boolean): void;
    onEnded(songId: string | undefined): Promise<void>;
}

let auditionController: AuditionController | undefined;
// How long a start at the start point waits for the track's length before playing it from the top instead.
const START_POINT_WAIT_MS = 1_500;
// How much longer it keeps trying to jump to the start point after that, while the song is still near its start.
const START_POINT_LATE_SEEK_MS = 8_000;

interface ActiveSongState {
    songId: string | undefined;
    setSongId: (songId: string | undefined) => void;
}

/**
 * Songs the player has lined up: the one playing, the play-next queue, and the shuffle picks already reserved. The
 * auto-download rules never remove one of these (ShuffullApp#225), so a song can't lose its file just before or while
 * it plays.
 */
export function protectedSongIds(): Set<string> {
    const ids = new Set<string>([...queue, ...lookahead.reservedPicks]);
    const current = useActiveSong.getState().songId;
    if (current != undefined) {
        ids.add(current);
    }
    return ids;
}

export async function getSongFilters(): Promise<SongFilters> {
    const songFiltersStr = await AsyncStorage.getItem(STORAGE_KEYS.CURRENT_SONG_FILTERS);
    let songFilters = new SongFilters();

    if (songFiltersStr == null || !songFiltersStr.length) {
        await AsyncStorage.setItem(STORAGE_KEYS.CURRENT_SONG_FILTERS, JSON.stringify(songFilters));
    } else {
        // TODO: problem could arise if songfilters is changed
        const parsedFilters: SongFilters = JSON.parse(songFiltersStr);
        Object.setPrototypeOf(parsedFilters, SongFilters.prototype);
        songFilters = parsedFilters;
    }

    return songFilters;
}

export async function setSongFilters(songFilters: SongFilters, clearAndPlay: boolean = false): Promise<void> {
    if (!clearAndPlay) {
        await saveSongFilters(songFilters);
        // Songs picked from the old scope are not what the next skip would pick from the new one.
        lookahead.reset();
        scheduleLookaheadRefresh();
        return;
    }

    // A new scope is a track change. Inside the lock, so a skip still running can't pick its song from the new
    // scope and then have it cleared away from under it.
    await transportLock.run(async () => {
        await listenRecorder.end("skipped");
        await saveSongFilters(songFilters);
        await clear();
        await playLocked();
    });
}

async function saveSongFilters(songFilters: SongFilters) {
    await AsyncStorage.setItem(STORAGE_KEYS.CURRENT_SONG_FILTERS, JSON.stringify(songFilters));
}

export const useActiveSong = create<ActiveSongState>((set) => ({
    songId: undefined,
    setSongId: (id) => set({ songId: id }),
}));

interface LikeStatusState {
    // Reactive mirror of per-song like state so the in-app rating UI updates no matter where a change
    // originates — the in-app control or the notification's 👍/👎 buttons. applyLikeStatus is the only writer.
    statuses: Record<string, LikeStatus>;
    setLikeStatus: (songId: string, status: LikeStatus) => void;
}

export const useLikeStatus = create<LikeStatusState>((set) => ({
    statuses: {},
    setLikeStatus: (songId, status) => set((s) => ({ statuses: { ...s.statuses, [songId]: status } })),
}));

/**
 * Why playback is not making progress, so the UI can say so.
 *
 * The incident this came from was silent: songs advanced on their own, with nothing on screen to explain it.
 * Waiting on the same song is the right behaviour, but waiting INVISIBLY just looks broken - it is the same
 * complaint in a different shape. Undefined means playback is healthy.
 */
export type PlaybackIssue = {
    kind: "reconnecting" | "offline" | "unplayable";
    songId: string | undefined;
};

/**
 * What the player shows in place of its usual caption while there is an issue. Waiting on a song looks like a
 * hang unless it says so, and since a failed song is never skipped automatically, "unplayable" is the user's
 * cue to skip it themselves.
 */
export const PLAYBACK_ISSUE_LABEL: Record<PlaybackIssue["kind"], string> = {
    reconnecting: "Reconnecting…",
    offline: "Waiting for connection",
    unplayable: "Can't play this song",
};

interface PlaybackIssueState {
    issue: PlaybackIssue | undefined;
    setIssue: (issue: PlaybackIssue | undefined) => void;
}

export const usePlaybackIssue = create<PlaybackIssueState>((set) => ({
    issue: undefined,
    setIssue: (issue) => set({ issue }),
}));

// Losing or regaining the server changes which songs the shuffle may pick (offlineShufflePool), so what's lined up is
// checked again: a streamed pick that won't load offline gives way to a downloaded one.
useServerReachability.subscribe(({ reachability }, previous) => {
    if ((reachability === "unreachable") !== (previous.reachability === "unreachable")) {
        scheduleLookaheadRefresh();
    }
});

// Moving off a song that couldn't play isn't a skip: its listen ends as stopped (ListenRecorder.end).
usePlaybackIssue.subscribe(({ issue }) => {
    if (issue?.songId != undefined) {
        listenRecorder.playbackFailed(issue.songId);
    }
});

interface SongStateRevisionState {
    // Bumped after every local write that can change a song's audition state: a song starting (lastPlayed), a
    // like/dislike, a Keep. Screens that derive per-song states read it to re-derive them while open; before,
    // the playlist screen computed its "N/M evaluated" once on mount and only moved when it was re-opened.
    revision: number;
    bump: () => void;
}

export const useSongStateRevision = create<SongStateRevisionState>((set) => ({
    revision: 0,
    bump: () => set((s) => ({ revision: s.revision + 1 })),
}));

interface AuditionFinishedState {
    // The audition playlist playback just stopped at the end of, so the player bar can say why it went quiet.
    // Cleared when the next song starts.
    playlistId: string | undefined;
    setPlaylistId: (playlistId: string | undefined) => void;
}

export const useAuditionFinished = create<AuditionFinishedState>((set) => ({
    playlistId: undefined,
    setPlaylistId: (playlistId) => set({ playlistId }),
}));

export async function setup(activeDb: GenericDb) {
    db = activeDb;
    watchSongStateForStaging();
    listenRecorder.attach(db);
    const playerReady = initTrackPlayer();
    try {
        await loadPrefetchSetting();

        const currentlyPlayingSong = await DbQueries.getCurrentlyPlayingSong(db);

        if (currentlyPlayingSong != undefined) {
            useActiveSong.getState().setSongId(currentlyPlayingSong.songId);
            void lineUpAfterRestart(playerReady, currentlyPlayingSong.songId)
                .catch(e => log.warn("lookahead", "could not line up after a restart", e));
        }
    } finally {
        // A listen still open in the database was cut short by the last JS context dying. Android can keep the player
        // playing across that, and then no transition to Playing comes to record the rest of the song
        // (ShuffullApp#143). Once the player is reachable and this context hears its events (initTrackPlayer), the old
        // listens are closed at their last checkpoint, except one that is still the song playing now, which carries
        // on (ShuffullApp#147). The close waits for the player, since it needs to know what is playing. It runs even if
        // the player or the lines above failed: until it has, a transition to Playing opens no listen.
        void playerReady
            .catch(e => log.warn("player", "could not set up the player", e))
            .then(() => transportLock.run(recoverListensForRestart))
            .then(() => transportLock.run(adoptAfterRestartLocked));
    }
}

let stagingWatched = false;

/**
 * A song changed (hidden as a duplicate, a like, a Keep): what is staged may no longer be what skip() would play, so it
 * is checked again (ShuffullApp#242). Only while something is staged, so browsing with nothing playing fetches nothing.
 */
function watchSongStateForStaging() {
    if (stagingWatched) {
        return;
    }
    stagingWatched = true;
    useSongStateRevision.subscribe(() => {
        if (staged != undefined) {
            scheduleLookaheadRefresh();
        }
    });
}

// Notification 👍/👎 button icon indices. The withNotificationActionIcons config plugin overrides the fork's
// built-in icon slots with thumb variants: 0 = thumb-up outline, 1 = thumb-up solid, 2 = thumb-down outline,
// 3 = thumb-down solid — so each button shows solid when its state is active and outline otherwise.
function buildPlayerOptions(likeStatus: LikeStatus, canKeep = false) {
    const disliked = likeStatus === LikeStatus.Dislike;
    // Like button mirrors the in-app cycle: neutral = outline thumb (0), Like = solid thumb (1), Love = heart (4).
    const likeIcon = likeStatus === LikeStatus.Love ? 4 : likeStatus === LikeStatus.Like ? 1 : 0;
    const transport = [
        Capability.Play,
        Capability.Pause,
        Capability.SkipToPrevious,
        Capability.Skip,
        Capability.SkipToNext,
        Capability.SeekTo,
    ];
    // The system media panel draws FIVE buttons and no more (measured, One UI 8.5 / Android 16 — a sixth is
    // dropped in silence). It builds them from the LEGACY PlaybackState: prev/play-pause/next come from the
    // actions bitmask, the rest from customActions. Media3's slot API does not reach it, so the only way to
    // free a slot for Keep is to stop advertising SkipToPrevious — which is done for audition songs only.
    // The command stays in `capabilities`, so headset/Bluetooth/Auto "previous" is unaffected; it is purely
    // the drawn button that Keep takes over.
    const notificationTransport = canKeep
        ? transport.filter(capability => capability !== Capability.SkipToPrevious)
        : transport;

    return {
        capabilities: transport,
        compactCapabilities: transport,
        notificationCapabilities: notificationTransport,
        // Media3 custom notification buttons (lovegaoshi RNTP fork): always-visible 👍/👎. The like button
        // cycles neutral → Like → Love (icons 0 → 1 → 4) and 👎 toggles dislike (2 ↔ 3), via the
        // RemoteCustomAction handler. (The fork's { uri } icon path doesn't resolve reliably on our stack.)
        // Keep (bookmark, icon 5) is CONDITIONAL: it only means anything for an un-vetted audition song, and
        // keeping one clears `exploratory`, so the button disappears as soon as it has been used. It occupies
        // the slot freed above, which is why it lands exactly where "previous" is drawn on a normal song.
        customActions: {
            // Order is NOT display order. The panel fills its outer slots from this list as
            // [1]→leftmost, [0]→second, [2]→rightmost (measured). So "keep, like, dislike" renders as
            // 👍 🔖 ⏸ ⏭ 👎 — identical to a non-audition song's 👍 ⏮ ⏸ ⏭ 👎 with the bookmark standing exactly
            // where "previous" was. The thumbs therefore never move between audition and normal songs, which
            // is the same mis-tap hazard the in-app likes row was fixed for: dislike skips the song and Keep
            // is one-way, so a swap under muscle memory is expensive.
            customActionsList: canKeep ? ["keep", "like", "dislike"] : ["like", "dislike"],
            like: likeIcon,
            dislike: disliked ? 3 : 2,
            keep: 5,
        },
    };
}

// Reflect a song's like state on the notification's 👍/👎 buttons. Safe to call repeatedly; updateOptions
// re-applies the custom layout. Meaningful only for the active track.
async function refreshNotificationButtons(likeStatus: LikeStatus, canKeep = false) {
    try {
        await TrackPlayer.updateOptions(buildPlayerOptions(likeStatus, canKeep));
    } catch {
        // Non-critical: the notification buttons are best-effort.
    }
}

/**
 * A new JS context starts with an empty prefetch cache and nothing lined up, and nothing schedules a refresh until the
 * user changes something, most often the track. So after a JS restart mid-song, the next skip would stream. This lines
 * up only when the player still has the restored song loaded: on a cold launch it has nothing, and play lines up
 * through startNewSong, so opening the app to browse fetches nothing.
 */
async function lineUpAfterRestart(playerReady: Promise<void>, songId: string) {
    try {
        await playerReady;
    } catch {
        return; // setup() logs the failure
    }

    if ((await TrackPlayer.getActiveTrack())?.id === songId) {
        scheduleLookaheadRefresh();
    }
}

async function initTrackPlayer() {
    try {
        await TrackPlayer.getActiveTrack(); // error if not set up
    } catch {
        TrackPlayer.registerPlaybackService(() => setupEventListeners);
        await TrackPlayer.setupPlayer(playerSetupOptions(Platform.OS)); // TODO: ensure safety for this to be run when app is in foreground
        // Start with both buttons in the neutral (outline) state; refreshed once a song becomes active.
        await TrackPlayer.updateOptions(buildPlayerOptions(LikeStatus.Neutral));
    }

    // Not left to the playback service task alone. On Android the player service can outlive a JS context (a JS
    // reload), and it runs that task once per its own lifetime, so a fresh context that binds to it again never gets
    // the task: without this nothing here would hear a pause, a song ending or the notification's buttons, and a
    // listen opened for the song still playing would count forever (ShuffullApp#143). When the task does run, in
    // the same context, the second call does nothing.
    await setupEventListeners();

    trackPlayerInitialized = true;
}

async function setupEventListeners() {
    // Once per JS context: the playback service task and initTrackPlayer can both get here.
    if (eventListenersAdded) {
        return;
    }
    eventListenersAdded = true;
    TrackPlayer.addEventListener(Event.RemotePlay, async () => await play());
    TrackPlayer.addEventListener(Event.RemotePause, async () => await pause());
    TrackPlayer.addEventListener(Event.RemoteNext, async () => await skip());
    TrackPlayer.addEventListener(Event.RemotePrevious, async () => await previous());
    TrackPlayer.addEventListener(Event.RemoteSeek, async (event: RemoteSeekEvent) => await seekTo(event.position));
    // Notification 👍/👎 custom buttons for the active song (Android). 👍 cycles Neutral → Like → Love →
    // Neutral (mirroring the in-app RatingControl); 👎 toggles Dislike ↔ Neutral.
    TrackPlayer.addEventListener(Event.RemoteCustomAction, async (event) => {
        const activeSongId = useActiveSong.getState().songId;
        if (activeSongId == undefined) {
            return;
        }
        const sessionData = await DbQueries.getActiveLocalSessionData(db);
        if (!sessionData) {
            return;
        }
        const current = ((await DbQueries.getUserSong(db, sessionData.userId, activeSongId))?.likeStatus as LikeStatus) ?? LikeStatus.Neutral;
        if (event.customAction === "like") {
            const next =
                current === LikeStatus.Like ? LikeStatus.Love : current === LikeStatus.Love ? LikeStatus.Neutral : LikeStatus.Like;
            await rateActiveSong(activeSongId, next);
        } else if (event.customAction === "dislike") {
            await rateActiveSong(activeSongId, current === LikeStatus.Dislike ? LikeStatus.Neutral : LikeStatus.Dislike);
        } else if (event.customAction === "keep") {
            // One-way, and a no-op for anything that isn't an audition song (keepSong guards on that itself).
            await keepActiveSong(activeSongId);
            // keepSong clears `exploratory`, so the button has done its job — take it back off the notification.
            await refreshNotificationButtons(current, false);
        }
    });
    TrackPlayer.addEventListener(Event.PlaybackState, async (state: PlaybackState) => {
        // First, so a listen's seconds stop exactly when playback does: on Ended, before the skip below closes it.
        void listenRecorder.playbackStateChanged(state.state == State.Playing);

        // A track reaching the speakers is the only proof that BOTH the source and the path to it are good, so
        // it is what clears the retry budget and any flag on screen.
        auditionController?.onPlaybackState(state.state == State.Playing);

        if (state.state == State.Playing) {
            clearStall();
            void transportLock.run(openListenForResume);
            return;
        }

        if (state.state != State.Ended) {
            return;
        }

        // ExoPlayer let go of its own wake lock when the song ended. Until the next song is playing, nothing else
        // keeps the phone awake for the JS below (ShuffullApp#242). A staged song never gets here: the player
        // moves on to it by itself.
        await whileAwake(async () => {
            const controller = auditionController;
            if (controller) {
                const songId = useActiveSong.getState().songId;
                // Under the lock, and only if its listen is still the open one: a deck step that got in first has
                // already closed it and opened the next song's, which this must not close.
                await transportLock.run(async () => {
                    if (songId != undefined && listenRecorder.openSongId === songId) {
                        await listenRecorder.end("finished");
                    }
                });
                await controller.onEnded(songId);
                return;
            }

            await skipFrom(useActiveSong.getState().songId, "finished");
        });
    });
    // The player moving on to a staged song by itself (ShuffullApp#242). Every track JS loads fires this too, and
    // adoptStagedLocked ignores those. Android only, like staging.
    if (Platform.OS === "android") {
        TrackPlayer.addEventListener(Event.PlaybackActiveTrackChanged, (event: PlaybackActiveTrackChangedEvent) =>
            transportLock.run(() => adoptStagedLocked(event)).catch(e => log.warn("player", "could not adopt the staged song", e)));
        // A staged song that was going to stream is swapped for its file once the prefetch has it.
        prefetcher.onReady(songId => {
            if (staged?.songId === songId && !staged.isLocal) {
                scheduleLookaheadRefresh();
            }
        });
    }
    // A track that FAILS to load lands in State.Error, not State.Ended, so the handler above never fires and
    // playback just stops dead with nothing logged -- which is how a song deleted server-side, a dropped
    // network and a corrupt file all presented.
    TrackPlayer.addEventListener(Event.PlaybackError, async (error) => await handlePlaybackFailure(error));
    subscribeToNetworkRecovery();
}

/**
 * Runs `work` holding a partial wake lock on Android, so the CPU can't sleep before it is done. Best effort: if the
 * lock can't be taken, the work still runs.
 */
async function whileAwake(work: () => Promise<void>): Promise<void> {
    if (Platform.OS !== "android") {
        await work();
        return;
    }

    await TrackPlayer.acquireWakeLock().catch(e => log.warn("player", "could not take a wake lock", e));
    const safety = setTimeout(() => void TrackPlayer.abandonWakeLock().catch(() => undefined), ENDED_WAKE_LOCK_MAX_MS);
    try {
        await work();
    } finally {
        clearTimeout(safety);
        await TrackPlayer.abandonWakeLock().catch(e => log.warn("player", "could not release the wake lock", e));
    }
}

/**
 * Normalises the error event into the { code, message } pair the classifier wants.
 *
 * Android emits exactly that. iOS does NOT: `handleAudioPlayerFailed` sends `{ error: <localizedDescription> }`
 * with no code at all, and the code only reaches JS through the PLAYBACK STATE payload
 * (`getPlaybackStateErrorKeyValues`). Reading it back from there is the difference between classifying an iOS
 * "not connected to the internet" correctly and lumping every iOS failure into unknown.
 */
async function describePlaybackError(raw: unknown): Promise<PlaybackErrorLike> {
    const event = (raw ?? {}) as { code?: string; message?: string; error?: unknown };
    const eventMessage = event.message ?? (typeof event.error === "string" ? event.error : undefined);

    if (typeof event.code === "string" && event.code.length > 0) {
        return { code: event.code, message: eventMessage };
    }

    try {
        const state = await getPlaybackState() as { error?: { code?: string; message?: string } };
        if (state.error?.code) {
            return { code: state.error.code, message: state.error.message ?? eventMessage };
        }
    } catch {
        // Player unavailable - fall through to whatever the event itself carried.
    }

    return { code: undefined, message: eventMessage };
}

async function handlePlaybackFailure(raw: unknown) {
    // Supersede any retry already queued for this track: this failure is the newer information.
    cancelScheduledRetry();

    const songId = useActiveSong.getState().songId;
    const error = await describePlaybackError(raw);
    let kind = classifyPlaybackError(error, { isLocalSource: activeSourceIsLocal });
    let probedStatus: number | "unreachable" | undefined;

    if (kind === "unknown" && activeStreamUrl != undefined) {
        const epoch = recoveryEpoch;
        probedStatus = await probeStreamStatus(activeStreamUrl);

        // The probe can take seconds. A skip or a new song in that window has made this failure stale, and
        // acting on it would retry or flag the song the user has just moved to.
        if (epoch !== recoveryEpoch) {
            return;
        }

        kind = classifyPlaybackError(error, { isLocalSource: activeSourceIsLocal, probedStatus });
    }

    if (userPaused) {
        // Recorded, not acted on. The user has stopped playback; retrying now would override that.
        log.warn("player", `${kind} playback failure on song ${songId} while paused - leaving it paused.`);
        return;
    }

    const recovery = decidePlaybackRecovery({ kind, attempt: trackRetryAttempts });

    log.warn("player",
        `${kind} playback failure on song ${songId} ` +
        `(code=${error.code ?? "none"}, source=${activeSourceIsLocal ? "local" : "stream"}, ` +
        `probe=${probedStatus ?? "none"}, ` +
        `attempt=${trackRetryAttempts}) -> ${recovery.action}: ${error.message ?? "no message"}`);

    if (recovery.action === "retry") {
        trackRetryAttempts++;
        stalledSongId = songId;
        usePlaybackIssue.getState().setIssue({ kind: "reconnecting", songId });
        scheduleRetry(recovery.delayMs);
        return;
    }

    if (recovery.reason === "offline") {
        // The timer gives up; the recovery does not. stalledSongId stays set, so the network coming back
        // resumes THIS song - which is the whole point of never having skipped it.
        stalledSongId = recovery.resumeOnReconnect ? songId : undefined;
        log.warn("player", "still unreachable - waiting for the connection to come back before retrying.");
        usePlaybackIssue.getState().setIssue({ kind: "offline", songId });
        return;
    }

    // Stopped on this song, never skipped past it: play retries it, next moves on, both the user's call.
    log.warn("player", "song can't be played - stopped on it until the user retries or skips.");
    stalledSongId = recovery.resumeOnReconnect ? songId : undefined;
    usePlaybackIssue.getState().setIssue({ kind: "unplayable", songId });
}

const PROBE_TIMEOUT_MS = 8_000;

/**
 * Asks the stream URL directly what the player could not tell us. A HEAD is enough: the static file handler
 * answers it with the same status a GET would get, and Cloudflare answers it with the same 530 when the tunnel
 * is down. Never throws - not getting an answer at all is itself the answer.
 */
async function probeStreamStatus(url: string): Promise<number | "unreachable"> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);

    try {
        const response = await fetch(url, { method: "HEAD", signal: controller.signal });
        return response.status;
    } catch {
        return "unreachable";
    } finally {
        clearTimeout(timeout);
    }
}

/** Drops any queued retry and invalidates in-flight ones. Every track change and user action goes through it. */
function cancelScheduledRetry() {
    recoveryEpoch++;

    if (retryTimer != undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
    }
}

/** Back to healthy: nothing pending, no stall, nothing for the UI to report. */
function clearStall() {
    cancelScheduledRetry();
    trackRetryAttempts = 0;
    stalledSongId = undefined;
    usePlaybackIssue.getState().setIssue(undefined);
}

function scheduleRetry(delayMs: number) {
    const epoch = recoveryEpoch;
    retryTimer = setTimeout(async () => {
        retryTimer = undefined;

        if (epoch !== recoveryEpoch) {
            return;
        }

        await retryCurrentTrack();
    }, delayMs);
}

/**
 * Re-prepares the track ALREADY loaded, rather than starting a new one.
 *
 * That distinction is the fix. `startNewSong` stamps `user_songs.last_played` and queues an
 * `UpdateSongLastPlayed` to the server, so routing recovery through it would record a song as played every
 * time the connection wobbled. `TrackPlayer.retry()` is `player.prepare()` on the existing item: it resumes
 * from the same position and writes nothing.
 */
async function retryCurrentTrack() {
    const epoch = recoveryEpoch;

    try {
        await TrackPlayer.retry();

        // A pause landing while retry() was in flight has already cancelled this recovery; starting audio now
        // would undo it.
        if (epoch !== recoveryEpoch || userPaused) {
            return;
        }

        await TrackPlayer.play();
    } catch (error) {
        log.warn("player", "could not restart the stalled track:", error);
    }
}

/**
 * Resumes a stalled song the moment the device has a connection again, instead of waiting out the rest of the
 * backoff - or, once the retry budget is spent, instead of not resuming at all. This is what makes walking
 * back into signal recover on its own.
 */
function subscribeToNetworkRecovery() {
    if (networkRecoverySubscribed) {
        return;
    }

    networkRecoverySubscribed = true;
    addNetworkStateListener(({ isInternetReachable }) => {
        if (isInternetReachable !== true || stalledSongId == undefined) {
            return;
        }

        log.info("player", `connection is back - resuming song ${stalledSongId}.`);
        cancelScheduledRetry();
        // A fresh budget: the reason the old one ran out has demonstrably changed.
        trackRetryAttempts = 0;
        usePlaybackIssue.getState().setIssue({ kind: "reconnecting", songId: stalledSongId });
        void retryCurrentTrack();
    });
}

/**
 * Called by everything the USER initiates. A person pressing play, next or previous is new information, and
 * it must not inherit a budget that some earlier outage exhausted - otherwise the player stays wedged after
 * the cause is long gone.
 */
function beginUserInitiatedPlayback() {
    userPaused = false;
    clearStall();
}

export function play(): Promise<void> {
    if (auditionController) {
        return auditionController.resume();
    }
    return transportLock.run(playLocked);
}

async function playLocked() {
    beginUserInitiatedPlayback();
    const playbackState = (await getPlaybackState()).state;

    // "Resume" only means something if a track is actually LOADED. Without this check the branch below depends
    // on the player distinguishing None from Ready exactly right, and a Ready-but-empty player swallowed the
    // call: TrackPlayer.play() on an empty queue does nothing, which is how the playlist Play button came to
    // silently do nothing on desktop. getActiveTrack throws on an uninitialised player, so treat that as
    // "nothing loaded" rather than letting it escape.
    let hasTrack = false;
    try {
        hasTrack = (await TrackPlayer.getActiveTrack()) != undefined;
    } catch {
        hasTrack = false;
    }

    // Pressing play on a track that FAILED means "try that again", not "give up on it". Without this branch
    // State.Error falls through to the else below and skips - so the one gesture a user makes to recover from
    // a stall was the gesture that lost them the song, which is the same mistake the error handler used to
    // make automatically.
    if (hasTrack && playbackState == State.Error) {
        await retryCurrentTrack();
        return;
    }

    // Loading and Buffering are a track already on its way, not a reason to move on. They used to fall through
    // to the skip below, so pressing the button on a song that was stuck loading skipped it.
    if (hasTrack && (playbackState == State.Paused || playbackState == State.Ready || playbackState == State.Playing
        || playbackState == State.Loading || playbackState == State.Buffering)) {
        await TrackPlayer.play();
    } else if (playbackState == State.None) {
        const currentlyPlayingSong = await getCurrentlyPlayingSong();

        if (currentlyPlayingSong != null) {
            await startNewSong(currentlyPlayingSong.songId, currentlyPlayingSong);
        } else {
            await skipLocked();
        }
    } else {
        await skipLocked();
    }
}

/**
 * Plays a song the user picked out of a list, and sets the SCOPE that playback continues in once it ends.
 *
 * `scope` is the context the song was picked from — a playlist, an artist, the downloads list. Passing it is
 * what keeps the music going: when a song finishes, `skip()` finds the next one through the current filters,
 * so a caller that leaves the filters empty gets shuffle over the whole library, and one that scopes them
 * gets the next song from that same list. Previously this ALWAYS cleared the filters, so tapping any song
 * anywhere played exactly that song and then stopped dead.
 */
export function playSpecificSong(songId: string, scope?: SongFilters): Promise<void> {
    return transportLock.run(() => playSpecificSongLocked(songId, scope));
}

async function playSpecificSongLocked(songId: string, scope?: SongFilters) {
    beginUserInitiatedPlayback();

    // Activating the song that's already current must never restart it: resume if paused, otherwise leave it
    // playing (don't disturb the existing queue/scope). A different song plays fresh from the start.
    if (useActiveSong.getState().songId === songId) {
        if ((await getPlaybackState()).state !== State.Playing) {
            await playLocked();
        }
        return;
    }

    // Deliberately NOT setSongFilters(..., clearAndPlay: true): that starts a RANDOM song from the new scope,
    // which would race the song the user actually tapped. Set the scope, reset the queue/history to it, then
    // start the chosen song.
    await listenRecorder.end("skipped");
    await saveSongFilters(scope ?? new SongFilters());
    await clear();
    await startNewSong(songId);
}

/**
 * Whether the play/pause control should read as "pause": audio is playing or on its way. That includes a stall
 * the player is still retrying - from the user's side it is trying to play, and the one thing they need from
 * the button then is to make it stop. The old toggles checked for State.Playing alone, so during a stall the
 * pause button called play(), which skipped the song.
 */
export function isPlaybackActive(state: State | undefined, issue: PlaybackIssue | undefined): boolean {
    return state == State.Playing || state == State.Buffering || state == State.Loading || issue?.kind == "reconnecting";
}

/** Live `isPlaybackActive`, for drawing the play/pause glyph from the same rule `togglePlayback` acts on. */
export function useIsPlaybackActive(): boolean {
    const { state } = usePlaybackState();
    const { issue } = usePlaybackIssue();
    return isPlaybackActive(state, issue);
}

export function togglePlayback(): Promise<void> {
    // The state is read INSIDE the lock, so a double tap toggles twice: the second tap sees what the first one
    // left, rather than both reading "playing" and both pausing.
    const controller = auditionController;
    return transportLock.run(async () => {
        const state = (await getPlaybackState()).state;

        if (isPlaybackActive(state, usePlaybackIssue.getState().issue)) {
            await pauseLocked();
        } else if (controller) {
            // Not awaited: the deck's resume takes this lock itself.
            void controller.resume();
        } else {
            await playLocked();
        }
    });
}

export function pause(): Promise<void> {
    return transportLock.run(pauseLocked);
}

async function pauseLocked() {
    userPaused = true;
    // Disarms recovery. A retry queued for a stalled song would otherwise fire seconds later and start audio
    // the user has just stopped - and so would the network-came-back listener, at any point afterwards.
    // Pausing is a decision to stop waiting; play() re-prepares the same track rather than skipping it.
    clearStall();
    await TrackPlayer.pause();
}

/**
 * Every caller is a person or a finished song. A failed load never calls this (ShuffullApp#103): the player
 * stops and flags the song instead, and moving on is left to the user.
 */
export function skip(): Promise<void> {
    if (auditionController) {
        return auditionController.next();
    }
    return transportLock.run(skipLocked);
}

/**
 * Skips off `songId` only if it is still the current song once the lock is free. For skips the player decides on
 * (a song ending, a dislike): their reason applies to the song that was current when they were decided. Queued
 * behind a user's skip, a plain skip() would move straight off the song the user had just picked, and stamp it
 * as played.
 */
function skipFrom(songId: string | undefined, endReason: ListenEndReason): Promise<void> {
    return transportLock.run(async () => {
        if (useActiveSong.getState().songId !== songId) {
            return;
        }

        await skipLocked(endReason);
    });
}

/** `endReason` is why the current song's listen ends: "finished" when it played out, else the user skipped it. */
async function skipLocked(endReason: ListenEndReason = "skipped") {
    beginUserInitiatedPlayback();

    if (await stopIfAuditionFinished()) {
        // Nothing starts, so the listen ends here. A skipped song stays loaded and paused; play resumes it as a new
        // listen (openListenForResume).
        await listenRecorder.end(endReason);
        return;
    }

    let recentlyPlayedSong: RecentlyPlayedSong | undefined;
    let songId: string | undefined;

    if (queue.length > 0) {
        songId = await takeFromQueue(queue[0]);
    } else {
        recentlyPlayedSong = await DbQueries.checkForNextRecentlyPlayedSong(db);

        if (recentlyPlayedSong != undefined) {
            songId = recentlyPlayedSong.songId;
        } else {
            // The song lined up ahead, when there is one and it may still play; otherwise a fresh pick, as before.
            songId = (isLookaheadEnabled() ? await lookahead.takePick() : undefined) ?? await getRandomSongId();
        }
    }

    // No song should play next
    if (songId == undefined) {
        // A song that played out is over even with nothing after it. One the user skipped is still playing.
        if (endReason === "finished") {
            await listenRecorder.end(endReason);
        }
        return;
    }

    await startNewSong(songId, recentlyPlayedSong, endReason);
}

/**
 * Takes `songId` off the queue as the song moved on to, for skip() and for a staged song the player moved on to
 * (adoptMovedOnLocked). A queued song cuts off any forward history: it now comes after the current song.
 */
async function takeFromQueue(songId: string): Promise<string> {
    const index = queue.indexOf(songId);
    if (index >= 0) {
        queue = queue.filter((_, i) => i !== index);
    }

    const currentSong = await DbQueries.getCurrentlyPlayingSong(db);
    if (currentSong != undefined) {
        await DbQueries.removeRecentlyPlayedSongsAfter(db, currentSong.lastPlayed);
    }
    return songId;
}

/**
 * Stops instead of moving on when the song just heard (or skipped, or disliked away) finished an audition mix,
 * so the user can tell they are done with it and go to the next one. Without this the pool quietly fell back to
 * replaying heard songs (see getFilteredSong) and nothing marked the end.
 *
 * Only for an audition scope: the rule keys off `unheardOnly`, which ordinary playlists never set. Fires once:
 * the flag is cleared here, so pressing play or next afterwards carries on exactly as before.
 */
async function stopIfAuditionFinished(): Promise<boolean> {
    const inProgress = await getAuditionInProgress();
    if (inProgress == undefined) {
        return false;
    }

    const sessionData = await DbQueries.getActiveLocalSessionData(db);
    const finishedPlaylistId = sessionData
        ? await DbQueries.getFinishedAuditionToStopFor(db, sessionData.userId, await getSongFilters(), inProgress)
        : undefined;
    if (finishedPlaylistId == undefined) {
        return false;
    }

    await setAuditionInProgress(undefined);
    userPaused = true;
    clearStall();
    // A song that ENDED has nothing left to pause, and pausing it would leave play() resuming at its very end.
    // One the user skipped or disliked away is still playing, so it stops where it is.
    if ((await getPlaybackState()).state !== State.Ended) {
        await TrackPlayer.pause();
    }
    useAuditionFinished.getState().setPlaylistId(finishedPlaylistId);
    return true;
}

// The audition that was unfinished when the current song started; what lets skip() stop exactly once, on the song
// that finishes the mix. In storage rather than memory so a restart mid-song doesn't lose it.
async function getAuditionInProgress(): Promise<string | undefined> {
    return (await AsyncStorage.getItem(STORAGE_KEYS.AUDITION_IN_PROGRESS)) ?? undefined;
}

async function setAuditionInProgress(playlistId: string | undefined) {
    if (playlistId == undefined) {
        await AsyncStorage.removeItem(STORAGE_KEYS.AUDITION_IN_PROGRESS);
    } else {
        await AsyncStorage.setItem(STORAGE_KEYS.AUDITION_IN_PROGRESS, playlistId);
    }
}

export function previous(): Promise<void> {
    if (auditionController) {
        return auditionController.previous();
    }
    return transportLock.run(previousLocked);
}

async function previousLocked() {
    beginUserInitiatedPlayback();
    const recentlyPlayedSong = await DbQueries.checkForLastRecentlyPlayedSong(db);

    if (recentlyPlayedSong != undefined) {
        const songId = recentlyPlayedSong.songId;
        await startNewSong(songId, recentlyPlayedSong, "previous");
    }
}

export async function getPosition() {
    const progress = await TrackPlayer.getProgress();
    return progress.position;
}

// Where the current song is and how long it is, read once (the player bar's hold-to-scrub starts from it).
export async function getProgress(): Promise<{ position: number; duration: number }> {
    const { position, duration } = await TrackPlayer.getProgress();
    return { position, duration };
}

export async function addToQueue(songId: string) {
    // Confirms that the song id exists
    const song = await DbQueries.getSong(db, songId);

    if (song) {
        queue.push(songId);
        // A queued song plays before any shuffle pick, so it takes a slot in the lookahead.
        scheduleLookaheadRefresh();
    }
}

/**
 * Puts songs the user asked to hear next (ShuffullApp#108) at the front of the queue, in order, leaving the rest of it
 * as it was. skip() takes the queue before forward history and any shuffle pick, so they play next in any scope, a genre
 * jam included, whatever its filters. Idempotent: play-next calls it after every sync, since a new scope clears the
 * queue. The caller has checked the songs are in the library.
 */
export function queueNext(songIds: readonly string[]) {
    const next = withPlayNextFirst(queue, songIds, useActiveSong.getState().songId);
    if (next !== queue) {
        queue = [...next];
        scheduleLookaheadRefresh();
    }
}

/** Takes a play-next song back out of the queue: the user no longer wants it next. */
export function unqueue(songId: string) {
    if (queue.includes(songId)) {
        queue = queue.filter(id => id !== songId);
        scheduleLookaheadRefresh();
    }
}

export async function generateUrl(song: Song, offline: boolean) {
    const hostAddress = await AsyncStorage.getItem(STORAGE_KEYS.HOST_ADDRESS);

    if (offline) {
        throw Error("Offline play not yet implemented.");
    } else if (hostAddress == null) {
        throw Error("Host address not found in AsyncStorage.");
    }

    return path.join(hostAddress, "music", Downloader.generateSongFileName(song));
}

export async function clear() {
    if (!trackPlayerInitialized) {
        return;
    }

    // Before anything else: a retry armed for the song being cleared would otherwise fire into an empty player.
    clearStall();
    // Logout, a new database: the song stops here. A caller moving to another song has already ended it as skipped.
    void listenRecorder.end("stopped");
    clearQueue();
    lookahead.reset();
    // Nothing plays after a clear until a new song starts (on logout, never), so stop the old list's fetch now.
    prefetcher.want([]);
    // A new scope is a fresh start: pressing Play on a mix that has just finished must play, not stop again.
    await setAuditionInProgress(undefined);
    await clearSong();
    await clearRecentlyPlayed();
}

export async function clearSong() {
    // Whatever was staged goes with the tracks below.
    staged = undefined;
    // Running TrackPlayer.reset() causes a 300ms delay,
    // Removing the songs individually is more ideal
    const trackPlayerQueue = await TrackPlayer.getQueue();
    TrackPlayer.remove(generateRange(trackPlayerQueue.length)).catch((e) => log.warn("player", "Removing tracks from the player failed.", e));
}

export function clearQueue() {
    queue = [];
}

export async function clearRecentlyPlayed() {
    await DbQueries.removeAllRecentlyPlayedSongs(db);
    
}

export async function isPlaying() {
    return (await getPlaybackState()).state == State.Playing;
}

export async function getCurrentlyPlayingSong() {
    return await DbQueries.getCurrentlyPlayingSong(db);
}

export async function seekTo(seconds: number) {
    await TrackPlayer.seekTo(seconds);
}

// Single source of truth for applying a like/dislike/love: persist locally and queue the sync push. Shared by
// the in-app RatingControl and the notification's RemoteCustomAction (👍/👎) handler.
export async function applyLikeStatus(songId: string, likeStatus: LikeStatus) {
    const localSessionData = await DbQueries.getActiveLocalSessionData(db);
    if (!localSessionData) {
        return;
    }

    // The rating, its outbox row and, for a Like of an audition or weak-tagged song, the strong re-tag that promotes
    // it, all in one transaction (recordLikeStatus).
    const { song, promoted } = await DbQueries.recordLikeStatus(db, localSessionData.userId, songId, likeStatus);

    // Mirror into the reactive store so any mounted RatingControl for this song updates, regardless of where
    // the change originated (in-app control or the notification's 👍/👎 buttons).
    useLikeStatus.getState().setLikeStatus(songId, likeStatus);
    useSongStateRevision.getState().bump();

    // Keep the notification 👍/👎 icons in sync when the change is for the currently-playing song.
    const isActiveSong = useActiveSong.getState().songId === songId;
    if (isActiveSong) {
        // Liking an audition song promotes it, which clears `exploratory` — so Keep is no longer offered,
        // and the button has to go in the same refresh rather than lingering until the next track.
        await refreshNotificationButtons(likeStatus, (song?.exploratory ?? false) && !promoted);
    }

    // A disliked song is out of the shuffle, so a pick lined up for it is no longer what skip() would play.
    let forgotPick = likeStatus === LikeStatus.Dislike && lookahead.forget(songId);
    // Playing an audition mix outside the deck: a third dislike of an artist skips the rest of theirs in it. The deck
    // does this itself, with Undo, so not while it is open.
    if (likeStatus === LikeStatus.Dislike && auditionController == undefined) {
        forgotPick = await skipDislikedArtistsInScope(localSessionData.userId, songId) || forgotPick;
    }
    if (forgotPick) {
        scheduleLookaheadRefresh();
    }

    // Disliking what is playing moves off it immediately. Deliberately LAST: skip() starts the next song and
    // refreshes the notification for it, so anything above that still refers to the outgoing song must
    // already have been written.
    const playbackState = (await getPlaybackState()).state;
    const isPlaying = playbackState === State.Playing || playbackState === State.Buffering || playbackState === State.Loading;
    if (shouldSkipOnDislike(isActiveSong, likeStatus, isPlaying, auditionController != undefined)) {
        await skipFrom(songId, "skipped");
    }
}

/**
 * For the normal player on an audition mix's scope (Play from the mix, outside the deck): when disliking `songId` was
 * an artist's third dislike in the mix, stamps the rest of theirs heard (skipArtistsAfterDislike, ShuffullApp#238),
 * which takes them out of the unheard-only pool. True when a lined-up pick was one of them. A failure skips nothing;
 * the songs just play.
 */
async function skipDislikedArtistsInScope(userId: string, songId: string): Promise<boolean> {
    try {
        const playlistId = auditionScopePlaylistId(await getSongFilters());
        if (playlistId == undefined) {
            return false;
        }
        const declined = await loadDeclinedArtistSkips(userId, playlistId);
        const skips = await DbQueries.skipArtistsAfterDislike(db, userId, playlistId, songId, declined, new Date());
        if (skips.length === 0) {
            return false;
        }
        let forgotPick = false;
        for (const skippedId of skips.flatMap(skip => skip.songIds)) {
            forgotPick = lookahead.forget(skippedId) || forgotPick;
        }
        log.info("audition", `skipped the rest of ${skips.map(skip => skip.name).join(", ")}`);
        useSongStateRevision.getState().bump();
        return forgotPick;
    } catch (e) {
        log.warn("audition", "could not skip disliked artists", e);
        return false;
    }
}

/**
 * KEEPS an audition song without liking it: "this can stay, but don't spend premium AI on it." Enqueues a
 * WEAK-model re-tag (the budget tier) and optimistically clears the audition state — with tagsStale set, so
 * the song remains upgradeable: a later like enqueues strong, and if the Keep is still waiting to sync, the
 * outbox's stronger-wins rule upgrades that pending row. No-op for non-audition songs.
 */
export async function keepSong(songId: string) {
    const localSessionData = await DbQueries.getActiveLocalSessionData(db);
    if (!localSessionData) {
        return;
    }

    if (await DbQueries.recordKeep(db, localSessionData.userId, songId)) {
        useSongStateRevision.getState().bump();
    }
}

/**
 * Rates the song that is playing, from anywhere outside the screens (notification, desktop shortcuts). While audition
 * mode is open it goes through the deck, which moves on after a Dislike and counts the verdict; otherwise it is
 * applyLikeStatus.
 */
export function rateActiveSong(songId: string, likeStatus: LikeStatus): Promise<void> {
    return auditionController ? auditionController.rate(likeStatus) : applyLikeStatus(songId, likeStatus);
}

/** Keeps the song that is playing, through the deck while audition mode is open (rateActiveSong). */
export function keepActiveSong(songId: string): Promise<void> {
    return auditionController ? auditionController.keep() : keepSong(songId);
}

/**
 * Hands the player to audition mode for `playlistId`. Clears what was playing, and scopes the normal player to the
 * mix's unheard songs, so Play after leaving the deck carries on with the mix the ordinary way.
 */
export function beginAuditionMode(playlistId: string, controller: AuditionController): Promise<void> {
    return transportLock.run(async () => {
        const scope = new SongFilters();
        scope.setSoleFilter(SongFilterType.Playlist, [playlistId]);
        scope.unheardOnly = true;
        // Like any new scope (setSongFilters): the song playing until now was skipped for it, not stopped.
        await listenRecorder.end("skipped");
        await saveSongFilters(scope);
        await clear();
        auditionController = controller;
        auditionLoadEpoch++;
    });
}

/**
 * Gives the player back. Stops and unloads the deck's song: nothing recorded it as playing (that was the point), so
 * the normal player must not pick it up half-way and play on from it unrecorded. The player bar goes with it, rather
 * than show a song that is no longer loaded.
 */
export function endAuditionMode(controller: AuditionController): Promise<void> {
    return transportLock.run(async () => {
        if (auditionController !== controller) {
            return;
        }
        auditionController = undefined;
        auditionLoadEpoch++;
        userPaused = true;
        clearStall();
        try {
            await TrackPlayer.pause();
        } catch {
            // Never set up (web without a session): nothing to stop.
        }
        await clear();
        useActiveSong.getState().setSongId(undefined);
        scheduleLookaheadRefresh();
    });
}

// Bumped by every audition load, so a late jump to the start point never lands on a song the deck has moved past.
let auditionLoadEpoch = 0;

/**
 * Starts `songId` for audition mode, at its start point (auditionStartSeconds) or from the top. Unlike startNewSong it
 * writes NOTHING: no lastPlayed stamp, no history row, no audition-in-progress marker. A song flicked past in two
 * seconds has to stay unheard, and only markAuditionHeard (called once the heard rule is met) records it as played.
 *
 * It does record a listen, with context Audition (ShuffullApp#57): the listen log is every play, heard or not.
 */
export function playAuditionSong(songId: string, start: AuditionStart): Promise<void> {
    return transportLock.run(async () => {
        // A deck step still queued when the screen closed: the player is no longer the deck's to drive.
        if (auditionController == undefined) {
            return;
        }
        beginUserInitiatedPlayback();
        const epoch = ++auditionLoadEpoch;
        if (start === "startPoint") {
            // Loads it paused, so not a moment of it plays before the jump. TrackPlayer.add keeps the last song's
            // play-when-ready, so a song added after one that was playing starts at 0:00 by itself, and the jump
            // then lands in the middle of what is already playing (ShuffullApp#179).
            await TrackPlayer.pause();
        }
        const songWithArtist = await DbQueries.fetchSongDetails(db, songId);
        const sessionData = await DbQueries.getActiveLocalSessionData(db);
        // As in startNewSong. The deck has normally ended the last song's listen already, with its reason
        // (endAuditionListen); this only closes one it didn't.
        await listenRecorder.end("stopped");
        if (sessionData) {
            await beginListen(songWithArtist.song, sessionData.userId, false, "audition");
        }
        await loadTrack(songWithArtist);
        useActiveSong.getState().setSongId(songId);
        useAuditionFinished.getState().setPlaylistId(undefined);

        if (start === "startPoint") {
            const hookStartPercent = songWithArtist.song.hookStartPercent;
            const watch = watchForeground(AppState);
            try {
                const duration = await waitForDuration(async () => (await TrackPlayer.getProgress()).duration, watch, START_POINT_WAIT_MS);
                if (duration > 0) {
                    await TrackPlayer.seekTo(auditionStartSeconds(duration, hookStartPercent));
                } else if (!watch.hasLeftForeground) {
                    // The length isn't known yet (a slow stream): start it now and jump once it is, rather than hold
                    // every other control up behind the wait. Not once the app has left: off screen it plays from
                    // the top, like every song the deck starts there.
                    void seekToStartPointLate(epoch, hookStartPercent);
                }
            } finally {
                watch.dispose();
            }
        }
        await TrackPlayer.play();

        const userSong = sessionData ? await DbQueries.getUserSong(db, sessionData.userId, songId) : undefined;
        await refreshNotificationButtons((userSong?.likeStatus as LikeStatus) ?? LikeStatus.Neutral, songWithArtist.song.exploratory);
    });
}

/** Whether the app is on screen. Audition mode starts songs from the top while it isn't (AuditionPort.inForeground). */
export function isAppInForeground(): boolean {
    return !isBackground(AppState.currentState);
}

/**
 * Jumps a song that started from the top, its length unknown then, to its start point once the length is known.
 * Gives up for good if the app leaves the foreground at any point: off screen songs play from the top, and a timer
 * stalled there would otherwise fire on the way back in, minutes into the song.
 */
async function seekToStartPointLate(epoch: number, hookStartPercent: number | null) {
    const watch = watchForeground(AppState);
    try {
        const deadline = Date.now() + START_POINT_LATE_SEEK_MS;
        while (Date.now() < deadline) {
            await watch.sleep(250);
            if (epoch !== auditionLoadEpoch || watch.hasLeftForeground) {
                return;
            }
            const { duration, position } = await TrackPlayer.getProgress();
            if (duration > 0) {
                // Only while the song is still near its top: past that, the user has scrubbed or chosen From the start.
                if (position < 5) {
                    await transportLock.run(async () => {
                        if (epoch === auditionLoadEpoch && !watch.hasLeftForeground) {
                            await TrackPlayer.seekTo(auditionStartSeconds(duration, hookStartPercent));
                        }
                    });
                }
                return;
            }
        }
    } finally {
        watch.dispose();
    }
}

/** Ends the deck's current listen for why the deck is leaving the song (AuditionPort.endListen). */
export function endAuditionListen(reason: ListenEndReason): Promise<void> {
    return transportLock.run(async () => {
        if (auditionController != undefined) {
            await listenRecorder.end(reason);
        }
    });
}

/** Resumes the deck's paused song where it is. Never moves on to another: the deck decides that. */
export function auditionResume(): Promise<void> {
    return transportLock.run(async () => {
        if (auditionController == undefined) {
            return;
        }
        beginUserInitiatedPlayback();
        if ((await getPlaybackState()).state == State.Error) {
            await retryCurrentTrack();
            return;
        }
        await TrackPlayer.play();
    });
}

export function auditionPause(): Promise<void> {
    return transportLock.run(pauseLocked);
}

/** Records an auditioned song as played, once the heard rule says it was heard. */
export async function markAuditionHeard(songId: string): Promise<void> {
    const sessionData = await DbQueries.getActiveLocalSessionData(db);
    if (!sessionData) {
        throw new Error("No local session data found in markAuditionHeard");
    }
    await DbQueries.recordPlayed(db, sessionData.userId, songId, new Date());
    useSongStateRevision.getState().bump();
}

/** Lines the deck's next songs up in the prefetch cache, when "Load upcoming songs ahead" is on. */
export async function prefetchAudition(songIds: string[]): Promise<void> {
    if (!isLookaheadEnabled() || db == undefined) {
        prefetcher.want([]);
        return;
    }
    const songs: Song[] = [];
    for (const songId of songIds) {
        const song = await DbQueries.getSong(db, songId);
        if (song != undefined) {
            songs.push(song);
        }
    }
    prefetcher.want(songs);
}

/**
 * Starts `songId` as the current song: its listen, history row, lastPlayed stamp and notification.
 *
 * `endReason` is why the listen of the song playing until now ends; ignored when none is open. `recentlyPlayedSong`
 * is the history row to resume (its saved position) or step back to; without one the song starts fresh from 0, even
 * when it is the song already playing. That used to fall back to the current row, so a skip that re-picked the same
 * song (the only song in a jam, ShuffullApp#232) resumed it at its saved end: it ended at once, skipped to itself
 * again and looped about twice a second, logging a listen each time.
 *
 * `preloaded` is a staged song the player has already moved on to by itself (adoptMovedOnLocked): it is playing, so
 * it is neither loaded nor started again, only recorded.
 */
async function startNewSong(
    songId: string,
    recentlyPlayedSong?: RecentlyPlayedSong,
    endReason: ListenEndReason = "skipped",
    preloaded?: StagedTrack,
) {
    const localSessionData = await DbQueries.getActiveLocalSessionData(db);
    const songWithArtist = await DbQueries.fetchSongDetails(db, songId);
    const song = songWithArtist.song;
    let recentlyPlayedSongFound = false;

    if (!localSessionData) {
        throw Error("No local session data found in startNewSong");
    }

    // Before the old track is unloaded, so its listen ends while the player still knows its duration. The new one
    // opens not playing: its seconds start when the player reports this track playing. A preloaded song is already
    // playing, and no new report of that is coming, so its listen opens playing.
    await listenRecorder.end(endReason);
    await beginListen(song, localSessionData.userId, preloaded != undefined && await isPlaying());

    await DbQueries.resetRecentlyPlayedSongTimestamps(db);

    if (recentlyPlayedSong != undefined) {
        if ((await DbQueries.getRecentlyPlayedSong(db, recentlyPlayedSong.recentlyPlayedSongId)) != undefined) {
            recentlyPlayedSongFound = true;
        }
    }

    if (preloaded != undefined) {
        adoptLoadedTrack(preloaded);
    } else {
        await loadTrack(songWithArtist);
        await TrackPlayer.play();
    }

    const timeSongStarted = new Date(Date.now());

    // Update state
    useActiveSong.getState().setSongId(songId);
    useAuditionFinished.getState().setPlaylistId(undefined);

    // Found implies recentlyPlayedSong is set; the second check only tells the compiler so.
    if (recentlyPlayedSongFound && recentlyPlayedSong) {
        const timestampSeconds = recentlyPlayedSong.timestampSeconds ?? 0;
        await TrackPlayer.seekTo(timestampSeconds);
        // markCurrent, not the progress writer: every marker was just cleared above, and only a genuine
        // start/resume may set one. The progress writer deliberately cannot, so a late tick from the song that
        // just finished can't resurrect it as "current" and get itself played twice.
        await DbQueries.markRecentlyPlayedSongCurrent(db, recentlyPlayedSong.recentlyPlayedSongId, timestampSeconds);
    } else {
        await DbQueries.addRecentlyPlayedSong(db, {
            songId: songId,
            recentlyPlayedSongId: generateId(),
            timestampSeconds: 0,
            lastPlayed: timeSongStarted
        });
    }

    // Read BEFORE this start stamps lastPlayed below (a new UserSong row is stamped too): if this is the song that
    // completes the mix, the mix has to count as unfinished as it starts, so that it can finish when it ends.
    // A RESUME keeps what was recorded when the song first started: it was stamped then, so re-reading now would
    // find the mix finished and never stop - the case after Android kills a paused player mid-way through the
    // last song.
    if (!recentlyPlayedSongFound) {
        await setAuditionInProgress(
            await DbQueries.getIncompleteAuditionPlaylistId(db, localSessionData.userId, await getSongFilters()));
    }

    const userSong = await DbQueries.recordPlayed(db, localSessionData.userId, songId, timeSongStarted);
    useSongStateRevision.getState().bump();

    // Reflect the new active song's saved like state on the notification buttons — and offer Keep only when
    // this one is actually an audition song.
    await refreshNotificationButtons((userSong.likeStatus as LikeStatus) ?? LikeStatus.Neutral, song.exploratory);

    // Last: the history and lastPlayed writes above are what the next picks are made from.
    scheduleLookaheadRefresh();
}

interface ResolvedTrack {
    track: {
        id: string;
        url: string;
        title: string;
        artist: string;
        artwork: string;
    };
    /** Off the phone (Downloads or the prefetch cache) rather than a stream. */
    isLocal: boolean;
    /** The URL it streams from, when it isn't local. */
    streamUrl: string | undefined;
    from: "downloads" | "the prefetch cache" | "a stream";
}

/** Where the player gets the song from: downloads, else the prefetch cache, else a stream. Writes nothing. */
async function resolveTrack(songWithArtist: SongDetails): Promise<ResolvedTrack> {
    const song = songWithArtist.song;
    let songUri: string;

    const localSongUri = Downloader.generateLocalSongUri(song);
    const downloaded = await Downloader.fileExists(localSongUri);
    const prefetched = downloaded ? undefined : await prefetcher.filesFor(song);
    const isLocal = downloaded || prefetched != undefined;

    if (downloaded) {
        songUri = localSongUri;
    } else if (prefetched != undefined) {
        songUri = prefetched.audioUri;
    } else {
        songUri = await generateUrl(song, false);
    }

    // Album art for the lock-screen / media-notification. Without an `artwork` on the track, Media3 has
    // nothing to render, which is why the notification showed no icon. Prefer the already-downloaded local
    // file (same resolution the Song Info screen uses), fall back to the server URL when it isn't on disk.
    let artworkUri: string;
    const localArtUri = Downloader.generateLocalAlbumArtUri(song);
    if (await Downloader.fileExists(localArtUri)) {
        artworkUri = localArtUri;
    } else if (prefetched?.artUri != undefined) {
        artworkUri = prefetched.artUri;
    } else {
        artworkUri = await Downloader.generateServerAlbumArtUrl(song);
    }

    return {
        track: {
            id: song.songId,
            url: songUri,
            title: song.name,
            artist: songWithArtist.artists.length > 0 ? songWithArtist.artists.map(x => x.name).join(", ") : "Unknown Artist",
            artwork: artworkUri,
        },
        isLocal,
        streamUrl: isLocal ? undefined : songUri,
        from: downloaded ? "downloads" : prefetched ? "the prefetch cache" : "a stream",
    };
}

/**
 * Hands the song to the player, from downloads, the prefetch cache or a stream, without starting it. Writes nothing:
 * stamping it as played is the caller's business (startNewSong does at once; audition mode only once it is heard).
 */
async function loadTrack(songWithArtist: SongDetails) {
    const songId = songWithArtist.song.songId;

    // Before the cache is asked for the file: from here on the prefetcher keeps it, and drops the song before it.
    prefetcher.markPlaying(songId);

    const resolved = await resolveTrack(songWithArtist);
    // Remembered, not just branched on: only a STREAMED track can fail for a network reason, so this is what
    // stops a corrupt local file from being waited out as though the connection were at fault.
    activeSourceIsLocal = resolved.isLocal;
    activeStreamUrl = resolved.streamUrl;
    log.info("player", `starting ${songId} from ${resolved.from}`);

    // A different track supersedes any recovery in flight for the previous one - including a retry timer that
    // has not fired yet, which would otherwise restart the song the player has just moved off.
    clearStall();

    await clearSong();
    await TrackPlayer.add([resolved.track]);
}

/** loadTrack's bookkeeping for a staged song the player is already playing (ShuffullApp#242). */
function adoptLoadedTrack(preloaded: StagedTrack) {
    prefetcher.markPlaying(preloaded.songId);
    activeSourceIsLocal = preloaded.isLocal;
    activeStreamUrl = preloaded.streamUrl;
    log.info("player", `moved on to staged ${preloaded.songId} (${preloaded.isLocal ? "local" : "stream"}, ${preloaded.from})`);
    clearStall();
}

/**
 * Lines the song skip() would play next up in the native player, behind the current one (ShuffullApp#242), or takes
 * down what is staged when nothing should be. Which song, if any, is tools/stageNext's planStage.
 *
 * The slow reads (the scope query behind isShuffleEligible, file checks, artwork) run off the transport lock, like the
 * rest of the lookahead refresh, so a skip is never held up behind them. Only the swap takes the lock, and only if the
 * plan still holds there: a skip or a queue edit made meanwhile sets off a refresh of its own.
 */
async function stageNext() {
    if (Platform.OS !== "android" || db == undefined || !trackPlayerInitialized) {
        return;
    }
    const activeDb = db;

    const slow: SlowStageInputs = {
        auditionInProgress: (await getAuditionInProgress()) != undefined,
        hasForwardHistory: (await DbQueries.checkForNextRecentlyPlayedSong(activeDb)) != undefined,
    };
    const before = await currentStagePlan(slow);
    if (before == undefined) {
        return;
    }

    // skip() checks a pick still may play (takePick); a pick that may not isn't staged. One that stops being allowed
    // after it is staged is caught when the player moves on to it (adoptMovedOnLocked).
    let resolved: ResolvedTrack | undefined;
    if (before.plan != undefined && (before.plan.from === "queue" || await isShuffleEligible(before.plan.songId))) {
        resolved = await resolveTrack(await DbQueries.fetchSongDetails(activeDb, before.plan.songId));
    }

    await transportLock.run(async () => {
        const now = await currentStagePlan(slow);
        if (now == undefined) {
            return;
        }
        if (now.activeSongId !== before.activeSongId || !samePlan(now.plan, before.plan)) {
            scheduleLookaheadRefresh();
            return;
        }

        if (now.plan == undefined || resolved == undefined) {
            if (staged != undefined) {
                log.info("player", `unstaged ${staged.songId}`);
                staged = undefined;
                await TrackPlayer.removeUpcomingTracks();
            }
            return;
        }

        if (isStagedAlready(staged, now.plan, resolved.isLocal)) {
            return;
        }

        await TrackPlayer.removeUpcomingTracks();
        await TrackPlayer.add([resolved.track]);
        staged = { ...now.plan, isLocal: resolved.isLocal, streamUrl: resolved.streamUrl };
        log.info("player", `staged ${now.plan.songId} (${now.plan.from}) from ${resolved.from}`);
    });
}

/** The inputs to planStage that need storage or DB reads. Read once per staging, off the transport lock. */
interface SlowStageInputs {
    auditionInProgress: boolean;
    hasForwardHistory: boolean;
}

/** What planStage says now, and for which current song. Undefined when the player isn't set up. */
async function currentStagePlan(slow: SlowStageInputs) {
    let loadedTrackId: string | undefined;
    try {
        loadedTrackId = (await TrackPlayer.getActiveTrack())?.id;
    } catch {
        return undefined;
    }

    const activeSongId = useActiveSong.getState().songId;
    const plan = planStage({
        platform: Platform.OS,
        lookaheadEnabled: isLookaheadEnabled(),
        auditionOpen: auditionController != undefined,
        auditionInProgress: slow.auditionInProgress,
        activeSongId,
        loadedTrackId,
        queue,
        hasForwardHistory: slow.hasForwardHistory,
        reservedPicks: lookahead.reservedPicks,
    });
    return { activeSongId, plan };
}

/**
 * The player has moved on to the staged song by itself (ShuffullApp#242). Any other track change is ignored
 * (shouldAdopt).
 */
async function adoptStagedLocked(event: PlaybackActiveTrackChangedEvent) {
    const preloaded = staged;
    const adopt = shouldAdopt(
        { trackId: event.track?.id, lastTrackId: event.lastTrack?.id },
        { activeSongId: useActiveSong.getState().songId, staged: preloaded, auditionOpen: auditionController != undefined },
    );
    if (!adopt || preloaded == undefined) {
        return;
    }

    // Events can arrive late (JS was asleep): only what is current now counts.
    if ((await TrackPlayer.getActiveTrack())?.id !== preloaded.songId) {
        return;
    }

    staged = undefined;
    await adoptMovedOnLocked(preloaded);
}

/**
 * A fresh JS context whose player moved on to a staged song while no JS was listening (ShuffullApp#242): the player
 * service outlives a JS context (ShuffullApp#143), so the song playing is not the one the database records. It is
 * adopted as if this context had heard the move. Runs after recoverListensForRestart, which has already closed the
 * finished song's listen. The rule is tools/stageNext's movedOnWhileAway.
 */
async function adoptAfterRestartLocked() {
    if (Platform.OS !== "android" || db == undefined) {
        return;
    }

    try {
        const activeIndex = await TrackPlayer.getActiveTrackIndex();
        const tracks = await TrackPlayer.getQueue();
        const loaded = activeIndex == undefined ? undefined : tracks[activeIndex];
        const movedOn = movedOnWhileAway({
            recordedSongId: useActiveSong.getState().songId,
            loadedTrackId: loaded?.id,
            previousTrackId: activeIndex == undefined ? undefined : tracks[activeIndex - 1]?.id,
            auditionOpen: auditionController != undefined,
            auditionInProgress: (await getAuditionInProgress()) != undefined,
        });
        if (!movedOn || loaded?.id == undefined) {
            return;
        }

        const isLocal = typeof loaded.url === "string" && loaded.url.startsWith("file:");
        log.info("player", `the player moved on to ${loaded.id} while no JS ran; adopting it`);
        // The queue lives in memory, so a fresh context can't tell a play-next song from a pick. A play-next song may
        // be from outside the scope, so the pick's eligibility check would wrongly move past it: it isn't checked.
        await adoptMovedOnLocked({
            songId: loaded.id,
            from: queue.includes(loaded.id) ? "queue" : "pick",
            isLocal,
            streamUrl: isLocal || typeof loaded.url !== "string" ? undefined : loaded.url,
        }, false);
    } catch (e) {
        log.warn("player", "could not adopt the song the player moved on to", e);
    }
}

/**
 * Records a song the player has already moved on to as the new current song, as skip() would have: the finished
 * song's listen ends as finished, the song is taken off the queue or the lookahead, and startNewSong does the rest
 * without loading it again. A pick that may no longer play (hidden as a duplicate, or gone from the scope since it was
 * staged) is moved past at once, as skip() would have, which takes a fresh pick. `checkPick` false skips that check,
 * for a song whose source isn't known (adoptAfterRestartLocked).
 */
async function adoptMovedOnLocked(preloaded: StagedTrack, checkPick = true) {
    if (checkPick && preloaded.from === "pick" && !(await isShuffleEligible(preloaded.songId))) {
        log.info("player", `staged ${preloaded.songId} may no longer play; moving past it`);
        await skipLocked("finished");
        return;
    }

    if (preloaded.from === "queue" && queue.includes(preloaded.songId)) {
        await takeFromQueue(preloaded.songId);
    } else {
        lookahead.forget(preloaded.songId);
    }

    await startNewSong(preloaded.songId, undefined, "finished", preloaded);

    // The finished song is still in the player's queue, ahead of this one. Take it out, so the player again holds
    // only the current song and what is staged behind it.
    const activeIndex = await TrackPlayer.getActiveTrackIndex();
    if (activeIndex != undefined && activeIndex > 0) {
        await TrackPlayer.remove(generateRange(activeIndex));
    }
}

/**
 * Opens the listen for `song`, starting now. `context` overrides the one the play scope gives: audition mode's
 * playAuditionSong passes "audition".
 */
async function beginListen(song: Song, userId: string, playing: boolean, context?: ListenContext) {
    try {
        const filters = await getSongFilters();
        const playlistIds = filters.whitelists?.playlistIds ?? [];
        const scopePlaylist = playlistIds.length === 1 ? await DbQueries.getPlaylist(db, playlistIds[0]) : undefined;
        const scope = listenContext({
            songExploratory: song.exploratory,
            unheardOnly: filters.unheardOnly === true,
            genreJam: filters.genreJam === true,
            playlistIds,
            scopePlaylistExploratory: scopePlaylist?.isExploratory === true,
            override: context,
        });
        await listenRecorder.begin({
            songId: song.songId,
            userId,
            ...scope,
            platform: listenPlatform(Platform.OS, desktopShell() != undefined),
            deviceId: await deviceIdOrNull(),
            playing,
        });
    } catch (e) {
        log.warn("listens", "could not open a listen", e);
    }
}

/**
 * Opens a listen when the current song starts playing with none open, e.g. resumed after the end of an audition
 * stopped it. (A song still playing when a fresh JS context starts is recoverListensForRestart's.) Under the
 * transport lock, so it sees the track change a skip made. Never in audition mode: the deck opens every listen itself
 * (playAuditionSong), and between its closing a song's listen and loading the next, that song is still playing. The
 * rule is openListenIfPlaying.
 */
async function openListenForResume() {
    const activeDb = db;
    if (activeDb == undefined || !listensRecovered) {
        return;
    }

    try {
        await openListenIfPlaying(resumeListenInput(activeDb));
    } catch (e) {
        log.warn("listens", "could not open a listen for the resumed song", e);
    }
}

/** What openListenIfPlaying and recoverListensAfterRestart ask of the player and the app, read now. */
function resumeListenInput(activeDb: GenericDb): ResumeListenInput {
    return {
        activeSongId: useActiveSong.getState().songId,
        openSongId: listenRecorder.openSongId,
        auditionOpen: auditionController != undefined,
        isPlaying: async () => (await getPlaybackState()).state === State.Playing,
        loadedTrackId: async () => (await TrackPlayer.getActiveTrack())?.id,
        begin: async songId => {
            const session = await DbQueries.getActiveLocalSessionData(activeDb);
            const song = await DbQueries.getSong(activeDb, songId);
            if (session && song) {
                await beginListen(song, session.userId, true);
            }
        },
    };
}

/**
 * setup()'s listens, once the player is ready: closes the ones the last JS context left open, and records the song
 * still playing, carrying on its old listen when that is the same play. The rule is recoverListensAfterRestart. Under
 * the transport lock, like openListenForResume, so a skip made meanwhile has already opened its own listen. Until it
 * has run, openListenForResume leaves the song playing to it.
 */
async function recoverListensForRestart() {
    const activeDb = db;
    if (activeDb == undefined) {
        return;
    }

    try {
        await recoverListensAfterRestart({
            ...resumeListenInput(activeDb),
            positionSeconds: async () => (await TrackPlayer.getProgress()).position,
            recover: playing => listenRecorder.recover(playing),
        });
    } catch (e) {
        log.warn("listens", "could not recover the last run's listens", e);
    } finally {
        listensRecovered = true;
    }
}

/** skip()'s shuffle pick at the moment of the skip: the same rule the lookahead picks ahead with, nothing played yet. */
async function getRandomSongId(): Promise<string | undefined> {
    return pickShuffleSong([]);
}

function isLookaheadEnabled(): boolean {
    return prefetcher.supported && usePrefetchSetting.getState().enabled;
}

/** Turns "Load upcoming songs ahead" on or off. Off throws away what is lined up and everything fetched for it. */
export async function setPrefetchUpcoming(enabled: boolean): Promise<void> {
    await savePrefetchSetting(enabled);
    scheduleLookaheadRefresh();
}

/**
 * Recomputes the lookahead and hands it to the prefetcher, off the transport lock: picking reads the song pool,
 * which is too slow to hold a skip up for. Calls while one runs fold into one more run after it, and a run that
 * a skip or a dislike overtook goes round again, so the last word always comes from the latest state.
 */
function scheduleLookaheadRefresh() {
    if (lookaheadRefreshRunning) {
        lookaheadRefreshAgain = true;
        return;
    }

    lookaheadRefreshRunning = true;
    void (async () => {
        try {
            do {
                lookaheadRefreshAgain = false;
                await refreshLookaheadOnce();
            } while (lookaheadRefreshAgain);
        } catch (e) {
            log.warn("lookahead", "refresh failed", e);
        } finally {
            lookaheadRefreshRunning = false;
        }
    })();
}

async function refreshLookaheadOnce() {
    // The deck lines its own songs up (prefetchAudition); the shuffle's picks would only push them out.
    if (auditionController != undefined) {
        return;
    }

    if (!isLookaheadEnabled() || db == undefined) {
        lookahead.reset();
        // Takes down anything staged (without the lookahead, skip() picks at the moment), before its cached file can
        // be dropped below.
        await stageNext();
        prefetcher.want([]);
        return;
    }

    const upcoming = await lookahead.refresh();

    if (upcoming == undefined) {
        lookaheadRefreshAgain = true;
        return;
    }

    const songs: Song[] = [];
    for (const songId of upcoming) {
        const song = await DbQueries.getSong(db, songId);
        if (song != undefined) {
            songs.push(song);
        }
    }

    // A deck opened while the reads above ran has already lined up its own songs.
    if (auditionController != undefined) {
        return;
    }

    log.info("lookahead", `next: ${upcoming.length ? upcoming.join(", ") : "nothing"}`);
    // Staged before the prefetcher hears the new list, which drops the files of songs no longer on it: a staged
    // song that just fell off the list is replaced first.
    await stageNext();
    prefetcher.want(songs);
}

/** What the shuffle rules (tools/offlineShuffle) read: the current scope, the server's state, the DB and the cache. */
async function shuffleSource(): Promise<ShuffleSource> {
    const userId = await shuffleUserId();
    return {
        filters: await getSongFilters(),
        serverUnreachable: isServerUnreachable(),
        query: (filters) => DbQueries.getFilteredSong(db, userId, filters),
        // A song hidden as a duplicate after it was lined up must not play.
        songExists: async (songId) => (await DbQueries.getSong(db, songId)) != undefined
            && !await DbQueries.isSongHiddenAsDuplicate(db, userId, songId),
        isPrefetched: async (songId) => {
            const song = await DbQueries.getSong(db, songId);
            return song != undefined && await prefetcher.filesFor(song) != undefined;
        },
    };
}

/**
 * Whose duplicate hides the shuffle leaves out. No session means no one's: an empty id matches no report. The
 * session is read on each pick, not cached, so a switch of account takes effect on the next song.
 */
async function shuffleUserId(): Promise<string> {
    return (await DbQueries.getActiveLocalSessionData(db))?.userId ?? "";
}

/**
 * The shuffle's next song once `played` have played. skip() calls it with nothing played; the lookahead calls it
 * ahead of the skip with the songs lined up before this one, so both modes pick by one rule.
 */
async function pickShuffleSong(played: readonly string[]): Promise<string | undefined> {
    const pool = await shufflePool(await shuffleSource());

    if (pool != undefined) {
        // The song that just finished is at the END of the pool, so the selection window off the front cannot
        // reach it; asIfJustPlayed moves the lined-up songs back the same way. See shuffle.ts, where both are tested.
        return selectNextSong(asIfJustPlayed(pool, played));
    }

    // The whole library has no window to keep the lined-up songs out of, so just don't line one up twice.
    let songId: string | undefined;
    const userId = await shuffleUserId();
    for (let attempt = 0; attempt < LIBRARY_PICK_ATTEMPTS; attempt++) {
        songId = await DbQueries.getRandomSongId(db, userId);
        if (songId == undefined || !played.includes(songId)) {
            break;
        }
    }

    return songId;
}

/** Whether a song picked ahead may still be the shuffle's next song (tools/offlineShuffle). */
async function isShuffleEligible(songId: string): Promise<boolean> {
    return await isEligibleForShuffle(songId, await shuffleSource());
}
