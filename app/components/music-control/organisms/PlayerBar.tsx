import { ImageURISource, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { useEffect, useState } from "react";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { PLAYBACK_ISSUE_LABEL, useActiveSong, useAuditionFinished, useIsPlaybackActive, usePlaybackIssue } from "@/app/services/media-manager/mediaManager";
import { useDb } from "@/app/services/db/DbProvider";
import DbQueries from "@/app/services/db/queries";
import { Song } from "@/app/services/db/models";
import { Downloader } from "@/app/services/downloader/Downloader";
import { SongDetails } from "@/app/services/db/types";
import { MediaManager } from "@/app/services/media-manager";
import { AlbumArt, IconButton, MarqueeText, Text } from "@/app/components/ui";
import { useTheme } from "@/app/theme";
import { useServerReachability } from "@/app/services/connectivity/serverReachability";
import VolumeControl from "@/app/components/music-control/molecules/VolumeControl";

const defaultArt: ImageURISource = require("@/assets/images/default-album-art.jpg");

type ArtSource = ImageURISource | { uri: string };

async function getAlbumArtUri(song?: Song): Promise<ArtSource> {
    if (song == undefined) {
        return defaultArt;
    }
    const albumArtUri = Downloader.generateLocalAlbumArtUri(song);
    if (await Downloader.fileExists(albumArtUri)) {
        return { uri: albumArtUri };
    }
    return { uri: await Downloader.generateServerAlbumArtUrl(song) };
}

const playerBarHeight = 56;
// The volume slider (desktop only) shows from this window width, and its percentage from the wider one.
const VOLUME_MIN_WIDTH = 520;
const VOLUME_PERCENT_MIN_WIDTH = 720;
const margin = 8;
export const totalPlayerBarHeight = playerBarHeight + margin * 2;

// Persistent mini-player. On tab screens it sits just above the tab bar (which already reserves the nav-bar
// inset). On screens presented OVER the tabs (song info, artist, genre-jam) there's no tab bar, so pass
// `floating` to lift it above the Android nav buttons by the bottom safe-area inset (edge-to-edge, SDK 54).
// Tapping the song opens the full Now Playing screen.
export default function PlayerBar({ floating = false }: { floating?: boolean }) {
    const theme = useTheme();
    const insets = useSafeAreaInsets();
    const { width } = useWindowDimensions();
    const db = useDb();
    const isPlaying = useIsPlaybackActive();
    const { songId } = useActiveSong();
    const { issue } = usePlaybackIssue();
    const { playlistId: finishedAuditionId } = useAuditionFinished();
    const isOffline = useServerReachability((state) => state.reachability === "unreachable");
    const [songInfo, setSongInfo] = useState<SongDetails | null>(null);
    const [albumArt, setAlbumArt] = useState<ArtSource>(defaultArt);

    useEffect(() => {
        // Never rejects: everything in it that can fail is caught inside.
        void (async () => {
            if (songId == undefined) {
                setSongInfo(null);
                return;
            }
            try {
                const fetched = await DbQueries.fetchSongDetails(db, songId);
                if (songId != fetched.song.songId) {
                    setSongInfo(null);
                    return;
                }
                setSongInfo(fetched);
                setAlbumArt(await getAlbumArtUri(fetched.song));
            } catch {
                // Song may have changed out from under us; ignore.
            }
        })();
    }, [db, songId]);

    const controlMedia = async () => {
        await MediaManager.togglePlayback();
    };

    if (songInfo == null) {
        return null;
    }

    // The artist line gives way to the player's issue, so a stalled or failed song is flagged on every screen and
    // not only on Now Playing. Likewise when playback stopped because an audition mix is fully evaluated:
    // otherwise the silence reads as a fault. And while offline, so a shuffle of downloads only isn't a surprise.
    let caption = songInfo.artists.map((x) => x.name).join(", ");
    if (issue) {
        caption = PLAYBACK_ISSUE_LABEL[issue.kind];
    } else if (finishedAuditionId) {
        caption = "Audition complete";
    } else if (isOffline) {
        caption = `Offline · ${caption}`;
    }

    return (
        <View
            style={{
                position: "absolute",
                left: theme.space.md,
                right: theme.space.md,
                bottom: margin + (floating ? insets.bottom : 0),
                height: playerBarHeight,
                borderRadius: theme.radius.lg,
                // Opaque backplate: this is a floating bar over scrolling content, so a solid base is needed
                // or the page's text bleeds through. The surfaceAlt tint is layered on top (overlay below) to
                // keep the intended glassy look without losing readability.
                backgroundColor: theme.color.bg,
                borderWidth: 1,
                borderColor: theme.color.lineStrong,
                flexDirection: "row",
                alignItems: "center",
                paddingHorizontal: theme.space.sm,
                gap: theme.space.sm,
                ...theme.shadow.card,
            }}
        >
            <View
                pointerEvents="none"
                style={{ ...StyleSheet.absoluteFillObject, borderRadius: theme.radius.lg, backgroundColor: theme.color.surfaceAlt }}
            />
            <Pressable style={{ flexDirection: "row", alignItems: "center", gap: theme.space.sm, flex: 1, minWidth: 0 }} onPress={() => router.push("/now-playing")}>
                <AlbumArt source={albumArt} size={40} radius={theme.radius.sm} />
                <View style={{ flex: 1, minWidth: 0 }}>
                    <MarqueeText variant="label">{songInfo.song.name}</MarqueeText>
                    <Text variant="caption" color={issue || finishedAuditionId || isOffline ? "accent" : "textMuted"} numberOfLines={1}>
                        {caption}
                    </Text>
                </View>
            </Pressable>
            {/* Desktop only (renders nothing elsewhere): the speaker's volume, on every screen (ShuffullApp#217).
                A narrow window drops the percentage, then the whole control, so the song title keeps its room. */}
            {width >= VOLUME_MIN_WIDTH ? <VolumeControl width={width >= VOLUME_PERCENT_MIN_WIDTH ? 112 : 80} showPercent={width >= VOLUME_PERCENT_MIN_WIDTH} /> : null}
            {/* The player stops on a song it can't play instead of skipping it, so the skip has to be in reach
                here rather than one screen away. It goes BEFORE Play so Play stays where it always is: a user
                reaching for Play to retry the song must not hit Next instead. */}
            {issue?.kind === "unplayable" ? (
                <IconButton name="play-skip-forward" size={22} color={theme.color.textPrimary} onPress={() => MediaManager.skip()} accessibilityLabel="Next" />
            ) : null}
            <IconButton name={isPlaying ? "pause" : "play"} size={22} color={theme.color.textPrimary} onPress={controlMedia} accessibilityLabel={isPlaying ? "Pause" : "Play"} />
        </View>
    );
}
