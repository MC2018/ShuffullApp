import React, { useCallback } from "react";
import { ScrollView, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { GenreJam, Playlist } from "@/app/services/db/models";
import DbQueries from "@/app/services/db/queries";
import PlayerBar, { totalPlayerBarHeight } from "@/app/components/music-control/organisms/PlayerBar";
import { useDb } from "@/app/services/db/DbProvider";
import { useCurrentUser } from "@/app/services/auth/CurrentUserProvider";
import { countJamSongs, jamSummary, launchJam } from "@/app/services/genre-jam";
import { AlbumArt, Divider, IconButton, ListRow, Screen, SectionHeader, Text } from "@/app/components/ui";
import { useTheme } from "@/app/theme";
import { AuditionProgress } from "@/app/tools/audition";
import { useDownloadStatusView } from "@/app/components/downloading/useDownloadStatusView";
import { describeDownloadsRow } from "@/app/tools/downloadStatus";
import { describeMaybeDropRow } from "@/app/tools/listenStats";
import { showAlert } from "@/app/tools/dialog";
import { useSongRequestsEnabled } from "@/app/services/song-requests/capability";
import { useSongRequests } from "@/app/services/song-requests/useSongRequests";
import SongRequestStatusList from "@/app/components/song-requests/SongRequestStatusList";
import { log } from "@/app/tools/log";

export default function LibraryScreen() {
    const [playlists, setPlaylists] = React.useState<Playlist[]>([]);
    const [jams, setJams] = React.useState<GenreJam[]>([]);
    const [jamSongCounts, setJamSongCounts] = React.useState<Record<string, number>>({});
    const [isCurator, setIsCurator] = React.useState(false);
    const [cohortProgress, setCohortProgress] = React.useState<Record<string, AuditionProgress>>({});
    const userId = useCurrentUser();
    const db = useDb();
    const theme = useTheme();
    const songRequests = useSongRequestsEnabled();
    // The Downloads row doubles as the ambient "is anything downloading?" indicator, so it tracks the
    // Downloader live instead of saying "Saved offline" forever.
    const { status: downloadStatus, currentName: downloadingName } = useDownloadStatusView();
    const [downloadedCount, setDownloadedCount] = React.useState(0);
    const loadDownloadedCount = useCallback(async () => {
        setDownloadedCount(await DbQueries.countDownloadedSongs(db));
    }, [db]);
    React.useEffect(() => {
        loadDownloadedCount().catch((e) => log.warn("library", "Counting downloaded songs failed.", e));
    }, [loadDownloadedCount, downloadStatus.completedCount]);

    const loadPlaylists = useCallback(async () => {
        const loaded = await DbQueries.getPlaylists(db, userId);
        setPlaylists(loaded);

        // Progress bubbles for the audition cohorts, derived from synced data (lastPlayed / likeStatus /
        // exploratory) — "how many songs have had their chance?" A full bubble marks the cohort done and
        // safe to delete.
        // Same query the player's stop-when-done rule reads, so the bubble and the stop always agree.
        const progress: Record<string, AuditionProgress> = {};
        for (const playlist of loaded.filter(p => p.isExploratory)) {
            const playlistProgress = await DbQueries.getAuditionProgress(db, userId, playlist.playlistId);
            if (playlistProgress) {
                progress[playlist.playlistId] = playlistProgress;
            }
        }
        setCohortProgress(progress);
    }, [db, userId]);

    const loadJams = useCallback(async () => {
        const loaded = await DbQueries.getGenreJams(db, userId);
        setJams(loaded);
        setJamSongCounts(await countJamSongs(db, userId, loaded));
    }, [db, userId]);

    // Songs the server flagged as "maybe drop this", from the last synced listen stats. Null until they've synced.
    const [maybeDropCount, setMaybeDropCount] = React.useState<number | null>(null);
    const loadMaybeDrop = useCallback(async () => {
        const synced = await DbQueries.getListenStatsSnapshot(db, userId);
        setMaybeDropCount(synced == null ? null : await DbQueries.countMaybeDropSongs(db, userId));
    }, [db, userId]);

    const loadRole = useCallback(async () => {
        const user = await DbQueries.getUser(db, userId);
        setIsCurator(user?.isCurator ?? false);
    }, [db, userId]);

    // Reload playlists + jams on focus so a newly created/deleted one shows up immediately.
    useFocusEffect(
        useCallback(() => {
            loadPlaylists().catch((e) => log.warn("library", "Loading playlists failed.", e));
            loadJams().catch((e) => log.warn("library", "Loading genre jams failed.", e));
            loadRole().catch((e) => log.warn("library", "Loading the user's role failed.", e));
            loadDownloadedCount().catch((e) => log.warn("library", "Counting downloaded songs failed.", e));
            loadMaybeDrop().catch((e) => log.warn("library", "Loading maybe-drop songs failed.", e));
        }, [loadPlaylists, loadJams, loadRole, loadDownloadedCount, loadMaybeDrop]),
    );

    const confirmDelete = (jam: GenreJam) => {
        showAlert("Delete jam", `Delete "${jam.name}"?`, [
            { text: "Cancel", style: "cancel" },
            {
                text: "Delete",
                style: "destructive",
                onPress: async () => {
                    await DbQueries.deleteGenreJam(db, userId, jam.genreJamId);
                    loadJams().catch((e) => log.warn("library", "Loading genre jams failed.", e));
                },
            },
        ]);
    };

    const chevron = <Ionicons name="chevron-forward" size={18} color={theme.color.textFaint} />;
    const jamSwatch = (
        <View style={{ width: 48, height: 48, borderRadius: theme.radius.md, backgroundColor: theme.color.accentWash, alignItems: "center", justifyContent: "center" }}>
            <Ionicons name="play" size={20} color={theme.color.accent} />
        </View>
    );

    return (
        <Screen>
            <View style={{ flex: 1, paddingBottom: totalPlayerBarHeight }}>
                <Text variant="screenTitle" style={{ marginTop: theme.space.md, marginBottom: theme.space.sm }}>
                    Library
                </Text>
                <ScrollView showsVerticalScrollIndicator={false}>
                    <ListRow
                        title="Downloads"
                        subtitle={describeDownloadsRow(downloadStatus, downloadedCount, downloadingName)}
                        onPress={() => router.push("/library/downloads")}
                        left={
                            <View style={{ width: 48, height: 48, borderRadius: theme.radius.md, backgroundColor: downloadStatus.phase === "downloading" ? theme.color.accentWash : theme.color.surfaceAlt, alignItems: "center", justifyContent: "center" }}>
                                <Ionicons
                                    name={downloadStatus.phase === "paused" ? "pause-circle-outline" : "download-outline"}
                                    size={22}
                                    color={downloadStatus.phase === "downloading" ? theme.color.accent : theme.color.textMuted}
                                />
                            </View>
                        }
                        right={chevron}
                    />
                    <ListRow
                        title="Artists"
                        subtitle="Browse by artist"
                        onPress={() => router.push("/library/artists")}
                        left={
                            <View style={{ width: 48, height: 48, borderRadius: theme.radius.md, backgroundColor: theme.color.surfaceAlt, alignItems: "center", justifyContent: "center" }}>
                                <Ionicons name="people-outline" size={22} color={theme.color.textMuted} />
                            </View>
                        }
                        right={chevron}
                    />
                    <ListRow
                        title="Maybe drop this"
                        subtitle={describeMaybeDropRow(maybeDropCount)}
                        onPress={() => router.push("/library/maybe-drop")}
                        left={
                            <View style={{ width: 48, height: 48, borderRadius: theme.radius.md, backgroundColor: theme.color.surfaceAlt, alignItems: "center", justifyContent: "center" }}>
                                <Ionicons name="play-skip-forward-outline" size={22} color={theme.color.textMuted} />
                            </View>
                        }
                        right={chevron}
                    />
                    <ListRow
                        title="Deleted songs"
                        subtitle="Look up songs you deleted"
                        onPress={() => router.push("/library/deleted")}
                        left={
                            <View style={{ width: 48, height: 48, borderRadius: theme.radius.md, backgroundColor: theme.color.surfaceAlt, alignItems: "center", justifyContent: "center" }}>
                                <Ionicons name="trash-outline" size={22} color={theme.color.textMuted} />
                            </View>
                        }
                        right={chevron}
                    />
                    {isCurator && (
                        <ListRow
                            title="Curator tools"
                            subtitle="Upgrade library tags"
                            onPress={() => router.push("/curator")}
                            left={
                                <View style={{ width: 48, height: 48, borderRadius: theme.radius.md, backgroundColor: theme.color.accentWash, alignItems: "center", justifyContent: "center" }}>
                                    <Ionicons name="sparkles-outline" size={22} color={theme.color.accent} />
                                </View>
                            }
                            right={chevron}
                        />
                    )}

                    <Divider style={{ marginVertical: theme.space.sm }} />
                    <SectionHeader title="Jams" actionLabel="New" onAction={() => router.push("/genre-jam")} />
                    {jams.length === 0 ? (
                        <Text variant="body" color="textFaint">
                            No jams yet — tap New to make one.
                        </Text>
                    ) : (
                        jams.map((jam) => (
                            <ListRow
                                key={jam.genreJamId}
                                title={jam.name}
                                subtitle={jamSummary(jam, jamSongCounts[jam.genreJamId])}
                                left={jamSwatch}
                                right={
                                    <View style={{ flexDirection: "row", alignItems: "center", gap: theme.space.xs }}>
                                        <IconButton
                                            name="create-outline"
                                            size={20}
                                            color={theme.color.textFaint}
                                            onPress={() => router.push({ pathname: "/genre-jam", params: { id: jam.genreJamId } })}
                                            accessibilityLabel="Edit jam"
                                        />
                                        <IconButton name="trash-outline" size={20} color={theme.color.textFaint} onPress={() => confirmDelete(jam)} accessibilityLabel="Delete jam" />
                                    </View>
                                }
                                onPress={() => launchJam(jam)}
                            />
                        ))
                    )}

                    {songRequests ? <RequestsSection /> : null}

                    {(() => {
                        // Audition cohorts get their own section, newest first — the weekly triage inbox —
                        // each with an evaluated/total bubble that fills when the cohort is done (and thus
                        // safe to delete). Everything else stays a plain playlist row.
                        const auditionPlaylists = playlists
                            .filter(p => p.isExploratory)
                            .sort((a, b) => b.version.getTime() - a.version.getTime());
                        const normalPlaylists = playlists.filter(p => !p.isExploratory);
                        return (
                            <>
                                {auditionPlaylists.length > 0 ? (
                                    <>
                                        <Divider style={{ marginVertical: theme.space.sm }} />
                                        <SectionHeader title="Audition" />
                                        {auditionPlaylists.map((p) => {
                                            const progress = cohortProgress[p.playlistId];
                                            const complete = progress != null && progress.total > 0 && progress.evaluated === progress.total;
                                            return (
                                                <ListRow
                                                    key={p.playlistId}
                                                    title={p.name}
                                                    subtitle={complete ? "Done — safe to delete" : "Audition playlist"}
                                                    left={<AlbumArt size={48} radius={theme.radius.md} />}
                                                    right={
                                                        <View style={{ flexDirection: "row", alignItems: "center", gap: theme.space.sm }}>
                                                            {progress != null ? (
                                                                <View
                                                                    style={{
                                                                        paddingVertical: 2,
                                                                        paddingHorizontal: theme.space.sm,
                                                                        borderRadius: theme.radius.pill,
                                                                        backgroundColor: complete ? theme.color.accent : theme.color.neutralFill,
                                                                    }}
                                                                >
                                                                    <Text variant="caption" color={complete ? "onAccent" : "textMuted"}>
                                                                        {progress.evaluated}/{progress.total}
                                                                    </Text>
                                                                </View>
                                                            ) : null}
                                                            {chevron}
                                                        </View>
                                                    }
                                                    onPress={() => router.push({ pathname: "/library/playlist/[id]", params: { id: p.playlistId } })}
                                                />
                                            );
                                        })}
                                    </>
                                ) : null}
                                <Divider style={{ marginVertical: theme.space.sm }} />
                                <SectionHeader title="Playlists" />
                                {normalPlaylists.length === 0 ? (
                                    <Text variant="body" color="textFaint">
                                        No playlists yet.
                                    </Text>
                                ) : (
                                    normalPlaylists.map((p) => (
                                        <ListRow
                                            key={p.playlistId}
                                            title={p.name}
                                            subtitle="Playlist"
                                            left={<AlbumArt size={48} radius={theme.radius.md} />}
                                            right={chevron}
                                            onPress={() => router.push({ pathname: "/library/playlist/[id]", params: { id: p.playlistId } })}
                                        />
                                    ))
                                )}
                            </>
                        );
                    })()}
                </ScrollView>
            </View>
            <PlayerBar />
        </Screen>
    );
}

// The user's latest song requests and their status (ShuffullApp#107), above the Audition section that holds the weekly
// requests playlists they land in. Mounted only when the server offers song requests, so nothing polls otherwise.
function RequestsSection() {
    const theme = useTheme();
    const requests = useSongRequests();
    return (
        <>
            <Divider style={{ marginVertical: theme.space.sm }} />
            <SectionHeader title="Requests" actionLabel="Find a song" onAction={() => router.push("/song-requests")} />
            <SongRequestStatusList view={requests} limit={5} emptyText="Nothing requested yet." />
        </>
    );
}
