import { useCallback, useEffect, useRef, useState } from "react";
import { Animated, BackHandler, Easing, ImageURISource, LayoutChangeEvent, Pressable, useWindowDimensions, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { PLAYBACK_ISSUE_LABEL, useActiveSong, usePlaybackIssue } from "@/app/services/media-manager/mediaManager";
import { useDb } from "@/app/services/db/DbProvider";
import DbQueries from "@/app/services/db/queries";
import { SongDetails } from "@/app/services/db/types";
import { Downloader } from "@/app/services/downloader/Downloader";
import Skimmer from "@/app/components/music-control/atoms/Skimmer";
import Transport from "@/app/components/music-control/molecules/Transport";
import LyricsView from "@/app/components/lyrics/organisms/LyricsView";
import { hasDisplayableLyrics } from "@/app/tools/lrc";
import RatingControl from "@/app/components/likes/atoms/RatingControl";
import KeepControl from "@/app/components/likes/atoms/KeepControl";
import SongDownloadControl from "@/app/components/downloading/atoms/SongDownloadControl";
import AddToPlaylistSheet from "@/app/components/playlists/AddToPlaylistSheet";
import VolumeControl from "@/app/components/music-control/molecules/VolumeControl";
import { desktopShell } from "@/app/services/desktopShell";
import { AlbumArt, IconButton, MarqueeText, Screen, Text } from "@/app/components/ui";
import { useTheme } from "@/app/theme";
import { useSongRequestsEnabled } from "@/app/services/song-requests/capability";
import { usePlayNext } from "@/app/services/song-requests/playNext";
import { describeUpNext } from "@/app/tools/playNext";

const defaultArt: ImageURISource = require("@/assets/images/default-album-art.jpg");

type ArtSource = ImageURISource | { uri: string };

const COMPACT_ART = 56; // thumbnail size when lyrics are open
// Width of the Keep slot on the likes row: a 32px gap in front of KeepControl's 26px glyph. The gap is the
// separation that keeps Keep's touch area clear of the dislike button - see the row's comment below.
const KEEP_SLOT = 32 + 26;

// The desktop control bar (ShuffullApp#217) replaces the stacked controls from this window width up. Narrower
// windows, the phone and the plain web build keep the stack.
const WIDE_MIN_WIDTH = 900;
// The Keep slot in the bar: KeepControl's 26px glyph. Reserved on every song, so Like and Dislike before it never
// shift sideways between an audition song and any other (the bar packs this side against the progress bar).
const WIDE_KEEP_SLOT = 26;
// The bar's middle column (Play and the progress bar): what's left after the screen padding and a budget for the
// two side columns, kept between these bounds.
const WIDE_CENTRE_MIN = 260;
const WIDE_CENTRE_MAX = 480;
const WIDE_SIDES_BUDGET = 560;
const WIDE_SCREEN_PADDING = 32;
// The art on the wide layout fills the height above the bar, less room for the title and artist under it.
const WIDE_ART_MIN = 160;
const WIDE_ART_MAX = 440;
const WIDE_TITLE_ROOM = 110;

const OPEN_MS = 250;
const CLOSE_MS = 190;
// Snappy decelerate on open (fast out, soft settle); quick accelerate on close.
const OPEN_EASING = Easing.bezier(0.22, 1, 0.36, 1);
const CLOSE_EASING = Easing.bezier(0.4, 0, 1, 1);

// Full-screen "now playing". Lyrics are hidden by default (YT-Music style): the art sits large and the
// transport/likes are below. Tapping "Lyrics" animates the art shrinking into the top-left, the title
// sliding up beside it, and the lyrics fading in — the bottom controls stay pinned. The toggle persists
// across songs.
export default function NowPlayingScreen() {
    const theme = useTheme();
    const insets = useSafeAreaInsets();
    const db = useDb();
    const { width } = useWindowDimensions();
    const wide = desktopShell() != null && width >= WIDE_MIN_WIDTH;
    const { songId } = useActiveSong();
    const { issue } = usePlaybackIssue();
    const songRequests = useSongRequestsEnabled();
    const upNext = usePlayNext((state) => describeUpNext(state.intents, state.queuedSongIds));
    const headerLabel = issue ? PLAYBACK_ISSUE_LABEL[issue.kind] : upNext ?? "Now Playing";
    const headerColor = issue ? "accent" : upNext ? "accentTint" : "textMuted";
    const [details, setDetails] = useState<SongDetails | null>(null);
    const [art, setArt] = useState<ArtSource>(defaultArt);

    const [showLyrics, setShowLyrics] = useState(false);
    const [lyricsMounted, setLyricsMounted] = useState(false);
    const [box, setBox] = useState({ w: 0, h: 0 });
    const [showPlaylistSheet, setShowPlaylistSheet] = useState(false);
    // The one-row bar frees the height the stack used, so on desktop the art grows to fill the area above it,
    // leaving room for the title underneath. That area is flex:1 and doesn't depend on the art, so no loop.
    const artSize = wide ? Math.max(WIDE_ART_MIN, Math.min(WIDE_ART_MAX, (box.h || 400) - WIDE_TITLE_ROOM)) : Math.min(width - 96, 300);
    const progress = useRef(new Animated.Value(0)).current;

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
                // Song may have just changed out from under us; ignore.
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [db, songId]);

    const closeLyrics = useCallback(() => {
        setShowLyrics(false);
        Animated.timing(progress, { toValue: 0, duration: CLOSE_MS, easing: CLOSE_EASING, useNativeDriver: true }).start(({ finished }) => {
            if (finished) {
                setLyricsMounted(false);
            }
        });
    }, [progress]);

    const toggleLyrics = () => {
        if (!showLyrics) {
            setShowLyrics(true);
            setLyricsMounted(true);
            Animated.timing(progress, { toValue: 1, duration: OPEN_MS, easing: OPEN_EASING, useNativeDriver: true }).start();
        } else {
            closeLyrics();
        }
    };

    // Android back does what the chevron does: with lyrics open it hides them instead of leaving the player.
    // Registered only while this screen is focused, so back on a screen pushed on top (the song page) still pops it.
    useFocusEffect(
        useCallback(() => {
            if (!showLyrics) {
                return;
            }
            const sub = BackHandler.addEventListener("hardwareBackPress", () => {
                closeLyrics();
                return true;
            });
            return () => sub.remove();
        }, [showLyrics, closeLyrics]),
    );

    const onUpperLayout = (e: LayoutChangeEvent) => {
        const { width: w, height: h } = e.nativeEvent.layout;
        setBox((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };

    const song = details?.song;
    const artistText = details && details.artists.length > 0 ? details.artists.map((a) => a.name).join(", ") : "Unknown Artist";
    const hasLyrics = hasDisplayableLyrics(song);
    const showToggle = hasLyrics || showLyrics;

    // Geometry: art animates from big+centered (progress 0) to COMPACT_ART top-left (progress 1).
    const tx0 = (box.w - artSize) / 2;
    const ty0 = Math.max(8, (box.h - artSize) / 2 - 24);
    const s1 = COMPACT_ART / (artSize || 1);
    const tx1 = (COMPACT_ART - artSize) / 2;
    const ty1 = 8 + (COMPACT_ART - artSize) / 2;
    const bigMetaTop = ty0 + artSize + theme.space.lg;

    const artTransform = {
        transform: [
            { translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [tx0, tx1] }) },
            { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [ty0, ty1] }) },
            { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [1, s1] }) },
        ],
    };
    // Crisp sequencing: big title clears early, then the compact title and lyrics arrive as the art settles.
    const bigMetaOpacity = progress.interpolate({ inputRange: [0, 0.25], outputRange: [1, 0], extrapolate: "clamp" });
    const compactMetaOpacity = progress.interpolate({ inputRange: [0.45, 0.8], outputRange: [0, 1], extrapolate: "clamp" });
    // Lyrics get a visible fade-in window plus a small upward drift so they ease in rather than blink on.
    const lyricsOpacity = progress.interpolate({ inputRange: [0.45, 0.92], outputRange: [0, 1], extrapolate: "clamp" });
    const lyricsTranslateY = progress.interpolate({ inputRange: [0.45, 1], outputRange: [14, 0], extrapolate: "clamp" });

    return (
        <Screen>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: theme.space.sm }}>
                {/* With lyrics open, the chevron steps back to the art view (same as "Hide lyrics") rather
                    than closing the player outright. */}
                <IconButton
                    name="chevron-down"
                    size={26}
                    color={theme.color.textMuted}
                    onPress={showLyrics ? closeLyrics : () => router.back()}
                    accessibilityLabel={showLyrics ? "Hide lyrics" : "Close"}
                />
                {/* Deliberately the SAME slot as "Now Playing" rather than a banner of its own: this screen
                    reserves layout instead of mounting and unmounting, so that anything appearing cannot
                    shift the art and title. A requested song set to play next (ShuffullApp#108) shows here too,
                    below a playback issue. */}
                <Text
                    variant="micro"
                    color={headerColor}
                    numberOfLines={1}
                    style={{ flexShrink: 1, marginHorizontal: theme.space.sm }}
                >
                    {headerLabel}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: theme.space.sm }}>
                    {songRequests ? (
                        <IconButton
                            name="search"
                            size={20}
                            color={theme.color.textMuted}
                            onPress={() => router.push("/song-requests")}
                            accessibilityLabel="Request a song"
                        />
                    ) : null}
                    {/* In the desktop bar, Download sits with the other song actions. */}
                    {details && !wide ? <SongDownloadControl song={details.song} /> : null}
                    <IconButton
                        name="information-circle-outline"
                        size={22}
                        color={theme.color.textMuted}
                        onPress={() => details && router.push({ pathname: "/song/[id]", params: { id: details.song.songId } })}
                        accessibilityLabel="Song info"
                    />
                </View>
            </View>

            {details == null ? (
                <View style={{ flex: 1, justifyContent: "center", alignItems: "center" }}>
                    <Text variant="body" color="textFaint">
                        Nothing playing
                    </Text>
                </View>
            ) : (
                <>
                    {/* Upper area: animated art + meta + lyrics, all absolutely positioned so the art can morph. */}
                    <View style={{ flex: 1, marginTop: theme.space.sm }} onLayout={onUpperLayout}>
                        {box.w > 0 && box.h > 0 ? (
                            <>
                                {lyricsMounted ? (
                                    <Animated.View
                                        pointerEvents={showLyrics ? "auto" : "none"}
                                        style={{
                                            position: "absolute",
                                            left: 0,
                                            right: 0,
                                            top: COMPACT_ART + 24,
                                            bottom: 0,
                                            opacity: lyricsOpacity,
                                            transform: [{ translateY: lyricsTranslateY }],
                                        }}
                                    >
                                        <LyricsView song={details.song} />
                                    </Animated.View>
                                ) : null}

                                <Animated.View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: bigMetaTop, alignItems: "center", opacity: bigMetaOpacity }}>
                                    <MarqueeText variant="title" center active={!showLyrics}>
                                        {details.song.name}
                                    </MarqueeText>
                                    <MarqueeText variant="body" color="textMuted" center active={!showLyrics} style={{ marginTop: theme.space.xs }}>
                                        {artistText}
                                    </MarqueeText>
                                </Animated.View>

                                <Animated.View
                                    pointerEvents="none"
                                    style={{ position: "absolute", left: COMPACT_ART + theme.space.md, right: 0, top: 8, height: COMPACT_ART, justifyContent: "center", opacity: compactMetaOpacity }}
                                >
                                    <MarqueeText variant="bodyStrong" active={showLyrics}>
                                        {details.song.name}
                                    </MarqueeText>
                                    <MarqueeText variant="caption" color="textMuted" active={showLyrics}>
                                        {artistText}
                                    </MarqueeText>
                                </Animated.View>

                                <Animated.View pointerEvents="none" style={[{ position: "absolute", left: 0, top: 0, width: artSize, height: artSize }, artTransform]}>
                                    <AlbumArt source={art} size={artSize} elevated />
                                </Animated.View>
                            </>
                        ) : (
                            <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
                                <AlbumArt source={art} size={artSize} elevated />
                            </View>
                        )}
                    </View>

                    {wide ? (
                        <WideControlBar
                            song={details.song}
                            windowWidth={width}
                            showToggle={showToggle}
                            showLyrics={showLyrics}
                            onToggleLyrics={toggleLyrics}
                            onAddToPlaylist={() => setShowPlaylistSheet(true)}
                        />
                    ) : (
                    /* Bottom controls: always pinned. paddingBottom clears the nav bar (edge-to-edge, SDK 54). */
                        <View style={{ marginTop: theme.space.md, paddingBottom: insets.bottom }}>
                            <Skimmer showTimes />
                            <View style={{ marginTop: theme.space.md }}>
                                <Transport />
                            </View>
                            {/* Keep sits beside the rating control, and ONLY for audition songs (it is a no-op for
                            anything else). Until now it existed solely as a bookmark glyph on audition
                            playlist ROWS, which is unreachable while a song is playing full-screen - the exact
                            moment you decide whether to keep it, and the only view you get on a phone.

                            Both Keep slots are ALWAYS reserved, and the empty left one is what pins like/dislike
                            dead centre under the transport's play button on EVERY song. Mounting Keep on the
                            right of a centred row used to slide the pair ~23px left on precisely the songs that
                            have a Keep button, so the thumbs-down glyph moved out from under the spot muscle
                            memory had just learned on the previous non-audition song - and the bookmark slid
                            into it. Since keepSong is one-way, that swap turned a routine mis-tap into an
                            unrecoverable one, on audition songs, where you rate most. */}
                            <View style={{ marginTop: theme.space.lg, flexDirection: "row", alignItems: "center", justifyContent: "center" }}>
                                <View style={{ width: KEEP_SLOT }} />
                                <RatingControl songId={details.song.songId} gap={theme.space.xl} />
                                {/* flex-end spends the slot as a gap in front of the glyph, not behind it. */}
                                <View style={{ width: KEEP_SLOT, alignItems: "flex-end" }}>
                                    {details.song.exploratory ? <KeepControl songId={details.song.songId} /> : null}
                                </View>
                            </View>
                            {/* The lyrics pill ALWAYS occupies its slot, and is merely made invisible when a song
                            has none. Unmounting it shortens this pinned stack, which grows the flex:1 area
                            above — and because the art is centred off that area's measured height, the
                            artwork and title visibly jump every time playback moves between a song with
                            lyrics and one without. Reserving the space keeps the whole screen still. */}
                            <View
                                style={{ alignItems: "center", marginTop: theme.space.lg, marginBottom: theme.space.sm }}
                                pointerEvents={showToggle ? "auto" : "none"}
                                // Keep the hidden placeholder out of the accessibility tree — it is layout, not a control.
                                accessibilityElementsHidden={!showToggle}
                                importantForAccessibility={showToggle ? "auto" : "no-hide-descendants"}
                            >
                                <Pressable
                                    onPress={toggleLyrics}
                                    disabled={!showToggle}
                                    accessibilityRole="button"
                                    accessibilityLabel={showLyrics ? "Hide lyrics" : "Show lyrics"}
                                    style={({ pressed }) => ({
                                        flexDirection: "row",
                                        alignItems: "center",
                                        gap: 6,
                                        paddingVertical: theme.space.sm,
                                        paddingHorizontal: theme.space.lg,
                                        borderRadius: theme.radius.pill,
                                        backgroundColor: theme.color.surface,
                                        borderWidth: 1,
                                        borderColor: theme.color.line,
                                        opacity: !showToggle ? 0 : pressed ? 0.8 : 1,
                                    })}
                                >
                                    <Ionicons name={showLyrics ? "chevron-down" : "chevron-up"} size={14} color={theme.color.textMuted} />
                                    <Text variant="label" color="textMuted">
                                        {showLyrics ? "Hide lyrics" : "Lyrics"}
                                    </Text>
                                </Pressable>
                            </View>
                        </View>
                    )}
                    <AddToPlaylistSheet songId={details.song.songId} visible={showPlaylistSheet} onClose={() => setShowPlaylistSheet(false)} />
                </>
            )}
        </Screen>
    );
}

interface WideControlBarProps {
    song: SongDetails["song"];
    windowWidth: number;
    showToggle: boolean;
    showLyrics: boolean;
    onToggleLyrics: () => void;
    onAddToPlaylist: () => void;
}

// The desktop control bar (ShuffullApp#217): every control on one row under the art, the way desktop players lay
// them out. Song actions on the left, playback in the middle, the speaker's volume on the right.
//
// Like stays LEFT of Dislike, as everywhere else in the app (a second click on Like makes it Love). Two
// placeholders are kept on every song, as on the phone layout and for the same reason: the Keep slot, and the
// Lyrics button, which is invisible rather than removed when a song has none. This side packs against the
// progress bar, so either one unmounting would slide the buttons before it - Like and Dislike - and a mis-tap on
// the one-way Keep can't be undone.
//
// The middle column has a fixed width and both sides take an equal share of the rest, so Play sits dead centre
// in the window whatever the sides hold. Each side packs its controls against the middle column, so the song
// actions and the volume sit right beside the progress bar rather than out at the window edges.
function WideControlBar({ song, windowWidth, showToggle, showLyrics, onToggleLyrics, onAddToPlaylist }: WideControlBarProps) {
    const theme = useTheme();
    const insets = useSafeAreaInsets();
    const centreWidth = Math.min(WIDE_CENTRE_MAX, Math.max(WIDE_CENTRE_MIN, windowWidth - WIDE_SCREEN_PADDING - WIDE_SIDES_BUDGET));
    const songId = song.songId;

    return (
        <View style={{ flexDirection: "row", alignItems: "center", marginTop: theme.space.md, marginBottom: theme.space.lg, paddingBottom: insets.bottom }}>
            <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: theme.space.lg, paddingRight: theme.space.lg, minWidth: 0 }}>
                <RatingControl songId={songId} gap={theme.space.lg} />
                <View style={{ width: WIDE_KEEP_SLOT, alignItems: "center" }}>{song.exploratory ? <KeepControl songId={songId} /> : null}</View>
                <View style={{ width: 1, height: 20, backgroundColor: theme.color.lineStrong }} />
                <IconButton name="add-circle-outline" size={24} color={theme.color.textMuted} onPress={onAddToPlaylist} accessibilityLabel="Add to playlist" />
                <SongDownloadControl song={song} />
                <View
                    pointerEvents={showToggle ? "auto" : "none"}
                    accessibilityElementsHidden={!showToggle}
                    importantForAccessibility={showToggle ? "auto" : "no-hide-descendants"}
                    style={{ opacity: showToggle ? 1 : 0 }}
                >
                    <IconButton
                        name={showLyrics ? "document-text" : "document-text-outline"}
                        size={22}
                        color={showLyrics ? theme.color.accent : theme.color.textMuted}
                        onPress={onToggleLyrics}
                        accessibilityLabel={showLyrics ? "Hide lyrics" : "Show lyrics"}
                    />
                </View>
            </View>
            <View style={{ width: centreWidth, alignItems: "center", gap: theme.space.xs }}>
                <Transport compact />
                <Skimmer inline />
            </View>
            <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "flex-start", paddingLeft: theme.space.lg, minWidth: 0 }}>
                <VolumeControl width={112} />
            </View>
        </View>
    );
}
