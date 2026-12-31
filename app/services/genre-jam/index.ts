import { router } from "expo-router";
import { GenreJam } from "@/app/services/db/models";
import { SongFilters } from "@/app/types/SongFilters";
import { MediaManager } from "@/app/services/media-manager";
import DbQueries from "@/app/services/db/queries";
import { GenericDb } from "@/app/services/db/GenericDb";
import { plural } from "@/app/tools/recap";

// Apply a saved (or transient) jam as the active shuffle and open the player. Shared by the Home
// "Your Jams" row, the Library Jams section, and the jam builder's "Start Jam".
export async function launchJam(jam: GenreJam): Promise<void> {
    const filters = SongFilters.fromGenreJam(jam, false);
    await MediaManager.setSongFilters(filters, true);
    router.push("/now-playing");
}

// How many songs each jam can play, by jam id.
export async function countJamSongs(db: GenericDb, userId: string, jams: GenreJam[]): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const jam of jams) {
        counts[jam.genreJamId] = await DbQueries.countFilteredSongs(db, userId, SongFilters.fromGenreJam(jam, false));
    }
    return counts;
}

// One-line description of a saved jam, for cards/rows: how many songs it holds (left out until it's been counted),
// then its filters.
export function jamSummary(jam: GenreJam, songCount?: number): string {
    const moods = jam.whitelists?.moodIds?.length ?? 0;
    const parts: string[] = [];
    if (songCount != null) {
        parts.push(plural(songCount, "song"));
    }
    if (moods > 0) {
        parts.push(`${moods} mood${moods > 1 ? "s" : ""}`);
    }
    const languages = jam.whitelists?.languageIds?.length ?? 0;
    if (jam.languagesOnly && languages > 0) {
        parts.push(`only ${languages} language${languages > 1 ? "s" : ""}`);
    }
    if (jam.heavinessMin && jam.heavinessMax) {
        parts.push(`heaviness ${jam.heavinessMin}–${jam.heavinessMax}`);
    }
    return parts.length ? parts.join(" · ") : "Tap to play";
}
