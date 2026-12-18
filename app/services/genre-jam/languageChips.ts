// The Jam Builder's Languages section, kept free of React so it can be tested.
//
// "Any" mode is the usual include/exclude: a song plays if it has at least one included language and none of the
// excluded ones. "Only" mode (jam.languagesOnly) narrows that to: every language a song has must be picked. So
// "Only English" drops a song tagged English + Japanese, which "include English" would still play.
import { FilterItem, nextStatus } from "./filterChips";

// "Instrumental" is a Language tag. Only mode picks it for you when you switch on, because "only English" is
// meant to keep out lyrics you don't want, not songs with no lyrics at all. It can be tapped off like any chip.
function isInstrumental(item: { name: string }): boolean {
    return item.name.trim().toLocaleLowerCase() === "instrumental";
}

// What the last switch to Only changed by itself, so switching straight back undoes it. Without this, a look at
// Only and back would leave Instrumental included in Any mode, where an include is required: the jam would play
// instrumentals only.
export type LanguageSwitchMemo = { autoPicked: string[]; dropped: string[] };

export const EMPTY_SWITCH_MEMO: LanguageSwitchMemo = { autoPicked: [], dropped: [] };

// Switching modes. To Only: excludes are dropped (Only already keeps out every language not picked, so an
// exclude means nothing there) and Instrumental is picked. Back to Any: whatever that switch did and the user
// hasn't touched since is undone; the user's own picks stay.
export function switchLanguageMode(
    items: FilterItem[],
    only: boolean,
    memo: LanguageSwitchMemo,
): { items: FilterItem[]; memo: LanguageSwitchMemo } {
    if (only) {
        return {
            items: items.map((i) => ({
                ...i,
                status: isInstrumental(i) || i.status === "include" ? "include" : "none",
            })),
            memo: {
                autoPicked: items.filter((i) => isInstrumental(i) && i.status !== "include").map((i) => i.id),
                dropped: items.filter((i) => i.status === "exclude").map((i) => i.id),
            },
        };
    }
    return {
        items: items.map((i) => {
            if (memo.autoPicked.includes(i.id) && i.status === "include") {
                return { ...i, status: memo.dropped.includes(i.id) ? "exclude" : "none" };
            }
            if (memo.dropped.includes(i.id) && i.status === "none") {
                return { ...i, status: "exclude" };
            }
            return i;
        }),
        memo: EMPTY_SWITCH_MEMO,
    };
}

// A chip the user taps is theirs from then on: switching back to Any leaves it as they set it.
export function forgetSwitch(memo: LanguageSwitchMemo, id: string): LanguageSwitchMemo {
    return {
        autoPicked: memo.autoPicked.filter((x) => x !== id),
        dropped: memo.dropped.filter((x) => x !== id),
    };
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
