import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import AsyncStorage from "@react-native-async-storage/async-storage";
import DbQueries from "@/app/services/db/queries";
import { useCurrentUser } from "@/app/services/auth/CurrentUserProvider";
import { useDb } from "@/app/services/db/DbProvider";
import PlayerBar, { totalPlayerBarHeight } from "@/app/components/music-control/organisms/PlayerBar";
import ArtistArt from "@/app/components/art/ArtistArt";
import { AlphabetBar, Chip, ListRow, Screen, Text, TextField } from "@/app/components/ui";
import { useTheme } from "@/app/theme";
import { log } from "@/app/tools/log";
import { STORAGE_KEYS } from "@/app/constants/storageKeys";
import {
    ARTIST_SORTS,
    ArtistSort,
    jumpIndex,
    LibraryArtist,
    parseArtistSort,
    sectionOf,
    sectionStarts,
    sortLibraryArtists,
} from "@/app/tools/libraryView";

const ART_SIZE = 48;
// The art plus ListRow's vertical padding; fixed so the A–Z bar can scroll to an exact row.
const ROW_HEIGHT = ART_SIZE + 2 * 12;

function subtitle(a: LibraryArtist): string {
    const songs = `${a.songCount} song${a.songCount === 1 ? "" : "s"}`;
    return a.plays > 0 ? `${songs} · ${a.plays.toLocaleString()} play${a.plays === 1 ? "" : "s"}` : songs;
}

// Every artist with a song in the library (ShuffullApp#251): sort by name, song count or plays, with a cover mosaic
// standing in for an artist photo and an A–Z bar when sorted by name.
export default function ArtistsScreen() {
    const theme = useTheme();
    const db = useDb();
    const userId = useCurrentUser();
    const listRef = useRef<FlatList<LibraryArtist>>(null);
    const [artists, setArtists] = useState<LibraryArtist[] | null>(null);
    const [sort, setSort] = useState<ArtistSort | null>(null);
    const [query, setQuery] = useState("");

    useEffect(() => {
        AsyncStorage.getItem(STORAGE_KEYS.LIBRARY_ARTIST_SORT)
            .then((raw) => setSort(parseArtistSort(raw)))
            .catch(() => setSort(parseArtistSort(null)));
    }, []);

    useFocusEffect(
        useCallback(() => {
            let cancelled = false;
            (async () => {
                const all = await DbQueries.getLibraryArtists(db, userId);
                if (!cancelled) {
                    setArtists(all);
                }
            })().catch((e) => log.warn("library", "Loading artists failed.", e));
            return () => {
                cancelled = true;
            };
        }, [db, userId]),
    );

    const chooseSort = (next: ArtistSort) => {
        setSort(next);
        AsyncStorage.setItem(STORAGE_KEYS.LIBRARY_ARTIST_SORT, next).catch((e) => log.warn("library", "Saving the artist sort failed.", e));
        listRef.current?.scrollToOffset({ offset: 0, animated: false });
    };

    const q = query.trim().toLowerCase();
    const visible = useMemo(() => {
        if (artists === null || sort === null) {
            return [];
        }
        const matched = q === "" ? artists : artists.filter((a) => a.name.toLowerCase().includes(q));
        return sortLibraryArtists(matched, sort);
    }, [artists, sort, q]);
    const starts = useMemo(
        () => (sort === "name" ? sectionStarts(visible.map((a) => sectionOf(a.name))) : new Map<string, number>()),
        [visible, sort],
    );
    const available = useMemo(() => new Set(starts.keys()), [starts]);
    const showBar = starts.size > 0 && visible.length > 20;

    const jumpTo = (letter: string) => {
        const index = jumpIndex(starts, letter);
        if (index !== undefined) {
            listRef.current?.scrollToIndex({ index, animated: false });
        }
    };

    const chevron = <Ionicons name="chevron-forward" size={18} color={theme.color.textFaint} />;
    const loading = artists === null || sort === null;

    return (
        <Screen>
            <View style={{ flex: 1, paddingBottom: totalPlayerBarHeight }}>
                <Text variant="screenTitle" style={{ marginTop: theme.space.md, marginBottom: theme.space.md }}>
                    Artists
                </Text>
                <TextField
                    placeholder="Search artists"
                    value={query}
                    onChangeText={setQuery}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={{ marginBottom: theme.space.sm }}
                />
                <View style={{ flexDirection: "row", gap: theme.space.sm, paddingVertical: theme.space.xs }}>
                    {ARTIST_SORTS.map((s) => (
                        <Chip key={s.value} label={s.label} state={sort === s.value ? "selected" : "idle"} onPress={() => chooseSort(s.value)} />
                    ))}
                </View>
                <Text variant="caption" color="textFaint" style={{ marginTop: theme.space.sm, marginBottom: theme.space.xs }}>
                    {loading ? " " : `${visible.length.toLocaleString()} artist${visible.length === 1 ? "" : "s"}`}
                </Text>
                <View style={{ flex: 1, flexDirection: "row" }}>
                    <FlatList
                        ref={listRef}
                        style={{ flex: 1 }}
                        data={visible}
                        keyExtractor={(item) => item.artistId}
                        keyboardShouldPersistTaps="handled"
                        showsVerticalScrollIndicator={false}
                        getItemLayout={(_, index) => ({ length: ROW_HEIGHT, offset: ROW_HEIGHT * index, index })}
                        ListEmptyComponent={
                            loading ? null : (
                                <Text variant="body" color="textFaint">
                                    {q !== "" ? "No artists match your search." : "No artists yet."}
                                </Text>
                            )
                        }
                        renderItem={({ item }) => (
                            <ListRow
                                title={item.name}
                                subtitle={subtitle(item)}
                                style={{ height: ROW_HEIGHT, paddingVertical: 0 }}
                                left={<ArtistArt coverHashes={item.coverHashes} size={ART_SIZE} />}
                                right={chevron}
                                onPress={() => router.push({ pathname: "/artist/[id]", params: { id: item.artistId } })}
                            />
                        )}
                    />
                    {showBar ? <AlphabetBar available={available} onSelect={jumpTo} /> : null}
                </View>
            </View>
            <PlayerBar />
        </Screen>
    );
}
