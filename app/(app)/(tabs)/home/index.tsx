import { useCallback, useEffect, useState } from "react";
import { ImageURISource, Pressable, ScrollView, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { useDb } from "@/app/services/db/DbProvider";
import { useCurrentUser } from "@/app/services/auth/CurrentUserProvider";
import DbQueries from "@/app/services/db/queries";
import { SongDetails } from "@/app/services/db/types";
import { GenreJam } from "@/app/services/db/models";
import { Downloader } from "@/app/services/downloader/Downloader";
import { useActiveSong, useIsPlaybackActive } from "@/app/services/media-manager/mediaManager";
import { MediaManager } from "@/app/services/media-manager";
import { logout } from "@/app/services/auth/auth";
import { countJamSongs, jamSummary, launchJam } from "@/app/services/genre-jam";
import PlayerBar, { totalPlayerBarHeight } from "@/app/components/music-control/organisms/PlayerBar";
import { AlbumArt, Card, IconButton, Screen, SectionHeader, Text } from "@/app/components/ui";
import AppVersion from "@/app/components/common/AppVersion";
import OfflineBanner from "@/app/components/connectivity/molecules/OfflineBanner";
import { useTheme } from "@/app/theme";
import { useRecapButton } from "@/app/services/recap/useRecapButton";
import { useSongRequestsEnabled } from "@/app/services/song-requests/capability";
import { log } from "@/app/tools/log";

const defaultArt: ImageURISource = require("@/assets/images/default-album-art.jpg");
type ArtSource = ImageURISource | { uri: string };

export default function HomeScreen() {
    const theme = useTheme();
    const db = useDb();
    const userId = useCurrentUser();
    const { songId } = useActiveSong();
    const isPlaying = useIsPlaybackActive();
    const [details, setDetails] = useState<SongDetails | null>(null);
    const [art, setArt] = useState<ArtSource>(defaultArt);
    const [jams, setJams] = useState<GenreJam[]>([]);
    const [jamSongCounts, setJamSongCounts] = useState<Record<string, number>>({});
    const recapButton = useRecapButton();
    const songRequests = useSongRequestsEnabled();

    useEffect(() => {
        let cancelled = false;
        // Never rejects: everything in it that can fail is caught inside.
        void (async () => {
            if (!songId) {
                setDetails(null);
                return;
            }
            try {
                const fetched = await DbQueries.fetchSongDetails(db, songId);
                if (cancelled || fetched.song.songId !== songId) {
                    return;
                }
                setDetails(fetched);
                setArt(await Downloader.resolveAlbumArt(fetched.song));
            } catch {
                // ignore
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [db, songId]);

    // Reload saved jams whenever Home regains focus (e.g. after saving one in the builder).
    useFocusEffect(
        useCallback(() => {
            let cancelled = false;
            (async () => {
                const all = await DbQueries.getGenreJams(db, userId);
                if (cancelled) {
                    return;
                }
                setJams(all);
                const counts = await countJamSongs(db, userId, all);
                if (!cancelled) {
                    setJamSongCounts(counts);
                }
            })().catch((e) => log.warn("home", "Loading genre jams failed.", e));
            return () => {
                cancelled = true;
            };
        }, [db, userId]),
    );

    const togglePlay = async () => {
        await MediaManager.togglePlayback();
    };

    const artistText = details && details.artists.length > 0 ? details.artists.map((a) => a.name).join(", ") : "Unknown Artist";

    return (
        <Screen>
            <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: totalPlayerBarHeight + theme.space.xl }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: theme.space.md, marginBottom: theme.space.sm }}>
                    <Text variant="screenTitle">Home</Text>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: theme.space.xs }}>
                        <IconButton name="settings-outline" size={22} color={theme.color.textMuted} onPress={() => router.push("/settings")} accessibilityLabel="Settings" />
                        <IconButton name="log-out-outline" size={22} color={theme.color.textMuted} onPress={logout} accessibilityLabel="Log out" />
                    </View>
                </View>

                <OfflineBanner />

                {details ? (
                    <Card style={{ flexDirection: "row", alignItems: "center", gap: theme.space.md }}>
                        <Pressable style={{ flexDirection: "row", alignItems: "center", gap: theme.space.md, flex: 1, minWidth: 0 }} onPress={() => router.push("/now-playing")}>
                            <AlbumArt source={art} size={56} radius={theme.radius.md} />
                            <View style={{ flex: 1, minWidth: 0 }}>
                                <Text variant="micro" color="accentTint">
                                    Now playing
                                </Text>
                                <Text variant="bodyStrong" numberOfLines={1} style={{ marginTop: 2 }}>
                                    {details.song.name}
                                </Text>
                                <Text variant="caption" color="textMuted" numberOfLines={1}>
                                    {artistText}
                                </Text>
                            </View>
                        </Pressable>
                        <IconButton name={isPlaying ? "pause" : "play"} size={20} filled round={44} onPress={togglePlay} accessibilityLabel={isPlaying ? "Pause" : "Play"} />
                    </Card>
                ) : (
                    <Card>
                        <Text variant="body" color="textFaint">
                            Nothing playing yet — start a jam below.
                        </Text>
                    </Card>
                )}

                {recapButton.visible ? (
                    <Pressable onPress={() => router.push("/recap")} style={{ marginTop: theme.space.md }} accessibilityRole="button">
                        <Card tint style={{ flexDirection: "row", alignItems: "center", gap: theme.space.md, borderColor: theme.color.accentDeep }}>
                            <Ionicons name="sparkles" size={22} color={theme.color.accent} />
                            <View style={{ flex: 1, minWidth: 0 }}>
                                <Text variant="micro" color="accentTint">
                                    December only
                                </Text>
                                <Text variant="bodyStrong">Your {recapButton.year} recap is here</Text>
                            </View>
                            <Ionicons name="chevron-forward" size={18} color={theme.color.textMuted} />
                        </Card>
                    </Pressable>
                ) : null}

                <SectionHeader title="Start something" />
                <Pressable onPress={() => router.push("/genre-jam")}>
                    <Card tint style={{ borderColor: theme.color.accentDeep }}>
                        <Text variant="micro" color="accentTint">
                            Genre Jam
                        </Text>
                        <Text variant="title" style={{ marginTop: theme.space.sm }}>
                            Start a Jam
                        </Text>
                        <Text variant="body" color="textMuted" style={{ marginTop: theme.space.xs }}>
                            Your whole library, minus dislikes, leaning into what you love. No playlist required.
                        </Text>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: theme.space.md }}>
                            <Ionicons name="play" size={14} color={theme.color.accent} />
                            <Text variant="label" color="accent">
                                Open the jam builder
                            </Text>
                        </View>
                    </Card>
                </Pressable>

                {songRequests ? (
                    <Pressable onPress={() => router.push("/song-requests")} style={{ marginTop: theme.space.md }} accessibilityRole="button">
                        <Card style={{ flexDirection: "row", alignItems: "center", gap: theme.space.md }}>
                            <Ionicons name="search" size={20} color={theme.color.accent} />
                            <View style={{ flex: 1, minWidth: 0 }}>
                                <Text variant="bodyStrong">Request a song</Text>
                                <Text variant="caption" color="textMuted">
                                    {"Find one the library doesn't have yet."}
                                </Text>
                            </View>
                            <Ionicons name="chevron-forward" size={18} color={theme.color.textMuted} />
                        </Card>
                    </Pressable>
                ) : null}

                {jams.length > 0 ? (
                    <>
                        <SectionHeader title="Your Jams" />
                        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: theme.space.md, paddingRight: theme.space.md }}>
                            {jams.map((jam) => (
                                <Pressable key={jam.genreJamId} onPress={() => launchJam(jam)}>
                                    <Card style={{ width: 150 }}>
                                        <View style={{ height: 54, borderRadius: theme.radius.md, backgroundColor: theme.color.accentWash, alignItems: "center", justifyContent: "center", marginBottom: theme.space.sm }}>
                                            <Ionicons name="play" size={20} color={theme.color.accent} />
                                        </View>
                                        <Text variant="bodyStrong" numberOfLines={1}>
                                            {jam.name}
                                        </Text>
                                        <Text variant="caption" color="textFaint" numberOfLines={1}>
                                            {jamSummary(jam, jamSongCounts[jam.genreJamId])}
                                        </Text>
                                    </Card>
                                </Pressable>
                            ))}
                        </ScrollView>
                    </>
                ) : null}

                <AppVersion />
            </ScrollView>
            <PlayerBar />
        </Screen>
    );
}
