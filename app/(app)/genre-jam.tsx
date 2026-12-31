import { useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import Slider from "@react-native-community/slider";
import DbQueries from "@/app/services/db/queries";
import { useDb } from "@/app/services/db/DbProvider";
import { useCurrentUser } from "@/app/services/auth/CurrentUserProvider";
import { generateId } from "@/app/tools";
import { GENRE_JAM_MAX_NAME_LENGTH, TagType } from "@/app/services/db/schema";
import { GenreJam } from "@/app/services/db/models";
import { WhitelistSetting } from "@/app/services/db/types";
import { launchJam } from "@/app/services/genre-jam";
import { FilterItem, FilterOption, FilterStatus, cycleChip, filterByName, nextStatus, sectionNote, visibleChips } from "@/app/services/genre-jam/filterChips";
import { useArtistSearch } from "@/app/services/genre-jam/useArtistSearch";
import { useJamSongCount } from "@/app/services/genre-jam/useJamSongCount";
import {
    EMPTY_SWITCH_MEMO,
    forgetSwitch,
    languageNote,
    switchLanguageMode,
    tapLanguage,
} from "@/app/services/genre-jam/languageChips";
import PlayerBar, { totalPlayerBarHeight } from "@/app/components/music-control/organisms/PlayerBar";
import { Button, Card, Chip, Divider, IconButton, Screen, SectionHeader, Text, TextField } from "@/app/components/ui";
import { useTheme } from "@/app/theme";
import { log } from "@/app/tools/log";
import { plural } from "@/app/tools/recap";

// Languages aren't one of these: they have their own section near the top, with an Any / Only switch.
type Category = "genres" | "artists" | "timePeriods" | "playlists";

// How a section finds its chips. "all": every chip, no search box (short lists). "filter": every chip is loaded and a
// box narrows them in memory (a few hundred at most). "lookup": nothing loads up front; typing queries SQLite, since
// the library holds thousands of artists. A lookup section's `items` holds only its picks.
type SearchMode = "all" | "filter" | "lookup";

const CATEGORIES: { key: Category; label: string; jamKey: keyof WhitelistSetting; search: SearchMode; noun: string }[] = [
    { key: "genres", label: "Genres", jamKey: "genreIds", search: "filter", noun: "genres" },
    { key: "artists", label: "Artists", jamKey: "artistIds", search: "lookup", noun: "artists" },
    { key: "timePeriods", label: "Decades", jamKey: "timePeriodIds", search: "all", noun: "decades" },
    { key: "playlists", label: "Playlists", jamKey: "playlistIds", search: "filter", noun: "playlists" },
];

// Most artist results shown at once. Search starts at the first character: names that start with it rank first, so
// one letter already gives a useful list, and a single CJK character or a short name like "U2" is a real search.
// Past this many, the list asks for more letters instead of growing.
const ARTIST_RESULT_LIMIT = 30;

const EMPTY_QUERIES: Record<Category, string> = { genres: "", artists: "", timePeriods: "", playlists: "" };

function emptyWhitelist(): WhitelistSetting {
    return { artistIds: [], playlistIds: [], genreIds: [], timePeriodIds: [], languageIds: [], moodIds: [], themeIds: [] };
}

// The reworked Genre Jam builder/editor. An empty jam already means "whole library, minus dislikes, leaning to
// loved". Filters narrow it: Mood (chips), Heaviness (a 3-wide band over the 1-10 AI score, stored as heavinessMin/heavinessMax), and per-category
// Include/Exclude. Jams are nameable + savable. Passing ?id loads an existing jam for editing instead.
export default function GenreJamEditor() {
    const theme = useTheme();
    const insets = useSafeAreaInsets();
    const db = useDb();
    const userId = useCurrentUser();
    const params = useLocalSearchParams<{ id?: string }>();
    const editingId = typeof params.id === "string" && params.id.length > 0 ? params.id : null;

    const [items, setItems] = useState<Record<Category, FilterItem[]>>({
        genres: [],
        artists: [],
        timePeriods: [],
        playlists: [],
    });
    const [languages, setLanguages] = useState<FilterItem[]>([]);
    const [languagesOnly, setLanguagesOnly] = useState(false);
    const [switchMemo, setSwitchMemo] = useState(EMPTY_SWITCH_MEMO);
    const [moods, setMoods] = useState<FilterItem[]>([]);
    const [themes, setThemes] = useState<FilterItem[]>([]);
    const [expanded, setExpanded] = useState<Record<Category, boolean>>({
        genres: false,
        artists: false,
        timePeriods: false,
        playlists: false,
    });
    const [queries, setQueries] = useState<Record<Category, string>>(EMPTY_QUERIES);
    const artistSearch = useArtistSearch(db, userId, queries.artists, ARTIST_RESULT_LIMIT);
    const [heavinessEnabled, setHeavinessEnabled] = useState(false);
    const [heavinessStart, setHeavinessStart] = useState(4); // band start; band = [heavinessStart, heavinessStart + 2]
    const [jamName, setJamName] = useState("");
    const [saved, setSaved] = useState(false);
    // The options, and a saved jam's picks, are on screen. Until then the filters are empty and mean nothing.
    const [loaded, setLoaded] = useState(false);

    useEffect(() => {
        (async () => {
            const playlists = await DbQueries.getPlaylists(db, userId);
            const tags = await DbQueries.getTags(db);
            const tagItems = (type: TagType) =>
                tags.filter((t) => t.type === type).map((t) => ({ id: t.tagId, name: t.name }));

            // When editing, overlay the saved jam's include/exclude (and mood) selections onto the catalogs so
            // every chip reflects how the jam was last saved.
            const editing = editingId ? await DbQueries.getGenreJam(db, userId, editingId) : undefined;
            // Artists aren't listed, so a saved jam's picks are loaded by id. A pick whose artist row is missing
            // locally stays as "Unknown artist" so saving the jam doesn't silently drop it.
            const pickedArtistIds = [...(editing?.whitelists?.artistIds ?? []), ...(editing?.blacklists?.artistIds ?? [])];
            const artistNames = new Map((await DbQueries.getArtistsByIds(db, pickedArtistIds)).map((a) => [a.artistId, a.name]));
            const pickedArtists = [...new Set(pickedArtistIds)].map((id) => ({ id, name: artistNames.get(id) ?? "Unknown artist" }));
            const toItems = (arr: { id: string; name: string }[], jamKey: keyof WhitelistSetting): FilterItem[] => {
                const inc = new Set(editing?.whitelists?.[jamKey] ?? []);
                const exc = new Set(editing?.blacklists?.[jamKey] ?? []);
                return arr.map((x) => ({
                    id: x.id,
                    name: x.name,
                    status: inc.has(x.id) ? "include" : exc.has(x.id) ? "exclude" : "none",
                }));
            };

            setItems({
                genres: toItems(tagItems(TagType.Genre), "genreIds"),
                artists: toItems(pickedArtists, "artistIds"),
                timePeriods: toItems(tagItems(TagType.TimePeriod), "timePeriodIds"),
                playlists: toItems(playlists.map((p) => ({ id: p.playlistId, name: p.name })), "playlistIds"),
            });
            setLanguages(toItems(tagItems(TagType.Language), "languageIds"));

            const moodIncludes = new Set(editing?.whitelists?.moodIds ?? []);
            setMoods(
                tagItems(TagType.Mood).map((m) => ({
                    ...m,
                    status: moodIncludes.has(m.id) ? "include" : ("none" as FilterStatus),
                })),
            );

            const themeIncludes = new Set(editing?.whitelists?.themeIds ?? []);
            const themeExcludes = new Set(editing?.blacklists?.themeIds ?? []);
            setThemes(
                tagItems(TagType.Theme).map((t) => ({
                    ...t,
                    status: themeIncludes.has(t.id) ? "include" : themeExcludes.has(t.id) ? "exclude" : ("none" as FilterStatus),
                })),
            );

            if (editing) {
                setJamName(editing.name);
                setLanguagesOnly(editing.languagesOnly ?? false);
                if (editing.heavinessMin != null) {
                    setHeavinessEnabled(true);
                    setHeavinessStart(editing.heavinessMin);
                }
            }
            setLoaded(true);
        })().catch((e) => log.warn("genre-jam", "Loading the jam builder's options failed.", e));
    }, [db, userId, editingId]);

    const cycleItem = (cat: Category, chip: FilterOption, dropUnpicked: boolean) => {
        setItems((prev) => ({ ...prev, [cat]: cycleChip(prev[cat], chip, dropUnpicked) }));
    };
    const setQuery = (cat: Category, text: string) => setQueries((prev) => ({ ...prev, [cat]: text }));
    const toggleMood = (id: string) => {
        setMoods((prev) => prev.map((m) => (m.id === id ? { ...m, status: m.status === "include" ? "none" : "include" } : m)));
    };
    // Themes cycle include -> exclude -> none so a theme can be required OR buried (e.g. exclude Christmas).
    const cycleTheme = (id: string) => {
        setThemes((prev) => prev.map((t) => (t.id === id ? { ...t, status: nextStatus(t.status) } : t)));
    };
    const chooseLanguageMode = (only: boolean) => {
        if (only === languagesOnly) {
            return;
        }
        const next = switchLanguageMode(languages, only, switchMemo);
        setLanguagesOnly(only);
        setLanguages(next.items);
        setSwitchMemo(next.memo);
    };
    const tapLanguageChip = (id: string) => {
        setLanguages((prev) => tapLanguage(prev, id, languagesOnly));
        setSwitchMemo((prev) => forgetSwitch(prev, id));
    };
    const toggleExpanded = (cat: Category) => setExpanded((prev) => ({ ...prev, [cat]: !prev[cat] }));

    const buildJam = (name: string): GenreJam => {
        const whitelists = emptyWhitelist();
        const blacklists = emptyWhitelist();
        for (const cat of CATEGORIES) {
            for (const it of items[cat.key]) {
                if (it.status === "include") {
                    whitelists[cat.jamKey].push(it.id);
                } else if (it.status === "exclude") {
                    blacklists[cat.jamKey].push(it.id);
                }
            }
        }
        // In Only mode a language can only be picked, never excluded; switchLanguageMode already cleared excludes.
        whitelists.languageIds = languages.filter((l) => l.status === "include").map((l) => l.id);
        blacklists.languageIds = languagesOnly ? [] : languages.filter((l) => l.status === "exclude").map((l) => l.id);
        whitelists.moodIds = moods.filter((m) => m.status === "include").map((m) => m.id);
        whitelists.themeIds = themes.filter((t) => t.status === "include").map((t) => t.id);
        blacklists.themeIds = themes.filter((t) => t.status === "exclude").map((t) => t.id);
        return {
            genreJamId: editingId ?? generateId(),
            userId,
            name,
            whitelists,
            blacklists,
            heavinessMin: heavinessEnabled ? heavinessStart : null,
            heavinessMax: heavinessEnabled ? heavinessStart + 2 : null,
            languagesOnly,
        };
    };

    const songCount = useJamSongCount(db, userId, loaded ? buildJam("") : null);

    const handleStart = async () => {
        await launchJam(buildJam(jamName.trim() || "Quick Jam"));
    };

    const handleSave = async () => {
        const name = jamName.trim();
        if (!name) {
            return;
        }
        await DbQueries.saveGenreJam(db, buildJam(name));
        if (editingId) {
            router.back();
            return;
        }
        setSaved(true);
        setTimeout(() => setSaved(false), 1800);
    };

    const chipRow = (cat: Category, chips: FilterItem[], dropUnpicked: boolean) => (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.space.sm, paddingBottom: theme.space.md }}>
            {chips.map((it) => (
                <Chip
                    key={it.id}
                    label={it.name}
                    state={it.status === "include" ? "selected" : it.status === "exclude" ? "excluded" : "idle"}
                    onPress={() => cycleItem(cat, it, dropUnpicked)}
                />
            ))}
        </View>
    );
    const hint = (text: string) => (
        <Text variant="caption" color="textFaint" style={{ paddingBottom: theme.space.sm }}>
            {text}
        </Text>
    );

    const renderSectionBody = (cat: (typeof CATEGORIES)[number]) => {
        const list = items[cat.key];
        if (cat.search === "all") {
            return list.length === 0 ? hint("None available.") : chipRow(cat.key, list, false);
        }
        if (cat.search === "filter" && list.length === 0) {
            return hint("None available.");
        }
        const query = queries[cat.key].trim();
        const lookup = cat.search === "lookup";
        let matches: FilterOption[] = filterByName(list, query);
        if (lookup) {
            // While a newer artist search runs, the previous results stay up so the chips don't flicker per keystroke.
            matches = query === "" ? [] : artistSearch.rows;
        }
        const chips = visibleChips(list, matches);
        const note = sectionNote({
            lookup,
            noun: cat.noun,
            query,
            picks: list.length,
            matches: matches.length,
            searching: lookup && query !== "" && artistSearch.query !== query,
            more: lookup && artistSearch.more,
            failed: lookup && artistSearch.failed,
            limit: ARTIST_RESULT_LIMIT,
        });
        return (
            <>
                <TextField
                    placeholder={`Search ${cat.noun}`}
                    value={queries[cat.key]}
                    onChangeText={(text) => setQuery(cat.key, text)}
                    autoCapitalize="none"
                    autoCorrect={false}
                    accessibilityLabel={`Search ${cat.noun}`}
                    style={{ marginBottom: theme.space.sm }}
                />
                {chips.length ? chipRow(cat.key, chips, lookup) : null}
                {note ? hint(note) : null}
            </>
        );
    };

    return (
        <Screen>
            <ScrollView
                showsVerticalScrollIndicator={false}
                // A chip tap while the search keyboard is up should toggle the chip, not just close the keyboard.
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={{ paddingBottom: totalPlayerBarHeight + insets.bottom + theme.space.xl }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: theme.space.md }}>
                    <IconButton name="chevron-back" size={24} color={theme.color.textMuted} onPress={() => router.back()} accessibilityLabel="Back" />
                    <Text variant="micro" color="textMuted">
                        Genre Jam
                    </Text>
                    <View style={{ width: 28 }} />
                </View>
                <Text variant="screenTitle" style={{ marginTop: theme.space.sm }}>
                    {editingId ? "Edit Jam" : "New Jam"}
                </Text>
                <Text variant="caption" color="textFaint" style={{ marginTop: 2 }}>
                    {songCount == null ? " " : plural(songCount, "song")}
                </Text>

                <Card tint style={{ borderColor: theme.color.accentDeep, marginTop: theme.space.md }}>
                    <Text variant="body" color="textMuted">
                        Plays your whole library — minus songs you&apos;ve disliked, leaning toward what you love. Add filters below, or just start.
                    </Text>
                    <Button label="Start Jam" icon="play" full onPress={handleStart} style={{ marginTop: theme.space.md }} />
                </Card>

                <SectionHeader title="Languages" />
                <View style={{ flexDirection: "row", gap: theme.space.sm, marginBottom: theme.space.sm }}>
                    <Chip label="Any of these" state={languagesOnly ? "idle" : "selected"} onPress={() => chooseLanguageMode(false)} />
                    <Chip label="Only these" state={languagesOnly ? "selected" : "idle"} onPress={() => chooseLanguageMode(true)} />
                </View>
                {languages.length === 0 ? (
                    <Text variant="caption" color="textFaint">
                        No languages yet — they appear once songs are tagged.
                    </Text>
                ) : (
                    <>
                        <Text variant="caption" color="textFaint" style={{ marginBottom: theme.space.sm }}>
                            {languageNote(languages, languagesOnly)}
                        </Text>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.space.sm }}>
                            {languages.map((l) => (
                                <Chip
                                    key={l.id}
                                    label={l.name}
                                    state={l.status === "include" ? "selected" : l.status === "exclude" ? "excluded" : "idle"}
                                    onPress={() => tapLanguageChip(l.id)}
                                />
                            ))}
                        </View>
                    </>
                )}

                <SectionHeader title="Mood" />
                {moods.length === 0 ? (
                    <Text variant="caption" color="textFaint">
                        No moods yet — they appear once songs are tagged.
                    </Text>
                ) : (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.space.sm }}>
                        {moods.map((m) => (
                            <Chip key={m.id} label={m.name} state={m.status === "include" ? "selected" : "idle"} onPress={() => toggleMood(m.id)} />
                        ))}
                    </View>
                )}

                <SectionHeader title="Themes" />
                {themes.length === 0 ? (
                    <Text variant="caption" color="textFaint">
                        No themes yet — they appear once songs are tagged.
                    </Text>
                ) : (
                    <>
                        <Text variant="caption" color="textFaint" style={{ marginBottom: theme.space.sm }}>
                            Tap once to include, twice to exclude (e.g. bury Christmas).
                        </Text>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.space.sm }}>
                            {themes.map((t) => (
                                <Chip
                                    key={t.id}
                                    label={t.name}
                                    state={t.status === "include" ? "selected" : t.status === "exclude" ? "excluded" : "idle"}
                                    onPress={() => cycleTheme(t.id)}
                                />
                            ))}
                        </View>
                    </>
                )}

                <SectionHeader title="Heaviness" actionLabel={heavinessEnabled ? "On" : "Off"} onAction={() => setHeavinessEnabled((v) => !v)} />
                {heavinessEnabled ? (
                    <>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: theme.space.xs }}>
                            <Text variant="caption" color="textFaint">
                                Soft
                            </Text>
                            <Text variant="caption" color="accent">
                                Heaviness {heavinessStart}–{heavinessStart + 2}
                            </Text>
                            <Text variant="caption" color="textFaint">
                                Heavy
                            </Text>
                        </View>
                        <Slider
                            minimumValue={1}
                            maximumValue={8}
                            step={1}
                            value={heavinessStart}
                            onValueChange={setHeavinessStart}
                            minimumTrackTintColor={theme.color.accent}
                            maximumTrackTintColor={theme.color.line}
                            thumbTintColor={theme.color.accent}
                        />
                    </>
                ) : (
                    <Text variant="caption" color="textFaint">
                        Any heaviness.
                    </Text>
                )}

                <SectionHeader title="Include &amp; exclude" />
                <Text variant="caption" color="textFaint" style={{ marginBottom: theme.space.sm }}>
                    Tap once to include, twice to exclude.
                </Text>
                {CATEGORIES.map((cat) => {
                    const list = items[cat.key];
                    const inc = list.filter((i) => i.status === "include").length;
                    const exc = list.filter((i) => i.status === "exclude").length;
                    const summary = inc || exc ? `${inc} in${exc ? ` · ${exc} out` : ""}` : "Any";
                    return (
                        <View key={cat.key}>
                            <Pressable
                                onPress={() => toggleExpanded(cat.key)}
                                style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: theme.space.md }}
                            >
                                <View>
                                    <Text variant="bodyStrong">{cat.label}</Text>
                                    <Text variant="caption" color="textFaint" style={{ marginTop: 2 }}>
                                        {summary}
                                    </Text>
                                </View>
                                <Ionicons name={expanded[cat.key] ? "chevron-up" : "chevron-down"} size={18} color={theme.color.textFaint} />
                            </Pressable>
                            {expanded[cat.key] ? renderSectionBody(cat) : null}
                            <Divider />
                        </View>
                    );
                })}

                <SectionHeader title={editingId ? "Update this jam" : "Save this jam"} />
                <TextField placeholder="Jam name (e.g. Late Night)" value={jamName} onChangeText={setJamName} autoCapitalize="words" maxLength={GENRE_JAM_MAX_NAME_LENGTH} />
                <Button
                    label={saved ? "Saved ✓" : editingId ? "Save changes" : "Save jam"}
                    variant="ghost"
                    full
                    onPress={handleSave}
                    disabled={!jamName.trim()}
                    style={{ marginTop: theme.space.sm }}
                />
            </ScrollView>
            <PlayerBar floating />
        </Screen>
    );
}
