import { describe, it, expect, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import type { GenericDb } from "@/app/services/db/GenericDb";
import {
    addToDownloadQueue,
    countDownloadQueue,
    countDownloadedSongs,
    getDownloadQueueDetails,
    getFromDownloadQueue,
    isSongInDownloadQueue,
    moveToBackOfDownloadQueue,
    removeAllFromDownloadQueue,
    removeFromDownloadQueue,
} from "@/app/services/db/queries/downloadQueue";
import { addDownloadedSong } from "@/app/services/db/queries/downloadedSong";
import { getSongsByPlaylist, updateSongs } from "@/app/services/db/queries/song";
import { artistTable, downloadedSongTable, playlistSongTable, songArtistTable } from "@/app/services/db/schema";
import { DownloadPriority } from "@/app/services/db/types";
import type { Song } from "@/app/services/db/models";

// Same harness as songQueries.test.ts: the real drizzle query code against an in-memory better-sqlite3 DB.
function makeDb(): GenericDb {
    const sqlite = new Database(":memory:");
    sqlite.exec(`
        CREATE TABLE songs (
            song_id TEXT PRIMARY KEY,
            file_extension TEXT NOT NULL,
            file_hash TEXT NOT NULL,
            name TEXT NOT NULL,
            synced_lyrics TEXT,
            plain_lyrics TEXT,
            lyrics_instrumental INTEGER NOT NULL DEFAULT 0,
            lyrics_source TEXT,
            bpm INTEGER,
            heaviness INTEGER,
            exploratory INTEGER NOT NULL DEFAULT 0,
            tags_stale INTEGER NOT NULL DEFAULT 0, hook_start_percent REAL
        );
        CREATE TABLE artists (artist_id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE song_artists (song_artist_id TEXT PRIMARY KEY, song_id TEXT NOT NULL, artist_id TEXT NOT NULL);
        CREATE TABLE auto_download_blocks (song_id TEXT PRIMARY KEY, blocked_at INTEGER NOT NULL);
        CREATE TABLE download_queue (
            download_queue_id TEXT PRIMARY KEY,
            song_id TEXT NOT NULL UNIQUE,
            priority INTEGER NOT NULL,
            source TEXT NOT NULL DEFAULT 'manual'
        );
        CREATE TABLE downloaded_songs (downloaded_song_id TEXT PRIMARY KEY, song_id TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual');
        CREATE TABLE playlist_songs (playlist_song_id TEXT PRIMARY KEY, playlist_id TEXT NOT NULL, song_id TEXT NOT NULL);
    `);
    return drizzle(sqlite) as unknown as GenericDb;
}

function song(id: string, name = `Song ${id}`): Song {
    return {
        songId: id,
        fileExtension: "mp3",
        fileHash: `hash-${id}`,
        name,
        syncedLyrics: null,
        plainLyrics: null,
        lyricsInstrumental: false,
        lyricsSource: null,
        bpm: null,
        heaviness: null,
        exploratory: false,
        tagsStale: false,
    } as Song;
}

describe("download queue queries", () => {
    let db: GenericDb;

    beforeEach(async () => {
        db = makeDb();
        await updateSongs(db, [song("a"), song("b"), song("c")]);
        await db.insert(artistTable).values([{ artistId: "ar1", name: "Coltrane" }, { artistId: "ar2", name: "Monk" }]);
        await db.insert(songArtistTable).values([
            { songArtistId: "sa1", songId: "a", artistId: "ar1" },
            { songArtistId: "sa2", songId: "a", artistId: "ar2" },
            { songArtistId: "sa3", songId: "b", artistId: "ar2" },
        ]);
    });

    it("counts, checks membership and clears", async () => {
        expect(await countDownloadQueue(db)).toBe(0);
        await addToDownloadQueue(db, ["a", "b"], DownloadPriority.Medium);
        expect(await countDownloadQueue(db)).toBe(2);
        expect(await isSongInDownloadQueue(db, "a")).toBe(true);
        expect(await isSongInDownloadQueue(db, "c")).toBe(false);

        await removeFromDownloadQueue(db, "a");
        expect(await isSongInDownloadQueue(db, "a")).toBe(false);
        expect(await countDownloadQueue(db)).toBe(1);

        await removeAllFromDownloadQueue(db);
        expect(await countDownloadQueue(db)).toBe(0);
    });

    it("re-queueing an already queued song keeps one row, at the higher priority (unique song_id)", async () => {
        await addToDownloadQueue(db, ["a"], DownloadPriority.Low);
        await addToDownloadQueue(db, ["a"], DownloadPriority.High);
        await addToDownloadQueue(db, ["a"], DownloadPriority.Medium);
        expect(await countDownloadQueue(db)).toBe(1);
        expect((await getFromDownloadQueue(db))?.priority).toBe(DownloadPriority.High);
    });

    // ShuffullApp#225: a song the auto-download rules queued becomes the user's the moment they queue it by hand.
    it("a hand-picked add takes over an auto row; an auto add never touches an existing row", async () => {
        await addToDownloadQueue(db, ["a"], DownloadPriority.Low, "auto");
        await addToDownloadQueue(db, ["b"], DownloadPriority.Medium);
        await addToDownloadQueue(db, ["b"], DownloadPriority.Low, "auto");
        expect(await getFromDownloadQueue(db, [], "auto")).toMatchObject({ songId: "a", source: "auto", priority: DownloadPriority.Low });
        expect(await getFromDownloadQueue(db, [], "manual")).toMatchObject({ songId: "b", source: "manual", priority: DownloadPriority.Medium });

        await addToDownloadQueue(db, ["a"], DownloadPriority.Medium);
        expect(await getFromDownloadQueue(db, [], "auto")).toBeUndefined();
        expect(await countDownloadQueue(db)).toBe(2);
    });

    it("a manual record of an auto download takes it over; an auto record never downgrades a manual one", async () => {
        await addDownloadedSong(db, "a", "auto");
        await addDownloadedSong(db, "b");
        await addDownloadedSong(db, "b", "auto");
        await addDownloadedSong(db, "a");
        const rows = await db.select().from(downloadedSongTable);
        expect(Object.fromEntries(rows.map((x) => [x.songId, x.source]))).toEqual({ a: "manual", b: "manual" });
    });

    it("lists the queue head in the order the Downloader takes it, with artists grouped", async () => {
        await addToDownloadQueue(db, ["a"], DownloadPriority.Low);
        await addToDownloadQueue(db, ["b"], DownloadPriority.High);
        await addToDownloadQueue(db, ["c"], DownloadPriority.Medium);

        const next = await getFromDownloadQueue(db);
        const listed = await getDownloadQueueDetails(db, 10);
        expect(listed.map((x) => x.song.songId)).toEqual(["b", "c", "a"]);
        expect(listed[0].song.songId).toBe(next!.songId);
        // Two artists for "a" collapse into one row, not two.
        expect(listed[2].artists.map((x) => x.name).sort()).toEqual(["Coltrane", "Monk"]);
        expect(listed[1].artists).toEqual([]);
    });

    // ShuffullApp#225: the auto-downloader queues a whole run best-first (loved, then liked, then library) at one
    // priority, in the same millisecond. Ties break by id, so the ids must keep that order. They didn't while
    // generateId made a new ulid factory per call: same-millisecond ids came out in random order.
    it("keeps the order of songs queued together in one millisecond", async () => {
        const ids = Array.from({ length: 50 }, (_, i) => `s${String(i).padStart(2, "0")}`).reverse();
        await updateSongs(db, ids.map((x) => song(x)));
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            vi.setSystemTime(new Date("2026-11-23T12:00:00Z"));
            await addToDownloadQueue(db, ids, DownloadPriority.Low, "auto");
        } finally {
            vi.useRealTimers();
        }
        expect((await getDownloadQueueDetails(db, 100)).map((x) => x.song.songId)).toEqual(ids);
        expect((await getFromDownloadQueue(db))?.songId).toBe(ids[0]);
    });

    // A deferred download (too many drops in a row, ShuffullApp#86) must keep its row but stop blocking the head,
    // so the songs behind it get their turn.
    it("moves a row to the back of its priority tier without losing it", async () => {
        // Queue ids are ULIDs, ordered by the millisecond they were made in, so pin the clock: rows queued in
        // the same millisecond have no defined order (and in the app a defer always comes well after the queueing).
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
            vi.setSystemTime(1_000);
            await addToDownloadQueue(db, ["a"], DownloadPriority.Medium);
            vi.setSystemTime(2_000);
            await addToDownloadQueue(db, ["b"], DownloadPriority.Medium);
            await addToDownloadQueue(db, ["c"], DownloadPriority.High);
            expect((await getDownloadQueueDetails(db, 10)).map((x) => x.song.songId)).toEqual(["c", "a", "b"]);

            vi.setSystemTime(3_000);
            await moveToBackOfDownloadQueue(db, "a");

            expect((await getDownloadQueueDetails(db, 10)).map((x) => x.song.songId)).toEqual(["c", "b", "a"]);
            expect(await countDownloadQueue(db)).toBe(3);
            // Priority is untouched: deferring a High row doesn't put it behind Medium ones.
            vi.setSystemTime(4_000);
            await moveToBackOfDownloadQueue(db, "c");
            expect((await getFromDownloadQueue(db))?.songId).toBe("c");
        } finally {
            vi.useRealTimers();
        }
    });

    it("honours the preview limit", async () => {
        await addToDownloadQueue(db, ["a", "b", "c"], DownloadPriority.Medium);
        const listed = await getDownloadQueueDetails(db, 2);
        expect(listed).toHaveLength(2);
        expect(await getDownloadQueueDetails(db, 0)).toEqual([]);
    });

    it("counts downloaded songs", async () => {
        expect(await countDownloadedSongs(db)).toBe(0);
        await addDownloadedSong(db, "a");
        await addDownloadedSong(db, "b");
        expect(await countDownloadedSongs(db)).toBe(2);
    });

    // The Downloader now also records songs it finds already on disk (ShuffullApp#86), so the same song can be
    // recorded twice. downloaded_songs has no unique song_id, so a second row would double it in every join.
    it("recording a song as downloaded twice keeps one row", async () => {
        await addDownloadedSong(db, "a");
        await addDownloadedSong(db, "a");
        expect(await countDownloadedSongs(db)).toBe(1);
    });

    // Regression: this query had no WHERE and a per-artist join, so "Download playlist" enqueued the entire
    // library - one row per (song, artist) - instead of the playlist. Discovered the day the queue became visible.
    it("getSongsByPlaylist returns only that playlist's songs, one row each", async () => {
        await db.insert(playlistSongTable).values([
            { playlistSongId: "ps1", playlistId: "p1", songId: "a" }, // "a" has two artists
            { playlistSongId: "ps2", playlistId: "p1", songId: "c" },
            { playlistSongId: "ps3", playlistId: "p2", songId: "b" },
        ]);
        const songs = await getSongsByPlaylist(db, "p1");
        expect(songs.map((s) => s.songId).sort()).toEqual(["a", "c"]);
        expect(await getSongsByPlaylist(db, "nope")).toEqual([]);
    });
});
