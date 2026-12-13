import { LikeStatus } from "@/app/enums";
import type { ListenEndReason } from "@/app/services/db/models";
import { ArtistSkip } from "./audition";
import { log } from "./log";

// Audition mode (ShuffullApp#125): a flip-through deck over an audition mix's unheard songs. This module is the
// whole of its logic - the heard rule, the two laps, the verdicts and what moves the deck - with the player and
// the database behind a port, so it runs in a unit test. mediaManager supplies the real port.
//
// THE TRAP this is built around (hub CLAUDE.md, "The audition ladder"): the normal player stamps `lastPlayed` the
// moment a song STARTS, and deriveAuditionRowState reads any stamp as "heard". A heard, unkept song is purged with
// its mix. A deck you flick through in seconds would mark every song heard that way, so here nothing is stamped
// until the heard rule says so: `markHeard` is the only call that writes `lastPlayed`, and `load` writes nothing.

/** Seconds of actual playback, summed across visits, after which a song counts as heard. */
export const HEARD_SECONDS = 20;
/** Where lap 1 starts a song with no synced start point. Lap 2 always starts at 0:00. */
export const DEFAULT_START_FRACTION = 0.35;
/** How many songs ahead of the current one are handed to the prefetcher. */
export const PREFETCH_AHEAD = 2;

/** 20 s, or half the song when it is shorter than 40 s. Unknown duration counts as a long song. */
export function heardThresholdSeconds(durationSeconds: number | undefined): number {
    return durationSeconds != undefined && durationSeconds > 0
        ? Math.min(HEARD_SECONDS, durationSeconds / 2)
        : HEARD_SECONDS;
}

/**
 * Where lap 1 starts a song, in seconds (ShuffullApp#126): at its synced start point, a percent of its length, or at
 * 35% when it has none. Moved earlier so at least HEARD_SECONDS of the song remain to be heard, and 0 for a song too
 * short to leave that much from anywhere. A start point outside 0-100 is treated as missing.
 */
export function auditionStartSeconds(durationSeconds: number, hookStartPercent: number | null | undefined): number {
    if (!(durationSeconds > 0)) {
        return 0;
    }
    const fraction = hookStartPercent != undefined && Number.isFinite(hookStartPercent)
        && hookStartPercent >= 0 && hookStartPercent <= 100
        ? hookStartPercent / 100
        : DEFAULT_START_FRACTION;
    const latest = durationSeconds - HEARD_SECONDS;
    return latest > 0 ? Math.min(durationSeconds * fraction, latest) : 0;
}

/**
 * Where the deck starts a song: lap 1 at its start point (auditionStartSeconds), lap 2 from the top. Outside the app
 * (home, lock screen) every song starts from the top (ShuffullApp#179): nobody is flicking through a deck there, they
 * are listening to music, and a song that starts a third of the way in is just a song with its opening missing.
 */
export type AuditionStart = "startPoint" | "top";

export interface AuditionPort {
    /** Loads the song and starts it at `start`. Must NOT stamp it as played. */
    load(songId: string, start: AuditionStart): Promise<void>;
    /** Ends the current song's listen (ShuffullApp#57) for why the deck left it: before every move, and at the end. */
    endListen(reason: ListenEndReason): Promise<void>;
    resume(): Promise<void>;
    pause(): Promise<void>;
    seekTo(seconds: number): Promise<void>;
    /** Records a rating through the normal path (so a Like re-tags), WITHOUT moving the player on. */
    rate(songId: string, likeStatus: LikeStatus): Promise<void>;
    /** Records a Keep through the normal /songs/keep path. */
    keep(songId: string): Promise<void>;
    /** Stamps the song as played. The only write that makes a song "heard" by time. */
    markHeard(songId: string): Promise<void>;
    prefetch(songIds: string[]): void;
    /** Whether the app is on screen. Off screen (home, lock screen) the deck plays on, and starts songs from the top. */
    inForeground(): boolean;
    /**
     * Keeps the mix's quick-skipped songs on the device (ShuffullApp#177), so the next deck deals them last instead
     * of first. Called with the whole list each time it changes; an empty list means nothing is left to replay. Never
     * a DB write: a quick skip must not make a song look heard.
     */
    rememberQuickSkips(songIds: string[]): void;
    /**
     * The artists this mix has given up on, with their unheard songs (findArtistSkips, ShuffullApp#238), leaving out
     * the ones the user took a skip back for.
     */
    findArtistSkips(): Promise<ArtistSkip[]>;
    /** Keeps the artists whose skip the user took back, with the whole list each time, so the mix won't offer it again. */
    declineArtistSkips(artistIds: string[]): void;
}

/**
 * Reads a stored quick-skip list back. Anything that isn't a list of strings counts as no list: losing it only puts
 * the skipped songs back in their old place, it never deletes anything.
 */
export function parseQuickSkips(raw: string | null | undefined): string[] {
    if (!raw) {
        return [];
    }
    try {
        const value: unknown = JSON.parse(raw);
        return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
    } catch {
        return [];
    }
}

type Entry = { songId: string; lap: 1 | 2 };

type SongProgress = {
    secondsHeard: number;
    // Wall-clock ms when this song last went into the Playing state, while it is playing. Real time spent playing
    // is what counts: a pause adds nothing, and a seek forward adds nothing either.
    playingSince: number | undefined;
    durationSeconds: number | undefined;
    heard: boolean;
    // markHeard has been called (or is in flight). Separate from `heard` so a stamp is never written twice.
    stamped: boolean;
    quickSkippedInLap1: boolean;
    likeStatus: LikeStatus;
    kept: boolean;
    // Out of the deck because its artist was given up on (ShuffullApp#238). Stamped heard only once the skip is
    // settled; until then Undo puts it back where it would have played.
    artistSkipped: boolean;
};

export type AuditionSummary = {
    kept: number;
    liked: number;
    loved: number;
    disliked: number;
    passed: number;
    /** Skipped with the rest of an artist the user disliked three songs by. */
    artistSkipped: number;
    unheard: number;
};

/**
 * `artistSkip`: the deck just dropped `count` songs by `artists`. They are stamped heard once the notice is settled
 * (dismissed, timed out, replaced, or the deck closed), and Undo before then puts them back.
 */
export type AuditionNotice = { kind: "lap2"; count: number } | { kind: "artistSkip"; artists: string[]; count: number };

type PendingArtistSkip = { artists: { artistId: string; name: string }[]; songIds: string[] };

export interface AuditionSnapshot {
    songId: string | undefined;
    position: number; // 1-based, over both laps
    total: number;
    lap: 1 | 2;
    finished: boolean;
    notice: AuditionNotice | undefined;
    likeStatus: LikeStatus;
    kept: boolean;
    heard: boolean;
    summary: AuditionSummary;
}

export class AuditionSession {
    // The deck's songs in the order they were dealt; lap 2 follows it too.
    private readonly order: string[];
    private readonly entries: Entry[];
    private readonly lap1Length: number;
    private readonly songs = new Map<string, SongProgress>();
    private index = 0;
    private lap2Built = false;
    private finished = false;
    private notice: AuditionNotice | undefined;
    private readonly listeners = new Set<() => void>();
    // One operation at a time: each reads the deck, awaits the player, then moves it. Two flicks in a row must
    // see each other's result, not both start from the same index.
    private chain: Promise<void> = Promise.resolve();
    // The database writes, in order. A stamp is not awaited by the deck, but it must land before the rating that
    // follows it: for a song with no UserSong row yet, both would otherwise try to create it.
    private writes: Promise<void> = Promise.resolve();
    // The quick-skip list last handed to the port, joined, so an unchanged list isn't written again.
    private remembered: string | undefined;
    // An artist skip on screen with its Undo, not yet stamped.
    private pendingSkip: PendingArtistSkip | undefined;
    // Artists whose skip was taken back, so this deck doesn't offer it again (the port keeps them for the next).
    private readonly declined = new Set<string>();

    /**
     * `songIds` are the mix's unheard songs, so none of them has a rating or a Keep yet. `quickSkipped` are the ones
     * an earlier deck quick-skipped on its first pass (ShuffullApp#177): they skip lap 1 and wait at the back, in
     * lap 2, as if this were the same sitting. Ids not in `songIds` are ignored.
     */
    constructor(
        songIds: string[],
        private readonly port: AuditionPort,
        private readonly now: () => number = Date.now,
        quickSkipped: readonly string[] = [],
    ) {
        const skipped = new Set(quickSkipped);
        this.order = [...songIds];
        this.entries = songIds.filter(songId => !skipped.has(songId)).map(songId => ({ songId, lap: 1 as const }));
        this.lap1Length = this.entries.length;
        for (const songId of songIds) {
            this.songs.set(songId, {
                secondsHeard: 0,
                playingSince: undefined,
                durationSeconds: undefined,
                heard: false,
                stamped: false,
                quickSkippedInLap1: skipped.has(songId),
                likeStatus: LikeStatus.Neutral,
                kept: false,
                artistSkipped: false,
            });
        }
        // Only remembered songs left: the first pass is already done, so go straight to lap 2.
        if (this.entries.length === 0) {
            this.buildLap2();
        }
        this.finished = this.entries.length === 0;
    }

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    snapshot(): AuditionSnapshot {
        const entry = this.current();
        const progress = entry ? this.songs.get(entry.songId) : undefined;
        // Songs skipped with their artist are out of the count, so "Song 5 of 30" doesn't jump past them.
        const playable = (e: Entry) => !this.songs.get(e.songId)!.artistSkipped;
        const total = this.entries.filter(playable).length;
        return {
            songId: entry?.songId,
            position: Math.min(this.entries.slice(0, this.index + 1).filter(playable).length, total),
            total,
            lap: entry?.lap ?? (this.lap2Built && this.entries.length > this.lap1Length ? 2 : 1),
            finished: this.finished,
            notice: this.notice,
            likeStatus: progress?.likeStatus ?? LikeStatus.Neutral,
            kept: progress?.kept ?? false,
            heard: progress?.heard ?? false,
            summary: this.summary(),
        };
    }

    /** Seconds heard so far for `songId`, including the stretch playing right now. */
    secondsHeard(songId: string): number {
        const progress = this.songs.get(songId);
        if (progress == undefined) {
            return 0;
        }
        const running = progress.playingSince != undefined ? (this.now() - progress.playingSince) / 1000 : 0;
        return progress.secondsHeard + Math.max(0, running);
    }

    start(): Promise<void> {
        return this.run(async () => {
            // A mix that already gave up on an artist (rated elsewhere, or in an earlier deck) skips them from the off.
            if (!this.finished) {
                await this.checkArtistSkips();
                if (!this.settleIndex()) {
                    await this.finish();
                    return;
                }
            }
            // Drops remembered ids that are no longer in the deck (heard elsewhere, or gone from the mix).
            this.rememberQuickSkips();
            if (!this.finished) {
                await this.loadCurrent();
            }
        });
    }

    /** The player went into or out of the Playing state. Only time spent Playing counts toward heard. */
    onPlaybackState(playing: boolean): void {
        const entry = this.current();
        if (entry == undefined || this.finished) {
            return;
        }
        const progress = this.songs.get(entry.songId)!;
        if (playing && progress.playingSince == undefined) {
            progress.playingSince = this.now();
        } else if (!playing) {
            this.stopClock(progress);
        }
    }

    /**
     * Called about once a second while the deck is open: stamps the current song the moment it crosses the bar.
     * `playing` re-syncs the clock with the player, for a track change that went from Playing to Playing without
     * a state event in between. `playerSongId` is the song the player has loaded; a tick for any other is ignored.
     */
    tick(durationSeconds?: number, playing?: boolean, playerSongId?: string): void {
        const entry = this.current();
        if (entry == undefined || this.finished) {
            return;
        }
        // Mid-change the player still reports the outgoing song, whose length is not this one's.
        if (playerSongId != undefined && playerSongId !== entry.songId) {
            return;
        }
        if (playing != undefined) {
            this.onPlaybackState(playing);
        }
        const progress = this.songs.get(entry.songId)!;
        if (durationSeconds != undefined && durationSeconds > 0) {
            progress.durationSeconds = durationSeconds;
        }
        if (!progress.heard && this.secondsHeard(entry.songId) >= heardThresholdSeconds(progress.durationSeconds)) {
            this.markHeard(entry.songId);
        }
    }

    /** A flick down the deck (or the lock screen's Next). Under the heard bar with no verdict, it's a quick skip. */
    next(): Promise<void> {
        return this.run(() => this.advance("skip"));
    }

    /** Back up the deck, to replay and re-rate the song before. On the first song, replays it. */
    previous(): Promise<void> {
        return this.run(async () => {
            if (this.finished) {
                return;
            }
            this.leaveCurrent();
            await this.port.endListen("previous");
            // Back to the last song still in the deck, past any skipped with their artist; on the first, replay it.
            let back = this.index - 1;
            while (back >= 0 && this.isArtistSkipped(back)) {
                back--;
            }
            if (back >= 0) {
                this.index = back;
            }
            await this.loadCurrent();
        });
    }

    /** Swipe right. Counts as heard at once, and moves on. */
    like(): Promise<void> {
        return this.run(async () => {
            await this.rateCurrent(LikeStatus.Like);
            await this.recheckArtistSkip();
            await this.advance("verdict");
        });
    }

    /**
     * Swipe left. Counts as heard at once, and moves on - once: the player's own skip-on-dislike stays out of it. If
     * that was the artist's third dislike in the mix, the rest of theirs leave the deck before it moves on.
     */
    dislike(): Promise<void> {
        return this.run(async () => {
            await this.rateCurrent(LikeStatus.Dislike);
            await this.checkArtistSkips();
            await this.advance("verdict");
        });
    }

    /** The heart button. Stays on the song. Pressing it on a loved song takes the love back off. */
    love(): Promise<void> {
        return this.run(async () => {
            const entry = this.current();
            if (entry == undefined || this.finished) {
                return;
            }
            const loved = this.songs.get(entry.songId)!.likeStatus === LikeStatus.Love;
            await this.rateCurrent(loved ? LikeStatus.Neutral : LikeStatus.Love);
            await this.recheckArtistSkip();
        });
    }

    /** Any rating from outside the deck's own gestures (the notification's buttons). Moves on only as a swipe would. */
    rateFromRemote(likeStatus: LikeStatus): Promise<void> {
        if (likeStatus === LikeStatus.Like) {
            return this.like();
        }
        if (likeStatus === LikeStatus.Dislike) {
            return this.dislike();
        }
        return this.run(async () => {
            await this.rateCurrent(likeStatus);
            await this.recheckArtistSkip();
        });
    }

    /** The bookmark button: Keep through the normal path. One-way, and it stays on the song. */
    keep(): Promise<void> {
        return this.run(async () => {
            const entry = this.current();
            if (entry == undefined || this.finished) {
                return;
            }
            const progress = this.songs.get(entry.songId)!;
            if (progress.kept) {
                return;
            }
            progress.kept = true;
            this.markHeard(entry.songId);
            this.emit();
            await this.write(() => this.port.keep(entry.songId));
            await this.recheckArtistSkip();
        });
    }

    fromStart(): Promise<void> {
        return this.run(async () => {
            if (!this.finished) {
                await this.port.seekTo(0);
            }
        });
    }

    resume(): Promise<void> {
        return this.run(async () => {
            if (!this.finished) {
                await this.port.resume();
            }
        });
    }

    pause(): Promise<void> {
        return this.run(() => this.port.pause());
    }

    /** The song played to its end with no input: heard, and on to the next. Ignored if it is no longer current. */
    onEnded(songId: string | undefined): Promise<void> {
        return this.run(async () => {
            const entry = this.current();
            if (entry == undefined || this.finished || entry.songId !== songId) {
                return;
            }
            this.markHeard(entry.songId);
            await this.advance("ended");
        });
    }

    /** Closes the notice. For an artist skip that settles it: the songs are stamped heard and Undo is gone. */
    dismissNotice(): void {
        if (this.notice == undefined) {
            return;
        }
        this.notice = undefined;
        this.settleArtistSkip();
        this.emit();
    }

    /**
     * Takes the artist skip on screen back: its songs return to the deck, any already passed right after the song
     * playing now (or, on a finished deck, as the next to play), and the mix won't offer that artist's skip again.
     */
    undoArtistSkip(): Promise<void> {
        return this.run(async () => {
            const pending = this.pendingSkip;
            if (pending == undefined) {
                return;
            }
            this.pendingSkip = undefined;
            if (this.notice?.kind === "artistSkip") {
                this.notice = undefined;
            }
            for (const { artistId } of pending.artists) {
                this.declined.add(artistId);
            }
            this.port.declineArtistSkips([...this.declined]);
            for (const songId of pending.songIds) {
                this.songs.get(songId)!.artistSkipped = false;
            }
            const wasFinished = this.finished;
            this.restorePassedEntries(pending.songIds);
            this.rememberQuickSkips();
            if (wasFinished && this.index < this.entries.length) {
                this.finished = false;
                await this.loadCurrent();
            } else {
                this.prefetchAhead();
                this.emit();
            }
        });
    }

    /** The deck is closing: an artist skip still on screen stands, so its songs are stamped now. */
    close(): void {
        if (this.notice?.kind === "artistSkip") {
            this.notice = undefined;
        }
        this.settleArtistSkip();
    }

    private run(task: () => Promise<void>): Promise<void> {
        const result = this.chain.then(task);
        this.chain = result.catch(() => undefined);
        return result;
    }

    /** Resolves once every step and write queued so far has finished, failed ones included. */
    async settled(): Promise<void> {
        await this.chain;
        await this.writes;
    }

    private write(task: () => Promise<void>): Promise<void> {
        const result = this.writes.then(task);
        this.writes = result.catch(() => undefined);
        return result;
    }

    private current(): Entry | undefined {
        return this.finished ? undefined : this.entries[this.index];
    }

    private async rateCurrent(likeStatus: LikeStatus) {
        const entry = this.current();
        if (entry == undefined) {
            return;
        }
        const progress = this.songs.get(entry.songId)!;
        // Any verdict counts as heard at once, whatever the time. Clearing a rating (Neutral) is not a verdict: on an
        // unrated song it would stamp it heard, and so purgeable, with nothing heard or judged. Un-loving stays safe,
        // since the Love already stamped it.
        if (likeStatus !== LikeStatus.Neutral) {
            this.markHeard(entry.songId);
        }
        // Re-rating a song with the rating it already has writes nothing: a second Like would be a second outbox row.
        if (progress.likeStatus === likeStatus) {
            return;
        }
        progress.likeStatus = likeStatus;
        this.emit();
        await this.write(() => this.port.rate(entry.songId, likeStatus));
    }

    private markHeard(songId: string) {
        const progress = this.songs.get(songId);
        if (progress == undefined || progress.stamped) {
            return;
        }
        progress.heard = true;
        progress.stamped = true;
        this.rememberQuickSkips();
        this.emit();
        void this.write(() => this.port.markHeard(songId)).catch(error => {
            // Not heard after all, as far as the database knows: let a later tick or verdict try again. Failing
            // this way only ever leaves a song unheard, which replays it; it never makes one purgeable.
            progress.stamped = false;
            progress.heard = false;
            this.rememberQuickSkips();
            log.warn("audition", `could not mark ${songId} heard:`, error);
        });
    }

    private stopClock(progress: SongProgress) {
        if (progress.playingSince != undefined) {
            progress.secondsHeard += Math.max(0, (this.now() - progress.playingSince) / 1000);
            progress.playingSince = undefined;
        }
    }

    /** Settles the current song's clock (and stamps it if that took it over the bar) before the deck moves. */
    private leaveCurrent() {
        const entry = this.current();
        if (entry == undefined) {
            return;
        }
        const progress = this.songs.get(entry.songId)!;
        this.stopClock(progress);
        if (!progress.heard && progress.secondsHeard >= heardThresholdSeconds(progress.durationSeconds)) {
            this.markHeard(entry.songId);
        }
    }

    private isArtistSkipped(index: number): boolean {
        const entry = this.entries[index];
        return entry != undefined && this.songs.get(entry.songId)!.artistSkipped;
    }

    /**
     * Moves the index off songs skipped with their artist, into lap 2 when lap 1 runs out. False when nothing is left
     * to play.
     */
    private settleIndex(): boolean {
        while (this.isArtistSkipped(this.index)) {
            this.index++;
        }
        if (this.index >= this.entries.length && !this.lap2Built) {
            this.buildLap2();
            while (this.isArtistSkipped(this.index)) {
                this.index++;
            }
        }
        return this.index < this.entries.length;
    }

    /**
     * Asks the port which artists the mix has given up on, and takes their unheard songs out of the deck with a notice
     * offering Undo. A skip already on screen is settled first. A failed lookup skips nothing: the songs just play.
     */
    private async checkArtistSkips() {
        let skips: ArtistSkip[];
        try {
            skips = await this.port.findArtistSkips();
        } catch (error) {
            log.warn("audition", "could not look for artists to skip:", error);
            return;
        }
        const artists: { artistId: string; name: string }[] = [];
        const songIds = new Set<string>();
        for (const skip of skips) {
            if (this.declined.has(skip.artistId)) {
                continue;
            }
            // Only songs this deck still has to play: never one already rated, kept or heard in it.
            const fresh = skip.songIds.filter(songId => {
                const progress = this.songs.get(songId);
                return progress != undefined && !progress.heard && !progress.artistSkipped && !progress.kept
                    && progress.likeStatus === LikeStatus.Neutral && !songIds.has(songId);
            });
            if (fresh.length === 0) {
                continue;
            }
            artists.push({ artistId: skip.artistId, name: skip.name });
            fresh.forEach(songId => songIds.add(songId));
        }
        if (songIds.size === 0) {
            return;
        }
        // One skip on screen at a time: the one before stands.
        this.settleArtistSkip();
        for (const songId of songIds) {
            this.songs.get(songId)!.artistSkipped = true;
        }
        this.pendingSkip = { artists, songIds: [...songIds] };
        this.notice = { kind: "artistSkip", artists: artists.map(a => a.name), count: songIds.size };
        log.info("audition", `skipping ${songIds.size} more by ${artists.map(a => a.name).join(", ")}`);
        this.rememberQuickSkips();
        this.emit();
    }

    /**
     * A rating or Keep landed while a skip is still on screen: asks the rule again, and puts back any song it no longer
     * skips (the user liked or kept one of that artist's songs, say). Unlike Undo, the artist isn't declined. A failed
     * lookup leaves the skip as it is.
     */
    private async recheckArtistSkip() {
        const pending = this.pendingSkip;
        if (pending == undefined) {
            return;
        }
        let skips: ArtistSkip[];
        try {
            skips = await this.port.findArtistSkips();
        } catch (error) {
            log.warn("audition", "could not look for artists to skip:", error);
            return;
        }
        const still = new Map(skips.map(skip => [skip.artistId, new Set(skip.songIds)]));
        const artists = pending.artists.filter(a => still.has(a.artistId));
        const songIds = pending.songIds.filter(songId => artists.some(a => still.get(a.artistId)!.has(songId)));
        if (songIds.length === pending.songIds.length) {
            return;
        }
        const released = pending.songIds.filter(songId => !songIds.includes(songId));
        for (const songId of released) {
            this.songs.get(songId)!.artistSkipped = false;
        }
        this.pendingSkip = songIds.length > 0 ? { artists, songIds } : undefined;
        if (this.notice?.kind === "artistSkip") {
            this.notice = this.pendingSkip == undefined
                ? undefined
                : { kind: "artistSkip", artists: artists.map(a => a.name), count: songIds.length };
        }
        this.restorePassedEntries(released);
        this.rememberQuickSkips();
        this.prefetchAhead();
        this.emit();
    }

    /** Stamps the pending artist skip's songs heard, which is what takes them out of the mix for good. */
    private settleArtistSkip() {
        const pending = this.pendingSkip;
        if (pending == undefined) {
            return;
        }
        this.pendingSkip = undefined;
        for (const songId of pending.songIds) {
            this.markHeard(songId);
        }
    }

    /**
     * Puts back, once each, the restored songs the deck had already moved past: right after the current song, or at
     * the end of a finished deck. Songs still ahead keep their place. `songIds` are in deal order.
     */
    private restorePassedEntries(songIds: string[]) {
        const insertAfterCurrent = !this.finished;
        const aheadFrom = insertAfterCurrent ? this.index + 1 : this.entries.length;
        const ahead = new Set(this.entries.slice(aheadFrom).map(e => e.songId));
        // A song passed in lap 1 while still unheard was a quick skip. Until lap 2 is dealt it stays where it was:
        // lap 2 deals it (or the remembered list does, in a later deck), and a second place would play it twice more.
        const waitsForLap2 = (songId: string) => !this.lap2Built && this.songs.get(songId)!.quickSkippedInLap1;
        const passed = new Set(songIds.filter(songId => !ahead.has(songId) && !waitsForLap2(songId)));
        const lapOf = new Map<string, 1 | 2>();
        const kept: Entry[] = [];
        let index = this.index;
        this.entries.forEach((entry, i) => {
            const isCurrent = insertAfterCurrent && i === this.index;
            if (i < aheadFrom && !isCurrent && passed.has(entry.songId)) {
                lapOf.set(entry.songId, entry.lap);
                if (i < this.index) {
                    index--;
                }
                return;
            }
            kept.push(entry);
        });
        // Once lap 2 is dealt without it, a song goes back in as lap 2.
        const restored: Entry[] = [];
        for (const songId of passed) {
            const lap = this.lap2Built ? 2 : lapOf.get(songId);
            if (lap != undefined) {
                restored.push({ songId, lap });
            }
        }
        kept.splice(insertAfterCurrent ? index + 1 : kept.length, 0, ...restored);
        this.entries.splice(0, this.entries.length, ...kept);
        this.index = insertAfterCurrent ? index : kept.length - restored.length;
    }

    private async advance(reason: "skip" | "verdict" | "ended") {
        const entry = this.current();
        if (entry == undefined) {
            return;
        }
        this.leaveCurrent();
        const progress = this.songs.get(entry.songId)!;
        // A Like moves on because the song was judged, not given up on, so its listen isn't a skip: the server counts
        // quick skips toward "maybe drop this". A Dislike is the skip it looks like.
        await this.port.endListen(reason === "ended" ? "finished"
            : reason === "verdict" && progress.likeStatus !== LikeStatus.Dislike ? "stopped"
            : "skipped");

        if (reason === "skip" && !progress.heard) {
            if (entry.lap === 1) {
                // Quick skip on the first pass: not heard, it comes round again in lap 2.
                progress.quickSkippedInLap1 = true;
                this.rememberQuickSkips();
            } else {
                // A second quick skip is a verdict of its own: the song had its chance.
                this.markHeard(entry.songId);
            }
        }

        this.index++;
        if (!this.settleIndex()) {
            await this.finish();
            return;
        }

        await this.loadCurrent();
    }

    /**
     * The songs still waiting for lap 2: quick-skipped on the first pass, in this deck or an earlier one, unheard, and
     * not skipped with their artist.
     */
    private pendingQuickSkips(): string[] {
        return this.order.filter(songId => {
            const progress = this.songs.get(songId)!;
            return progress.quickSkippedInLap1 && !progress.heard && !progress.artistSkipped;
        });
    }

    private buildLap2() {
        this.lap2Built = true;
        const lap2 = this.pendingQuickSkips().map(songId => ({ songId, lap: 2 as const }));
        if (lap2.length > 0) {
            this.entries.push(...lap2);
            // An artist skip's notice carries its Undo, so it isn't replaced; the header says "Second pass" anyway.
            if (this.notice?.kind !== "artistSkip") {
                this.notice = { kind: "lap2", count: lap2.length };
            }
        }
    }

    private rememberQuickSkips() {
        const songIds = this.pendingQuickSkips();
        const joined = songIds.join("\n");
        if (joined === this.remembered) {
            return;
        }
        this.remembered = joined;
        this.port.rememberQuickSkips(songIds);
    }

    private async finish() {
        this.finished = true;
        this.index = this.entries.length;
        // An artist skip's notice stays over the summary, so it can still be undone.
        if (this.notice?.kind !== "artistSkip") {
            this.notice = undefined;
        }
        this.port.prefetch([]);
        this.emit();
        await this.port.pause();
    }

    private async loadCurrent() {
        const entry = this.current();
        if (entry == undefined) {
            return;
        }
        this.emit();
        this.prefetchAhead();
        await this.port.load(entry.songId, entry.lap === 1 && this.port.inForeground() ? "startPoint" : "top");
    }

    private prefetchAhead() {
        const ahead = this.entries.slice(this.index + 1)
            .filter(e => !this.songs.get(e.songId)!.artistSkipped)
            .slice(0, PREFETCH_AHEAD);
        this.port.prefetch(ahead.map(e => e.songId));
    }

    private summary(): AuditionSummary {
        const summary: AuditionSummary = { kept: 0, liked: 0, loved: 0, disliked: 0, passed: 0, artistSkipped: 0, unheard: 0 };
        for (const progress of this.songs.values()) {
            if (progress.likeStatus === LikeStatus.Love) {
                summary.loved++;
            } else if (progress.likeStatus === LikeStatus.Like) {
                summary.liked++;
            } else if (progress.likeStatus === LikeStatus.Dislike) {
                summary.disliked++;
            } else if (progress.kept) {
                summary.kept++;
            } else if (progress.artistSkipped) {
                summary.artistSkipped++;
            } else if (progress.heard) {
                summary.passed++;
            } else {
                summary.unheard++;
            }
        }
        return summary;
    }

    private emit() {
        for (const listener of this.listeners) {
            listener();
        }
    }
}
