import { GenericDb } from "../db/GenericDb";
import { ApiClient } from "../api/ApiClient";
import { ApiStatusFailureError } from "../api/errors";
import { getSongSizes, replaceSongSizes } from "../db/queries/autoDownload";
import { setSongSizeSource, sizeSourceFrom } from "../../tools/autoDownloads";
import { log } from "../../tools/log";

// Real song sizes for the free-space floor and the Auto-download screen (ShuffullApp#226). The server lists what each
// song in the user's library weighs (GET /api/v1/songs/sizes, Shuffull#151); this keeps a copy in song_sizes and hands
// it to tools/autoDownloads.ts. Until a fetch has worked, or against an API without the endpoint, every song is
// estimated at the average size, which is what the engine used before.

// Sizes only change when songs are added or replaced, and the screen shows GB to one decimal: a fetch every few hours
// is plenty. Kept in memory, so an app start always fetches once.
const REFRESH_EVERY_MS = 6 * 60 * 60 * 1000;

let lastFetch: { userId: string; atMs: number } | undefined;

/** Puts the cached sizes to use. Cheap; call at start before any fetch. */
export async function loadSongSizes(db: GenericDb): Promise<void> {
    try {
        const sizes = await getSongSizes(db);
        if (sizes.size > 0) {
            setSongSizeSource(sizeSourceFrom(sizes));
        }
    } catch (e) {
        log.warn("auto-downloads", "Reading the cached song sizes failed; using the average.", e);
    }
}

/**
 * Fetches the sizes again, unless they were fetched for this user within the last few hours (`force` skips that).
 * Never rejects: a failure, including a 404 from an older API, keeps whatever was in use.
 */
export async function refreshSongSizes(db: GenericDb, api: ApiClient, userId: string, options?: { force?: boolean }): Promise<void> {
    const now = Date.now();
    if (!options?.force && lastFetch?.userId === userId && now - lastFetch.atMs < REFRESH_EVERY_MS) {
        return;
    }
    try {
        const sizes = await api.songGetSizes();
        await replaceSongSizes(db, sizes);
        setSongSizeSource(sizeSourceFrom(new Map(sizes.map((x) => [x.songId, x.audioBytes + x.artBytes]))));
        lastFetch = { userId, atMs: now };
    } catch (e) {
        // A failure tries again on the next sync. Only an API without the endpoint waits the full interval: it won't
        // have grown one in the meantime.
        if (e instanceof ApiStatusFailureError && e.status === 404) {
            lastFetch = { userId, atMs: now };
        }
        log.info("auto-downloads", "Fetching song sizes failed; keeping the last ones (or the average).", e);
    }
}
