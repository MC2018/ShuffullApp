// The Jam Builder's Languages section, kept free of React so it can be tested.
//
// "Any" mode is the usual include/exclude: a song plays if it has at least one included language and none of the
// excluded ones. "Only" mode (jam.languagesOnly) narrows that to: every language a song has must be picked. So
// "Only English" drops a song tagged English + Japanese, which "include English" would still play.
import { FilterItem, nextStatus } from "./filterChips";

// "Instrumental" is a Language tag and a chip like any other: songs without lyrics play in Only mode only if the user
// picks it. Only mode used to pick it by itself, which put any artist's instrumentals into an "only Japanese" jam.

// The excludes the last switch to Only dropped, so switching straight back restores them.
export type LanguageSwitchMemo = { dropped: string[] };

export const EMPTY_SWITCH_MEMO: LanguageSwitchMemo = { dropped: [] };

// Switching modes. To Only: excludes are dropped (Only already keeps out every language not picked, so an
// exclude means nothing there). Back to Any: the dropped excludes return, unless the user has tapped them since.
// The user's own picks stay either way.
export function switchLanguageMode(
    items: FilterItem[],
    only: boolean,
    memo: LanguageSwitchMemo,
): { items: FilterItem[]; memo: LanguageSwitchMemo } {
    if (only) {
        return {
            items: items.map((i) => (i.status === "exclude" ? { ...i, status: "none" } : i)),
            memo: { dropped: items.filter((i) => i.status === "exclude").map((i) => i.id) },
        };
    }
    return {
        items: items.map((i) => (memo.dropped.includes(i.id) && i.status === "none" ? { ...i, status: "exclude" } : i)),
        memo: EMPTY_SWITCH_MEMO,
    };
}

// A chip the user taps is theirs from then on: switching back to Any leaves it as they set it.
export function forgetSwitch(memo: LanguageSwitchMemo, id: string): LanguageSwitchMemo {
    return { dropped: memo.dropped.filter((x) => x !== id) };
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
    return "Plays only songs whose every language is picked. Mixed songs (e.g. English + Japanese) and songs with no language tag are skipped. Songs without lyrics play only if Instrumental is picked.";
}
