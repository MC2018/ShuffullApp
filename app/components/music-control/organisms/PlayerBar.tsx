import { GestureResponderEvent, ImageURISource, LayoutChangeEvent, Platform, StyleSheet, useWindowDimensions, View } from "react-native";
import { useEffect, useRef, useState } from "react";
import { useProgress } from "react-native-track-player";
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
import { formatPlaybackTime, HOLD_MOVE_TOLERANCE_PX, HOLD_TO_SCRUB_MS, progressFraction, scrubTarget } from "@/app/tools/playerBarScrub";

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
// Each transport button gets this much width of its own, so their touch areas never overlap.
const buttonWidth = 40;
// After a scrub lets go, the line shows where it landed for this long, until the player's own position catches up
// (the progress poll runs once a second, so without this the line would flick back for a moment).
const SEEK_SETTLE_MS = 1_500;

interface Hold {
    startX: number;
    startY: number;
    // The finger's latest x, so the drag is measured from where it rested when the hold fired: no jump on the
    // first move.
    lastX: number;
    // The finger moved too far before the hold fired: it's a swipe, so it neither scrubs nor opens Now Playing.
    cancelled: boolean;
    // Set once the hold fired: where the song was then, which the drag moves away from, from the finger's x then.
    scrubFrom?: number;
    scrubX?: number;
    // The song the scrub is for. If the player moves on mid-hold, letting go seeks nothing.
    songId?: string;
    timer?: ReturnType<typeof setTimeout>;
}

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
    // Only while the app is in front: nobody sees the line in the background, so don't poll the player there.
    const { position, duration } = useProgress(1000, false);
    // Where a scrub would land right now, while one is in progress.
    const [scrubPosition, setScrubPosition] = useState<number | null>(null);
    const [settlingAt, setSettlingAt] = useState<number | null>(null);
    const hold = useRef<Hold | null>(null);
    const trackWidth = useRef(0);
    const progress = useRef({ position, duration, songId });
    progress.current = { position, duration, songId };

    useEffect(() => {
        if (settlingAt == null) {
            return;
        }
        const timer = setTimeout(() => setSettlingAt(null), SEEK_SETTLE_MS);
        return () => clearTimeout(timer);
    }, [settlingAt]);

    // A hold still pending when the bar goes away must not fire into an unmounted component.
    useEffect(() => () => clearTimeout(hold.current?.timer), []);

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

    // Tap the song to open Now Playing; press and hold it to scrub (ShuffullApp#255). Built on the plain responder
    // system rather than a Pressable, which can't report the finger's movement after a long press. The buttons are
    // Pressables nested inside the bar, so they take their own touches first and holding one never scrubs.
    const endHold = () => {
        clearTimeout(hold.current?.timer);
        hold.current = null;
        setScrubPosition(null);
    };

    const onGrant = (e: GestureResponderEvent) => {
        const { pageX, pageY } = e.nativeEvent;
        const h: Hold = { startX: pageX, startY: pageY, lastX: pageX, cancelled: false };
        h.timer = setTimeout(() => {
            const { position: now, duration: length, songId: playing } = progress.current;
            // A song whose length isn't known yet has nothing to scrub through; letting go then just opens it.
            if (hold.current === h && !h.cancelled && length > 0) {
                h.scrubFrom = now;
                h.scrubX = h.lastX;
                h.songId = playing;
                setScrubPosition(now);
            }
        }, HOLD_TO_SCRUB_MS);
        hold.current = h;
    };

    const onMove = (e: GestureResponderEvent) => {
        const h = hold.current;
        if (h == null || h.cancelled) {
            return;
        }
        const { pageX, pageY } = e.nativeEvent;
        h.lastX = pageX;
        if (h.scrubFrom == null) {
            if (Math.hypot(pageX - h.startX, pageY - h.startY) > HOLD_MOVE_TOLERANCE_PX) {
                h.cancelled = true;
                clearTimeout(h.timer);
            }
            return;
        }
        setScrubPosition(scrubTarget(h.scrubFrom, pageX - (h.scrubX ?? h.startX), trackWidth.current, progress.current.duration));
    };

    const onRelease = (e: GestureResponderEvent) => {
        const h = hold.current;
        endHold();
        if (h == null || h.cancelled) {
            return;
        }
        if (h.scrubFrom == null) {
            router.push("/now-playing");
            return;
        }
        if (h.songId !== progress.current.songId) {
            return;
        }
        const target = scrubTarget(h.scrubFrom, e.nativeEvent.pageX - (h.scrubX ?? h.startX), trackWidth.current, progress.current.duration);
        setSettlingAt(target);
        // A seek the player refuses just leaves the song where it was; stop showing the target then.
        MediaManager.seekTo(target).catch(() => setSettlingAt(null));
    };

    const onTrackLayout = (e: LayoutChangeEvent) => {
        trackWidth.current = e.nativeEvent.layout.width;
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

    const lineFraction = progressFraction(settlingAt ?? position, duration);
    const scrubFraction = progressFraction(scrubPosition ?? 0, duration);
    const innerRadius = theme.radius.lg - 1;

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
            {/* How far into the song: a thin line along the bottom edge, clipped to the bar's rounded corners. */}
            <View pointerEvents="none" style={{ ...StyleSheet.absoluteFillObject, borderRadius: innerRadius, overflow: "hidden" }}>
                <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 2, backgroundColor: theme.color.line }} />
                <View style={{ position: "absolute", left: 0, bottom: 0, height: 2, width: `${lineFraction * 100}%`, backgroundColor: theme.color.accent }} />
            </View>
            <View
                style={{ flexDirection: "row", alignItems: "center", gap: theme.space.sm, flex: 1, minWidth: 0, ...(Platform.OS === "web" ? { userSelect: "none" } : null) }}
                accessibilityRole="button"
                accessibilityLabel={`${songInfo.song.name}. Open Now Playing`}
                accessibilityHint="Hold and slide to move through the song"
                onStartShouldSetResponder={() => true}
                // Once scrubbing, keep the finger: a parent that wants the gesture mid-scrub doesn't get it.
                onResponderTerminationRequest={() => hold.current?.scrubFrom == null}
                onResponderGrant={onGrant}
                onResponderMove={onMove}
                onResponderRelease={onRelease}
                onResponderTerminate={endHold}
            >
                <AlbumArt source={albumArt} size={40} radius={theme.radius.sm} />
                <View style={{ flex: 1, minWidth: 0 }}>
                    <MarqueeText variant="label">{songInfo.song.name}</MarqueeText>
                    <Text variant="caption" color={issue || finishedAuditionId || isOffline ? "accent" : "textMuted"} numberOfLines={1}>
                        {caption}
                    </Text>
                </View>
            </View>
            {/* Desktop only (renders nothing elsewhere): the speaker's volume, on every screen (ShuffullApp#217).
                A narrow window drops the percentage, then the whole control, so the song title keeps its room. */}
            {width >= VOLUME_MIN_WIDTH ? <VolumeControl width={width >= VOLUME_PERCENT_MIN_WIDTH ? 112 : 80} showPercent={width >= VOLUME_PERCENT_MIN_WIDTH} /> : null}
            {/* Previous / Play / Next, always (ShuffullApp#255). They go through MediaManager like Now Playing's, so in
                audition mode the deck decides what they do. Next also matters when the player stops on a song it
                can't play instead of skipping it: the way on is right here rather than one screen away. */}
            <View style={{ flexDirection: "row", alignItems: "center" }}>
                <IconButton name="play-skip-back" size={20} hitSlop={0} style={styles.transportButton} onPress={() => MediaManager.previous()} accessibilityLabel="Previous" />
                <IconButton name={isPlaying ? "pause" : "play"} size={22} hitSlop={0} style={styles.transportButton} onPress={controlMedia} accessibilityLabel={isPlaying ? "Pause" : "Play"} />
                <IconButton name="play-skip-forward" size={20} hitSlop={0} style={styles.transportButton} onPress={() => MediaManager.skip()} accessibilityLabel="Next" />
            </View>
            {/* While held, the bar turns into a slider: where the song will be, and its length. It covers the buttons
                too, which can't be pressed mid-scrub anyway: the held finger is the bar's. */}
            {scrubPosition != null ? (
                <View
                    pointerEvents="none"
                    style={{ ...StyleSheet.absoluteFillObject, borderRadius: innerRadius, overflow: "hidden", backgroundColor: theme.color.bg }}
                >
                    <View
                        style={{
                            flex: 1,
                            flexDirection: "row",
                            alignItems: "center",
                            gap: theme.space.md,
                            paddingHorizontal: theme.space.lg,
                            backgroundColor: theme.color.surfaceAlt,
                        }}
                    >
                        <Text variant="caption" color="textPrimary" style={styles.scrubTime}>
                            {formatPlaybackTime(scrubPosition)}
                        </Text>
                        <View onLayout={onTrackLayout} style={{ flex: 1, height: 16, justifyContent: "center" }}>
                            <View style={{ height: 4, borderRadius: 2, backgroundColor: theme.color.lineStrong }} />
                            <View
                                style={{
                                    position: "absolute",
                                    left: 0,
                                    height: 4,
                                    borderRadius: 2,
                                    width: `${scrubFraction * 100}%`,
                                    backgroundColor: theme.color.accent,
                                }}
                            />
                            <View
                                style={{
                                    position: "absolute",
                                    left: `${scrubFraction * 100}%`,
                                    marginLeft: -8,
                                    width: 16,
                                    height: 16,
                                    borderRadius: 8,
                                    backgroundColor: theme.color.accent,
                                }}
                            />
                        </View>
                        <Text variant="caption" color="textMuted" style={styles.scrubTime}>
                            {formatPlaybackTime(duration)}
                        </Text>
                    </View>
                </View>
            ) : null}
        </View>
    );
}

const styles = StyleSheet.create({
    transportButton: { width: buttonWidth, height: 48, alignItems: "center", justifyContent: "center" },
    // Fixed-width times, so the track doesn't twitch as "9:59" becomes "10:00".
    scrubTime: { minWidth: 36, textAlign: "center", fontVariant: ["tabular-nums"] },
});
