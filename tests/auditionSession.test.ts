import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import path from "path";
import type { GenericDb } from "@/app/services/db/GenericDb";
import type { ListenEndReason } from "@/app/services/db/models";
import { recordKeep, recordLikeStatus, recordPlayed, skipArtistsAfterDislike } from "@/app/services/db/queries/decision";
import { getArtistSkips, getAuditionDeckSongIds, getPlaylistSongStates } from "@/app/services/db/queries/playlist";
import { getRequests } from "@/app/services/db/queries/request";
import {
    artistTable, playlistSongTable, playlistTable, songArtistTable, songTable, userSongTable, userTable,
} from "@/app/services/db/schema";
import { LikeStatus, RequestType } from "@/app/enums";
import { ArtistSkip, AuditionRowState, deriveAuditionRowState, findArtistSkips } from "@/app/tools/audition";
import {
    AuditionPort,
    AuditionSession,
    AuditionStart,
    auditionStartSeconds,
    heardThresholdSeconds,
    parseQuickSkips,
} from "@/app/tools/auditionSession";

// Audition mode's deck (ShuffullApp#125). The deck runs against a fake player here, and in the last block against
// the real query layer, to prove the property everything else rests on: flicking past a song never makes it look
// heard - and so never makes it purgeable with its mix.

type Call =
    | { kind: "load"; songId: string; start: AuditionStart }
    | { kind: "rate"; songId: string; likeStatus: LikeStatus }
    | { kind: "keep"; songId: string }
    | { kind: "markHeard"; songId: string }
    | { kind: "resume" | "pause" }
    | { kind: "seekTo"; seconds: number };

class FakePort implements AuditionPort {
    calls: Call[] = [];
    /** Why each song's listen ended, in order. Kept out of `calls`, which the tests match whole. */
    listenEnds: ListenEndReason[] = [];
    async load(songId: string, start: AuditionStart) { this.calls.push({ kind: "load", songId, start }); }
    async endListen(reason: ListenEndReason) { this.listenEnds.push(reason); }
    async resume() { this.calls.push({ kind: "resume" }); }
    async pause() { this.calls.push({ kind: "pause" }); }
    async seekTo(seconds: number) { this.calls.push({ kind: "seekTo", seconds }); }
    async rate(songId: string, likeStatus: LikeStatus) { this.calls.push({ kind: "rate", songId, likeStatus }); }
    async keep(songId: string) { this.calls.push({ kind: "keep", songId }); }
    async markHeard(songId: string) { this.calls.push({ kind: "markHeard", songId }); }
    prefetch() { }
    /** Whether the app is on screen. Tests flip it to stand for home / the lock screen. */
    foreground = true;
    inForeground() { return this.foreground; }
    /** Every quick-skip list handed over to be kept on the device, in order. Also kept out of `calls`. */
    remembered: string[][] = [];
    rememberQuickSkips(songIds: string[]) { this.remembered.push([...songIds]); }
    /** The list the device would hold now. */
    stored() { return this.remembered.at(-1) ?? []; }
    /**
     * Each song's artist, for the artist-skip rule (ShuffullApp#238). The fake answers it from the verdicts and stamps
     * it has seen, through the real rule, the way the database would. Empty: no artists, so nothing is ever skipped.
     */
    artistOf: Record<string, string> = {};
    /** Set to make the lookup fail. */
    artistLookupFails = false;
    /** Every declined-artist list handed over to be kept on the device. */
    declinedLists: string[][] = [];
    async findArtistSkips(): Promise<ArtistSkip[]> {
        if (this.artistLookupFails) {
            throw new Error("db closed");
        }
        const rated = new Map((this.of("rate") as Extract<Call, { kind: "rate" }>[]).map(c => [c.songId, c.likeStatus]));
        const heard = new Set(this.heard());
        const kept = new Set((this.of("keep") as Extract<Call, { kind: "keep" }>[]).map(c => c.songId));
        return findArtistSkips(Object.entries(this.artistOf).map(([songId, artistId]) => ({
            songId,
            exploratory: !kept.has(songId),
            likeStatus: rated.get(songId) ?? LikeStatus.Neutral,
            lastPlayed: heard.has(songId) ? new Date(1) : null,
            artists: [{ artistId, name: `Artist ${artistId.toUpperCase()}` }],
        })), new Set(this.declinedLists.at(-1)));
    }
    declineArtistSkips(artistIds: string[]) { this.declinedLists.push([...artistIds]); }

    of(kind: Call["kind"]) {
        return this.calls.filter(c => c.kind === kind);
    }
    loads() {
        return (this.of("load") as Extract<Call, { kind: "load" }>[]).map(c => c.songId);
    }
    heard() {
        return (this.of("markHeard") as Extract<Call, { kind: "markHeard" }>[]).map(c => c.songId);
    }
}

// A stamp is written after the tick that decided it, in the deck's write queue.
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function setup(songIds: string[], quickSkipped: string[] = [], artistOf: Record<string, string> = {}) {
    let ms = 0;
    const port = new FakePort();
    port.artistOf = artistOf;
    const session = new AuditionSession(songIds, port, () => ms, quickSkipped);
    return {
        port,
        session,
        /** Lets `seconds` pass, with the player in whatever state it is in. */
        advance(seconds: number) {
            ms += seconds * 1000;
        },
        /** `seconds` of the current song playing, then the 1 s tick that would follow, and its write. */
        async play(seconds: number, duration = 200) {
            session.onPlaybackState(true);
            ms += seconds * 1000;
            session.tick(duration, true);
            await flush();
        },
    };
}

describe("the heard rule", () => {
    it("is 20 s, or half a song shorter than 40 s", () => {
        expect(heardThresholdSeconds(200)).toBe(20);
        expect(heardThresholdSeconds(40)).toBe(20);
        expect(heardThresholdSeconds(30)).toBe(15);
        expect(heardThresholdSeconds(undefined)).toBe(20);
        expect(heardThresholdSeconds(0)).toBe(20);
    });

    it("stamps a song once it has played 20 s, and not a moment before", async () => {
        const deck = setup(["a", "b"]);
        await deck.session.start();

        await deck.play(19);
        expect(deck.port.heard()).toEqual([]);
        await deck.play(1);
        expect(deck.port.heard()).toEqual(["a"]);
        // Further ticks write nothing more.
        await deck.play(30);
        expect(deck.port.heard()).toEqual(["a"]);
    });

    it("sums playback across visits", async () => {
        const deck = setup(["a", "b"]);
        await deck.session.start();
        await deck.play(12);
        await deck.session.next();
        await deck.play(3);
        await deck.session.previous();
        expect(deck.port.heard()).toEqual([]);

        await deck.play(8);
        expect(deck.port.heard()).toEqual(["a"]);
        expect(deck.session.secondsHeard("a")).toBe(20);
    });

    it("does not count time spent paused", async () => {
        const deck = setup(["a"]);
        await deck.session.start();
        await deck.play(10);
        deck.session.onPlaybackState(false);
        deck.advance(60);
        deck.session.tick(200, false);
        await flush();
        expect(deck.port.heard()).toEqual([]);
        expect(deck.session.secondsHeard("a")).toBe(10);

        await deck.play(10);
        expect(deck.port.heard()).toEqual(["a"]);
    });

    it("needs only half of a short song", async () => {
        const deck = setup(["a"]);
        await deck.session.start();
        await deck.play(14, 30);
        expect(deck.port.heard()).toEqual([]);
        await deck.play(1, 30);
        expect(deck.port.heard()).toEqual(["a"]);
    });

    it("counts any verdict at once, whatever the time", async () => {
        const deck = setup(["a", "b", "c", "d"]);
        await deck.session.start();
        await deck.session.like(); // a, and on to b
        await deck.session.dislike(); // b, and on to c
        await deck.session.keep(); // c stays...
        await deck.session.next(); // ...and moving on is not a quick skip
        await deck.session.love(); // d stays
        expect(deck.port.heard()).toEqual(["a", "b", "c", "d"]);
        expect(deck.session.snapshot().songId).toBe("d");
    });

    it("ignores a tick while the player still has the previous song loaded", async () => {
        const deck = setup(["a", "b"]);
        await deck.session.start();
        await deck.session.next();
        // The outgoing song was 30 s long: its length must not set b's bar to 15 s.
        deck.session.onPlaybackState(true);
        deck.advance(16);
        deck.session.tick(30, true, "a");
        deck.session.tick(undefined, true, "b");
        await flush();
        expect(deck.port.heard()).toEqual([]);
    });
});

describe("auditionStartSeconds: where lap 1 starts (ShuffullApp#126)", () => {
    it("starts at the synced start point", () => {
        expect(auditionStartSeconds(200, 62.5)).toBe(125);
        expect(auditionStartSeconds(200, 0)).toBe(0);
    });

    it("starts at 35% with no start point: an API from before Shuffull#79, or a song without one", () => {
        expect(auditionStartSeconds(200, null)).toBe(70);
        expect(auditionStartSeconds(200, undefined)).toBe(70);
    });

    it("treats a start point outside 0-100 as missing", () => {
        expect(auditionStartSeconds(200, -5)).toBe(70);
        expect(auditionStartSeconds(200, 150)).toBe(70);
        expect(auditionStartSeconds(200, Number.NaN)).toBe(70);
    });

    it("moves a start point near the end back so 20 s remain", () => {
        expect(auditionStartSeconds(200, 95)).toBe(180);
        expect(auditionStartSeconds(200, 100)).toBe(180);
        // The 35% default too, on a short song.
        expect(auditionStartSeconds(30, null)).toBe(10);
    });

    it("starts a song too short to leave 20 s from anywhere at 0", () => {
        expect(auditionStartSeconds(20, 50)).toBe(0);
        expect(auditionStartSeconds(15, null)).toBe(0);
    });

    it("starts at 0 when the length is unknown", () => {
        expect(auditionStartSeconds(0, 50)).toBe(0);
        expect(auditionStartSeconds(Number.NaN, 50)).toBe(0);
    });
});

describe("laps", () => {
    it("starts lap 1 at the start point and replays quick skips from 0:00 in lap 2, with one notice", async () => {
        const deck = setup(["a", "b", "c"]);
        await deck.session.start();
        await deck.play(3);
        await deck.session.next(); // a: quick skip
        await deck.play(25);
        await deck.session.next(); // b: heard
        await deck.play(2);
        await deck.session.next(); // c: quick skip, end of lap 1

        expect(deck.port.of("load")).toEqual([
            { kind: "load", songId: "a", start: "startPoint" },
            { kind: "load", songId: "b", start: "startPoint" },
            { kind: "load", songId: "c", start: "startPoint" },
            { kind: "load", songId: "a", start: "top" },
        ]);
        expect(deck.session.snapshot()).toMatchObject({ songId: "a", lap: 2, position: 4, total: 5, notice: { kind: "lap2", count: 2 } });
        expect(deck.port.heard()).toEqual(["b"]);

        deck.session.dismissNotice();
        expect(deck.session.snapshot().notice).toBeUndefined();
    });

    it("counts a second quick skip as heard", async () => {
        const deck = setup(["a"]);
        await deck.session.start();
        await deck.session.next(); // lap 1: quick skip
        expect(deck.port.heard()).toEqual([]);
        await deck.session.next(); // lap 2: quick skip again
        expect(deck.port.heard()).toEqual(["a"]);
        expect(deck.session.snapshot().finished).toBe(true);
    });

    it("counts a song played to its end as heard, and moves on", async () => {
        const deck = setup(["a", "b"]);
        await deck.session.start();
        await deck.session.onEnded("a");
        expect(deck.port.heard()).toEqual(["a"]);
        expect(deck.port.loads()).toEqual(["a", "b"]);
    });

    it("ignores an end event for a song the deck has already left", async () => {
        const deck = setup(["a", "b", "c"]);
        await deck.session.start();
        await deck.session.next();
        await deck.session.onEnded("a");
        expect(deck.port.loads()).toEqual(["a", "b"]);
        expect(deck.port.heard()).toEqual([]);
    });

    it("leaves a song heard in lap 1 out of lap 2, even one skipped quickly at first", async () => {
        const deck = setup(["a", "b"]);
        await deck.session.start();
        await deck.session.next(); // a: quick skip
        await deck.session.previous(); // back to a
        await deck.session.like(); // a: heard by verdict, on to b
        await deck.session.next(); // b: quick skip, end of lap 1

        expect(deck.session.snapshot()).toMatchObject({ songId: "b", lap: 2, notice: { kind: "lap2", count: 1 } });
    });

    it("ends each song's listen for why the deck left it, the last one included", async () => {
        const deck = setup(["a", "b", "c", "d"]);
        await deck.session.start();
        await deck.play(25);
        await deck.session.next();         // a: heard, then skipped (so no lap 2)
        await deck.session.like();         // b: judged, not given up on
        await deck.session.previous();     // c: back to b
        await deck.session.dislike();      // b: skipped
        await deck.session.onEnded("c");   // c: played out
        await deck.session.love();         // d: stays
        await deck.session.like();         // d: the last song, and the deck finishes

        expect(deck.port.loads()).toEqual(["a", "b", "c", "b", "c", "d"]);
        expect(deck.port.listenEnds).toEqual(["skipped", "stopped", "previous", "skipped", "finished", "stopped"]);
        expect(deck.session.snapshot().finished).toBe(true);
    });

    it("finishes with a summary and pauses, without a lap 2 when nothing was skipped quickly", async () => {
        const deck = setup(["a", "b", "c", "d"]);
        await deck.session.start();
        await deck.session.like();
        await deck.session.dislike();
        await deck.session.keep();
        await deck.session.next();
        await deck.play(20);
        await deck.session.next();

        const snapshot = deck.session.snapshot();
        expect(snapshot.finished).toBe(true);
        expect(snapshot.notice).toBeUndefined();
        expect(snapshot.summary).toEqual({ kept: 1, liked: 1, loved: 0, disliked: 1, passed: 1, artistSkipped: 0, unheard: 0 });
        expect(deck.port.calls.at(-1)).toEqual({ kind: "pause" });
    });
});

describe("outside the app (ShuffullApp#179)", () => {
    it("starts every song from the top while the app is off screen, and lap 1 at the start point again once back", async () => {
        const deck = setup(["a", "b", "c"]);
        await deck.session.start(); // a: on screen
        deck.port.foreground = false;
        await deck.play(200);
        await deck.session.onEnded("a"); // b: started by the deck on the lock screen
        await deck.play(25);
        await deck.session.next(); // c: Next on the notification
        deck.port.foreground = true;
        await deck.session.previous(); // back to b, on screen

        expect(deck.port.of("load")).toEqual([
            { kind: "load", songId: "a", start: "startPoint" },
            { kind: "load", songId: "b", start: "top" },
            { kind: "load", songId: "c", start: "top" },
            { kind: "load", songId: "b", start: "startPoint" },
        ]);
        // The heard rule is the same off screen: a played out and b got its 20 s.
        expect(deck.port.heard()).toEqual(["a", "b"]);
    });
});

describe("verdicts move the deck exactly once", () => {
    it("a Dislike rates once and advances once", async () => {
        const deck = setup(["a", "b", "c"]);
        await deck.session.start();
        await deck.session.dislike();

        expect(deck.port.of("rate")).toEqual([{ kind: "rate", songId: "a", likeStatus: LikeStatus.Dislike }]);
        expect(deck.port.loads()).toEqual(["a", "b"]);
        expect(deck.session.snapshot().songId).toBe("b");
    });

    it("a Like rates once (one re-tag) and advances once", async () => {
        const deck = setup(["a", "b", "c"]);
        await deck.session.start();
        await deck.session.like();

        expect(deck.port.of("rate")).toEqual([{ kind: "rate", songId: "a", likeStatus: LikeStatus.Like }]);
        expect(deck.port.loads()).toEqual(["a", "b"]);
    });

    it("re-liking a song scrolled back to writes nothing new", async () => {
        const deck = setup(["a", "b"]);
        await deck.session.start();
        await deck.session.like();
        await deck.session.previous();
        await deck.session.like();

        expect(deck.port.of("rate")).toHaveLength(1);
    });

    it("lets a song scrolled back to be re-rated", async () => {
        const deck = setup(["a", "b"]);
        await deck.session.start();
        await deck.session.dislike();
        await deck.session.previous();
        await deck.session.like();

        expect(deck.port.of("rate")).toEqual([
            { kind: "rate", songId: "a", likeStatus: LikeStatus.Dislike },
            { kind: "rate", songId: "a", likeStatus: LikeStatus.Like },
        ]);
        expect(deck.session.snapshot().summary).toMatchObject({ liked: 1, disliked: 0 });
    });

    it("the notification's thumbs act like the swipes", async () => {
        const deck = setup(["a", "b", "c"]);
        await deck.session.start();
        await deck.session.rateFromRemote(LikeStatus.Dislike);
        await deck.session.rateFromRemote(LikeStatus.Like);
        expect(deck.port.loads()).toEqual(["a", "b", "c"]);
        expect(deck.port.of("rate")).toHaveLength(2);
    });

    it("Love, Keep and From the start stay on the song", async () => {
        const deck = setup(["a", "b"]);
        await deck.session.start();
        await deck.session.love();
        await deck.session.keep();
        await deck.session.keep(); // one-way: a second press writes nothing
        await deck.session.fromStart();

        expect(deck.port.loads()).toEqual(["a"]);
        expect(deck.port.of("keep")).toEqual([{ kind: "keep", songId: "a" }]);
        expect(deck.port.of("seekTo")).toEqual([{ kind: "seekTo", seconds: 0 }]);
        expect(deck.session.snapshot()).toMatchObject({ songId: "a", likeStatus: LikeStatus.Love, kept: true });
    });

    it("pressing Love on a loved song takes the love back off", async () => {
        const deck = setup(["a"]);
        await deck.session.start();
        await deck.session.love();
        await deck.session.love();
        expect(deck.session.snapshot().likeStatus).toBe(LikeStatus.Neutral);
    });

    it("clearing a rating is not a verdict: an unheard song stays unheard", async () => {
        const deck = setup(["a", "b"]);
        await deck.session.start();
        await deck.session.rateFromRemote(LikeStatus.Neutral); // desktop's clear-rating shortcut
        await deck.session.settled();

        expect(deck.port.heard()).toEqual([]);
        expect(deck.port.of("rate")).toEqual([]);
        expect(deck.port.loads()).toEqual(["a"]);
    });

    it("flicks queued back to back each move one step", async () => {
        const deck = setup(["a", "b", "c", "d"]);
        await deck.session.start();
        await Promise.all([deck.session.next(), deck.session.next(), deck.session.dislike()]);
        expect(deck.port.loads()).toEqual(["a", "b", "c", "d"]);
    });
});

describe("quick skips survive leaving the deck (ShuffullApp#177)", () => {
    it("remembers each quick skip, and forgets a song once it is heard", async () => {
        const deck = setup(["a", "b", "c"]);
        await deck.session.start();
        expect(deck.port.stored()).toEqual([]);
        await deck.play(3);
        await deck.session.next(); // a: quick skip
        expect(deck.port.stored()).toEqual(["a"]);
        await deck.session.next(); // b: quick skip
        expect(deck.port.stored()).toEqual(["a", "b"]);
        await deck.session.previous(); // back to b, and this time it's heard
        await deck.play(25);
        expect(deck.port.stored()).toEqual(["a"]);
        // Every change written once: the opening (empty) list, a, a+b, a.
        expect(deck.port.remembered).toEqual([[], ["a"], ["a", "b"], ["a"]]);
    });

    it("deals a reopened deck's fresh songs first and the remembered ones last, from the top", async () => {
        // First sitting: skip a and b quickly, hear c, leave.
        const first = setup(["a", "b", "c", "d"]);
        await first.session.start();
        await first.session.next();
        await first.session.next();
        await first.play(25);
        expect(first.port.heard()).toEqual(["c"]);

        // The deck reopens over what is still unheard, with the list the device kept.
        const again = setup(["a", "b", "d"], first.port.stored());
        await again.session.start();
        expect(again.session.snapshot()).toMatchObject({ songId: "d", lap: 1, position: 1, total: 1 });
        await again.play(25);
        await again.session.next(); // d heard: end of lap 1

        expect(again.port.of("load")).toEqual([
            { kind: "load", songId: "d", start: "startPoint" },
            { kind: "load", songId: "a", start: "top" },
        ]);
        expect(again.session.snapshot()).toMatchObject({ songId: "a", lap: 2, total: 3, notice: { kind: "lap2", count: 2 } });
    });

    it("goes straight to lap 2 when only remembered songs are left, and a second quick skip counts as heard", async () => {
        const deck = setup(["a", "b"], ["a", "b"]);
        await deck.session.start();
        expect(deck.session.snapshot()).toMatchObject({ songId: "a", lap: 2, position: 1, total: 2, notice: { kind: "lap2", count: 2 } });
        expect(deck.port.of("load")).toEqual([{ kind: "load", songId: "a", start: "top" }]);

        await deck.session.next(); // a: quick skip again
        await deck.session.dislike(); // b: a verdict
        await flush();
        expect(deck.port.heard()).toEqual(["a", "b"]);
        expect(deck.session.snapshot().finished).toBe(true);
        expect(deck.port.stored()).toEqual([]);
    });

    it("puts a song back on the list when its heard stamp fails", async () => {
        const deck = setup(["a"], ["a"]);
        deck.port.markHeard = async () => { throw new Error("db busy"); };
        await deck.session.start();
        await deck.session.next(); // lap 2: a second quick skip, whose stamp fails
        await flush();
        // Not heard as far as the database knows, so the next deck must still deal it last.
        expect(deck.port.remembered).toEqual([["a"], [], ["a"]]);
    });

    it("drops remembered ids no longer in the deck the moment it opens", async () => {
        const deck = setup(["a", "b"], ["gone", "b"]);
        await deck.session.start();
        expect(deck.port.remembered).toEqual([["b"]]);
        expect(deck.session.snapshot()).toMatchObject({ songId: "a", lap: 1, total: 1 });
    });

    it("reads a missing or broken stored list as no list", () => {
        expect(parseQuickSkips(null)).toEqual([]);
        expect(parseQuickSkips("")).toEqual([]);
        expect(parseQuickSkips("{not json")).toEqual([]);
        expect(parseQuickSkips("{\"a\":1}")).toEqual([]);
        expect(parseQuickSkips("[\"a\",2,\"b\"]")).toEqual(["a", "b"]);
    });
});

// ShuffullApp#238. Songs a1..a6 are by artist x, o1.. by someone else; the third Dislike of x gives up on the rest.
describe("skipping an artist after three dislikes", () => {
    const mix = (n = 6, others = 2) => {
        const songIds: string[] = [];
        const artistOf: Record<string, string> = {};
        for (let i = 1; i <= n; i++) {
            songIds.push(`a${i}`);
            artistOf[`a${i}`] = "x";
        }
        for (let i = 1; i <= others; i++) {
            songIds.push(`o${i}`);
            artistOf[`o${i}`] = "y";
        }
        return { songIds: songIds.sort(), artistOf };
    };

    it("drops the rest of the artist on the third dislike, with a notice, and stamps them only once it closes", async () => {
        const { songIds, artistOf } = mix();
        const deck = setup(songIds, [], artistOf);
        await deck.session.start();
        await deck.session.dislike(); // a1
        await deck.session.dislike(); // a2
        expect(deck.session.snapshot().notice).toBeUndefined();
        await deck.session.dislike(); // a3: the third

        expect(deck.session.snapshot()).toMatchObject({
            songId: "o1", position: 4, total: 5, notice: { kind: "artistSkip", artists: ["Artist X"], count: 3 },
        });
        expect(deck.port.loads()).toEqual(["a1", "a2", "a3", "o1"]);
        await flush();
        expect(deck.port.heard()).toEqual(["a1", "a2", "a3"]);

        deck.session.dismissNotice();
        await flush();
        expect(deck.port.heard()).toEqual(["a1", "a2", "a3", "a4", "a5", "a6"]);
        expect(deck.session.snapshot().notice).toBeUndefined();

        await deck.session.next();
        await deck.session.next();
        expect(deck.port.loads()).toEqual(["a1", "a2", "a3", "o1", "o2", "o1"]); // lap 2 replays the quick skips only
    });

    it("needs the dislikes, not just heard songs", async () => {
        const { songIds, artistOf } = mix();
        const deck = setup(songIds, [], artistOf);
        await deck.session.start();
        await deck.session.dislike();
        await deck.session.dislike();
        await deck.play(25);
        await deck.session.next(); // a3: heard, no verdict
        expect(deck.session.snapshot()).toMatchObject({ songId: "a4", notice: undefined });
    });

    it("never skips an artist with a song kept in the mix", async () => {
        const { songIds, artistOf } = mix();
        const deck = setup(songIds, [], artistOf);
        await deck.session.start();
        await deck.session.keep(); // a1
        await deck.session.next();
        await deck.session.dislike();
        await deck.session.dislike();
        await deck.session.dislike(); // a4
        expect(deck.session.snapshot()).toMatchObject({ songId: "a5", notice: undefined });
    });

    it("Undo puts them back, and the deck won't offer that artist again", async () => {
        const { songIds, artistOf } = mix();
        const deck = setup(songIds, [], artistOf);
        await deck.session.start();
        await deck.session.dislike();
        await deck.session.dislike();
        await deck.session.dislike();

        await deck.session.undoArtistSkip();
        await flush();
        expect(deck.session.snapshot()).toMatchObject({ songId: "o1", position: 4, total: 8, notice: undefined });
        expect(deck.port.declinedLists).toEqual([["x"]]);
        expect(deck.port.heard()).toEqual(["a1", "a2", "a3"]);

        // The deck stepped over them on its way to o1, so they come back right after it.
        await deck.session.next();
        expect(deck.session.snapshot().songId).toBe("a4");
        await deck.session.dislike(); // a fourth dislike: no new offer
        expect(deck.session.snapshot()).toMatchObject({ songId: "a5", notice: undefined });
    });

    it("leaves a quick skip taken back for lap 2 to replay, once", async () => {
        const { songIds, artistOf } = mix(4, 1);
        const deck = setup(songIds, [], artistOf);
        await deck.session.start();
        await deck.session.next(); // a1: quick skip, waits for lap 2
        await deck.session.dislike(); // a2
        await deck.session.dislike(); // a3
        await deck.session.dislike(); // a4: the third. a1 goes with it.
        expect(deck.session.snapshot()).toMatchObject({ songId: "o1", position: 4, total: 4, notice: { kind: "artistSkip", count: 1 } });

        await deck.session.undoArtistSkip();
        expect(deck.session.snapshot()).toMatchObject({ songId: "o1", position: 5, total: 5 });
        await deck.session.next(); // o1: quick skip, end of lap 1
        expect(deck.session.snapshot()).toMatchObject({ songId: "a1", lap: 2, notice: { kind: "lap2", count: 2 } });
        expect(deck.port.of("load").filter(c => c.kind === "load" && c.songId === "a1")).toEqual([
            { kind: "load", songId: "a1", start: "startPoint" },
            { kind: "load", songId: "a1", start: "top" },
        ]);
    });

    it("puts the songs back if the user likes one of the artist's before the notice closes", async () => {
        const { songIds, artistOf } = mix();
        const deck = setup(songIds, [], artistOf);
        await deck.session.start();
        await deck.session.dislike();
        await deck.session.dislike();
        await deck.session.dislike(); // a3: the third
        await deck.session.previous(); // over a4..a6, back to a3
        await deck.session.like(); // a3 after all

        expect(deck.session.snapshot()).toMatchObject({ songId: "a4", notice: undefined, total: 8 });
        deck.session.dismissNotice();
        deck.session.close();
        await flush();
        expect(deck.port.heard()).toEqual(["a1", "a2", "a3"]);
        expect(deck.port.declinedLists).toEqual([]); // not a decline: three more dislikes would skip again
    });

    it("skips them from the start in a mix that already gave up on the artist", async () => {
        const { songIds, artistOf } = mix(5, 1);
        const deck = setup(songIds.filter(id => !["a1", "a2", "a3"].includes(id)), [], artistOf);
        deck.port.calls.push(...["a1", "a2", "a3"].map(songId => ({ kind: "rate" as const, songId, likeStatus: LikeStatus.Dislike })));
        await deck.session.start();

        expect(deck.session.snapshot()).toMatchObject({ songId: "o1", position: 1, total: 1, notice: { kind: "artistSkip", count: 2 } });
        expect(deck.port.loads()).toEqual(["o1"]);
    });

    it("finishes when nothing else is left, keeps the notice over the summary, and Undo plays on", async () => {
        const { songIds, artistOf } = mix(5, 0);
        const deck = setup(songIds, [], artistOf);
        await deck.session.start();
        await deck.session.dislike();
        await deck.session.dislike();
        await deck.session.dislike();

        expect(deck.session.snapshot()).toMatchObject({
            finished: true, notice: { kind: "artistSkip", count: 2 },
            summary: { disliked: 3, artistSkipped: 2, unheard: 0 },
        });

        await deck.session.undoArtistSkip();
        expect(deck.session.snapshot()).toMatchObject({ finished: false, songId: "a4", summary: { artistSkipped: 0, unheard: 2 } });
        expect(deck.port.loads().at(-1)).toBe("a4");
    });

    it("closing the deck lets the skip stand", async () => {
        const { songIds, artistOf } = mix(4, 1);
        const deck = setup(songIds, [], artistOf);
        await deck.session.start();
        await deck.session.dislike();
        await deck.session.dislike();
        await deck.session.dislike();

        deck.session.close();
        await flush();
        expect(deck.port.heard()).toEqual(["a1", "a2", "a3", "a4"]);
        await deck.session.undoArtistSkip(); // too late: nothing to undo
        expect(deck.port.declinedLists).toEqual([]);
    });

    it("plays on when the lookup fails", async () => {
        const { songIds, artistOf } = mix();
        const deck = setup(songIds, [], artistOf);
        deck.port.artistLookupFails = true;
        await deck.session.start();
        await deck.session.dislike();
        await deck.session.dislike();
        await deck.session.dislike();
        expect(deck.session.snapshot()).toMatchObject({ songId: "a4", notice: undefined });
    });

    it("leaves skipped songs out of the quick-skip list, and Back steps over them", async () => {
        const { songIds, artistOf } = mix(5, 1);
        const deck = setup(songIds, [], artistOf);
        await deck.session.start();
        await deck.session.dislike(); // a1
        await deck.session.next(); // a2: quick skip
        expect(deck.port.stored()).toEqual(["a2"]);
        await deck.session.dislike(); // a3
        await deck.session.dislike(); // a4: the third. a2 and a5 go.
        expect(deck.port.stored()).toEqual([]);
        expect(deck.session.snapshot()).toMatchObject({ songId: "o1", notice: { kind: "artistSkip", count: 2 } });
        await deck.session.previous(); // over a5
        expect(deck.session.snapshot().songId).toBe("a4");
    });
});

describe("an empty deck", () => {
    it("is finished from the start and loads nothing", async () => {
        const deck = setup([]);
        await deck.session.start();
        expect(deck.session.snapshot()).toMatchObject({ finished: true, total: 0 });
        expect(deck.port.calls).toEqual([]);
    });
});

// The care point from the hub CLAUDE.md, run through the real queries: what the playlist screen and the delete purge
// see after a deck session.
describe("against the real database", () => {
    const USER = "u1";
    const SERVER_SEED = new Date(-62135596800000); // DateTime.MinValue: a never-played UserSong from the site
    let db: GenericDb;

    beforeEach(async () => {
        const drizzleDb = drizzle(new Database(":memory:"));
        migrate(drizzleDb, { migrationsFolder: path.resolve(__dirname, "../app/services/db/drizzle") });
        db = drizzleDb as unknown as GenericDb;
        await db.insert(userTable).values({ userId: USER, username: "max", version: new Date(), isCurator: false });
        await db.insert(playlistTable).values([{
            playlistId: "mix", userId: USER, name: "mix", percentUntilReplayable: 0.9, version: new Date(), isExploratory: true,
        }]);
        for (const songId of ["a", "b", "c", "d"]) {
            await db.insert(songTable).values({ songId, name: songId, fileExtension: "mp3", fileHash: `hash-${songId}`, exploratory: true });
            await db.insert(playlistSongTable).values([{ playlistSongId: `mix-${songId}`, playlistId: "mix", songId }]);
        }
        // a and b arrived with a seeded UserSong, c and d with none: both shapes must stay unheard.
        for (const songId of ["a", "b"]) {
            await db.insert(userSongTable).values([{ userId: USER, songId, lastPlayed: SERVER_SEED, version: SERVER_SEED, likeStatus: 0 }]);
        }
    });

    async function rowStates(): Promise<Record<string, AuditionRowState>> {
        const states: Record<string, AuditionRowState> = {};
        for (const row of await getPlaylistSongStates(db, USER, "mix")) {
            states[row.songId] = deriveAuditionRowState(row.exploratory, (row.likeStatus ?? LikeStatus.Neutral) as LikeStatus, row.lastPlayed);
        }
        return states;
    }

    function realPort(): AuditionPort {
        let stamp = Date.parse("2026-10-31T03:00:00Z");
        return {
            load: async () => undefined,
            endListen: async () => undefined,
            resume: async () => undefined,
            pause: async () => undefined,
            seekTo: async () => undefined,
            rate: async (songId, likeStatus) => { await recordLikeStatus(db, USER, songId, likeStatus); },
            keep: async songId => { await recordKeep(db, USER, songId); },
            markHeard: async songId => { await recordPlayed(db, USER, songId, new Date(stamp += 1000)); },
            prefetch: () => undefined,
            inForeground: () => true,
            rememberQuickSkips: () => undefined,
            findArtistSkips: () => getArtistSkips(db, USER, "mix"),
            declineArtistSkips: () => undefined,
        };
    }

    async function addArtistSongs() {
        await db.insert(artistTable).values([{ artistId: "x", name: "Artist X" }, { artistId: "y", name: "Artist Y" }]);
        for (const songId of ["e", "f"]) {
            await db.insert(songTable).values({ songId, name: songId, fileExtension: "mp3", fileHash: `hash-${songId}`, exploratory: true });
            await db.insert(playlistSongTable).values([{ playlistSongId: `mix-${songId}`, playlistId: "mix", songId }]);
        }
        await db.insert(songArtistTable).values(
            ["a", "b", "c", "d", "e"].map(songId => ({ songArtistId: `sa-${songId}`, songId, artistId: "x" }))
                .concat([{ songArtistId: "sa-f", songId: "f", artistId: "y" }]),
        );
    }

    it("finds an artist given up on in the mix, and only in an audition mix (ShuffullApp#238)", async () => {
        await addArtistSongs();
        for (const songId of ["a", "b"]) {
            await recordLikeStatus(db, USER, songId, LikeStatus.Dislike);
        }
        expect(await getArtistSkips(db, USER, "mix")).toEqual([]);

        await recordLikeStatus(db, USER, "c", LikeStatus.Dislike);
        await recordPlayed(db, USER, "d", new Date("2026-10-30T10:00:00Z"));
        expect(await getArtistSkips(db, USER, "mix")).toEqual([{ artistId: "x", name: "Artist X", songIds: ["e"] }]);
        expect(await getArtistSkips(db, USER, "mix", new Set(["x"]))).toEqual([]);

        await db.update(playlistTable).set({ isExploratory: false });
        expect(await getArtistSkips(db, USER, "mix")).toEqual([]);
    });

    it("outside the deck, stamps the rest of the artist heard on the dislike that reaches the bar, and only then", async () => {
        await addArtistSongs();
        const at = new Date("2026-12-04T08:00:00Z");
        for (const songId of ["a", "b"]) {
            await recordLikeStatus(db, USER, songId, LikeStatus.Dislike);
            expect(await skipArtistsAfterDislike(db, USER, "mix", songId, new Set(), at)).toEqual([]);
        }
        await recordLikeStatus(db, USER, "c", LikeStatus.Dislike);

        // Taken back in the deck on this device: left alone.
        expect(await skipArtistsAfterDislike(db, USER, "mix", "c", new Set(["x"]), at)).toEqual([]);
        expect(await skipArtistsAfterDislike(db, USER, "mix", "c", new Set(), at)).toEqual([
            { artistId: "x", name: "Artist X", songIds: ["d", "e"] },
        ]);
        expect(await rowStates()).toMatchObject({ d: "heard", e: "heard", f: "unheard" });
        const stamped = (await getRequests(db, USER)).filter(r => r.requestType === RequestType.UpdateSongLastPlayed);
        expect(stamped.map(r => r.songId).sort()).toEqual(["d", "e"]);
    });

    it("outside the deck, leaves an artist already past the bar alone (a skip taken back on another device)", async () => {
        await addArtistSongs();
        for (const songId of ["a", "b", "c", "d"]) {
            await recordLikeStatus(db, USER, songId, LikeStatus.Dislike);
        }
        expect(await skipArtistsAfterDislike(db, USER, "mix", "d", new Set(), new Date())).toEqual([]);
        expect((await rowStates()).e).toBe("unheard");
    });

    it("deals out the unheard songs in playlist order", async () => {
        await recordPlayed(db, USER, "b", new Date("2026-10-30T10:00:00Z"));
        expect(await getAuditionDeckSongIds(db, USER, "mix")).toEqual(["a", "c", "d"]);
    });

    it("leaves a quickly flicked, un-verdicted song unheard: nothing a purge could take", async () => {
        let ms = 0;
        const session = new AuditionSession(await getAuditionDeckSongIds(db, USER, "mix"), realPort(), () => ms);
        await session.start();

        // a: flicked past after 2 s. c: after 19.9 s - still under the bar.
        session.onPlaybackState(true);
        ms += 2_000;
        session.tick(200, true, "a");
        await session.next();
        // b: played past the bar.
        session.onPlaybackState(true);
        ms += 20_000;
        session.tick(200, true, "b");
        await session.next();
        session.onPlaybackState(true);
        ms += 19_900;
        session.tick(200, true, "c");
        await session.next();
        // markHeard is fire-and-forget inside the deck; let its writes land.
        await session.settled();

        expect(await rowStates()).toEqual({ a: "unheard", b: "heard", c: "unheard", d: "unheard" });
        // No lastPlayed write was queued for the server for a, c or d either.
        const lastPlayedRows = (await getRequests(db, USER)).filter(r => r.requestType === RequestType.UpdateSongLastPlayed);
        expect(lastPlayedRows.map(r => r.songId)).toEqual(["b"]);
        // And the next deck deals them out again.
        expect(await getAuditionDeckSongIds(db, USER, "mix")).toEqual(["a", "c", "d"]);
    });

    // A Keep's queued row is the weak re-tag row, which the outbox sends to /songs/keep (ShuffullApp#90).
    it("records verdicts through the normal paths: one Like re-tag, a Keep, a Dislike", async () => {
        const session = new AuditionSession(await getAuditionDeckSongIds(db, USER, "mix"), realPort(), () => 0);
        await session.start();
        await session.like();
        await session.keep();
        await session.next();
        await session.dislike();
        // markHeard is fire-and-forget inside the deck; let its writes land.
        await session.settled();

        expect(await rowStates()).toMatchObject({ a: "liked", b: "kept", c: "heard", d: "unheard" });
        const requests = await getRequests(db, USER);
        expect(requests.filter(r => r.requestType === RequestType.SongRetag).map(r => [r.songId, r.payload])).toEqual([
            ["a", { model: "strong" }],
            ["b", { model: "weak" }],
        ]);
    });
});
