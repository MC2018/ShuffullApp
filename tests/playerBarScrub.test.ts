import { describe, it, expect } from "vitest";
import { formatPlaybackTime, progressFraction, scrubTarget } from "@/app/tools/playerBarScrub";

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
