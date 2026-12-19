import { RefObject, useCallback, useMemo, useRef, useState } from "react";
import { AccessibilityActionEvent, GestureResponderEvent, LayoutChangeEvent, View } from "react-native";
import { useTheme } from "@/app/theme";
import { jumpIndex, SECTION_LETTERS, sectionStarts } from "@/app/tools/libraryView";
import Text from "./Text";

/** Shorter lists than this scroll fine on their own, so they get no jump bar. */
export const JUMP_BAR_MIN_ROWS = 20;

interface ScrollableList {
    scrollToIndex(params: { index: number; animated?: boolean }): void;
}

/**
 * Wires a list to an AlphabetBar. `sections` is each row's jump-bar section in list order, or undefined for every row
 * when the list isn't sorted by name (then there is no bar). Memoise it: the section starts are worked out from it.
 */
export function useJumpBar(listRef: RefObject<ScrollableList | null>, sections: (string | undefined)[]) {
    const starts = useMemo(() => sectionStarts(sections), [sections]);
    const available = useMemo(() => new Set(starts.keys()), [starts]);
    const jumpTo = useCallback(
        (letter: string) => {
            const index = jumpIndex(starts, letter);
            if (index !== undefined) {
                listRef.current?.scrollToIndex({ index, animated: false });
            }
        },
        [starts, listRef],
    );
    return { show: starts.size > 0 && sections.length > JUMP_BAR_MIN_ROWS, available, jumpTo };
}

interface Props {
    /** The letters that have rows. Others are shown dimmed; landing on one goes to the next letter that has rows. */
    available: ReadonlySet<string>;
    onSelect: (letter: string) => void;
}

// The A–Z jump bar beside a long list sorted by name (ShuffullApp#251). Tap a letter, or drag along the bar to scrub;
// a bubble shows the letter under the finger.
export default function AlphabetBar({ available, onSelect }: Props) {
    const theme = useTheme();
    const bar = useRef<View>(null);
    const height = useRef(0);
    const top = useRef(0);
    const last = useRef<string | null>(null);
    const [active, setActive] = useState<{ letter: string; y: number } | null>(null);
    // The letter a screen reader last moved to with swipe up / swipe down.
    const [spoken, setSpoken] = useState<string | null>(null);

    const pick = (e: GestureResponderEvent) => {
        // locationY is relative to whichever letter the finger is on (Android ignores pointerEvents on Text), so
        // measure from the bar's own top on the page instead.
        const y = e.nativeEvent.pageY - top.current;
        if (height.current <= 0) {
            return;
        }
        const i = Math.min(SECTION_LETTERS.length - 1, Math.max(0, Math.floor((y / height.current) * SECTION_LETTERS.length)));
        const letter = SECTION_LETTERS[i];
        setActive({ letter, y: Math.min(Math.max(y, 0), height.current) });
        if (letter !== last.current) {
            last.current = letter;
            onSelect(letter);
        }
    };
    // The bar's top on the page: measured on layout, and again on each touch in case the screen above it moved.
    const measure = () => bar.current?.measure((_x, _y, _w, _h, _pageX, pageY) => (top.current = pageY));
    const grant = (e: GestureResponderEvent) => {
        measure();
        pick(e);
    };
    const end = () => {
        last.current = null;
        setActive(null);
    };
    // Screen readers adjust the bar a letter at a time, skipping letters with no rows.
    const step = (e: AccessibilityActionEvent) => {
        const letters = SECTION_LETTERS.filter((l) => available.has(l));
        if (letters.length === 0) {
            return;
        }
        const at = spoken === null ? -1 : letters.indexOf(spoken);
        let next: number;
        if (e.nativeEvent.actionName === "increment") {
            next = Math.min(letters.length - 1, at + 1);
        } else if (e.nativeEvent.actionName === "decrement") {
            next = at < 0 ? letters.length - 1 : Math.max(0, at - 1);
        } else {
            return;
        }
        setSpoken(letters[next]);
        onSelect(letters[next]);
    };

    return (
        <View
            accessibilityRole="adjustable"
            accessibilityLabel="Jump to letter"
            accessibilityValue={{ text: spoken ?? "none" }}
            accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
            onAccessibilityAction={step}
            ref={bar}
            onLayout={(e: LayoutChangeEvent) => {
                height.current = e.nativeEvent.layout.height;
                measure();
            }}
            onStartShouldSetResponder={() => true}
            onMoveShouldSetResponder={() => true}
            onResponderTerminationRequest={() => false}
            onResponderGrant={grant}
            onResponderMove={pick}
            onResponderRelease={end}
            onResponderTerminate={end}
            style={{ width: 22, alignItems: "center", justifyContent: "space-around", paddingVertical: theme.space.xs }}
        >
            {SECTION_LETTERS.map((letter) => (
                <Text
                    key={letter}
                    pointerEvents="none"
                    variant="caption"
                    color={available.has(letter) ? (active?.letter === letter ? "accent" : "textMuted") : "textFaint"}
                    style={{ fontSize: 10, lineHeight: 12, fontWeight: "700", opacity: available.has(letter) ? 1 : 0.5 }}
                >
                    {letter}
                </Text>
            ))}
            {active ? (
                <View
                    pointerEvents="none"
                    style={{
                        position: "absolute",
                        right: 30,
                        top: active.y - 24,
                        width: 48,
                        height: 48,
                        borderRadius: 24,
                        backgroundColor: theme.color.accent,
                        alignItems: "center",
                        justifyContent: "center",
                    }}
                >
                    <Text variant="title" color="onAccent">
                        {active.letter}
                    </Text>
                </View>
            ) : null}
        </View>
    );
}
