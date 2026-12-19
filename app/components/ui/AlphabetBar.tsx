import { useRef, useState } from "react";
import { GestureResponderEvent, LayoutChangeEvent, View } from "react-native";
import { useTheme } from "@/app/theme";
import { SECTION_LETTERS } from "@/app/tools/libraryView";
import Text from "./Text";

interface Props {
    /** The letters that have rows. Others are shown dimmed; landing on one goes to the next letter that has rows. */
    available: ReadonlySet<string>;
    onSelect: (letter: string) => void;
}

// The A–Z jump bar beside a long list sorted by name (ShuffullApp#251). Tap a letter, or drag along the bar to scrub;
// a bubble shows the letter under the finger.
export default function AlphabetBar({ available, onSelect }: Props) {
    const theme = useTheme();
    const height = useRef(0);
    const last = useRef<string | null>(null);
    const [active, setActive] = useState<{ letter: string; y: number } | null>(null);

    const pick = (e: GestureResponderEvent) => {
        // The letters ignore touches (pointerEvents none), so locationY is relative to the bar itself.
        const y = e.nativeEvent.locationY;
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
    const end = () => {
        last.current = null;
        setActive(null);
    };

    return (
        <View
            accessibilityRole="adjustable"
            accessibilityLabel="Jump to letter"
            onLayout={(e: LayoutChangeEvent) => (height.current = e.nativeEvent.layout.height)}
            onStartShouldSetResponder={() => true}
            onMoveShouldSetResponder={() => true}
            onResponderTerminationRequest={() => false}
            onResponderGrant={pick}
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
