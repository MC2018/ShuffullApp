import { FlatList, View } from "react-native";
import React from "react";
import SongArt from "@/app/components/art/SongArt";
import { Ionicons } from "@expo/vector-icons";
import { SongDetails } from "@/app/services/db/types";
import { IconButton, ListRow } from "@/app/components/ui";
import { useTheme } from "@/app/theme";
import { space } from "@/app/theme/tokens";
import { AuditionRowState } from "@/app/tools/audition";

interface SongListProps {
    songs: SongDetails[];
    onSelectSong: (songInfo: SongDetails) => void;
    // When provided, each row shows an info button that opens song details without playing.
    onShowInfo?: (songInfo: SongDetails) => void;
    // When provided, AUDITION rows show a bookmark: "keep this song without liking it" — it stays in the
    // library with cheap (weak-model) tags instead of dying with the audition playlist. Liking remains the
    // premium exit; Keep is the budget one.
    onKeepSong?: (songInfo: SongDetails) => void;
    // Per-song audition states (playlist screens pass these for audition cohorts). Drives the three-state
    // row treatment: unheard = accent dot ("needs its chance"), heard/disliked = dimmed (dies with the
    // cohort), kept = bookmark glyph, liked = heart glyph. Absent = plain rows, as everywhere else.
    auditionStates?: Record<string, AuditionRowState>;
    // Scrolls with the list (the Downloads screen puts its status card + queue above the saved songs).
    ListHeaderComponent?: React.ComponentProps<typeof FlatList>["ListHeaderComponent"];
    ListEmptyComponent?: React.ComponentProps<typeof FlatList>["ListEmptyComponent"];
    // For scrolling to a row (the Songs tab's A–Z bar). Rows have a fixed height, so scrollToIndex is exact when the
    // list has no header.
    listRef?: React.Ref<FlatList<SongDetails>>;
}

const ART_SIZE = 44;
// Every row is this tall: the art plus ListRow's vertical padding. Fixed so getItemLayout can skip measuring.
const SONG_ROW_HEIGHT = ART_SIZE + 2 * space.md;

export function SongList({ songs, onSelectSong, onShowInfo, onKeepSong, auditionStates, ListHeaderComponent, ListEmptyComponent, listRef }: SongListProps) {
    const theme = useTheme();
    return (
        <FlatList
            // Take only the space left over. Without this the list's base size on web is its full content height,
            // and the column shrinks the screen's header (a one-line title is overflow:hidden there) to make room.
            style={{ flex: 1 }}
            ref={listRef}
            data={songs}
            // A header's height isn't known here, so only a headerless list gets exact row offsets.
            getItemLayout={
                ListHeaderComponent ? undefined : (_, index) => ({ length: SONG_ROW_HEIGHT, offset: SONG_ROW_HEIGHT * index, index })
            }
            ListHeaderComponent={ListHeaderComponent}
            ListEmptyComponent={ListEmptyComponent}
            keyboardShouldPersistTaps="handled"
            keyExtractor={(item) => item.song.songId}
            showsVerticalScrollIndicator={false}
            renderItem={({ item }) => {
                const state = auditionStates?.[item.song.songId];
                return (
                    <ListRow
                        title={item.song.name}
                        // Outside audition views the subtitle prefix is the only audition marker; inside them
                        // the dot/dim/glyph treatment carries it, so the prefix stays for consistency either way.
                        subtitle={
                            (item.song.exploratory ? "Audition · " : "") +
                            (item.artists.length > 0 ? item.artists.map((x) => x.name).join(", ") : "Unknown Artist")
                        }
                        onPress={() => onSelectSong(item)}
                        // Heard-but-undecided (and disliked) rows recede — they die with the cohort unless acted on.
                        style={[{ height: SONG_ROW_HEIGHT, paddingVertical: 0 }, state === "heard" ? { opacity: 0.45 } : null]}
                        left={
                            <View style={{ flexDirection: "row", alignItems: "center", gap: theme.space.sm }}>
                                {auditionStates ? (
                                    // Fixed-width slot keeps titles aligned; the dot renders only while unheard.
                                    <View style={{ width: 10, alignItems: "center" }}>
                                        {state === "unheard" ? (
                                            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: theme.color.accent }} />
                                        ) : null}
                                    </View>
                                ) : null}
                                <SongArt fileHash={item.song.fileHash} size={ART_SIZE} radius={theme.radius.sm} />
                            </View>
                        }
                        right={
                            <View style={{ flexDirection: "row", alignItems: "center" }}>
                                {state === "kept" ? (
                                    <Ionicons name="bookmark" size={18} color={theme.color.accent} style={{ marginRight: 6 }} />
                                ) : null}
                                {state === "liked" ? (
                                    <Ionicons name="heart" size={18} color={theme.color.accent} style={{ marginRight: 6 }} />
                                ) : null}
                                {onKeepSong && item.song.exploratory ? (
                                    <IconButton
                                        name="bookmark-outline"
                                        size={22}
                                        color={theme.color.textFaint}
                                        onPress={() => onKeepSong(item)}
                                        accessibilityLabel="Keep song"
                                    />
                                ) : null}
                                {onShowInfo ? (
                                    <IconButton
                                        name="information-circle-outline"
                                        size={22}
                                        color={theme.color.textFaint}
                                        onPress={() => onShowInfo(item)}
                                        accessibilityLabel="Song info"
                                    />
                                ) : null}
                            </View>
                        }
                    />
                );
            }}
        />
    );
}
