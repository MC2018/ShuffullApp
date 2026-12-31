import { describe, it, expect, vi } from "vitest";
import { GenreJam } from "@/app/services/db/models";
import { FilterItem } from "@/app/services/genre-jam/filterChips";
import {
    EMPTY_SWITCH_MEMO,
    forgetSwitch,
    languageNote,
    switchLanguageMode,
    tapLanguage,
} from "@/app/services/genre-jam/languageChips";

/** ShuffullApp#249: the Jam Builder's Languages section and its Any / Only switch. */
const langs = (en: FilterItem["status"], ja: FilterItem["status"], inst: FilterItem["status"] = "none"): FilterItem[] => [
    { id: "en", name: "English", status: en },
    { id: "ja", name: "Japanese", status: ja },
    { id: "inst", name: "Instrumental", status: inst },
];

describe("switching the Languages section between Any and Only", () => {
    it("to Only: Instrumental is picked for you, picks stay, and excludes are dropped", () => {
        expect(switchLanguageMode(langs("include", "exclude"), true, EMPTY_SWITCH_MEMO).items).toEqual(
            langs("include", "none", "include"),
        );
    });

    it("to Only and straight back: the jam is as it was, not instrumentals only", () => {
        for (const before of [langs("none", "none"), langs("include", "exclude"), langs("none", "exclude", "exclude")]) {
            const only = switchLanguageMode(before, true, EMPTY_SWITCH_MEMO);
            expect(switchLanguageMode(only.items, false, only.memo).items).toEqual(before);
        }
    });

    it("back to Any: an Instrumental the user had picked themselves stays picked", () => {
        const before = langs("include", "none", "include");
        const only = switchLanguageMode(before, true, EMPTY_SWITCH_MEMO);
        expect(switchLanguageMode(only.items, false, only.memo).items).toEqual(before);
    });

    it("back to Any: a chip tapped while in Only stays as the user left it", () => {
        const only = switchLanguageMode(langs("include", "exclude"), true, EMPTY_SWITCH_MEMO);
        // Tap Instrumental off and on again, and pick Japanese: both are now the user's choices.
        let items = tapLanguage(tapLanguage(only.items, "inst", true), "inst", true);
        items = tapLanguage(items, "ja", true);
        const memo = forgetSwitch(forgetSwitch(only.memo, "inst"), "ja");
        expect(switchLanguageMode(items, false, memo).items).toEqual(langs("include", "include", "include"));
    });

    it("back to Any from a jam saved in Only mode: picks stay exactly as they were", () => {
        const saved = langs("include", "none", "include");
        expect(switchLanguageMode(saved, false, EMPTY_SWITCH_MEMO).items).toEqual(saved);
    });
});

describe("tapping a language chip", () => {
    it("in Only mode toggles picked / not picked, never exclude", () => {
        const once = tapLanguage(langs("none", "none"), "en", true);
        expect(once).toEqual(langs("include", "none"));
        expect(tapLanguage(once, "en", true)).toEqual(langs("none", "none"));
    });

    it("in Any mode cycles none, include, exclude as before", () => {
        const once = tapLanguage(langs("none", "none"), "ja", false);
        const twice = tapLanguage(once, "ja", false);
        expect([once[1].status, twice[1].status, tapLanguage(twice, "ja", false)[1].status]).toEqual(["include", "exclude", "none"]);
    });
});

describe("the caption under the section", () => {
    it("says Only with nothing picked filters nothing yet", () => {
        expect(languageNote(langs("none", "none"), true)).toMatch(/any language plays/);
    });

    it("spells out that mixed and untagged songs are skipped once a language is picked", () => {
        expect(languageNote(langs("include", "none"), true)).toMatch(/Mixed songs .* no language tag are skipped/);
    });
});

describe("the jam card summary", () => {
    it("names an Only jam's languages, and says nothing about an Any jam's", async () => {
        vi.doMock("expo-router", () => ({ router: { push: () => {} } }));
        vi.doMock("@/app/services/media-manager", () => ({ MediaManager: {} }));
        const { jamSummary } = await import("@/app/services/genre-jam");
        const jam = (languagesOnly: boolean, languageIds: string[]) =>
            ({ whitelists: { languageIds }, languagesOnly }) as unknown as GenreJam;

        expect(jamSummary(jam(true, ["en", "inst"]))).toBe("only 2 languages");
        expect(jamSummary(jam(true, ["en"]))).toBe("only 1 language");
        expect(jamSummary(jam(false, ["en", "inst"]))).toBe("Tap to play");
        expect(jamSummary(jam(true, []))).toBe("Tap to play");
    });

    it("leads with the song count once it's known, which replaces Tap to play (ShuffullApp#258)", async () => {
        vi.doMock("expo-router", () => ({ router: { push: () => {} } }));
        vi.doMock("@/app/services/media-manager", () => ({ MediaManager: {} }));
        const { jamSummary } = await import("@/app/services/genre-jam");
        const jam = (moodIds: string[]) => ({ whitelists: { moodIds } }) as unknown as GenreJam;

        expect(jamSummary(jam(["m1", "m2"]), 1204)).toBe("1,204 songs · 2 moods");
        expect(jamSummary(jam([]), 1)).toBe("1 song");
        expect(jamSummary(jam([]), 0)).toBe("0 songs");
    });
});
