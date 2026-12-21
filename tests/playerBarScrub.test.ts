import { describe, it, expect } from "vitest";
import { fireHold, moveHold, progressFraction, releaseHold, scrubTarget, startHold } from "@/app/tools/playerBarScrub";
import { formatPlaybackTime } from "@/app/tools/playbackTime";

describe("progressFraction", () => {
    it("is the share of the song played", () => {
        expect(progressFraction(52, 208)).toBe(0.25);
    });

    it("is 0 while the length isn't known yet", () => {
        expect(progressFraction(12, 0)).toBe(0);
        expect(progressFraction(12, NaN)).toBe(0);
    });

    it("never runs past either end", () => {
        expect(progressFraction(-3, 200)).toBe(0);
        expect(progressFraction(210, 200)).toBe(1);
    });
});

describe("scrubTarget", () => {
    it("starts where the song is", () => {
        expect(scrubTarget(95, 0, 250, 208)).toBe(95);
    });

    it("moves through the whole song across the whole track", () => {
        expect(scrubTarget(0, 250, 250, 208)).toBe(208);
        expect(scrubTarget(100, 125, 250, 200)).toBe(200);
        expect(scrubTarget(100, -125, 250, 200)).toBe(0);
    });

    it("stops at the start and the end", () => {
        expect(scrubTarget(10, -500, 250, 200)).toBe(0);
        expect(scrubTarget(190, 500, 250, 200)).toBe(200);
    });

    it("stays put before the track has been measured", () => {
        expect(scrubTarget(60, 80, 0, 200)).toBe(60);
    });

    it("lands on 0 when the length isn't known", () => {
        expect(scrubTarget(60, 80, 250, 0)).toBe(0);
    });
});

describe("a press on the song area", () => {
    const TRACK = 200;

    it("opens Now Playing on a quick tap", () => {
        expect(releaseHold(startHold(50, 10), 50, TRACK, "a")).toEqual({ kind: "open" });
    });

    it("still counts as a tap after a small wobble", () => {
        const { hold } = moveHold(startHold(50, 10), 56, 14, TRACK);
        expect(hold.cancelled).toBe(false);
        expect(releaseHold(hold, 56, TRACK, "a")).toEqual({ kind: "open" });
    });

    it("does nothing at all after a swipe, even if the hold time then passes", () => {
        const { hold } = moveHold(startHold(50, 10), 50, 40, TRACK);
        expect(hold.cancelled).toBe(true);
        const fired = fireHold(hold, 30, 200, "a");
        expect(fired.scrub).toBeUndefined();
        expect(releaseHold(fired, 50, TRACK, "a")).toEqual({ kind: "nothing" });
    });

    it("scrubs from where the song was when the hold fired, with no jump", () => {
        const fired = fireHold(startHold(50, 10), 30, 200, "a");
        const still = moveHold(fired, 50, 10, TRACK);
        expect(still.scrubAt).toBe(30);
        const slid = moveHold(still.hold, 100, 30, TRACK);
        expect(slid.scrubAt).toBe(80);
        expect(releaseHold(slid.hold, 100, TRACK, "a")).toEqual({ kind: "seek", to: 80 });
    });

    it("measures the drag from where the finger rested when the hold fired", () => {
        const { hold } = moveHold(startHold(50, 10), 58, 10, TRACK);
        const fired = fireHold(hold, 30, 200, "a");
        expect(moveHold(fired, 58, 10, TRACK).scrubAt).toBe(30);
    });

    it("moves freely once scrubbing: no swipe cancel past the tolerance", () => {
        const fired = fireHold(startHold(50, 10), 30, 200, "a");
        const { hold, scrubAt } = moveHold(fired, 50, 200, TRACK);
        expect(hold.cancelled).toBe(false);
        expect(scrubAt).toBe(30);
    });

    it("falls back to a tap when the song's length isn't known", () => {
        const fired = fireHold(startHold(50, 10), 30, 0, "a");
        expect(fired.scrub).toBeUndefined();
        expect(releaseHold(fired, 150, TRACK, "a")).toEqual({ kind: "open" });
    });

    it("seeks nothing when the song changed mid-hold", () => {
        const fired = fireHold(startHold(50, 10), 30, 200, "a");
        expect(releaseHold(fired, 100, TRACK, "b")).toEqual({ kind: "nothing" });
    });
});

describe("formatPlaybackTime", () => {
    it("formats minutes and padded seconds", () => {
        expect(formatPlaybackTime(95.7)).toBe("1:35");
        expect(formatPlaybackTime(600)).toBe("10:00");
    });

    it("shows 0:00 for nonsense", () => {
        expect(formatPlaybackTime(-1)).toBe("0:00");
        expect(formatPlaybackTime(Infinity)).toBe("0:00");
    });
});
