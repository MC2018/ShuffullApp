import { GenericDb } from "../GenericDb";
import { artistTable, listenStatTable, songArtistTable, songTable } from "../schema";
import { and, eq, inArray, sql, asc, desc } from "drizzle-orm";
import { LibraryArtist } from "@/app/tools/libraryView";
import { Artist } from "../models";
import { chunkIds, chunkRows } from "./_chunk";
import { notHiddenAsDuplicate } from "./duplicateReport";

export async function updateArtists(db: GenericDb, artists: Artist[]): Promise<void> {
    // Grows with the number of songs synced, so it is chunked like the other bulk writes (see _chunk.ts).
    for (const rowChunk of chunkRows(artists)) {
        await db.insert(artistTable).values(rowChunk).onConflictDoUpdate({
            target: artistTable.artistId,
            set: {
                name: sql`excluded.name`
            }
        });
    }
}

// Escapes LIKE's wildcards so a typed "%" or "_" matches itself. Pair with ESCAPE '\\'.
export function escapeLike(text: string): string {
    return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// Artists whose name contains `query`, for the Jam Builder's artist search. The library holds thousands of artists,
// so this never lists them all: it returns at most `limit` rows, best match first. A name that starts with the
// query ranks first, then one with a word that starts with it, then any other match; ties go by name. Only artists
// with at least one song the user hasn't hidden as a duplicate come back, since a jam can't play anything else.
// Matching is case-insensitive for ASCII (SQLite's LIKE); other scripts match exactly.
export async function searchArtists(db: GenericDb, userId: string, query: string, limit: number): Promise<Artist[]> {
    const q = escapeLike(query.trim());
    if (q === "" || limit <= 0) {
        return [];
    }
    const contains = `%${q}%`;
    const startsWith = `${q}%`;
    const wordStartsWith = `% ${q}%`;
    return await db
        .select({ artistId: artistTable.artistId, name: artistTable.name })
        .from(artistTable)
        .where(
            and(
                sql`${artistTable.name} LIKE ${contains} ESCAPE '\\'`,
                sql`EXISTS (SELECT 1 FROM ${songArtistTable} WHERE ${songArtistTable.artistId} = ${artistTable.artistId}
                    AND ${notHiddenAsDuplicate(userId, songArtistTable.songId)})`,
            ),
        )
        .orderBy(
            sql`CASE WHEN ${artistTable.name} LIKE ${startsWith} ESCAPE '\\' THEN 0
                WHEN ${artistTable.name} LIKE ${wordStartsWith} ESCAPE '\\' THEN 1 ELSE 2 END`,
            sql`${artistTable.name} COLLATE NOCASE`,
            asc(artistTable.artistId),
        )
        .limit(limit);
}

// The artists with these ids, in no particular order. Ids with no local row are left out.
export async function getArtistsByIds(db: GenericDb, artistIds: string[]): Promise<Artist[]> {
    const rows: Artist[] = [];
    for (const ids of chunkIds([...new Set(artistIds)])) {
        rows.push(...(await db.select().from(artistTable).where(inArray(artistTable.artistId, ids))));
    }
    return rows;
}

export async function getArtist(db: GenericDb, artistId: string): Promise<Artist | undefined> {
    const rows = await db.select().from(artistTable).where(eq(artistTable.artistId, artistId));
    return rows.length ? rows[0] : undefined;
}

// Artists that have at least one local song, for the Artists list (ShuffullApp#251): how many songs, this user's plays
// across them, and up to 4 album covers (most played songs first, then newest) for the cover mosaic. Songs the user hid
// as duplicates don't count, so an artist whose only song is hidden drops off the list. Unordered: the screen sorts.
// With `artistId`, just that artist (the artist page's header).
export async function getLibraryArtists(db: GenericDb, userId: string, artistId?: string): Promise<LibraryArtist[]> {
    const plays = sql<number>`coalesce(${listenStatTable.plays}, 0)`;
    const rows = await db
        .select({
            artistId: artistTable.artistId,
            name: artistTable.name,
            fileHash: songTable.fileHash,
            plays,
        })
        .from(songArtistTable)
        .innerJoin(artistTable, eq(artistTable.artistId, songArtistTable.artistId))
        .innerJoin(songTable, eq(songTable.songId, songArtistTable.songId))
        .leftJoin(listenStatTable, and(eq(listenStatTable.songId, songTable.songId), eq(listenStatTable.userId, userId)))
        .where(
            and(
                notHiddenAsDuplicate(userId, songArtistTable.songId),
                artistId === undefined ? undefined : eq(songArtistTable.artistId, artistId),
            ),
        )
        .orderBy(desc(plays), desc(songTable.songId));

    // The cover mosaic shows each picture once, so songs sharing a file hash (re-uploads, duplicates) add one tile.
    const COVERS = 4;
    const byArtist = new Map<string, LibraryArtist>();
    for (const row of rows) {
        let a = byArtist.get(row.artistId);
        if (a === undefined) {
            a = { artistId: row.artistId, name: row.name, songCount: 0, plays: 0, coverHashes: [] };
            byArtist.set(row.artistId, a);
        }
        a.songCount += 1;
        a.plays += Number(row.plays);
        if (a.coverHashes.length < COVERS && !a.coverHashes.includes(row.fileHash)) {
            a.coverHashes.push(row.fileHash);
        }
    }
    return [...byArtist.values()];
}
