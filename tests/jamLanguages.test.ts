import { describe, it, expect } from "vitest";
import { FilterItem } from "@/app/services/genre-jam/filterChips";
import { languageNote, switchLanguageMode, tapLanguage } from "@/app/services/genre-jam/languageChips";

/** ShuffullApp#249: the Jam Builder's Languages section and its Any / Only switch. */
const langs = (en: FilterItem["status"], ja: FilterItem["status"], inst: FilterItem["status"] = "none"): FilterItem[] => [
    { id: "en", name: "English", status: en },
    { id: "ja", name: "Japanese", status: ja },
    { id: "inst", name: "Instrumental", status: inst },
];

describe("switching the Languages section between Any and Only", () => {
    it("to Only: Instrumental is picked for you, picks stay, and excludes are dropped", () => {
        expect(switchLanguageMode(langs("include", "exclude"), true)).toEqual(langs("include", "none", "include"));
    });

    it("back to Any: picks stay exactly as they were", () => {
        const only = langs("include", "none", "none");
        expect(switchLanguageMode(only, false)).toEqual(only);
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
