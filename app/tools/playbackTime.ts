// Pure: no React Native imports, so it runs under vitest.

/** "m:ss", as the Now Playing slider and the player bar's scrub show it. Nonsense reads as 0:00. */
export function formatPlaybackTime(seconds: number): string {
    if (!isFinite(seconds) || seconds < 0) {
        seconds = 0;
    }
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, "0")}`;
}
