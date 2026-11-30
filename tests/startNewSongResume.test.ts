import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { selectNextSong } from "@/app/tools/shuffle";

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

describe("a one-song scope (ShuffullApp#232)", () => {
    it("has the shuffle pick the same song again once it has played", () => {
        expect(selectNextSong([{ songId: "only", lastPlayed: 1_700_000_000_000 }])).toBe("only");
    });

    it("starts that pick fresh: startNewSong resumes only a history row its caller passes", () => {
        // The fallback to the current row is what made the same song "resume" at its end, end at once and loop.
        const body = functionBody(mediaManagerSource, "startNewSong");
        expect(body).not.toContain("getCurrentlyPlayingSong");
    });
});
