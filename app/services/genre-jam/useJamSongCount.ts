import { useCallback, useState } from "react";
import { useFocusEffect } from "expo-router";
import DbQueries from "@/app/services/db/queries";
import { GenericDb } from "@/app/services/db/GenericDb";
import { GenreJam } from "@/app/services/db/models";
import { SongFilters } from "@/app/types/SongFilters";
import { log } from "@/app/tools/log";

const DEBOUNCE_MS = 150;

// How many songs the jam being built would play, for the Jam Builder. Recounts when a filter changes and when the
// screen regains focus (a song may have been disliked on Now Playing). Null until the first count, or while `jam` is
// null; the last count stays up while a new one runs so the number doesn't blink per tap.
export function useJamSongCount(db: GenericDb, userId: string, jam: GenreJam | null): number | null {
    const [count, setCount] = useState<number | null>(null);
    // The builder makes a new jam object on every render, so the effect compares the filters by value.
    const filtersJson = jam ? JSON.stringify(SongFilters.fromGenreJam(jam, false)) : null;
    useFocusEffect(
        useCallback(() => {
            if (filtersJson == null) {
                return;
            }
            let cancelled = false;
            const timer = setTimeout(() => {
                const filters: SongFilters = Object.assign(new SongFilters(), JSON.parse(filtersJson));
                DbQueries.countFilteredSongs(db, userId, filters)
                    .then((n) => {
                        if (!cancelled) {
                            setCount(n);
                        }
                    })
                    .catch((e) => {
                        log.warn("genre-jam", "Counting the jam's songs failed.", e);
                        if (!cancelled) {
                            setCount(null);
                        }
                    });
            }, DEBOUNCE_MS);
            return () => {
                cancelled = true;
                clearTimeout(timer);
            };
        }, [db, userId, filtersJson]),
    );
    return count;
}
