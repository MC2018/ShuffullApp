import { describe, it, expect } from "vitest";
import { asIfJustPlayed, selectNextSong, shuffleWindowSize, type ShuffleCandidate } from "@/app/tools/shuffle";

/**
 * The system's core promise is "don't play the same song twice in a row". Selection gets a pool ordered by
 * last_played ASC - never-played first, longest-ago next, and the song that JUST finished last - and takes a
 * window off the front. The invariant that matters is therefore simply: the window never reaches the tail.
 *
 * These are exhaustive rather than illustrative. A shuffle bug shows up as one unlucky repeat in a listening
 * session, which is close to impossible to reproduce by hand.
 */

/** A pool of `played` already-played songs preceded by `unplayed` never-played ones, in real query order. */
function pool(unplayed: number, played: number): ShuffleCandidate[] {
    const candidates: ShuffleCandidate[] = [];
    for (let i = 0; i < unplayed; i++) {
        candidates.push({ songId: `new-${i}`, lastPlayed: null });
    }
    // Oldest first, so the LAST entry is the most recently played - the song that just finished.
    for (let i = 0; i < played; i++) {
        candidates.push({ songId: `played-${i}`, lastPlayed: 1_000 + i });
    }
    return candidates;
}

describe("shuffle window", () => {
    it("is empty only for an empty pool", () => {
        expect(shuffleWindowSize([])).toBe(0);
        expect(selectNextSong([])).toBeUndefined();
    });

    it("always yields a song when the pool is non-empty", () => {
        for (let n = 1; n <= 200; n++) {
            expect(selectNextSong(pool(0, n))).toBeDefined();
            expect(selectNextSong(pool(n, 0))).toBeDefined();
        }
    });

    it("never selects the most recently played song", () => {
        // The whole point. Swept across pool shapes AND the full range of random(), because a repeat only needs
        // one unlucky draw.
        for (let played = 2; played <= 120; played++) {
            for (const unplayed of [0, 1, 5, played]) {
                const candidates = pool(unplayed, played);
                const justPlayed = candidates[candidates.length - 1].songId;

                for (let r = 0; r < 1; r += 0.01) {
                    expect(selectNextSong(candidates, () => r)).not.toBe(justPlayed);
                }
                // and the degenerate stubs
                expect(selectNextSong(candidates, () => 0)).not.toBe(justPlayed);
                expect(selectNextSong(candidates, () => 0.999999)).not.toBe(justPlayed);
            }
        }
    });

    it("stays in range even for a random() that misbehaves", () => {
        const candidates = pool(3, 20);
        for (const r of [0, 0.5, 0.999999, 1, 1.5, -0.5, Number.EPSILON]) {
            const picked = selectNextSong(candidates, () => r);
            expect(candidates.map((c) => c.songId)).toContain(picked);
        }
    });

    it("prefers never-played songs while any remain", () => {
        // 40 unplayed out of 100: every pick should be a new song, not a re-listen.
        const candidates = pool(40, 60);
        for (let r = 0; r < 1; r += 0.01) {
            expect(selectNextSong(candidates, () => r)!.startsWith("new-")).toBe(true);
        }
    });

    it("falls back to the least-recently-played end once everything has been heard", () => {
        const candidates = pool(0, 100);
        const window = shuffleWindowSize(candidates);

        expect(window).toBe(10);   // 10% of 100
        for (let r = 0; r < 1; r += 0.01) {
            const picked = selectNextSong(candidates, () => r)!;
            const index = candidates.findIndex((c) => c.songId === picked);
            expect(index).toBeLessThan(10);
        }
    });

    it("handles a single-song pool without crashing", () => {
        // Nothing else can be chosen; the caller replays it rather than stopping.
        expect(selectNextSong(pool(0, 1))).toBe("played-0");
        expect(selectNextSong(pool(1, 0))).toBe("new-0");
    });

    it("still has choice in a tiny fully-played pool", () => {
        // A 3-song playlist must not collapse onto one index forever. (The old inline maths used an unfloored
        // 0.3*3 = 0.9 window, so Math.floor(0.9 * r) was ALWAYS 0.)
        const candidates = pool(0, 3);
        expect(shuffleWindowSize(candidates)).toBeGreaterThanOrEqual(1);
        expect(shuffleWindowSize(candidates)).toBeLessThanOrEqual(2);   // never the just-played tail
        expect(selectNextSong(candidates, () => 0)).not.toBe("played-2");
        expect(selectNextSong(candidates, () => 0.99)).not.toBe("played-2");
    });

    it("treats an all-played pool as fully played (findIndex -1 is not a window size)", () => {
        // findIndex returns -1 when nothing is unplayed; reading that as a count would be nonsense. The old code
        // used `?? 0`, which does not catch -1 - it only survived because Math.max discarded it.
        const candidates = pool(0, 10);
        expect(shuffleWindowSize(candidates)).toBe(3);   // 10% would be 1; the floor of 3 applies
    });

    it("waits for about 90% of a large played-through pool before a song can return", () => {
        // ShuffullApp#240: a big genre jam repeated songs too early at 30%. getFilteredSong caps the pool at 500.
        expect(shuffleWindowSize(pool(0, 500))).toBe(50);
        expect(shuffleWindowSize(pool(0, 250))).toBe(25);
    });

    it("keeps a small played-through playlist shuffled rather than in a fixed loop", () => {
        // At 10% any pool under 20 songs would get a window of 1, which always takes the oldest song and so
        // replays the playlist in the same order forever. The floor keeps 3 to choose from.
        expect(shuffleWindowSize(pool(0, 15))).toBe(3);
        expect(shuffleWindowSize(pool(0, 4))).toBe(3);   // still never the just-played tail
        expect(shuffleWindowSize(pool(0, 2))).toBe(1);
    });

    it("still plays a newly added song next in a small playlist", () => {
        // The floor of 3 is for fully played pools only; it must not let re-listens crowd out a new song.
        for (const candidates of [pool(1, 4), pool(2, 5)]) {
            for (let r = 0; r < 1; r += 0.01) {
                expect(selectNextSong(candidates, () => r)!.startsWith("new-")).toBe(true);
            }
        }
    });

    it("uses the whole pool only while nothing has been played", () => {
        // No song has finished yet, so there is no "just played" one to avoid.
        expect(shuffleWindowSize(pool(10, 0))).toBe(10);
    });

    it("cycles through a small playlist instead of repeating", () => {
        // Simulate real playback: pick, then move that song to the tail (its last_played becomes newest).
        // Over many rounds the same song must never come up twice consecutively.
        let candidates = pool(0, 8);
        let previous: string | undefined;

        for (let round = 0; round < 500; round++) {
            const picked = selectNextSong(candidates, () => (round * 0.37) % 1)!;
            expect(picked).not.toBe(previous);

            previous = picked;
            const rest = candidates.filter((c) => c.songId !== picked);
            candidates = [...rest, { songId: picked, lastPlayed: 100_000 + round }];
        }
    });

    it("never repeats across a long session on a large playlist", () => {
        // The reported failure: hundreds of songs, one repeat. 5000 rounds with real randomness.
        let candidates = pool(0, 300);
        let previous: string | undefined;

        for (let round = 0; round < 5_000; round++) {
            const picked = selectNextSong(candidates)!;
            expect(picked).not.toBe(previous);

            previous = picked;
            const rest = candidates.filter((c) => c.songId !== picked);
            candidates = [...rest, { songId: picked, lastPlayed: 100_000 + round }];
        }
    });
});

/**
 * The pool query and this module have to agree on what "never played" means, and for a long time they did not.
 * The server seeds every UserSong with DateTime.MinValue -- a large NEGATIVE epoch -- so the SQL treats
 * `last_played <= 0` as never. This module tested `lastPlayed != null`, which reads a seeded row as PLAYED.
 *
 * That gap was invisible while rows were never missing. When the server deleted a batch of UserSongs, the only
 * nulls left in the pool were exactly the deleted songs, so the never-played window collapsed onto them and
 * every single pick came from the dead set.
 */
describe("never-played detection matches the pool query", () => {
    const MIN_VALUE = -62135629200000; // C# DateTime.MinValue as ms since epoch.

    it("counts a DateTime.MinValue seed as never played, not as played long ago", () => {
        const candidates: ShuffleCandidate[] = [
            { songId: "seeded-a", lastPlayed: MIN_VALUE },
            { songId: "seeded-b", lastPlayed: MIN_VALUE },
            { songId: "played", lastPlayed: 1_750_000_000_000 },
        ];

        // Both seeded rows are never-played, so the window is those two and can't reach the played tail.
        expect(shuffleWindowSize(candidates)).toBe(2);
    });

    it("counts a missing row (null) as never played too", () => {
        const candidates: ShuffleCandidate[] = [
            { songId: "missing", lastPlayed: null },
            { songId: "seeded", lastPlayed: MIN_VALUE },
            { songId: "played", lastPlayed: 1_750_000_000_000 },
        ];

        expect(shuffleWindowSize(candidates)).toBe(2);
    });

    it("does not let a handful of missing rows monopolise a pool of seeded ones", () => {
        // The live failure: 157 rows the server had deleted sat in front of 3169 seeded ones. Under the old
        // null-only test the window was exactly those 157 deleted songs.
        const candidates: ShuffleCandidate[] = [
            ...Array.from({ length: 157 }, (_, i) => ({ songId: `missing-${i}`, lastPlayed: null })),
            ...Array.from({ length: 343 }, (_, i) => ({ songId: `seeded-${i}`, lastPlayed: MIN_VALUE })),
        ];

        // All 500 are never-played, so selection spans the pool instead of just the deleted prefix.
        expect(shuffleWindowSize(candidates)).toBe(500);
    });

    it("accepts Date values as well as epoch numbers", () => {
        const candidates: ShuffleCandidate[] = [
            { songId: "seeded", lastPlayed: new Date(MIN_VALUE) },
            { songId: "played", lastPlayed: new Date(1_750_000_000_000) },
        ];

        expect(shuffleWindowSize(candidates)).toBe(1);
    });
});

describe("picking ahead (asIfJustPlayed)", () => {
    it("moves the lined-up songs to the back, in play order", () => {
        const result = asIfJustPlayed(pool(3, 2), ["new-1", "played-0"], 5_000);

        expect(result.map(x => x.songId)).toEqual(["new-0", "new-2", "played-1", "new-1", "played-0"]);
        expect(result.slice(-2).map(x => x.lastPlayed)).toEqual([5_000, 5_001]);
    });

    it("ignores lined-up songs that aren't in the pool", () => {
        expect(asIfJustPlayed(pool(2, 0), ["elsewhere"]).map(x => x.songId)).toEqual(["new-0", "new-1"]);
    });

    it("never picks the songs lined up ahead of it, when the pool has room", () => {
        const lined = ["new-0", "new-1"];
        const candidates = asIfJustPlayed(pool(10, 40), lined);

        for (let i = 0; i < 100; i++) {
            expect(lined).not.toContain(selectNextSong(candidates, () => i / 100));
        }
    });
});
