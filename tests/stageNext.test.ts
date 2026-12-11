import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
    isStagedAlready, movedOnWhileAway, planStage, RestartTracks, samePlan, shouldAdopt, StageInput, StagedTrack,
} from "@/app/tools/stageNext";

/**
 * ShuffullApp#242: with the screen off, the phone could sleep in the gap between one song ending and JS loading the
 * next, so the music stopped. The next song is now staged in the native player ahead of time. The risk this carries
 * is the player moving on to something skip() would NOT have played, so each "stage nothing" case below is one where
 * skip() decides differently at the moment (history, an audition mix's end, no lookahead).
 */

const base: StageInput = {
    platform: "android",
    lookaheadEnabled: true,
    auditionOpen: false,
    auditionInProgress: false,
    activeSongId: "now",
    loadedTrackId: "now",
    queue: [],
    hasForwardHistory: false,
    reservedPicks: ["pick1", "pick2"],
};

describe("planStage", () => {
    it("stages the first reserved pick, which skip() would take", () => {
        expect(planStage(base)).toEqual({ songId: "pick1", from: "pick" });
    });

    it("stages the first queued song ahead of any pick, as skip() takes the queue first", () => {
        expect(planStage({ ...base, queue: ["q1", "q2"] })).toEqual({ songId: "q1", from: "queue" });
    });

    it("stages a queued song even with forward history, since the queue wins over history", () => {
        expect(planStage({ ...base, queue: ["q1"], hasForwardHistory: true })).toEqual({ songId: "q1", from: "queue" });
    });

    it("stages nothing with forward history: skip() replays it, from its saved position", () => {
        expect(planStage({ ...base, hasForwardHistory: true })).toBeUndefined();
    });

    it("stages nothing without a reserved pick: skip() would shuffle at the moment", () => {
        expect(planStage({ ...base, reservedPicks: [] })).toBeUndefined();
    });

    it("stages nothing with the lookahead off", () => {
        expect(planStage({ ...base, lookaheadEnabled: false })).toBeUndefined();
    });

    it("stages nothing off Android", () => {
        expect(planStage({ ...base, platform: "ios" })).toBeUndefined();
        expect(planStage({ ...base, platform: "web" })).toBeUndefined();
    });

    it("stages nothing in audition mode, or in an audition mix that may stop at its end", () => {
        expect(planStage({ ...base, auditionOpen: true })).toBeUndefined();
        expect(planStage({ ...base, auditionInProgress: true })).toBeUndefined();
    });

    it("stages nothing when the player holds some other track than the app's current song", () => {
        expect(planStage({ ...base, loadedTrackId: "other" })).toBeUndefined();
        expect(planStage({ ...base, loadedTrackId: undefined })).toBeUndefined();
        expect(planStage({ ...base, activeSongId: undefined, loadedTrackId: undefined })).toBeUndefined();
    });

    it("never stages the song already playing", () => {
        expect(planStage({ ...base, reservedPicks: ["now"] })).toBeUndefined();
        expect(planStage({ ...base, queue: ["now"] })).toBeUndefined();
    });
});

describe("isStagedAlready", () => {
    const staged: StagedTrack = { songId: "pick1", from: "pick", isLocal: false };

    it("leaves a matching staged track alone", () => {
        expect(isStagedAlready(staged, { songId: "pick1", from: "pick" }, false)).toBe(true);
    });

    it("restages once the song's file is on the phone, so it doesn't stream", () => {
        expect(isStagedAlready(staged, { songId: "pick1", from: "pick" }, true)).toBe(false);
    });

    it("restages for another song, or the same song now from the queue", () => {
        expect(isStagedAlready(staged, { songId: "pick2", from: "pick" }, false)).toBe(false);
        expect(isStagedAlready(staged, { songId: "pick1", from: "queue" }, false)).toBe(false);
        expect(isStagedAlready(undefined, { songId: "pick1", from: "pick" }, false)).toBe(false);
    });
});

describe("shouldAdopt", () => {
    const staged: StagedTrack = { songId: "next", from: "pick", isLocal: true };
    const state = { activeSongId: "now", staged, auditionOpen: false };

    it("adopts the player moving from the current song on to the staged one", () => {
        expect(shouldAdopt({ trackId: "next", lastTrackId: "now" }, state)).toBe(true);
    });

    it("ignores the repeat event once the song is adopted", () => {
        expect(shouldAdopt({ trackId: "next", lastTrackId: "now" }, { ...state, activeSongId: "next" })).toBe(false);
    });

    it("ignores a track JS loaded itself (a skip clears what was staged)", () => {
        expect(shouldAdopt({ trackId: "next", lastTrackId: undefined }, { ...state, staged: undefined })).toBe(false);
        expect(shouldAdopt({ trackId: "other", lastTrackId: "now" }, state)).toBe(false);
    });

    it("ignores a change that didn't come from the current song", () => {
        expect(shouldAdopt({ trackId: "next", lastTrackId: "older" }, state)).toBe(false);
    });

    it("ignores everything in audition mode", () => {
        expect(shouldAdopt({ trackId: "next", lastTrackId: "now" }, { ...state, auditionOpen: true })).toBe(false);
    });
});

describe("samePlan", () => {
    it("matches the same song from the same source, and nothing with nothing", () => {
        expect(samePlan({ songId: "a", from: "pick" }, { songId: "a", from: "pick" })).toBe(true);
        expect(samePlan(undefined, undefined)).toBe(true);
    });

    it("tells apart another song, another source, or a plan gone", () => {
        expect(samePlan({ songId: "a", from: "pick" }, { songId: "b", from: "pick" })).toBe(false);
        expect(samePlan({ songId: "a", from: "pick" }, { songId: "a", from: "queue" })).toBe(false);
        expect(samePlan({ songId: "a", from: "pick" }, undefined)).toBe(false);
    });
});

describe("movedOnWhileAway", () => {
    const away: RestartTracks = {
        recordedSongId: "finished",
        loadedTrackId: "next",
        previousTrackId: "finished",
        auditionOpen: false,
        auditionInProgress: false,
    };

    it("adopts the staged song the player moved on to while JS was gone", () => {
        expect(movedOnWhileAway(away)).toBe(true);
    });

    it("leaves the recorded song alone while the player is still on it", () => {
        expect(movedOnWhileAway({ ...away, loadedTrackId: "finished", previousTrackId: undefined })).toBe(false);
    });

    it("leaves a track that didn't follow the recorded song, such as an audition deck song", () => {
        expect(movedOnWhileAway({ ...away, previousTrackId: undefined })).toBe(false);
        expect(movedOnWhileAway({ ...away, previousTrackId: "other" })).toBe(false);
    });

    it("leaves audition mode, and a cold start with nothing loaded or recorded, alone", () => {
        expect(movedOnWhileAway({ ...away, auditionOpen: true })).toBe(false);
        expect(movedOnWhileAway({ ...away, auditionInProgress: true })).toBe(false);
        expect(movedOnWhileAway({ ...away, loadedTrackId: undefined })).toBe(false);
        expect(movedOnWhileAway({ ...away, recordedSongId: undefined })).toBe(false);
    });
});

// mediaManager imports native modules and can't load here, so its wiring is checked as text.
const source = readFileSync(path.resolve(__dirname, "../app/services/media-manager/mediaManager.ts"), "utf8");

function body(name: string): string {
    const start = source.indexOf(`function ${name}(`);
    expect(start, `${name} not found`).toBeGreaterThan(-1);
    const next = source.indexOf("\nfunction ", start + 1);
    const nextAsync = source.indexOf("\nasync function ", start + 1);
    const nextExport = source.indexOf("\nexport ", start + 1);
    const ends = [next, nextAsync, nextExport].filter(i => i > -1);
    return source.slice(start, Math.min(...ends));
}

describe("mediaManager wiring (ShuffullApp#242)", () => {
    it("adopts the staged song when the player moves on to it by itself", () => {
        expect(source).toContain("Event.PlaybackActiveTrackChanged");
        expect(body("adoptStagedLocked")).toContain("shouldAdopt(");
    });

    it("stages after each lookahead refresh, taking the transport lock only for the swap", () => {
        const refresh = body("refreshLookaheadOnce");
        expect(refresh).toContain("await stageNext()");
        // With the lookahead off, what is staged comes down before the prefetcher can drop its file.
        expect(refresh.indexOf("await stageNext()")).toBeLessThan(refresh.indexOf("prefetcher.want([])"));
        const stage = body("stageNext");
        expect(stage).toContain("transportLock.run(");
        expect(stage).toContain("samePlan(");
        expect(stage.indexOf("isShuffleEligible(")).toBeLessThan(stage.indexOf("transportLock.run("));
        expect(stage.indexOf("resolveTrack(")).toBeLessThan(stage.indexOf("transportLock.run("));
        expect(body("currentStagePlan")).toContain("planStage(");
    });

    it("moves past a staged pick that may no longer play, and restages when a song changes", () => {
        const adopt = body("adoptMovedOnLocked");
        expect(adopt).toContain("isShuffleEligible(");
        expect(adopt).toContain("skipLocked(");
        expect(body("adoptStagedLocked")).toContain("adoptMovedOnLocked(");
        expect(body("watchSongStateForStaging")).toContain("useSongStateRevision.subscribe(");
        expect(body("setup")).toContain("watchSongStateForStaging()");
    });

    it("adopts the song a player moved on to while JS was restarting", () => {
        expect(body("setup")).toContain("transportLock.run(adoptAfterRestartLocked)");
        const restart = body("adoptAfterRestartLocked");
        expect(restart).toContain("movedOnWhileAway(");
        expect(restart).toContain("adoptMovedOnLocked(");
        // After a restart the in-memory queue is empty, so a play-next song can't be told from a pick: no scope check.
        expect(restart).toMatch(/adoptMovedOnLocked\([\s\S]*?\}, false\)/);
    });

    it("takes a song off the queue the same way for a skip and for an adopted song", () => {
        expect(body("skipLocked")).toContain("takeFromQueue(");
        expect(body("adoptMovedOnLocked")).toContain("takeFromQueue(");
    });

    it("forgets what was staged whenever the player's tracks are cleared", () => {
        expect(body("clearSong")).toContain("staged = undefined");
    });

    it("starts an adopted song without loading it again", () => {
        const start = body("startNewSong");
        expect(start).toContain("adoptLoadedTrack(");
        expect(start).toContain("loadTrack(");
    });

    it("holds a wake lock while JS moves on after a song ends", () => {
        expect(source).toContain("TrackPlayer.acquireWakeLock()");
        expect(source).toContain("TrackPlayer.abandonWakeLock()");
    });
});
