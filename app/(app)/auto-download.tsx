import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Switch, View } from "react-native";
import { router, useFocusEffect } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { useDb } from "@/app/services/db/DbProvider";
import { useCurrentUser } from "@/app/services/auth/CurrentUserProvider";
import DbQueries from "@/app/services/db/queries";
import { AutoDownloader, downloadsSupported } from "@/app/services/downloader/autoDownloader";
import { DeviceStorage, readDeviceStorage } from "@/app/services/downloader/deviceStorage";
import { useDownloadStatus } from "@/app/services/downloader/downloadStatus";
import { Card, Chip, IconButton, Screen, Text } from "@/app/components/ui";
import { useTheme } from "@/app/theme";
import { showAlert } from "@/app/tools/dialog";
import { log } from "@/app/tools/log";
import {
    AUTO_DOWNLOAD_TIERS,
    AutoDownloadSettings,
    AutoDownloadTier,
    CandidatePlaylist,
    CandidateSong,
    DownloadSource,
    formatBytes,
    getSongSizeSource,
    MAX_MIX_WEEKS,
    planSizes,
    SizeTally,
} from "@/app/tools/autoDownloads";

// Settings → Auto-download (ShuffullApp#226, design A of shuffull-workspace#150). This device's rules for keeping songs
// offline by themselves, with what each choice weighs: a ladder of tiers, extras on top (the latest audition mixes,
// Subscriptions, chosen playlists), and the free space to leave. Every change saves at once; the engine
// (ShuffullApp#225) acts on it after its 10-minute hold. The numbers come from the same rules the engine runs
// (planSizes), so a size shown is what a run would download.

const TIER_LABELS: Record<AutoDownloadTier, { title: string; subtitle: string }> = {
    off: { title: "Off", subtitle: "Only songs you download yourself." },
    loved: { title: "Loved", subtitle: "Songs you love." },
    liked: { title: "Liked and loved", subtitle: "Every song you like or love." },
    library: { title: "My library", subtitle: "Everything kept, liked or loved." },
    all: { title: "Everything", subtitle: "Your whole library, auditions included." },
};

const FLOOR_CHOICES_GB = [1, 2, 5, 10, 20];
const GB = 1024 ** 3;

interface LibraryState {
    songs: CandidateSong[];
    playlists: CandidatePlaylist[];
    downloaded: Map<string, DownloadSource>;
    blocked: Set<string>;
}

export default function AutoDownloadScreen() {
    const theme = useTheme();
    const db = useDb();
    const userId = useCurrentUser();
    const supported = downloadsSupported();
    const completedCount = useDownloadStatus((s) => s.status.completedCount);
    // Desktop downloads over any network (desktopDownloadAdapter); absent means Wi-Fi only, as on a phone.
    const wifiOnly = useDownloadStatus((s) => s.status.wifiOnly) !== false;
    const [settings, setSettings] = useState<AutoDownloadSettings | null>(null);
    const [library, setLibrary] = useState<LibraryState | null>(null);
    const [storage, setStorage] = useState<DeviceStorage>({ freeBytes: undefined, totalBytes: undefined });

    const load = useCallback(async () => {
        const [nextSettings, songs, playlists, sources, blocked, nextStorage] = await Promise.all([
            DbQueries.getAutoDownloadSettings(db),
            DbQueries.getAutoDownloadCandidates(db, userId),
            DbQueries.getAutoDownloadPlaylists(db, userId),
            DbQueries.getDownloadSources(db),
            DbQueries.getAutoDownloadBlocks(db),
            readDeviceStorage(),
        ]);
        setSettings(nextSettings);
        setLibrary({ songs, playlists, downloaded: sources.downloaded, blocked });
        setStorage(nextStorage);
    }, [db, userId]);

    const reload = useCallback(() => {
        if (supported) {
            load().catch((e) => log.warn("auto-downloads", "Loading the Auto-download screen failed.", e));
        }
    }, [supported, load]);

    // On focus, and again as downloads land while the screen is open (saved space and free space both move).
    useFocusEffect(reload);
    const seenCompleted = useRef(completedCount);
    useEffect(() => {
        if (completedCount !== seenCompleted.current) {
            seenCompleted.current = completedCount;
            reload();
        }
    }, [completedCount, reload]);

    const plan = useMemo(() => {
        if (!settings || !library) {
            return undefined;
        }
        return planSizes({ settings, ...library, sizes: getSongSizeSource(), nowMs: Date.now() });
    }, [settings, library]);

    const save = (changes: Partial<AutoDownloadSettings>) => {
        if (!settings) {
            return;
        }
        setSettings((current) => (current ? { ...current, ...changes } : current));
        DbQueries.saveAutoDownloadSettings(db, changes)
            // A run now starts the 10-minute hold, so the "applies after 10 minutes" footer is true from this tap.
            .then(() => AutoDownloader.shared(db).run())
            .catch((e) => {
                log.warn("auto-downloads", "Saving the auto-download rules failed.", e);
                showAlert("Couldn't save", "Your change wasn't saved. Please try again.");
                void load();
            });
    };

    const allowBlockedAgain = () => {
        const n = library?.blocked.size ?? 0;
        showAlert(
            "Download them again?",
            `${n} ${n === 1 ? "song" : "songs"} you removed by hand will be downloaded again if your rules want them.`,
            [
                { text: "Cancel", style: "cancel" },
                {
                    text: "Allow",
                    onPress: () => {
                        DbQueries.clearAutoDownloadBlocks(db)
                            .then(load)
                            .then(() => AutoDownloader.shared(db).run())
                            .catch((e) => log.warn("auto-downloads", "Clearing the removed-by-hand list failed.", e));
                    },
                },
            ],
        );
    };

    const header = (
        <View style={{ flexDirection: "row", alignItems: "center", gap: theme.space.sm, marginTop: theme.space.md, marginBottom: theme.space.md }}>
            <IconButton name="chevron-back" size={24} color={theme.color.textPrimary} onPress={() => router.back()} accessibilityLabel="Back" />
            <Text variant="screenTitle">Auto-download</Text>
        </View>
    );

    if (!supported) {
        return (
            <Screen>
                {header}
                <Text variant="body" color="textMuted">
                    Downloads aren&apos;t available in the browser. Use the phone or desktop app to keep songs offline.
                </Text>
            </Screen>
        );
    }

    if (!settings || !plan) {
        return <Screen>{header}</Screen>;
    }

    const extrasDisabled = settings.tier === "all";
    const adds = plan.toDownload.bytes;
    const freeAfter = storage.freeBytes == undefined ? undefined : storage.freeBytes - adds + plan.toRemove.bytes;
    const breaksFloor = freeAfter != undefined && freeAfter < settings.freeFloorBytes;

    return (
        <Screen>
            {header}
            <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: theme.space.sm, paddingBottom: theme.space.xxxl }}>
                <StorageCard
                    storage={storage}
                    savedBytes={plan.savedNow.bytes}
                    addsBytes={adds}
                    removesBytes={plan.toRemove.bytes}
                    freeAfter={freeAfter}
                    floorBytes={settings.freeFloorBytes}
                    breaksFloor={breaksFloor}
                />

                <SectionLabel>Keep offline</SectionLabel>
                <Card style={{ paddingVertical: theme.space.xs }}>
                    {AUTO_DOWNLOAD_TIERS.map((tier) => (
                        <RadioRow
                            key={tier}
                            selected={settings.tier === tier}
                            title={TIER_LABELS[tier].title}
                            subtitle={TIER_LABELS[tier].subtitle}
                            right={tier === "off" ? undefined : describeTally(plan.tiers[tier])}
                            onPress={() => save({ tier })}
                        />
                    ))}
                </Card>

                <SectionLabel>Also keep</SectionLabel>
                <Card style={{ gap: theme.space.md, opacity: extrasDisabled ? 0.45 : 1 }}>
                    <View pointerEvents={extrasDisabled ? "none" : "auto"} style={{ gap: theme.space.md }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: theme.space.md }}>
                            <View style={{ flex: 1, minWidth: 0 }}>
                                <Text variant="bodyStrong">Latest audition mixes</Text>
                                <Text variant="caption" color="textMuted">
                                    {settings.mixWeeks === 0
                                        ? "None"
                                        : `${weeks(settings.mixWeeks)} · ${plan.mixes.playlists} ${plan.mixes.playlists === 1 ? "mix" : "mixes"} · ${describeAdds(plan.mixes.adds)}`}
                                </Text>
                            </View>
                            <Stepper
                                value={settings.mixWeeks}
                                min={0}
                                max={MAX_MIX_WEEKS}
                                label={weeks(settings.mixWeeks)}
                                onChange={(mixWeeks) => save({ mixWeeks })}
                            />
                        </View>
                        {settings.mixWeeks > 0 ? (
                            <Pressable
                                onPress={() => save({ mixUnheardOnly: !settings.mixUnheardOnly })}
                                style={{ flexDirection: "row", alignItems: "center", gap: theme.space.sm }}
                                accessibilityRole="checkbox"
                                accessibilityState={{ checked: settings.mixUnheardOnly }}
                            >
                                <Ionicons
                                    name={settings.mixUnheardOnly ? "checkbox" : "square-outline"}
                                    size={20}
                                    color={settings.mixUnheardOnly ? theme.color.accent : theme.color.textMuted}
                                />
                                <Text variant="body" color="textMuted">Skip songs I&apos;ve heard and didn&apos;t keep</Text>
                            </Pressable>
                        ) : null}

                        <View style={{ height: 1, backgroundColor: theme.color.line }} />

                        <View style={{ flexDirection: "row", alignItems: "center", gap: theme.space.md }}>
                            <View style={{ flex: 1, minWidth: 0 }}>
                                <Text variant="bodyStrong">Subscriptions</Text>
                                <Text variant="caption" color="textMuted">
                                    {plan.subscriptions.found ? describeAdds(plan.subscriptions.adds) : "No Subscriptions playlist yet"}
                                </Text>
                            </View>
                            <Switch
                                value={settings.subscriptions}
                                onValueChange={(subscriptions) => save({ subscriptions })}
                                trackColor={{ true: theme.color.accent }}
                                accessibilityLabel="Keep Subscriptions offline"
                            />
                        </View>

                        {plan.playlists.length > 0 ? (
                            <>
                                <View style={{ height: 1, backgroundColor: theme.color.line }} />
                                <Text variant="bodyStrong">Playlists</Text>
                                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.space.sm }}>
                                    {plan.playlists.map((x) => {
                                        const chosen = settings.playlistIds.includes(x.playlistId);
                                        return (
                                            <Chip
                                                key={x.playlistId}
                                                label={`${x.name} · +${formatBytes(x.adds.bytes)}`}
                                                state={chosen ? "selected" : "idle"}
                                                onPress={() =>
                                                    save({
                                                        playlistIds: chosen
                                                            ? settings.playlistIds.filter((id) => id !== x.playlistId)
                                                            : [...settings.playlistIds, x.playlistId],
                                                    })
                                                }
                                            />
                                        );
                                    })}
                                </View>
                            </>
                        ) : null}
                    </View>
                    {extrasDisabled ? (
                        <Text variant="caption" color="textFaint">Everything already includes these.</Text>
                    ) : null}
                </Card>

                <SectionLabel>Leave free</SectionLabel>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.space.sm }}>
                    {FLOOR_CHOICES_GB.map((gb) => (
                        <Chip
                            key={gb}
                            label={`${gb} GB`}
                            state={settings.freeFloorBytes === gb * GB ? "selected" : "idle"}
                            onPress={() => save({ freeFloorBytes: gb * GB })}
                        />
                    ))}
                </View>
                <Text variant="caption" color="textFaint">
                    Auto-downloads stop before free space drops below this. Songs you download yourself don&apos;t.
                </Text>

                <Card tint style={{ marginTop: theme.space.md, gap: theme.space.xs }}>
                    <Text variant="micro" color="textMuted">This plan</Text>
                    <Text variant="title">{describeTally(plan.total)}</Text>
                    <Text variant="caption" color="textMuted">
                        {describeChange(plan.toDownload, plan.toRemove)}
                    </Text>
                </Card>

                {library && library.blocked.size > 0 ? (
                    <Card style={{ gap: theme.space.xs }}>
                        <Text variant="bodyStrong">
                            {library.blocked.size} {library.blocked.size === 1 ? "song" : "songs"} removed by hand
                        </Text>
                        <Text variant="caption" color="textMuted">
                            Songs you took out of the queue or deleted stay off, whatever the rules say, until you download
                            them yourself.
                        </Text>
                        <Pressable onPress={allowBlockedAgain} accessibilityRole="button" style={{ marginTop: theme.space.xs }}>
                            <Text variant="label" color="accent">Let the rules download them again</Text>
                        </Pressable>
                    </Card>
                ) : null}

                <Text variant="caption" color="textFaint" style={{ marginTop: theme.space.md }}>
                    {wifiOnly ? "Downloads only over Wi-Fi. " : ""}Changes apply after 10 minutes. These settings are for
                    this device only, whoever is signed in.
                </Text>
            </ScrollView>
        </Screen>
    );
}

function StorageCard(props: {
    storage: DeviceStorage;
    savedBytes: number;
    addsBytes: number;
    removesBytes: number;
    freeAfter: number | undefined;
    floorBytes: number;
    breaksFloor: boolean;
}) {
    const theme = useTheme();
    const { storage, savedBytes, addsBytes, removesBytes, freeAfter, floorBytes, breaksFloor } = props;
    const free = storage.freeBytes;
    // Without the disk's size (an older desktop shell), the bar shows only what this app holds and what's free.
    const total = storage.totalBytes ?? (free == undefined ? undefined : free + savedBytes);
    const otherApps = total == undefined || free == undefined ? 0 : Math.max(0, total - free - savedBytes);
    const savedAfter = Math.max(0, savedBytes - removesBytes);
    const addsShown = free == undefined ? 0 : Math.min(addsBytes, free);
    const freeShown = free == undefined ? 0 : Math.max(0, free - addsShown + Math.min(removesBytes, savedBytes));
    const segments: { bytes: number; color: string }[] = [
        { bytes: otherApps, color: theme.color.neutralFill },
        { bytes: savedAfter, color: theme.color.positive },
        { bytes: addsShown, color: breaksFloor ? theme.color.warn : theme.color.accent },
        { bytes: freeShown, color: theme.color.surfaceAlt },
    ];
    const sum = segments.reduce((a, x) => a + x.bytes, 0);

    return (
        <Card style={{ gap: theme.space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between" }}>
                <View>
                    <Text variant="micro" color="textMuted">Free after this plan</Text>
                    <Text variant="title" color={breaksFloor ? "warn" : "textPrimary"}>
                        {freeAfter == undefined ? "Unknown" : formatBytes(Math.max(0, freeAfter))}
                    </Text>
                </View>
                <Text variant="caption" color="textMuted">
                    Free now {free == undefined ? "unknown" : formatBytes(free)}
                </Text>
            </View>
            {sum > 0 ? (
                <View style={{ flexDirection: "row", height: 10, borderRadius: theme.radius.pill, overflow: "hidden", backgroundColor: theme.color.surfaceAlt }}>
                    {segments.map((x, i) => (x.bytes > 0 ? <View key={i} style={{ flex: x.bytes / sum, backgroundColor: x.color }} /> : null))}
                </View>
            ) : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: theme.space.md }}>
                {storage.totalBytes != undefined ? <Legend color={theme.color.neutralFill} label="Other apps" /> : null}
                <Legend color={theme.color.positive} label={`Saved ${formatBytes(savedAfter)}`} />
                <Legend color={breaksFloor ? theme.color.warn : theme.color.accent} label={`Adds ${formatBytes(addsBytes)}`} />
            </View>
            {breaksFloor ? (
                <Text variant="caption" color="warn">
                    {addsBytes > 0
                        ? `This plan would leave less than the ${formatBytes(floorBytes)} you keep free. Auto-downloads stop there, best songs first, so some won't download.`
                        : `Less than the ${formatBytes(floorBytes)} you keep free is free now. Auto-downloads wait until there's room.`}
                </Text>
            ) : null}
        </Card>
    );
}

function Legend({ color, label }: { color: string; label: string }) {
    const theme = useTheme();
    return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: theme.space.xs }}>
            <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
            <Text variant="caption" color="textMuted">{label}</Text>
        </View>
    );
}

function SectionLabel({ children }: { children: string }) {
    const theme = useTheme();
    return (
        <Text variant="label" color="textMuted" style={{ marginTop: theme.space.lg }}>
            {children}
        </Text>
    );
}

function RadioRow(props: { selected: boolean; title: string; subtitle: string; right?: string; onPress: () => void }) {
    const theme = useTheme();
    return (
        <Pressable
            onPress={props.onPress}
            accessibilityRole="radio"
            accessibilityState={{ selected: props.selected }}
            style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: theme.space.md, paddingVertical: theme.space.sm, opacity: pressed ? 0.7 : 1 })}
        >
            <Ionicons
                name={props.selected ? "radio-button-on" : "radio-button-off"}
                size={20}
                color={props.selected ? theme.color.accent : theme.color.textMuted}
            />
            <View style={{ flex: 1, minWidth: 0 }}>
                <Text variant="bodyStrong">{props.title}</Text>
                <Text variant="caption" color="textMuted">{props.subtitle}</Text>
            </View>
            {props.right ? <Text variant="caption" color="textMuted">{props.right}</Text> : null}
        </Pressable>
    );
}

function Stepper(props: { value: number; min: number; max: number; label: string; onChange: (value: number) => void }) {
    const theme = useTheme();
    const { value, min, max } = props;
    return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: theme.space.xs }}>
            <IconButton
                name="remove-circle-outline"
                size={24}
                color={value > min ? theme.color.textPrimary : theme.color.textFaint}
                onPress={value > min ? () => props.onChange(value - 1) : undefined}
                accessibilityLabel="Fewer weeks"
            />
            <Text variant="label" style={{ minWidth: 64, textAlign: "center" }}>{props.label}</Text>
            <IconButton
                name="add-circle-outline"
                size={24}
                color={value < max ? theme.color.textPrimary : theme.color.textFaint}
                onPress={value < max ? () => props.onChange(value + 1) : undefined}
                accessibilityLabel="More weeks"
            />
        </View>
    );
}

function weeks(n: number): string {
    return n === 0 ? "Off" : `${n} ${n === 1 ? "week" : "weeks"}`;
}

function songs(n: number): string {
    return `${n.toLocaleString()} ${n === 1 ? "song" : "songs"}`;
}

function describeTally(x: SizeTally): string {
    return `${songs(x.songs)} · ${formatBytes(x.bytes)}`;
}

function describeAdds(x: SizeTally): string {
    return x.songs === 0 ? "Adds nothing" : `+${songs(x.songs)} · +${formatBytes(x.bytes)}`;
}

function describeChange(toDownload: SizeTally, toRemove: SizeTally): string {
    const parts: string[] = [];
    if (toDownload.songs > 0) {
        parts.push(`Downloads ${songs(toDownload.songs)} (${formatBytes(toDownload.bytes)})`);
    }
    if (toRemove.songs > 0) {
        parts.push(`removes ${songs(toRemove.songs)} it downloaded before (${formatBytes(toRemove.bytes)})`);
    }
    if (!parts.length) {
        return "Nothing to change on this device.";
    }
    const text = parts.join(", ");
    return text.charAt(0).toUpperCase() + text.slice(1) + ".";
}
