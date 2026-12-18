import { generateId } from "@/app/tools/pure";
import { GenericDb } from "../GenericDb";
import { downloadedSongTable, downloadQueueTable, songTable } from "../schema";
import { withTransaction } from "../transaction";
import { and, eq, inArray, sql } from "drizzle-orm";
import { DownloadSource } from "@/app/tools/autoDownloads";
import { chunkIds, chunkRows } from "./_chunk";
import { unblockAutoDownloads } from "./downloadQueue";

// Idempotent: downloaded_songs has no unique constraint on song_id, and more than one path records a song (the
// download itself, a file found already on disk, the disk reconcile - ShuffullApp#56), so a second call must not add
// a duplicate row: every join on this table would then return the song twice.
// `source` says who asked for it (ShuffullApp#225). A manual record of a song the rules downloaded takes it over;
// an auto record never downgrades a manual one.
export async function addDownloadedSong(db: GenericDb, songId: string, source: DownloadSource = "manual"): Promise<void> {
    await addDownloadedSongs(db, [songId], source);
    if (source === "manual") {
        await markDownloadsManual(db, [songId]);
    }
}

// Bulk addDownloadedSong, for the disk reconcile: a rebuilt DB next to a full music folder can record the whole
// library at once. Each chunk is ONE statement that skips songs already holding a row, rather than a select and then
// an insert: the reconcile and the download loop can record the same song at once, and with an await between the
// check and the insert both would see no row and both would add one. Unlike addDownloadedSong, a row already there
// keeps its source: a file found on disk with no record is recorded as manual (never removed by the rules), but that
// must not take over a song the rules recorded meanwhile.
export async function addDownloadedSongs(db: GenericDb, songIds: string[], source: DownloadSource = "manual"): Promise<void> {
    const rows = [...new Set(songIds)].map(x => ({ downloadedSongId: generateId(), songId: x }));
    for (const rowChunk of chunkRows(rows)) {
        const values = sql.join(rowChunk.map(x => sql`(${x.downloadedSongId}, ${x.songId})`), sql`, `);
        await db.run(sql`
            INSERT INTO ${downloadedSongTable} (downloaded_song_id, song_id, source)
            SELECT v.column1, v.column2, ${source} FROM (VALUES ${values}) v
            WHERE NOT EXISTS (SELECT 1 FROM ${downloadedSongTable} d WHERE d.song_id = v.column2)`);
    }
}

// Every local song with the parts its file name is built from and whether it has a downloaded_songs row - the input
// to the disk reconcile (tools/downloadReconcile.ts). One row per song even if the table holds duplicates.
export async function getSongDownloadRows(db: GenericDb): Promise<{ songId: string; fileHash: string; fileExtension: string; downloaded: boolean }[]> {
    const rows = await db.selectDistinct({
        songId: songTable.songId,
        fileHash: songTable.fileHash,
        fileExtension: songTable.fileExtension,
        downloadedRow: downloadedSongTable.songId,
    }).from(songTable)
        .leftJoin(downloadedSongTable, eq(downloadedSongTable.songId, songTable.songId));
    return rows.map(({ downloadedRow, ...x }) => ({ ...x, downloaded: downloadedRow != null }));
}

/**
 * A queued song's file has landed: record it as downloaded and drop its queue row, in one transaction. The source is
 * read from the queue row now, not when the download started, because a hand-picked add can take an auto row over
 * while its file is in flight. With the row already gone (removed while in flight), `fallbackSource` is used.
 */
export async function recordQueuedDownload(db: GenericDb, songId: string, fallbackSource: DownloadSource): Promise<void> {
    await withTransaction(db, async (tx) => {
        const row = await tx.select({ source: downloadQueueTable.source }).from(downloadQueueTable)
            .where(eq(downloadQueueTable.songId, songId)).limit(1);
        await addDownloadedSong(tx, songId, row[0]?.source ?? fallbackSource);
        await tx.delete(downloadQueueTable).where(eq(downloadQueueTable.songId, songId));
    });
}

// The user asked for these songs by hand, and some are already downloaded by the auto-download rules: they are the
// user's now, and the rules will never remove them.
export async function markDownloadsManual(db: GenericDb, songIds: string[]): Promise<void> {
    // A hand-picked download also lifts an earlier hand cancel (ShuffullApp#226).
    await unblockAutoDownloads(db, songIds);
    for (const idChunk of chunkIds(songIds)) {
        await db.update(downloadedSongTable).set({ source: "manual" })
            .where(and(inArray(downloadedSongTable.songId, idChunk), eq(downloadedSongTable.source, "auto")));
    }
}

// Clears the "downloaded" flag for the given songs (e.g. after their audio was replaced server-side, so the
// stale local file no longer matches). Idempotent: a no-op for songs that weren't marked downloaded.
export async function removeDownloadedSongs(db: GenericDb, songIds: string[]): Promise<void> {
    if (!songIds.length) {
        return;
    }
    for (const idChunk of chunkIds(songIds)) {
        await db.delete(downloadedSongTable).where(inArray(downloadedSongTable.songId, idChunk));
    }
}
