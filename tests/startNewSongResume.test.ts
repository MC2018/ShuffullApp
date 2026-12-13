import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// mediaManager imports native modules and can't load here, so startNewSong is checked as text.
const mediaManagerSource = readFileSync(
    path.resolve(__dirname, "../app/services/media-manager/mediaManager.ts"),
    "utf8",
);

function functionBody(source: string, name: string): string {
    const start = source.indexOf(`async function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const next = source.indexOf("\nasync function ", start + 1);
    const nextExport = source.indexOf("\nexport ", start + 1);
    const ends = [next, nextExport].filter(i => i > -1);
    return source.slice(start, ends.length ? Math.min(...ends) : undefined);
}

// The shuffle re-picks the only song of a one-song pool (shuffle.test.ts, "handles a single-song pool").
describe("a one-song scope (ShuffullApp#232)", () => {
    it("starts that pick fresh: startNewSong resumes only a history row its caller passes", () => {
        // The fallback to the current row is what made the same song "resume" at its end, end at once and loop.
        const body = functionBody(mediaManagerSource, "startNewSong");
        expect(body).not.toContain("getCurrentlyPlayingSong");
    });
});
