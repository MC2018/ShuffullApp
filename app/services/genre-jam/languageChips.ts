// The Jam Builder's Languages section, kept free of React so it can be tested.
//
// "Any" mode is the usual include/exclude: a song plays if it has at least one included language and none of the
// excluded ones. "Only" mode (jam.languagesOnly) narrows that to: every language a song has must be picked. So
// "Only English" drops a song tagged English + Japanese, which "include English" would still play.
import { FilterItem, nextStatus } from "./filterChips";

// "Instrumental" is a Language tag. Only mode picks it for you when you switch on, because "only English" is
// meant to keep out lyrics you don't want, not songs with no lyrics at all. It can be tapped off like any chip.
export function isInstrumental(item: { name: string }): boolean {
    return item.name.trim().toLocaleLowerCase() === "instrumental";
}

// Switching modes. To Only: excludes are dropped (Only already keeps out every language not picked, so an
// exclude means nothing there) and Instrumental is picked. Back to Any: picks stay as they are.
export function switchLanguageMode(items: FilterItem[], only: boolean): FilterItem[] {
    if (!only) {
        return items;
    }
    return items.map((i) => ({
        ...i,
        status: isInstrumental(i) || i.status === "include" ? "include" : "none",
    }));
}

// A tap on a language chip. Only mode toggles picked / not picked; Any mode cycles none -> include -> exclude.
export function tapLanguage(items: FilterItem[], id: string, only: boolean): FilterItem[] {
    return items.map((i) => {
        if (i.id !== id) {
            return i;
        }
        const status = only ? (i.status === "include" ? "none" : "include") : nextStatus(i.status);
        return { ...i, status };
    });
}

// The caption under the section, so the rule in force is always spelled out.
export function languageNote(items: FilterItem[], only: boolean): string {
    if (!only) {
        return "Tap once to include, twice to exclude. A song plays if it has any included language.";
    }
    const picked = items.filter((i) => i.status === "include");
    if (picked.length === 0) {
        return "Pick the languages to allow. Until you do, any language plays.";
    }
    return "Plays only songs whose every language is picked. Mixed songs (e.g. English + Japanese) and songs with no language tag are skipped.";
}
