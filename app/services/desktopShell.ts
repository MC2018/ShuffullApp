import { MediaKind } from "../tools/desktopMedia";

/**
 * The Electron preload's `window.shuffull` bridge (desktop/preload.js), typed once for every caller.
 *
 * It is absent on mobile and in a plain browser, so callers feature-detect it and simply do nothing there rather
 * than needing platform-specific files. Keep this in step with preload.js: nothing ties the two together at build
 * time, and a renamed method fails only at runtime, on desktop.
 */

export type ShortcutAction = "like" | "love" | "dislike" | "keep" | "neutral";

export interface DesktopMediaStore {
    /**
     * Fetches `<host>/<kind>/<fileName>` into the store (songs hash-checked by main). Reports failure; doesn't reject.
     * A failure carries `status` for an HTTP error and `hashMismatch` for a song whose bytes didn't match its name.
     */
    download: (host: string, kind: MediaKind, fileName: string) => Promise<{ ok: boolean; error?: string; status?: number; hashMismatch?: boolean }>;
    exists: (kind: MediaKind, fileName: string) => Promise<boolean>;
    /** The file names stored under `kind`. Absent in a desktop shell built before ShuffullApp#56. */
    list?: (kind: MediaKind) => Promise<string[]>;
    remove: (kind: MediaKind, fileName: string) => Promise<void>;
    /**
     * Bytes free on the store's disk, or undefined when unreadable (ShuffullApp#225). Absent in a desktop shell built
     * before then; automatic downloads then wait, since the free-space floor can't be checked.
     */
    freeBytes?: () => Promise<number | undefined>;
    /** The size of that disk, or undefined when unreadable (ShuffullApp#226). Absent in a desktop shell built before then. */
    totalBytes?: () => Promise<number | undefined>;
    onProgress: (callback: (progress: { kind: MediaKind; fileName: string; received: number; total: number }) => void) => () => void;
}

/**
 * The prefetch cache's store (ShuffullApp#137): the same kinds and file names as `DesktopMediaStore`, kept in a
 * separate folder and served under `/__prefetch/`, so nothing in it is ever a download.
 */
export interface DesktopPrefetchStore {
    /** Fetches `<host>/<kind>/<fileName>` (songs hash-checked by main). Reports failure, cancellation included. */
    download: (host: string, kind: MediaKind, fileName: string) => Promise<{ ok: true; bytes: number } | { ok: false; error: string }>;
    /** Aborts that fetch if it is in flight; its `download` then resolves `ok: false`. */
    cancel: (kind: MediaKind, fileName: string) => Promise<void>;
    exists: (kind: MediaKind, fileName: string) => Promise<boolean>;
    remove: (kind: MediaKind, fileName: string) => Promise<void>;
    clear: () => Promise<void>;
}

/** The level of the speaker Shuffull plays on (ShuffullApp#217). Absent elsewhere, or where pactl can't reach one. */
export type DesktopVolumeState = { available: false } | { available: true; volume: number; muted: boolean; device: string };

export interface DesktopVolume {
    get: () => Promise<DesktopVolumeState>;
    /** `volume` is 0-100 (main rounds and caps it). Resolves the state afterwards. */
    set: (change: { volume?: number; muted?: boolean }) => Promise<DesktopVolumeState>;
    onChange: (callback: (state: DesktopVolumeState) => void) => () => void;
}

export interface DesktopShell {
    onRatingShortcut: (callback: (action: ShortcutAction) => void) => () => void;
    notify: (title: string, body: string) => void;
    media: DesktopMediaStore;
    /** Absent in a desktop shell built before ShuffullApp#137; the prefetcher then reports itself unsupported. */
    prefetch?: DesktopPrefetchStore;
    /** Absent in a desktop shell built before ShuffullApp#217; the volume slider then stays hidden. */
    volume?: DesktopVolume;
}

declare global {
    interface Window {
        shuffull?: DesktopShell;
    }
}

/** The page's origin, which the shell serves stored files under. Empty during `expo export`'s prerender. */
export function pageOrigin(): string {
    return typeof window === "undefined" ? "" : window.location.origin;
}

/** The browser's own idea of being online. It can't tell Wi-Fi from Ethernet; on a desktop that doesn't matter. */
export function isOnline(): boolean {
    return typeof navigator === "undefined" || navigator.onLine !== false;
}

/** The bridge, or undefined anywhere but the desktop app (including `expo export`'s prerender, which has no window). */
export function desktopShell(): DesktopShell | undefined {
    return typeof window === "undefined" ? undefined : window.shuffull;
}
