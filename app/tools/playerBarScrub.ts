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

/** Where the song was when the hold fired, and where the finger was then: the drag is measured from there. */
export interface Scrub {
    from: number;
    x: number;
    duration: number;
    // The song the scrub is for. If the player moves on mid-hold, letting go seeks nothing.
    songId?: string;
}

/** One press on the song area, from touch down to release. */
export interface Hold {
    startX: number;
    startY: number;
    // The finger's latest x, so the drag is measured from where it rested when the hold fired: no jump on the
    // first move.
    lastX: number;
    // The finger moved too far before the hold fired: it's a swipe, so it neither scrubs nor opens Now Playing.
    cancelled: boolean;
    // Set once the hold fired.
    scrub?: Scrub;
}

export function startHold(x: number, y: number): Hold {
    return { startX: x, startY: y, lastX: x, cancelled: false };
}

/**
 * The hold time has passed: the bar becomes a slider starting at `position`. A swipe already under way, or a song whose
 * length isn't known yet (nothing to scrub through), leaves it a plain press, so letting go then just opens the song.
 */
export function fireHold(hold: Hold, position: number, duration: number, songId?: string): Hold {
    if (hold.cancelled || hold.scrub != null || !isFinite(duration) || duration <= 0) {
        return hold;
    }
    return { ...hold, scrub: { from: Math.min(duration, Math.max(0, position)), x: hold.lastX, duration, songId } };
}

/** The finger moved. `scrubAt` is where the scrub would land now, or null while it isn't scrubbing. */
export function moveHold(hold: Hold, x: number, y: number, trackWidth: number): { hold: Hold; scrubAt: number | null } {
    if (hold.cancelled) {
        return { hold, scrubAt: null };
    }
    const moved = { ...hold, lastX: x };
    if (moved.scrub == null) {
        const swiped = Math.hypot(x - hold.startX, y - hold.startY) > HOLD_MOVE_TOLERANCE_PX;
        return { hold: swiped ? { ...moved, cancelled: true } : moved, scrubAt: null };
    }
    return { hold: moved, scrubAt: scrubTarget(moved.scrub.from, x - moved.scrub.x, trackWidth, moved.scrub.duration) };
}

export type HoldOutcome = { kind: "open" } | { kind: "seek"; to: number } | { kind: "nothing" };

/** The finger lifted: a quick tap opens Now Playing, a scrub seeks, a swipe does nothing. */
export function releaseHold(hold: Hold, x: number, trackWidth: number, playingSongId?: string): HoldOutcome {
    if (hold.cancelled) {
        return { kind: "nothing" };
    }
    if (hold.scrub == null) {
        return { kind: "open" };
    }
    if (hold.scrub.songId !== playingSongId) {
        return { kind: "nothing" };
    }
    return { kind: "seek", to: scrubTarget(hold.scrub.from, x - hold.scrub.x, trackWidth, hold.scrub.duration) };
}
