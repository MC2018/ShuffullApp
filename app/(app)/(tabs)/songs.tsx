import { FlatList, Pressable, ScrollView, View } from "react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { router, useFocusEffect } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useDb } from "@/app/services/db/DbProvider";
import DbQueries from "@/app/services/db/queries";
import { useCurrentUser } from "@/app/services/auth/CurrentUserProvider";
import PlayerBar, { totalPlayerBarHeight } from "@/app/components/music-control/organisms/PlayerBar";
import { SongList } from "@/app/components/songs/molecules/SongList";
import { SongDetails } from "@/app/services/db/types";
import { MediaManager } from "@/app/services/media-manager";
import { AlphabetBar, Chip, OptionSheet, Screen, Text, TextField } from "@/app/components/ui";
import { useTheme } from "@/app/theme";
import { log } from "@/app/tools/log";
import { STORAGE_KEYS } from "@/app/constants/storageKeys";
import {
    filterLibrarySongs,
    jumpIndex,
    LibrarySong,
    parseSongsViewPrefs,
    sectionStarts,
    SONG_FILTERS,
    SONG_SORTS,
    songSection,
    sortLibrarySongs,
    SongsViewPrefs,
} from "@/app/tools/libraryView";

const EMPTY_TEXT: Record<SongsViewPrefs["filter"], string> = {
    all: "No songs yet.",
    liked: "No liked songs yet.",
    downloaded: "No downloaded songs.",
    auditions: "No audition songs right now.",
};

// Every song in the library (ShuffullApp#251): sort, filter chips, search, album art, and an A–Z bar when sorted by name.
export default function SongsScreen() {
    const theme = useTheme();
    const db = useDb();
    const userId = useCurrentUser();
    const listRef = useRef<FlatList<SongDetails>>(null);
    const [songs, setSongs] = useState<LibrarySong[] | null>(null);
    const [prefs, setPrefs] = useState<SongsViewPrefs | null>(null);
    const [query, setQuery] = useState("");
    const [sortOpen, setSortOpen] = useState(false);

    useEffect(() => {
        AsyncStorage.getItem(STORAGE_KEYS.LIBRARY_SONGS_VIEW)
            .then((raw) => setPrefs(parseSongsViewPrefs(raw)))
            .catch(() => setPrefs(parseSongsViewPrefs(null)));
    }, []);

    // Reload on focus, so likes, plays and downloads changed elsewhere show here.
    useFocusEffect(
        useCallback(() => {
            let cancelled = false;
            DbQueries.getLibrarySongs(db, userId)
                .then((all) => {
                    if (!cancelled) {
                        setSongs(all);
                    }
                })
                .catch((e) => log.warn("songs", "Loading songs failed.", e));
            return () => {
                cancelled = true;
            };
        }, [db, userId]),
    );

    const updatePrefs = (next: SongsViewPrefs) => {
        setPrefs(next);
        AsyncStorage.setItem(STORAGE_KEYS.LIBRARY_SONGS_VIEW, JSON.stringify(next)).catch((e) =>
            log.warn("songs", "Saving the songs view failed.", e),
        );
        listRef.current?.scrollToOffset({ offset: 0, animated: false });
    };

    const visible = useMemo(
        () => (songs && prefs ? sortLibrarySongs(filterLibrarySongs(songs, prefs.filter, query), prefs.sort) : []),
        [songs, prefs, query],
    );
    const starts = useMemo(
        () => (prefs ? sectionStarts(visible.map((s) => songSection(s, prefs.sort))) : new Map<string, number>()),
        [visible, prefs],
    );
    const available = useMemo(() => new Set(starts.keys()), [starts]);
    const showBar = starts.size > 0 && visible.length > 20;

    const jumpTo = (letter: string) => {
        const index = jumpIndex(starts, letter);
        if (index !== undefined) {
            listRef.current?.scrollToIndex({ index, animated: false });
        }
    };

    const handleSelectSong = async (songInfo: SongDetails) => {
        await MediaManager.playSpecificSong(songInfo.song.songId);
    };

    const sortLabel = SONG_SORTS.find((s) => s.value === prefs?.sort)?.label ?? "";
    const loading = songs === null || prefs === null;

    return (
        <Screen>
            <View style={{ flex: 1, paddingBottom: totalPlayerBarHeight }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: theme.space.md, marginBottom: theme.space.md }}>
                    <Text variant="screenTitle">Songs</Text>
                    <Pressable
                        onPress={() => setSortOpen(true)}
                        accessibilityRole="button"
                        accessibilityLabel={`Sort: ${sortLabel}`}
                        disabled={loading}
                        style={({ pressed }) => ({
                            flexDirection: "row",
                            alignItems: "center",
                            gap: theme.space.xs,
                            paddingVertical: theme.space.sm,
                            paddingHorizontal: theme.space.md,
                            borderRadius: theme.radius.pill,
                            borderWidth: 1,
                            borderColor: theme.color.line,
                            backgroundColor: theme.color.surface,
                            opacity: pressed ? 0.7 : 1,
                        })}
                    >
                        <Ionicons name="swap-vertical" size={16} color={theme.color.textMuted} />
                        <Text variant="label" color="textMuted">
                            {sortLabel}
                        </Text>
                    </Pressable>
                </View>
                <TextField
                    placeholder="Search songs or artists"
                    value={query}
                    onChangeText={setQuery}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={{ marginBottom: theme.space.sm }}
                />
                <View>
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.space.sm, paddingVertical: theme.space.xs }}>
                        {SONG_FILTERS.map((f) => (
                            <Chip
                                key={f.value}
                                label={f.label}
                                state={prefs?.filter === f.value ? "selected" : "idle"}
                                onPress={() => prefs && updatePrefs({ ...prefs, filter: f.value })}
                            />
                        ))}
                    </ScrollView>
                </View>
                <Text variant="caption" color="textFaint" style={{ marginTop: theme.space.sm, marginBottom: theme.space.xs }}>
                    {loading ? " " : `${visible.length.toLocaleString()} song${visible.length === 1 ? "" : "s"}`}
                </Text>
                <View style={{ flex: 1, flexDirection: "row" }}>
                    <View style={{ flex: 1 }}>
                        <SongList
                            listRef={listRef}
                            songs={visible}
                            onSelectSong={handleSelectSong}
                            onShowInfo={(s) => router.push({ pathname: "/song/[id]", params: { id: s.song.songId } })}
                            ListEmptyComponent={
                                loading ? null : (
                                    <Text variant="body" color="textFaint" style={{ marginTop: theme.space.md }}>
                                        {query.trim() !== "" ? "No songs match your search." : EMPTY_TEXT[prefs?.filter ?? "all"]}
                                    </Text>
                                )
                            }
                        />
                    </View>
                    {showBar ? <AlphabetBar available={available} onSelect={jumpTo} /> : null}
                </View>
            </View>
            {prefs ? (
                <OptionSheet
                    visible={sortOpen}
                    title="Sort songs by"
                    options={SONG_SORTS}
                    selected={prefs.sort}
                    onSelect={(sort) => updatePrefs({ ...prefs, sort })}
                    onClose={() => setSortOpen(false)}
                />
            ) : null}
            <PlayerBar />
        </Screen>
    );
}
