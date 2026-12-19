import { Modal, Pressable, StyleSheet, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useTheme } from "@/app/theme";
import ListRow from "./ListRow";
import Text from "./Text";

interface Props<T extends string> {
    visible: boolean;
    title: string;
    options: { value: T; label: string }[];
    selected: T;
    onSelect: (value: T) => void;
    onClose: () => void;
}

// A bottom sheet that picks one option from a short list (the Songs tab's Sort). Picking closes it.
export default function OptionSheet<T extends string>({ visible, title, options, selected, onSelect, onClose }: Props<T>) {
    const theme = useTheme();
    return (
        <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
            <View style={{ flex: 1, justifyContent: "flex-end" }}>
                <Pressable style={[StyleSheet.absoluteFill, { backgroundColor: theme.color.scrim }]} onPress={onClose} />
                <View
                    style={{
                        backgroundColor: theme.color.bg,
                        borderTopLeftRadius: theme.radius.lg,
                        borderTopRightRadius: theme.radius.lg,
                        borderWidth: 1,
                        borderColor: theme.color.line,
                        paddingHorizontal: theme.space.lg,
                        paddingTop: theme.space.md,
                        paddingBottom: theme.space.xl,
                    }}
                >
                    <Text variant="bodyStrong" style={{ marginBottom: theme.space.xs }}>
                        {title}
                    </Text>
                    {options.map((o) => (
                        <ListRow
                            key={o.value}
                            title={o.label}
                            onPress={() => {
                                onSelect(o.value);
                                onClose();
                            }}
                            right={
                                o.value === selected ? <Ionicons name="checkmark" size={20} color={theme.color.accent} /> : undefined
                            }
                        />
                    ))}
                </View>
            </View>
        </Modal>
    );
}
