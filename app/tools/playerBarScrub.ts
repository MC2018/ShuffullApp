// Pure helpers for the mini player bar's progress line and its hold-to-scrub (ShuffullApp#255).
// No React Native imports, so they run under vitest.

/** How long the song area has to be held before the bar turns into a slider. */
export const HOLD_TO_SCRUB_MS = 350;

/** A finger that moves further than this before the hold fires is swiping, not holding: no scrub, no tap. */
export const HOLD_MOVE_TOLERANCE_PX = 10;

/** How far through the song we are, 0 to 1. A song whose length isn't known yet reads as 0. */
export function progressFraction(position: number, duration: number): number {
    if (!isFinite(position) || !isFinite(duration) || duration <= 0) {
        return 0;
    }
    return Math.min(1, Math.max(0, position / duration));
}

/**
 * Where a scrub lands. The drag is RELATIVE: holding starts at the current position, and sliding the finger across
 * the whole track moves through the whole song. So the moment the slider appears nothing jumps, wherever the finger
 * happened to be resting.
 */
export function scrubTarget(startPosition: number, dx: number, trackWidth: number, duration: number): number {
    if (!isFinite(duration) || duration <= 0) {
        return 0;
    }
    const moved = trackWidth > 0 && isFinite(dx) ? (dx / trackWidth) * duration : 0;
    return Math.min(duration, Math.max(0, startPosition + moved));
}

/** "m:ss", as the Now Playing slider shows it. */
export function formatPlaybackTime(seconds: number): string {
    if (!isFinite(seconds) || seconds < 0) {
        seconds = 0;
    }
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, "0")}`;
}
