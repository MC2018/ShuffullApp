// Pure logic behind the download status UI. No React Native imports so it can be unit-tested (see
// tests/downloadStatus.test.ts) and shared verbatim by the native and web Downloader builds.

/**
 * Network types the Downloader is willing to pull audio over. This is an ALLOWLIST on purpose: the old
 * check was `type != CELLULAR`, which let VPN / BLUETOOTH / UNKNOWN through and only blocked mobile data
 * because expo-network happens to test TRANSPORT_CELLULAR before TRANSPORT_VPN on Android 10+ (a VPN over
 * LTE therefore reports "CELLULAR"). On Android 9 the legacy path reports "VPN" and the denylist let it
 * download over mobile data. Naming what IS allowed makes the intent literal and fails closed for
 * anything unclassifiable. The string values match expo-network's NetworkStateType enum.
 */
export const DOWNLOAD_NETWORK_TYPES: ReadonlySet<string> = new Set(["WIFI", "ETHERNET"]);

export function isDownloadNetwork(type: string | undefined): boolean {
    return type != undefined && DOWNLOAD_NETWORK_TYPES.has(type);
}

export type DownloadPhase =
    | "idle" // nothing queued
    | "downloading" // songs are in flight, or one is about to start
    | "paused" // the user paused; nothing new starts (songs in flight are allowed to finish)
    | "waiting-for-wifi" // queued, online, but not on an allowed network
    | "offline" // queued, no internet at all
    | "low-space" // only auto downloads queued, and none fits above the free-space floor (ShuffullApp#225)
    | "unsupported"; // plain browser build: no local store

export interface DownloadStatus {
    phase: DownloadPhase;
    /**
     * The song the card and notification describe: the oldest of those in flight (may linger briefly while paused, see
     * "paused" above).
     */
    current?: { songId: string; progress: number };
    /** Every song being fetched right now, oldest first; up to the runner's concurrency (ShuffullApp#181). */
    inFlightSongIds?: string[];
    /** Rows still in the queue, INCLUDING the ones in flight (each is only removed after it lands). */
    queuedCount: number;
    /** Bumped every time a song finishes downloading, so screens know to refresh their "downloaded" lists. */
    completedCount: number;
    /** Rows dropped this session because they can never download (404, repeated hash mismatch). */
    skippedCount: number;
    /**
     * Whether downloads wait for Wi-Fi/Ethernet. Absent means yes: that is the phone rule, and it protects a data
     * plan. The desktop build sets false - it has no data plan, and the web network API can't tell Wi-Fi from
     * Ethernet anyway, so the allowlist would only ever answer "waiting for Wi-Fi" there.
     */
    wifiOnly?: boolean;
}

export interface NetworkSnapshot {
    isInternetReachable: boolean;
    type: string | undefined;
}

/**
 * The single place that decides what the Downloader is doing. `downloading` is the loop's own in-flight
 * flag; everything else is observed state. Pause wins over everything so the user sees that their choice
 * is in effect even while the current song finishes.
 */
export function derivePhase(input: {
    paused: boolean;
    downloading: boolean;
    queuedCount: number;
    network: NetworkSnapshot | undefined;
    /** See DownloadStatus.wifiOnly. Absent = Wi-Fi only. */
    wifiOnly?: boolean;
    /** The last attempt stopped at the free-space floor: what is left is auto downloads that don't fit. */
    lowSpace?: boolean;
}): DownloadPhase {
    if (input.paused) {
        return "paused";
    }
    if (input.downloading) {
        return "downloading";
    }
    if (input.queuedCount <= 0) {
        return "idle";
    }
    if (input.network == undefined || !input.network.isInternetReachable) {
        return "offline";
    }
    if (input.wifiOnly !== false && !isDownloadNetwork(input.network.type)) {
        return "waiting-for-wifi";
    }
    if (input.lowSpace) {
        return "low-space";
    }
    return "downloading";
}

/** Shown under the status card and on the Library row so the policy is written down where it applies. */
export const WIFI_ONLY_NOTE = "Downloads only over Wi-Fi.";
export const ANY_NETWORK_NOTE = "Downloads whenever you're online.";

/** The policy line for the status card, matching what the Downloader actually enforces. */
export function downloadNetworkNote(status: DownloadStatus): string {
    return status.wifiOnly === false ? ANY_NETWORK_NOTE : WIFI_ONLY_NOTE;
}

/**
 * Headline for the status card. `currentName` is the in-flight song's title, when known. The "N of M"
 * form counts the in-flight song as the Nth (it is still in the queue), which reads as progress rather than
 * "remaining", matching how every other download manager phrases it.
 */
export function describeDownloadStatus(status: DownloadStatus, currentName?: string): { title: string; detail?: string } {
    const remaining = status.queuedCount;
    switch (status.phase) {
        case "idle":
            return {
                title: status.completedCount > 0 ? "All downloads complete" : "Nothing queued",
                detail: describeSkipped(status.skippedCount),
            };
        case "downloading": {
            const pct = status.current ? `${Math.round(status.current.progress * 100)}%` : undefined;
            return {
                title: remaining > 0 ? `Downloading ${remaining} ${remaining === 1 ? "song" : "songs"}` : "Downloading",
                detail: currentName ? (pct ? `${currentName} · ${pct}` : currentName) : "Starting…",
            };
        }
        case "paused":
            return {
                title: `Paused · ${remaining} queued`,
                detail: status.current && currentName ? `Finishing ${currentName}` : undefined,
            };
        case "waiting-for-wifi":
            return { title: `Waiting for Wi-Fi · ${remaining} queued` };
        case "offline":
            return { title: `Offline · ${remaining} queued` };
        case "low-space":
            return { title: `Low on space · ${remaining} queued`, detail: LOW_SPACE_NOTE };
        case "unsupported":
            return { title: "Downloads aren't available on this platform" };
    }
}

/** Why automatic downloads stopped. Hand-picked ones still go ahead, so this names only the automatic ones. */
export const LOW_SPACE_NOTE = "Automatic downloads wait until more space is free";

/** Said once the queue is idle, so a queue that "finished" by giving up on songs doesn't look fully done. */
function describeSkipped(skippedCount: number): string | undefined {
    if (skippedCount <= 0) {
        return undefined;
    }
    return `Skipped ${skippedCount} ${skippedCount === 1 ? "song" : "songs"} the server couldn't provide`;
}

/**
 * One-line subtitle for the Library › Downloads row: the ambient "is anything happening?" signal. Falls
 * back to the saved count when nothing is in flight.
 */
export function describeDownloadsRow(status: DownloadStatus, downloadedCount: number, currentName?: string): string {
    const saved = `${downloadedCount} ${downloadedCount === 1 ? "song" : "songs"} saved offline`;
    switch (status.phase) {
        case "downloading":
            return currentName ? `Downloading ${status.queuedCount} · ${currentName}` : `Downloading ${status.queuedCount}`;
        case "paused":
            return `Paused · ${status.queuedCount} queued`;
        case "waiting-for-wifi":
            return `Waiting for Wi-Fi · ${status.queuedCount} queued`;
        case "offline":
            return `Offline · ${status.queuedCount} queued`;
        case "low-space":
            return `Low on space · ${status.queuedCount} queued`;
        case "unsupported":
            return "Not available on this platform";
        case "idle":
            return saved;
    }
}

/**
 * Whether the Downloader needs the process kept alive right now. Queued work that is not paused wants the
 * foreground service even while waiting for Wi-Fi — the network listener is what restarts the loop, and it
 * can only do that if the process is still there to hear it. Pausing releases the hold, except while a song
 * is mid-file: the queue row is still there and letting the hold drop would let Android kill the process
 * under a half-written temp file.
 *
 * Note what this deliberately does NOT do: start a service from the background. Android 12+ refuses that,
 * so the hold is acquired when work is enqueued/resumed (always a foreground action) and simply kept.
 */
export function shouldHoldForegroundService(input: { paused: boolean; downloading: boolean; queuedCount: number; lowSpace?: boolean }): boolean {
    if (input.queuedCount <= 0) {
        return false;
    }
    // Stopped at the free-space floor, nothing will happen until the user frees space or opens the app, so there is
    // no reason to keep a notification up. The next foreground visit kicks the loop again.
    if (input.lowSpace && !input.downloading) {
        return false;
    }
    return !input.paused || input.downloading;
}

export interface DownloadNotification {
    title: string;
    text: string;
    /** Whole percent (0–100) while a song is in flight; `indeterminate` before the first byte lands. */
    progress?: { max: number; value: number; indeterminate?: boolean };
}

/**
 * What the foreground-service notification says. Same words as the status card so the shade and the app
 * never disagree about what is happening.
 */
export function describeDownloadNotification(status: DownloadStatus, currentName?: string): DownloadNotification {
    const { title, detail } = describeDownloadStatus(status, currentName);
    const text = detail ?? WIFI_ONLY_NOTE;
    if (status.phase !== "downloading") {
        return { title, text };
    }
    if (status.current == undefined) {
        return { title, text, progress: { max: 100, value: 0, indeterminate: true } };
    }
    return { title, text, progress: { max: 100, value: Math.round(status.current.progress * 100) } };
}

/**
 * Delay before retrying after a failed download attempt. The loop chains songs back-to-back, so without
 * this a song that fails every time (404, hash mismatch) would be hammered continuously; with it the same
 * song is retried at 2 s, 4 s, ... capped at a minute, and the counter resets on any success.
 */
export const RETRY_BASE_MS = 2000;
export const RETRY_MAX_MS = 60000;

export function retryDelayMs(consecutiveFailures: number): number {
    if (consecutiveFailures <= 0) {
        return 0;
    }
    return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (consecutiveFailures - 1));
}
