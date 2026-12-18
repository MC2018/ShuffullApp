// Pure logic behind auto-downloads (ShuffullApp#225, epic shuffull-workspace#150). No React Native imports, so it can
// be unit-tested (tests/autoDownloads.test.ts). The runner (services/downloader/autoDownloader.ts) reads the database,
// calls these, and writes back what they decide.
//
// The shape is the house's derived reconciler: the rules say which songs this device WANTS offline, the database says
// which it HAS (downloaded or queued), and the difference is the work. Nothing remembers "what I did last time", so a
// failed run just finds the same difference on the next one.
//
// The one piece of state is the pending-difference table, and it exists only to give the delay: a difference has to
// hold for AUTO_DOWNLOAD_DELAY_MS before anything happens. A like, dislike, Keep or playlist delete that is undone
// inside that window leaves no trace, because the difference vanishes and its pending row is dropped with it.

import { LikeStatus } from "../enums";

/** The ladder. Each step includes the ones before it. Off (the default) wants nothing, so an install changes nothing until opted in. */
export type AutoDownloadTier = "off" | "loved" | "liked" | "library" | "all";
export const AUTO_DOWNLOAD_TIERS: readonly AutoDownloadTier[] = ["off", "loved", "liked", "library", "all"];

/** Where a download or queue row came from. A hand-picked (`manual`) one is never removed by the rules. */
export type DownloadSource = "manual" | "auto";

export interface AutoDownloadSettings {
    tier: AutoDownloadTier;
    /** How many of the latest weeks of audition mixes to keep, 0-10. */
    mixWeeks: number;
    /** Keep only the mix songs not played yet, plus any kept or liked. */
    mixUnheardOnly: boolean;
    /** Keep the big Subscriptions audition playlist. */
    subscriptions: boolean;
    /** Playlists the user picked to keep offline, whatever the tier. */
    playlistIds: string[];
    /** Auto downloads don't start when they'd leave less free space than this. Hand-picked ones ignore it. */
    freeFloorBytes: number;
}

export const MAX_MIX_WEEKS = 10;
export const DEFAULT_FREE_FLOOR_BYTES = 5 * 1024 ** 3;

export const DEFAULT_AUTO_DOWNLOAD_SETTINGS: AutoDownloadSettings = {
    tier: "off",
    mixWeeks: 0,
    mixUnheardOnly: false,
    subscriptions: false,
    playlistIds: [],
    freeFloorBytes: DEFAULT_FREE_FLOOR_BYTES,
};

/** How long a difference must hold before a download is queued or removed: the window to undo a mis-tap. */
export const AUTO_DOWNLOAD_DELAY_MS = 10 * 60 * 1000;
/** How often the runner reconciles while the app runs (it also runs after every sync). */
export const AUTO_DOWNLOAD_INTERVAL_MS = 5 * 60 * 1000;

/** Whether the settings want anything at all. When not, the runner still removes earlier auto downloads (after the delay). */
export function wantsAnything(settings: AutoDownloadSettings): boolean {
    return settings.tier !== "off" || settings.mixWeeks > 0 || settings.subscriptions || settings.playlistIds.length > 0;
}

/** Fills any missing or out-of-range field with its default, so a row written by another build can't break a run. */
export function normalizeSettings(raw: Partial<AutoDownloadSettings> | undefined): AutoDownloadSettings {
    const { tier, mixWeeks, mixUnheardOnly, subscriptions, playlistIds, freeFloorBytes } = raw ?? {};
    return {
        tier: isTier(tier) ? tier : DEFAULT_AUTO_DOWNLOAD_SETTINGS.tier,
        mixWeeks: isFiniteNumber(mixWeeks) ? Math.max(0, Math.min(MAX_MIX_WEEKS, Math.floor(mixWeeks))) : 0,
        mixUnheardOnly: mixUnheardOnly === true,
        subscriptions: subscriptions === true,
        playlistIds: Array.isArray(playlistIds) ? playlistIds.filter((x): x is string => typeof x === "string") : [],
        freeFloorBytes: isFiniteNumber(freeFloorBytes) && freeFloorBytes >= 0 ? freeFloorBytes : DEFAULT_FREE_FLOOR_BYTES,
    };
}

function isTier(x: unknown): x is AutoDownloadTier {
    return AUTO_DOWNLOAD_TIERS.includes(x as AutoDownloadTier);
}

function isFiniteNumber(x: unknown): x is number {
    return typeof x === "number" && Number.isFinite(x);
}

// ── The wanted set ───────────────────────────────────────────────────────────────────────────────────────────────

/** A song on this device, as the active user sees it. */
export interface CandidateSong {
    songId: string;
    exploratory: boolean;
    /** Null when the user has no user_songs row for it. */
    likeStatus: number | null;
    /** Epoch ms, or null with no user_songs row. */
    lastPlayedMs: number | null;
    /** Hidden by one of the user's duplicate reports: the user asked not to hear this copy. */
    hidden: boolean;
}

export interface CandidatePlaylist {
    playlistId: string;
    name: string;
    /** The user's own audition playlist (a shared one never counts). */
    isExploratory: boolean;
    /** The user's own playlist, not one shared with them. */
    isOwn: boolean;
    songIds: string[];
}

/**
 * The name of the funnel's big audition playlist of subscription uploads. Playlists carry no kind, so the name is all
 * there is to go on. The funnel takes it from config (`Subscriptions:TargetPlaylistName`, YoutubeFunnel.Youtube
 * Worker.cs), and prod's playlist was named exactly this on 2026-11-23 (seen in the desktop app's database). If that
 * setting is ever renamed, this extra quietly matches nothing; it never matches the wrong songs.
 */
export const SUBSCRIPTIONS_PLAYLIST_NAME = "Subscriptions";

/**
 * The user's own Subscriptions playlist, audition flag or not: the server sets that flag only when a playlist is
 * created, so a Subscriptions playlist made before audition imports existed (2026-07) stays unflagged for good. Prod's
 * was unflagged on a device copy synced in 2026-10.
 */
export function isSubscriptionsPlaylist(playlist: CandidatePlaylist): boolean {
    return playlist.isOwn && playlist.name === SUBSCRIPTIONS_PLAYLIST_NAME;
}

// "Discover Mix · Nov 23" / "New Release Mix · Nov 23": the funnel's weekly cohort playlists (YtmMixes.CohortPlaylistName,
// "{base} · {MMM d}", the UTC Monday of the week, no year).
// Older mixes are named "Discover Mix · week of Aug 10" (seen on a device in 2026-10); newer ones "Discover Mix · Aug 24".
const MIX_NAME = /^(.+) · (?:week of )?([A-Z][a-z]{2}) (\d{1,2})$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// A mix is named for the Monday that starts its week, so its date is never far ahead of now. A date further ahead
// than this belongs to last year.
const MIX_FUTURE_SLACK_MS = 8 * 24 * 60 * 60 * 1000;

/**
 * The week a mix playlist belongs to, as the epoch ms of its (UTC) date, or undefined when the name isn't a mix's.
 * The name has no year, so the year is the one that puts the date at or before now (plus a little slack).
 */
export function mixWeekOf(name: string, nowMs: number): number | undefined {
    const match = MIX_NAME.exec(name);
    if (!match) {
        return undefined;
    }
    const month = MONTHS.indexOf(match[2]);
    const day = Number(match[3]);
    if (month < 0 || day < 1 || day > 31) {
        return undefined;
    }
    const year = new Date(nowMs).getUTCFullYear();
    for (const y of [year + 1, year, year - 1]) {
        const date = Date.UTC(y, month, day);
        if (date <= nowMs + MIX_FUTURE_SLACK_MS) {
            return date;
        }
    }
    return undefined;
}

/** The epoch ms before which a lastPlayed means "never played" (the app stores never-played as the epoch). */
const UNHEARD_BEFORE_MS = Date.UTC(1971, 0, 1);

export function isUnheard(song: CandidateSong): boolean {
    return song.lastPlayedMs == null || song.lastPlayedMs < UNHEARD_BEFORE_MS;
}

function matchesTier(song: CandidateSong, tier: AutoDownloadTier): boolean {
    const liked = song.likeStatus === LikeStatus.Like || song.likeStatus === LikeStatus.Love;
    switch (tier) {
        case "off":
            return false;
        case "loved":
            return song.likeStatus === LikeStatus.Love;
        case "liked":
            return liked;
        case "library":
            return !song.exploratory || liked;
        case "all":
            return true;
    }
}

// Better songs queue first, so a floor reached halfway through still leaves the ones that matter most offline.
function rankOf(song: CandidateSong): number {
    if (song.likeStatus === LikeStatus.Love) {
        return 0;
    }
    if (song.likeStatus === LikeStatus.Like) {
        return 1;
    }
    if (!song.exploratory) {
        return 2;
    }
    return 3;
}

/**
 * The songs this device should keep offline, best first. Never a disliked song, nor one the user hid as a
 * duplicate, whatever rule would otherwise pick it. A playlist song this device has no song row for is skipped:
 * there is nothing to download it from.
 */
export function wantedSongIds(input: {
    settings: AutoDownloadSettings;
    songs: readonly CandidateSong[];
    playlists: readonly CandidatePlaylist[];
    nowMs: number;
}): string[] {
    const { settings, songs, playlists, nowMs } = input;
    const byId = new Map(songs.map((x) => [x.songId, x]));
    const wanted = new Set<string>();

    for (const song of songs) {
        if (matchesTier(song, settings.tier)) {
            wanted.add(song.songId);
        }
    }

    const addPlaylist = (playlist: CandidatePlaylist, keep: (song: CandidateSong) => boolean = () => true) => {
        for (const songId of playlist.songIds) {
            const song = byId.get(songId);
            if (song && keep(song)) {
                wanted.add(songId);
            }
        }
    };

    if (settings.mixWeeks > 0) {
        const keep = settings.mixUnheardOnly
            ? (song: CandidateSong) => isUnheard(song) || matchesTier(song, "library")
            : undefined;
        for (const mix of latestMixes(playlists, settings.mixWeeks, nowMs)) {
            addPlaylist(mix, keep);
        }
    }

    if (settings.subscriptions) {
        for (const playlist of playlists.filter(isSubscriptionsPlaylist)) {
            addPlaylist(playlist);
        }
    }

    if (settings.playlistIds.length > 0) {
        const chosen = new Set(settings.playlistIds);
        for (const playlist of playlists.filter((x) => chosen.has(x.playlistId))) {
            addPlaylist(playlist);
        }
    }

    return [...wanted]
        .map((songId) => byId.get(songId)!)
        .filter((song) => song.likeStatus !== LikeStatus.Dislike && !song.hidden)
        .sort((a, b) => rankOf(a) - rankOf(b) || (a.songId < b.songId ? -1 : a.songId > b.songId ? 1 : 0))
        .map((x) => x.songId);
}

/**
 * What a run actually fetches: the wanted songs minus the ones the user cancelled by hand (ShuffullApp#226), so a
 * cancel sticks. Shared by the reconciler and the screen's sizes, so the two can't disagree.
 */
export function wantedUnblockedSongIds(input: {
    settings: AutoDownloadSettings;
    songs: readonly CandidateSong[];
    playlists: readonly CandidatePlaylist[];
    blocked: ReadonlySet<string>;
    nowMs: number;
}): string[] {
    return wantsAnything(input.settings) ? wantedSongIds(input).filter((x) => !input.blocked.has(x)) : [];
}

// ── The difference, and the delay ────────────────────────────────────────────────────────────────────────────────

export type PendingAction = "add" | "remove";

export interface PendingDifference {
    songId: string;
    action: PendingAction;
    /** When this difference was first seen. The delay counts from here. */
    firstSeenAt: number;
}

export interface Difference {
    songId: string;
    action: PendingAction;
}

/**
 * What differs between the wanted set and what this device has.
 *   add    - wanted, and neither downloaded nor queued (by either source).
 *   remove - downloaded or queued by the rules (`auto`), and no longer wanted. Never a `manual` one, and never a
 *            protected song (playing now, queued to play next, or lined up as the next shuffle picks).
 * Adds come out in wanted order, so the best songs queue first.
 */
export function diffAutoDownloads(input: {
    wanted: readonly string[];
    downloaded: ReadonlyMap<string, DownloadSource>;
    queued: ReadonlyMap<string, DownloadSource>;
    protectedIds: ReadonlySet<string>;
}): Difference[] {
    const { wanted, downloaded, queued, protectedIds } = input;
    const wantedSet = new Set(wanted);
    const differences: Difference[] = [];

    for (const songId of wanted) {
        if (!downloaded.has(songId) && !queued.has(songId)) {
            differences.push({ songId, action: "add" });
        }
    }

    const removable = new Set<string>();
    for (const map of [downloaded, queued]) {
        for (const [songId, source] of map) {
            if (source === "auto" && !wantedSet.has(songId) && !protectedIds.has(songId)) {
                removable.add(songId);
            }
        }
    }
    // A song both downloaded by hand and queued by the rules (or the reverse) is the user's: leave it be.
    for (const songId of removable) {
        if (downloaded.get(songId) !== "manual" && queued.get(songId) !== "manual") {
            differences.push({ songId, action: "remove" });
        }
    }

    return differences;
}

export interface ReconcilePlan {
    /** Pending rows to insert. Existing ones whose difference still holds are left as they are, clock running. */
    insertPending: PendingDifference[];
    /** Pending rows to drop: the difference vanished or flipped (an undo), or it is being acted on now. */
    deletePending: string[];
    /** Songs to queue as auto downloads, best first. */
    enqueue: string[];
    /** Songs whose auto download or auto queue row is to go. */
    remove: string[];
}

/**
 * Applies the delay. A difference seen for the first time gets a pending row and waits. One that has held for
 * `delayMs` since it was first seen is acted on, and its row goes. A pending row whose difference has gone, or turned
 * into the opposite one, is dropped: that is how an undo inside the window leaves nothing behind. A flip starts a new
 * clock, so a like, then an un-like five minutes later, then a re-like waits a full window from the re-like.
 */
export function planReconcile(input: {
    differences: readonly Difference[];
    pending: readonly PendingDifference[];
    nowMs: number;
    delayMs?: number;
}): ReconcilePlan {
    const delayMs = input.delayMs ?? AUTO_DOWNLOAD_DELAY_MS;
    const pendingById = new Map(input.pending.map((x) => [x.songId, x]));
    const current = new Map(input.differences.map((x) => [x.songId, x.action]));
    const plan: ReconcilePlan = { insertPending: [], deletePending: [], enqueue: [], remove: [] };

    for (const row of input.pending) {
        if (current.get(row.songId) !== row.action) {
            plan.deletePending.push(row.songId);
        }
    }

    for (const difference of input.differences) {
        const row = pendingById.get(difference.songId);
        const held = row != undefined && row.action === difference.action;
        const firstSeenAt = held ? row.firstSeenAt : input.nowMs;
        if (input.nowMs - firstSeenAt >= delayMs) {
            // A zero delay (the developer hook) acts on first sight, with no pending row at all.
            (difference.action === "add" ? plan.enqueue : plan.remove).push(difference.songId);
            if (held) {
                plan.deletePending.push(difference.songId);
            }
        } else if (!held) {
            plan.insertPending.push({ songId: difference.songId, action: difference.action, firstSeenAt });
        }
    }

    return plan;
}

/**
 * Which of the songs being removed can have their files deleted. Files are named by hash, so two song rows with the
 * same audio share one file: a file another kept download still uses stays on disk.
 */
export function fileHashesToDelete(input: {
    removing: readonly { songId: string; fileHash: string }[];
    keptFileHashes: ReadonlySet<string>;
}): Set<string> {
    const hashes = new Set<string>();
    for (const song of input.removing) {
        if (!input.keptFileHashes.has(song.fileHash)) {
            hashes.add(song.fileHash);
        }
    }
    return hashes;
}

// ── The free-space floor ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * Whether an auto download may start. Fails closed: with free space unknown, it doesn't. A hand-picked download
 * never asks.
 */
export function autoDownloadFits(input: { freeBytes: number | undefined; songBytes: number; floorBytes: number }): boolean {
    if (input.freeBytes == undefined || !Number.isFinite(input.freeBytes)) {
        return false;
    }
    return input.freeBytes - input.songBytes >= input.floorBytes;
}

/**
 * How big a song is, for the floor and the Auto-download screen. The average until the server's sizes are cached;
 * services/downloader/songSizes.ts then swaps them in (ShuffullApp#226) through `setSongSizeSource`.
 */
export interface SongSizeSource {
    bytesFor(songId: string): number;
}

/** Measured on prod 2026-11-19: 3.57 MB per song on average. */
export const AVERAGE_SONG_BYTES = Math.round(3.6 * 1024 * 1024);

export const averageSongSize: SongSizeSource = { bytesFor: () => AVERAGE_SONG_BYTES };

let songSizeSource: SongSizeSource = averageSongSize;

export function setSongSizeSource(source: SongSizeSource): void {
    songSizeSource = source;
}

export function getSongSizeSource(): SongSizeSource {
    return songSizeSource;
}

/**
 * Sizes from the server's list (audio plus art, by song id). A song missing from it (new since the last fetch, or its
 * file missing on the server) is estimated at the average of the known ones, or AVERAGE_SONG_BYTES with none known.
 */
export function sizeSourceFrom(sizes: ReadonlyMap<string, number>): SongSizeSource {
    let sum = 0;
    for (const bytes of sizes.values()) {
        sum += bytes;
    }
    const fallback = sizes.size > 0 ? Math.round(sum / sizes.size) : AVERAGE_SONG_BYTES;
    return { bytesFor: (songId) => sizes.get(songId) ?? fallback };
}

// ── What the Auto-download screen shows (ShuffullApp#226) ──────────────────────────────────────────────────────────

export interface SizeTally {
    songs: number;
    bytes: number;
}

export interface AutoDownloadPlanSizes {
    /** Each ladder step on its own, no extras: what picking it would keep. */
    tiers: Record<AutoDownloadTier, SizeTally>;
    /** The audition mixes of the latest `mixWeeks` weeks: how many playlists, and what they add on top of the ladder. */
    mixes: { playlists: number; adds: SizeTally };
    /** The Subscriptions playlist, if this device has it, and what it adds on top of the ladder. */
    subscriptions: { found: boolean; adds: SizeTally };
    /** The playlists the user can pick, each with what it adds on top of the ladder. */
    playlists: { playlistId: string; name: string; adds: SizeTally }[];
    /** The whole plan, each song counted once. */
    total: SizeTally;
    /** Wanted and not on this device yet: what the plan still has to download. */
    toDownload: SizeTally;
    /** Auto downloads the plan no longer wants: what it will remove. */
    toRemove: SizeTally;
    /** Everything downloaded now, by hand or by the rules. */
    savedNow: SizeTally;
}

/** Playlists the user can pick to keep offline: not a weekly mix, not Subscriptions (each has its own row). */
export function choosablePlaylists(playlists: readonly CandidatePlaylist[], nowMs: number): CandidatePlaylist[] {
    return playlists
        .filter((x) => !isSubscriptionsPlaylist(x) && !(x.isExploratory && mixWeekOf(x.name, nowMs) != undefined))
        .sort((a, b) => a.name.localeCompare(b.name));
}

/** The latest `weeks` weeks of audition mixes, newest first. */
export function latestMixes(playlists: readonly CandidatePlaylist[], weeks: number, nowMs: number): CandidatePlaylist[] {
    const mixes = playlists
        .filter((x) => x.isExploratory)
        .map((x) => ({ playlist: x, week: mixWeekOf(x.name, nowMs) }))
        .filter((x): x is { playlist: CandidatePlaylist; week: number } => x.week != undefined);
    const latest = new Set([...new Set(mixes.map((x) => x.week))].sort((a, b) => b - a).slice(0, Math.max(0, weeks)));
    return mixes.filter((x) => latest.has(x.week)).sort((a, b) => b.week - a.week).map((x) => x.playlist);
}

/**
 * The numbers on the Auto-download screen, from the same rules the reconciler runs, so a size shown is the size a
 * run would download. `blocked` (songs cancelled by hand) count nowhere, as the reconciler skips them.
 */
export function planSizes(input: {
    settings: AutoDownloadSettings;
    songs: readonly CandidateSong[];
    playlists: readonly CandidatePlaylist[];
    downloaded: ReadonlyMap<string, DownloadSource>;
    blocked: ReadonlySet<string>;
    sizes: SongSizeSource;
    nowMs: number;
}): AutoDownloadPlanSizes {
    const { settings, songs, playlists, downloaded, blocked, sizes, nowMs } = input;
    const none: AutoDownloadSettings = { ...settings, tier: "off", mixWeeks: 0, subscriptions: false, playlistIds: [] };
    const wanted = (rules: AutoDownloadSettings) => wantedUnblockedSongIds({ settings: rules, songs, playlists, blocked, nowMs });
    const tally = (ids: Iterable<string>): SizeTally => {
        let count = 0;
        let bytes = 0;
        for (const songId of ids) {
            count++;
            bytes += sizes.bytesFor(songId);
        }
        return { songs: count, bytes };
    };

    const tiers = Object.fromEntries(AUTO_DOWNLOAD_TIERS.map((tier) => [tier, tally(wanted({ ...none, tier }))])) as Record<AutoDownloadTier, SizeTally>;
    const ladder = new Set(wanted({ ...none, tier: settings.tier }));
    const addsTo = (rules: AutoDownloadSettings) => tally(wanted({ ...rules, tier: "off" }).filter((x) => !ladder.has(x)));

    const all = wanted(settings);
    const allSet = new Set(all);
    const removing: string[] = [];
    for (const [songId, source] of downloaded) {
        if (source === "auto" && !allSet.has(songId)) {
            removing.push(songId);
        }
    }

    return {
        tiers,
        mixes: { playlists: latestMixes(playlists, settings.mixWeeks, nowMs).length, adds: addsTo({ ...none, mixWeeks: settings.mixWeeks }) },
        subscriptions: {
            found: playlists.some(isSubscriptionsPlaylist),
            adds: addsTo({ ...none, subscriptions: true }),
        },
        playlists: choosablePlaylists(playlists, nowMs).map((x) => ({
            playlistId: x.playlistId,
            name: x.name,
            adds: addsTo({ ...none, playlistIds: [x.playlistId] }),
        })),
        total: tally(all),
        toDownload: tally(all.filter((x) => !downloaded.has(x))),
        toRemove: tally(removing),
        savedNow: tally(downloaded.keys()),
    };
}

/** "1.2 GB", "340 MB", "0 MB": the sizes the screen shows. */
export function formatBytes(bytes: number): string {
    const gb = bytes / 1024 ** 3;
    if (gb >= 10) {
        return `${Math.round(gb)} GB`;
    }
    if (gb >= 1) {
        return `${gb.toFixed(1)} GB`;
    }
    return `${Math.round(bytes / 1024 ** 2)} MB`;
}
