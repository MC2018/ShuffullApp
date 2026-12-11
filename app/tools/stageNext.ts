/**
 * Lining the next song up in the native player before the current one ends (ShuffullApp#242).
 *
 * Without it the player only ever holds the song playing. When that song ends, the player stops and JS has to pick
 * the next song and load it. With the screen off nothing holds the phone awake in that gap (ExoPlayer lets go of its
 * wake lock the moment playback ends), and Android can put the CPU to sleep before JS gets there: the music just
 * stops after a song. A song staged behind the current one is played by ExoPlayer on its own, with no JS in the gap,
 * and JS catches up afterwards ("adopts" it: listen, history, notification) whenever it next runs.
 *
 * Only songs skip() would certainly play next are staged, so a song ending plays exactly what it did before:
 *   - the first queued song, when the queue isn't empty (skip() takes the queue first);
 *   - else the first reserved lookahead pick, when there is no forward history (after a previous(), skip() replays
 *     history, which also restores a saved position, so that is left to the old path);
 *   - nothing during an audition mix in progress: skip() may stop at the end of the mix instead of moving on;
 *   - nothing with "Load upcoming songs ahead" off: then no pick is decided ahead, so skip() picks at the moment.
 *
 * Extracted from mediaManager so it is testable - mediaManager imports react-native-track-player and cannot be
 * loaded in a unit test.
 */

export type StageSource = "queue" | "pick";

export interface StagePlan {
    songId: string;
    from: StageSource;
}

export interface StageInput {
    /** Staging is Android only: that is where the gap loses the next song, and the only player it was tested on. */
    platform: string;
    /** The lookahead is on (the prefetch setting, on a platform with a prefetcher). */
    lookaheadEnabled: boolean;
    /** Audition mode drives the player itself. */
    auditionOpen: boolean;
    /** An unfinished audition mix is playing: skip() may stop at its end rather than move on. */
    auditionInProgress: boolean;
    /** The song the app thinks is playing. */
    activeSongId: string | undefined;
    /** The track the native player has current. Staging behind anything else would follow the wrong song. */
    loadedTrackId: string | undefined;
    queue: readonly string[];
    /** Songs after the current one in recently-played history (a previous() was pressed). */
    hasForwardHistory: boolean;
    reservedPicks: readonly string[];
}

/** What to stage behind the current song, or undefined to stage nothing (and take down anything staged). */
export function planStage(input: StageInput): StagePlan | undefined {
    if (input.platform !== "android" || !input.lookaheadEnabled || input.auditionOpen || input.auditionInProgress) {
        return undefined;
    }

    if (input.activeSongId == undefined || input.loadedTrackId !== input.activeSongId) {
        return undefined;
    }

    const plan: StagePlan | undefined = input.queue.length > 0
        ? { songId: input.queue[0], from: "queue" }
        : input.hasForwardHistory || input.reservedPicks.length === 0
            ? undefined
            : { songId: input.reservedPicks[0], from: "pick" };

    // The same song twice in a row is never what skip() plays (takePick refuses it); leave that to the old path.
    return plan?.songId === input.activeSongId ? undefined : plan;
}

export interface StagedTrack extends StagePlan {
    /** Whether it plays off the phone (Downloads or the prefetch cache) rather than a stream. */
    isLocal: boolean;
    /** The URL it streams from, when it isn't local. */
    streamUrl?: string;
}

/** Whether what is staged already matches the plan, so the native queue can be left alone. */
export function isStagedAlready(staged: StagedTrack | undefined, plan: StagePlan, isLocal: boolean): boolean {
    return staged != undefined && staged.songId === plan.songId && staged.from === plan.from && staged.isLocal === isLocal;
}

export interface TrackChange {
    trackId: string | undefined;
    lastTrackId: string | undefined;
}

/**
 * Whether a native track change is the player moving on to the staged song by itself, which JS then has to record
 * as the new song. Every other change is one JS made (a skip loads a track) or a queue edit, and is ignored.
 * Changes arrive more than once (a queue edit fires one too), so this must also say no once the song is adopted.
 */
export function shouldAdopt(change: TrackChange, state: {
    activeSongId: string | undefined;
    staged: StagedTrack | undefined;
    auditionOpen: boolean;
}): boolean {
    return !state.auditionOpen
        && state.staged != undefined
        && change.trackId === state.staged.songId
        && change.trackId !== state.activeSongId
        && change.lastTrackId === state.activeSongId;
}

/** Whether two plans name the same song from the same source (both nothing counts as the same). */
export function samePlan(a: StagePlan | undefined, b: StagePlan | undefined): boolean {
    return a?.songId === b?.songId && a?.from === b?.from;
}

export interface RestartTracks {
    /** The song the database records as current, which a fresh JS context starts from. */
    recordedSongId: string | undefined;
    /** The track the player is on now. */
    loadedTrackId: string | undefined;
    /** The track just before it in the player's queue. */
    previousTrackId: string | undefined;
    auditionOpen: boolean;
    auditionInProgress: boolean;
}

/**
 * After a JS restart: whether the player moved on by itself to a song staged behind the recorded one while no JS was
 * listening, so the fresh context must adopt it. The finished song is still in the player's queue just before it (only
 * adoption takes it out). Anything else the player holds, such as an audition deck song, was never staged and is left
 * to the restart's usual handling.
 */
export function movedOnWhileAway(tracks: RestartTracks): boolean {
    return !tracks.auditionOpen
        && !tracks.auditionInProgress
        && tracks.recordedSongId != undefined
        && tracks.loadedTrackId != undefined
        && tracks.loadedTrackId !== tracks.recordedSongId
        && tracks.previousTrackId === tracks.recordedSongId;
}
