/**
 * Which song to play next, given the candidate pool.
 *
 * The pool arrives ordered by last_played ASCENDING (never-played first, then longest-ago), so the song that
 * just finished is at the very END. Selection therefore takes a WINDOW off the front:
 *
 *   - if there are never-played songs, the window is exactly those (hear new music first);
 *   - otherwise it is the least-recently-played 10%, but never fewer than 3 songs (ShuffullApp#240).
 *
 * The window is what stops repeats: it can never reach the tail, so the song that just played is not a
 * candidate for the next one. Extracted from mediaManager so that property is testable - mediaManager imports
 * react-native-track-player and cannot be loaded in a unit test.
 */

/**
 * Fraction of the pool considered when everything has been played at least once. Smaller means a song waits
 * longer before it can come back: at 10% a song needs about 90% of the pool to play first. (It was 30% until
 * ShuffullApp#240, which let songs in a big genre jam repeat noticeably early.)
 */
const LEAST_RECENTLY_PLAYED_FRACTION = 0.1;

/**
 * The smallest window once EVERY song has been played. Without it, any pool under 20 songs gets a window of 1 at
 * 10%, and a window of 1 always takes the oldest song: the playlist would replay in exactly the same order
 * every loop, which is not a shuffle. 3 keeps some choice there while still leaving out the just-played song
 * in a pool of 4. It does not apply while never-played songs remain: those still come first.
 */
const MIN_PLAYED_WINDOW = 3;

/** A candidate as returned by getFilteredSong: id plus when the user last played it (null = never). */
export interface ShuffleCandidate {
    songId: string;
    lastPlayed?: number | Date | null;
}

/**
 * "Never played" exactly as the pool query defines it. The server seeds every UserSong with DateTime.MinValue,
 * which arrives as a large NEGATIVE epoch, so `<= 0` -- not null-ness -- is what separates never from ever; a
 * missing row (null) counts as never too.
 *
 * These two definitions used to disagree: this module tested `lastPlayed != null`, so an epoch-seeded row read
 * as PLAYED while the SQL counted it as never. That was harmless only while missing rows were rare. Once the
 * server deleted a batch of UserSongs, the ONLY nulls left were exactly those songs, and the never-played
 * window collapsed onto them -- every pick came from the deleted set.
 */
function hasBeenPlayed(candidate: ShuffleCandidate): boolean {
    const lastPlayed = candidate.lastPlayed;
    if (lastPlayed == null) {
        return false;
    }

    return (lastPlayed instanceof Date ? lastPlayed.getTime() : lastPlayed) > 0;
}

/**
 * Size of the selection window, in items off the front of the pool. Always at least 1 (so a pool of any size
 * yields something) and never the whole pool once anything has been played (so the just-played tail is
 * excluded).
 */
export function shuffleWindowSize(candidates: readonly ShuffleCandidate[]): number {
    if (candidates.length === 0) {
        return 0;
    }

    // The pool is ordered never-played first, so the index of the first PLAYED song is exactly how many have
    // never been played. findIndex returns -1 when it finds none - meaning nothing has been played at all, so
    // every song is a never-played one. (The old inline code wrote `?? 0` here, which does not catch -1 at all
    // since -1 is not nullish; it only survived because Math.max discarded the value.)
    const firstPlayedIndex = candidates.findIndex(hasBeenPlayed);
    const anythingPlayed = firstPlayedIndex !== -1;
    const neverPlayedCount = anythingPlayed ? firstPlayedIndex : candidates.length;

    const fractional = Math.floor(candidates.length * LEAST_RECENTLY_PLAYED_FRACTION);
    const window = Math.max(fractional, neverPlayedCount, 1);

    if (!anythingPlayed) {
        // Nothing has finished yet, so there is no just-played song to avoid: the whole pool is fair game.
        return window;
    }

    // Otherwise keep the window off the tail, which is the most recently played song - including it is exactly
    // how a song repeats itself. The lower bound of 1 matters for a single-song pool, where excluding the tail
    // would leave nothing at all; there the only honest answer is to replay it.
    const minimum = neverPlayedCount > 0 ? 1 : MIN_PLAYED_WINDOW;
    return Math.max(1, Math.min(Math.max(window, minimum), candidates.length - 1));
}

/**
 * Picks the next song. `random` is injectable so the choice can be pinned in tests; it must behave like
 * Math.random (0 inclusive, 1 exclusive).
 */
export function selectNextSong(
    candidates: readonly ShuffleCandidate[],
    random: () => number = Math.random,
): string | undefined {
    const window = shuffleWindowSize(candidates);
    if (window === 0) {
        return undefined;
    }

    // Clamped rather than trusted: a random() of exactly 1 (or a sloppy stub) would otherwise index past the
    // window and, at the extreme, hand back the song that just played.
    const index = Math.min(window - 1, Math.max(0, Math.floor(random() * window)));
    return candidates[index]?.songId;
}

/**
 * The pool as it will look once `played` have played, in that order: moved to the back, newest last, as
 * getFilteredSong orders songs that have just been stamped. Picking from this is how the lookahead picks a song
 * AHEAD of the skip without lining up one it has already lined up (ShuffullApp#124).
 */
export function asIfJustPlayed(
    candidates: readonly ShuffleCandidate[],
    played: readonly string[],
    now: number = Date.now(),
): ShuffleCandidate[] {
    const playedSet = new Set(played);
    const byId = new Map(candidates.map(candidate => [candidate.songId, candidate]));
    const stillAhead = candidates.filter(candidate => !playedSet.has(candidate.songId));
    // Only songs in the pool move: one outside it (a queued song from another scope) has no place in it to take.
    const movedBack = [...playedSet]
        .filter(songId => byId.has(songId))
        .map((songId, index) => ({ songId, lastPlayed: now + index }));

    return [...stillAhead, ...movedBack];
}
