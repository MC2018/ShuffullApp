import AsyncStorage from "@react-native-async-storage/async-storage";
import { STORAGE_KEYS } from "@/app/constants/storageKeys";
import { parseQuickSkips } from "@/app/tools/auditionSession";
import { log } from "@/app/tools/log";

// Each audition mix's quick-skipped songs live on the device, never in the DB (ShuffullApp#177), so leaving the deck
// and coming back still deals them last. Per user, since one device can log in as several. Kept apart from
// auditionMode so the playlist delete can clear a list without pulling in the player.
//
// The artists the user took a skip back for (ShuffullApp#238) live here too, per mix, for the same reasons: a device
// convenience, never synced, gone with the mix.

const quickSkipsKey = (userId: string, playlistId: string) =>
    `${STORAGE_KEYS.AUDITION_QUICK_SKIPS_PREFIX}${userId}:${playlistId}`;

const declinedArtistSkipsKey = (userId: string, playlistId: string) =>
    `${STORAGE_KEYS.AUDITION_DECLINED_ARTIST_SKIPS_PREFIX}${userId}:${playlistId}`;

// Every write, in order, so a deck reopened at once reads what the last one left.
let writes: Promise<void> = Promise.resolve();

function queue(key: string, ids: string[]) {
    writes = writes
        .then(() => ids.length > 0 ? AsyncStorage.setItem(key, JSON.stringify(ids)) : AsyncStorage.removeItem(key))
        .catch(e => log.warn("audition", `could not save ${key}`, e));
}

async function load(key: string): Promise<string[]> {
    await writes;
    try {
        return parseQuickSkips(await AsyncStorage.getItem(key));
    } catch (e) {
        log.warn("audition", `could not read ${key}`, e);
        return [];
    }
}

/** Replaces the mix's list. An empty list removes it. */
export function saveQuickSkips(userId: string, playlistId: string, songIds: string[]): void {
    queue(quickSkipsKey(userId, playlistId), songIds);
}

/** Drops the mix's lists (quick skips and declined artist skips), for a mix deleted on this device. */
export function forgetMixLists(userId: string, playlistId: string): void {
    queue(quickSkipsKey(userId, playlistId), []);
    queue(declinedArtistSkipsKey(userId, playlistId), []);
}

/**
 * The mix's list, after any write still in flight. A list that can't be read counts as none: without it the skipped
 * songs just come back in their old place.
 */
export function loadQuickSkips(userId: string, playlistId: string): Promise<string[]> {
    return load(quickSkipsKey(userId, playlistId));
}

/** Replaces the artists whose skip was taken back in this mix. */
export function saveDeclinedArtistSkips(userId: string, playlistId: string, artistIds: string[]): void {
    queue(declinedArtistSkipsKey(userId, playlistId), artistIds);
}

/**
 * The artists whose skip was taken back in this mix, on this device. Unreadable counts as none: the deck offers the
 * skip again, with Undo. (The player outside the deck acts only on the dislike that reaches the bar, so it never
 * re-applies one taken back.)
 */
export async function loadDeclinedArtistSkips(userId: string, playlistId: string): Promise<Set<string>> {
    return new Set(await load(declinedArtistSkipsKey(userId, playlistId)));
}
