import { useEffect, useState } from "react";
import DbQueries from "@/app/services/db/queries";
import { GenericDb } from "@/app/services/db/GenericDb";
import { log } from "@/app/tools/log";
import { FilterOption } from "./filterChips";

const DEBOUNCE_MS = 150;

// The last finished artist search. `query` is what it searched for, so a caller can tell when the typed text has
// moved on. `more` means the limit cut the list short; `failed` means the query threw.
export interface ArtistSearch {
    query: string;
    rows: FilterOption[];
    more: boolean;
    failed: boolean;
}

const NO_SEARCH: ArtistSearch = { query: "", rows: [], more: false, failed: false };

// Searches artists as the user types, for the Jam Builder. Nothing is queried for empty text, each keystroke waits
// DEBOUNCE_MS, and a search that finishes after the text changed is thrown away.
export function useArtistSearch(db: GenericDb, userId: string, query: string, limit: number): ArtistSearch {
    const [result, setResult] = useState<ArtistSearch>(NO_SEARCH);
    const q = query.trim();
    useEffect(() => {
        if (q === "") {
            setResult(NO_SEARCH);
            return;
        }
        let cancelled = false;
        const timer = setTimeout(() => {
            // One extra row tells "exactly `limit` matches" apart from "more than that".
            DbQueries.searchArtists(db, userId, q, limit + 1)
                .then((rows) => {
                    if (!cancelled) {
                        setResult({
                            query: q,
                            rows: rows.slice(0, limit).map((a) => ({ id: a.artistId, name: a.name })),
                            more: rows.length > limit,
                            failed: false,
                        });
                    }
                })
                .catch((e) => {
                    log.warn("genre-jam", "Searching artists failed.", e);
                    if (!cancelled) {
                        setResult({ query: q, rows: [], more: false, failed: true });
                    }
                });
        }, DEBOUNCE_MS);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [db, userId, q, limit]);
    return result;
}
