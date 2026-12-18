import { describe, it, expect, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import path from "path";
import type { GenericDb } from "@/app/services/db/GenericDb";
import type { Song } from "@/app/services/db/models";
import {
    applyAutoDownloadPlan,
    blockAutoDownloads,
    clearAutoDownloadBlocks,
    countAutoDownloadPending,
    getAutoDownloadBlocks,
    getAutoDownloadSettings,
    getDownloadedSongSource,
    saveAutoDownloadSettings,
} from "@/app/services/db/queries/autoDownload";
import { addToDownloadQueue } from "@/app/services/db/queries/downloadQueue";
import { addDownloadedSong, markDownloadsManual, recordQueuedDownload } from "@/app/services/db/queries/downloadedSong";
import { reconcileAutoDownloads, removeDownloadByHand } from "@/app/services/downloader/reconcileAutoDownloads";
import { DownloadAdapter, DownloadQueueRunner } from "@/app/services/downloader/DownloadQueueRunner";
import { pickNextDownload } from "@/app/services/downloader/pickNextDownload";
import { AUTO_DOWNLOAD_DELAY_MS, AVERAGE_SONG_BYTES } from "@/app/tools/autoDownloads";
import { DownloadPriority } from "@/app/services/db/types";

// ShuffullApp#225 and #226 against a real schema: the app's migrations on an in-memory better-sqlite3 DB,
// driven through the same query code the app runs.
const MIGRATIONS = path.resolve(__dirname, "../app/services/db/drizzle");
const USER = "u1";
const T0 = Date.UTC(2026, 10, 23, 12);
const MINUTE = 60 * 1000;
const GB = 1024 ** 3;

let sqlite: Database.Database;
let db: GenericDb;

beforeEach(() => {
    sqlite = new Database(":memory:");
    migrate(drizzle(sqlite), { migrationsFolder: MIGRATIONS });
    db = drizzle(sqlite) as unknown as GenericDb;
    sqlite.exec(`INSERT INTO users (user_id, username, version) VALUES ('${USER}', 'max', 0)`);
});

function addSong(songId: string, opts: { likeStatus?: number; exploratory?: boolean; fileHash?: string; userId?: string } = {}) {
    sqlite.prepare("INSERT INTO songs (song_id, file_extension, file_hash, name, exploratory) VALUES (?, 'mp3', ?, ?, ?)")
        .run(songId, opts.fileHash ?? `hash-${songId}`, `Song ${songId}`, opts.exploratory ? 1 : 0);
    sqlite.prepare("INSERT INTO user_songs (user_id, song_id, last_played, version, like_status) VALUES (?, ?, ?, 0, ?)")
        .run(opts.userId ?? USER, songId, T0 - 1000, opts.likeStatus ?? 0);
}

const setLike = (songId: string, likeStatus: number) =>
    sqlite.prepare("UPDATE user_songs SET like_status = ? WHERE song_id = ? AND user_id = ?").run(likeStatus, songId, USER);

const rows = (table: string) => sqlite.prepare(`SELECT * FROM ${table} ORDER BY song_id`).all() as Record<string, unknown>[];
const count = (table: string) => (sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

function reconcile(nowMs: number, protectedIds: string[] = []) {
    const deleted: string[] = [];
    const run = reconcileAutoDownloads({
        db,
        userId: USER,
        nowMs,
        protectedIds: new Set(protectedIds),
        deleteFiles: async (song: Song) => {
            deleted.push(song.songId);
        },
    });
    return run.then((result) => ({ ...result, deleted }));
}

describe("reconcileAutoDownloads", () => {
    it("does nothing at all with the default settings (Off), on an install with downloads", async () => {
        addSong("a", { likeStatus: 2 });
        await addDownloadedSong(db, "a");
        const result = await reconcile(T0);
        expect(result).toEqual({ enqueued: 0, removed: 0, waiting: 0, deleted: [] });
        expect(rows("auto_download_pending")).toEqual([]);
        expect(count("auto_download_settings")).toBe(0);
    });

    it("a like queues an auto download only after it has held for 10 minutes", async () => {
        await saveAutoDownloadSettings(db, { tier: "liked" });
        addSong("liked", { likeStatus: 1 });
        addSong("neutral");
        addSong("disliked", { likeStatus: 3 });

        expect(await reconcile(T0)).toMatchObject({ enqueued: 0, waiting: 1 });
        expect(rows("download_queue")).toEqual([]);
        expect(await countAutoDownloadPending(db)).toEqual({ add: 1, remove: 0 });

        expect(await reconcile(T0 + 9 * MINUTE)).toMatchObject({ enqueued: 0, waiting: 1 });
        expect(await reconcile(T0 + AUTO_DOWNLOAD_DELAY_MS)).toMatchObject({ enqueued: 1, waiting: 0 });
        expect(rows("download_queue")).toEqual([expect.objectContaining({ song_id: "liked", source: "auto", priority: DownloadPriority.Low })]);
        expect(rows("auto_download_pending")).toEqual([]);
    });

    it("an un-like inside the window leaves nothing queued and no pending row", async () => {
        await saveAutoDownloadSettings(db, { tier: "liked" });
        addSong("a", { likeStatus: 1 });
        await reconcile(T0);
        setLike("a", 0);
        expect(await reconcile(T0 + 5 * MINUTE)).toMatchObject({ enqueued: 0, waiting: 0 });
        expect(await reconcile(T0 + 30 * MINUTE)).toMatchObject({ enqueued: 0, waiting: 0 });
        expect(rows("download_queue")).toEqual([]);
        expect(rows("auto_download_pending")).toEqual([]);
    });

    it("a dislike removes the auto download and its files only after 10 minutes; undone in time, nothing is lost", async () => {
        await saveAutoDownloadSettings(db, { tier: "liked" });
        addSong("a", { likeStatus: 1 });
        await addToDownloadQueue(db, ["a"], DownloadPriority.Low, "auto");
        await recordQueuedDownload(db, "a", "auto");
        expect(rows("downloaded_songs")).toEqual([expect.objectContaining({ song_id: "a", source: "auto" })]);

        // Mis-tap, then undo.
        setLike("a", 3);
        expect(await reconcile(T0)).toMatchObject({ removed: 0, waiting: 1 });
        setLike("a", 1);
        expect(await reconcile(T0 + 4 * MINUTE)).toMatchObject({ removed: 0, waiting: 0, deleted: [] });

        // Meant it this time.
        setLike("a", 3);
        await reconcile(T0 + 5 * MINUTE);
        expect(await reconcile(T0 + 14 * MINUTE)).toMatchObject({ removed: 0, deleted: [] });
        expect(await reconcile(T0 + 15 * MINUTE)).toMatchObject({ removed: 1, deleted: ["a"] });
        expect(rows("downloaded_songs")).toEqual([]);
    });

    it("never removes a hand-picked download, whatever the rules say", async () => {
        addSong("mine", { likeStatus: 3 });
        await addDownloadedSong(db, "mine");
        addSong("mine-queued");
        await addToDownloadQueue(db, ["mine-queued"], DownloadPriority.Medium);
        await reconcile(T0);
        expect(await reconcile(T0 + 60 * MINUTE)).toMatchObject({ removed: 0, waiting: 0, deleted: [] });
        expect(rows("downloaded_songs")).toHaveLength(1);
        expect(rows("download_queue")).toHaveLength(1);
    });

    it("turning the rules Off winds auto downloads down after the delay, and leaves hand-picked ones", async () => {
        addSong("auto");
        addSong("mine");
        await addDownloadedSong(db, "auto", "auto");
        await addDownloadedSong(db, "mine");
        addSong("auto-queued");
        await addToDownloadQueue(db, ["auto-queued"], DownloadPriority.Low, "auto");

        await reconcile(T0);
        const result = await reconcile(T0 + AUTO_DOWNLOAD_DELAY_MS);
        expect(result).toMatchObject({ removed: 2, deleted: ["auto"] });
        expect(rows("downloaded_songs")).toEqual([expect.objectContaining({ song_id: "mine" })]);
        expect(rows("download_queue")).toEqual([]);
    });

    it("never removes a song the player has lined up", async () => {
        addSong("playing");
        await addDownloadedSong(db, "playing", "auto");
        await reconcile(T0, ["playing"]);
        expect(await reconcile(T0 + 60 * MINUTE, ["playing"])).toMatchObject({ removed: 0, waiting: 0 });
        expect(rows("downloaded_songs")).toHaveLength(1);
    });

    it("keeps a file another download still uses", async () => {
        addSong("old-copy", { fileHash: "shared" });
        addSong("new-copy", { fileHash: "shared" });
        await addDownloadedSong(db, "old-copy", "auto");
        await addDownloadedSong(db, "new-copy");
        await reconcile(T0);
        expect(await reconcile(T0 + AUTO_DOWNLOAD_DELAY_MS)).toMatchObject({ removed: 1, deleted: [] });
    });

    it("never wants a song the user hid as a duplicate", async () => {
        await saveAutoDownloadSettings(db, { tier: "all" });
        addSong("a");
        addSong("hidden");
        sqlite.prepare(`INSERT INTO song_duplicate_reports (report_id, user_id, song_id, kind, hidden_song_id, status, created_at)
                        VALUES ('r1', ?, 'hidden', 'differentVersion', 'hidden', 'pending', 0)`).run(USER);
        await reconcile(T0);
        await reconcile(T0 + AUTO_DOWNLOAD_DELAY_MS);
        expect(rows("download_queue").map((x) => x.song_id)).toEqual(["a"]);
    });

    it("reads like status for this user only", async () => {
        await saveAutoDownloadSettings(db, { tier: "loved" });
        sqlite.exec("INSERT INTO users (user_id, username, version) VALUES ('u2', 'someone', 0)");
        addSong("theirs", { likeStatus: 2, userId: "u2" });
        await reconcile(T0);
        expect(await reconcile(T0 + AUTO_DOWNLOAD_DELAY_MS)).toMatchObject({ enqueued: 0 });
    });

    it("queues chosen playlists and the latest mix weeks", async () => {
        sqlite.exec(`INSERT INTO playlists (playlist_id, user_id, name, percent_until_replayable, version, is_exploratory) VALUES
            ('trip', '${USER}', 'Road trip', 0.5, 0, 0),
            ('mix-new', '${USER}', 'Discover Mix · Nov 23', 0.5, 0, 1),
            ('mix-old', '${USER}', 'Discover Mix · Nov 16', 0.5, 0, 1)`);
        for (const id of ["t", "n", "o"]) {
            addSong(id, { exploratory: id !== "t" });
        }
        sqlite.exec(`INSERT INTO playlist_songs (playlist_song_id, playlist_id, song_id) VALUES
            ('1', 'trip', 't'), ('2', 'mix-new', 'n'), ('3', 'mix-old', 'o')`);
        await saveAutoDownloadSettings(db, { playlistIds: ["trip"], mixWeeks: 1 });
        await reconcile(T0);
        await reconcile(T0 + AUTO_DOWNLOAD_DELAY_MS);
        expect(rows("download_queue").map((x) => x.song_id)).toEqual(["n", "t"]);
    });
});

describe("applyAutoDownloadPlan", () => {
    it("leaves a song the user took over by hand since the plan was made", async () => {
        addSong("a");
        await addDownloadedSong(db, "a", "auto");
        await addDownloadedSong(db, "a"); // the user downloaded it by hand meanwhile
        const removed = await applyAutoDownloadPlan(db, { insertPending: [], deletePending: [], enqueue: [], remove: ["a"] });
        expect(removed).toEqual([]);
        expect(rows("downloaded_songs")).toEqual([expect.objectContaining({ song_id: "a", source: "manual" })]);
    });
});

describe("recordQueuedDownload", () => {
    it("records the source the queue row has when the file lands, not the one it had when the download started", async () => {
        addSong("a");
        await addToDownloadQueue(db, ["a"], DownloadPriority.Low, "auto");
        await addToDownloadQueue(db, ["a"], DownloadPriority.Medium); // taken over by hand mid-download
        await recordQueuedDownload(db, "a", "auto");
        expect(rows("downloaded_songs")).toEqual([expect.objectContaining({ song_id: "a", source: "manual" })]);
        expect(rows("download_queue")).toEqual([]);
    });

    it("falls back to the source it was given when the queue row is gone", async () => {
        addSong("a");
        await recordQueuedDownload(db, "a", "auto");
        expect(rows("downloaded_songs")).toEqual([expect.objectContaining({ song_id: "a", source: "auto" })]);
    });
});

describe("auto-download settings", () => {
    it("are one row for the device, and a save keeps the fields not changed", async () => {
        await saveAutoDownloadSettings(db, { tier: "library", playlistIds: ["p1", "p2"] });
        await saveAutoDownloadSettings(db, { mixWeeks: 3 });
        expect(await getAutoDownloadSettings(db)).toMatchObject({ tier: "library", playlistIds: ["p1", "p2"], mixWeeks: 3 });
        expect(count("auto_download_settings")).toBe(1);
    });
});

// S3 (ShuffullApp#226): the rules belong to the device, so signing in as someone else keeps them.
describe("an account switch", () => {
    it("keeps the rules, and the reconciler winds nothing down because of it", async () => {
        sqlite.exec("INSERT INTO users (user_id, username, version) VALUES ('u2', 'someone', 0)");
        await saveAutoDownloadSettings(db, { tier: "library" }); // set while u1 was signed in
        addSong("a");
        addSong("b");
        // The same songs in u2's library (an account switch that empties the song cache is ShuffullApp#193's job,
        // not the reconciler's; here the songs stay so only the rules are tested).
        for (const songId of ["a", "b"]) {
            sqlite.prepare("INSERT INTO user_songs (user_id, song_id, last_played, version, like_status) VALUES ('u2', ?, 0, 0, 0)").run(songId);
        }
        await reconcile(T0);
        await reconcile(T0 + AUTO_DOWNLOAD_DELAY_MS);
        await recordQueuedDownload(db, "a", "auto");
        await recordQueuedDownload(db, "b", "auto");

        // Now u2 is signed in on this device.
        const asU2 = (nowMs: number) => reconcileAutoDownloads({
            db, userId: "u2", nowMs, protectedIds: new Set(), deleteFiles: async () => {},
        });
        expect((await getAutoDownloadSettings(db)).tier).toBe("library");
        expect(await asU2(T0 + 20 * MINUTE)).toEqual({ enqueued: 0, removed: 0, waiting: 0 });
        expect(await asU2(T0 + 60 * MINUTE)).toEqual({ enqueued: 0, removed: 0, waiting: 0 });
        expect(rows("downloaded_songs").map((x) => x.song_id)).toEqual(["a", "b"]);
        expect(rows("auto_download_pending")).toEqual([]);
    });
});

// S2 (ShuffullApp#226): a song the user takes off the device by hand stays off until they download it by hand.
describe("hand cancels", () => {
    // The runner's hand-cancel calls need an adapter, but never fetch here: it stays paused and is never kicked.
    function runner() {
        const adapter: DownloadAdapter = {
            wifiOnly: true,
            exists: async () => false,
            download: async () => ({ status: 500 }),
            canDownloadNow: async () => false,
            network: async () => ({ isInternetReachable: false, type: "NONE" }),
            listSongFiles: async () => [],
        };
        const storage = new Map<string, string>();
        return new DownloadQueueRunner({
            db,
            adapter,
            storage: { getItem: async (k) => storage.get(k) ?? null, setItem: async (k, v) => { storage.set(k, v); } },
        });
    }

    async function queuedByRules(songIds: string[], atMs: number) {
        await reconcile(atMs);
        await reconcile(atMs + AUTO_DOWNLOAD_DELAY_MS);
        expect(rows("download_queue").map((x) => x.song_id)).toEqual(songIds);
    }

    beforeEach(() => {
        vi.spyOn(console, "info").mockImplementation(() => {});
    });

    it("a song taken out of the queue (a row's X, or its download button) is not queued again after the hold", async () => {
        await saveAutoDownloadSettings(db, { tier: "liked" });
        addSong("a", { likeStatus: 1 });
        await queuedByRules(["a"], T0);

        await runner().removeFromQueue("a");

        expect(rows("download_queue")).toEqual([]);
        expect(await reconcile(T0 + 20 * MINUTE)).toMatchObject({ enqueued: 0, waiting: 0 });
        expect(await reconcile(T0 + 60 * MINUTE)).toMatchObject({ enqueued: 0, waiting: 0 });
        expect(rows("download_queue")).toEqual([]);
        expect(rows("auto_download_blocks").map((x) => x.song_id)).toEqual(["a"]);
    });

    it("downloading the song by hand lifts the block, and the rules may keep it again", async () => {
        await saveAutoDownloadSettings(db, { tier: "liked" });
        addSong("a", { likeStatus: 1 });
        await queuedByRules(["a"], T0);
        await runner().removeFromQueue("a");

        await addToDownloadQueue(db, ["a"], DownloadPriority.Medium); // the user taps download

        expect(rows("auto_download_blocks")).toEqual([]);
        expect(rows("download_queue")).toEqual([expect.objectContaining({ song_id: "a", source: "manual" })]);
    });

    it("taking over an auto download by hand also lifts the block", async () => {
        addSong("a");
        await blockAutoDownloads(db, ["a"]);
        await markDownloadsManual(db, ["a"]);
        expect(rows("auto_download_blocks")).toEqual([]);
    });

    it("Keep offline on an auto download makes it the user's, so the rules never wind it down", async () => {
        await saveAutoDownloadSettings(db, { tier: "liked" });
        addSong("a", { likeStatus: 1 });
        await addDownloadedSong(db, "a", "auto");
        expect(await getDownloadedSongSource(db, "a")).toBe("auto");

        await markDownloadsManual(db, ["a"]); // the song's download button: Keep offline
        expect(await getDownloadedSongSource(db, "a")).toBe("manual");

        await saveAutoDownloadSettings(db, { tier: "off" });
        await reconcile(T0);
        expect(await reconcile(T0 + 60 * MINUTE)).toMatchObject({ removed: 0, deleted: [] });
        expect(rows("downloaded_songs")).toEqual([expect.objectContaining({ song_id: "a", source: "manual" })]);
        expect(await getDownloadedSongSource(db, "nope")).toBeNull();
    });

    it("Clear blocks every song it took out, whoever queued it", async () => {
        await saveAutoDownloadSettings(db, { tier: "liked" });
        addSong("a", { likeStatus: 1 });
        addSong("b", { likeStatus: 1 });
        addSong("mine");
        await queuedByRules(["a", "b"], T0);
        await addToDownloadQueue(db, ["mine"], DownloadPriority.Medium);

        await runner().clearQueue();

        expect(rows("download_queue")).toEqual([]);
        expect(rows("auto_download_blocks").map((x) => x.song_id)).toEqual(["a", "b", "mine"]);
        await reconcile(T0 + 20 * MINUTE);
        expect(await reconcile(T0 + 60 * MINUTE)).toMatchObject({ enqueued: 0, waiting: 0 });
        expect(rows("download_queue")).toEqual([]);
    });

    it("emptying the queue for an account switch blocks nothing", async () => {
        addSong("a");
        await addToDownloadQueue(db, ["a"], DownloadPriority.Low, "auto");
        expect(await runner().clearQueueAndSettle(0)).toBe(true);
        expect(rows("download_queue")).toEqual([]);
        expect(rows("auto_download_blocks")).toEqual([]);
    });

    it("deleting a downloaded auto song removes it and its files, and the rules don't fetch it again", async () => {
        await saveAutoDownloadSettings(db, { tier: "liked" });
        addSong("a", { likeStatus: 1 });
        await queuedByRules(["a"], T0);
        await recordQueuedDownload(db, "a", "auto");
        const deleted: string[] = [];
        const song = sqlite.prepare("SELECT song_id AS songId, file_hash AS fileHash FROM songs WHERE song_id = 'a'").get() as Song;

        const result = await removeDownloadByHand({ db, song, protectedIds: new Set(), deleteFiles: async (x) => { deleted.push(x.songId); } });

        expect(result).toBe("removed");
        expect(deleted).toEqual(["a"]);
        expect(rows("downloaded_songs")).toEqual([]);
        await reconcile(T0 + 20 * MINUTE);
        expect(await reconcile(T0 + 60 * MINUTE)).toMatchObject({ enqueued: 0, waiting: 0 });
        expect(rows("download_queue")).toEqual([]);
    });

    it("won't delete a song the player has lined up", async () => {
        addSong("a");
        await addDownloadedSong(db, "a", "auto");
        const song = { songId: "a", fileHash: "hash-a" } as Song;
        const deleted: string[] = [];
        const result = await removeDownloadByHand({ db, song, protectedIds: new Set(["a"]), deleteFiles: async (x) => { deleted.push(x.songId); } });
        expect(result).toBe("in-use");
        expect(deleted).toEqual([]);
        expect(rows("downloaded_songs")).toHaveLength(1);
        expect(rows("auto_download_blocks")).toEqual([]);
    });

    it("keeps the files when another download shares them", async () => {
        addSong("old-copy", { fileHash: "shared" });
        addSong("new-copy", { fileHash: "shared" });
        await addDownloadedSong(db, "old-copy", "auto");
        await addDownloadedSong(db, "new-copy");
        const deleted: string[] = [];
        const song = { songId: "old-copy", fileHash: "shared" } as Song;
        await removeDownloadByHand({ db, song, protectedIds: new Set(), deleteFiles: async (x) => { deleted.push(x.songId); } });
        expect(deleted).toEqual([]);
        expect(rows("downloaded_songs").map((x) => x.song_id)).toEqual(["new-copy"]);
    });

    it("a blocked song that downloads anyway (it was in flight) is removed after the hold", async () => {
        await saveAutoDownloadSettings(db, { tier: "liked" });
        addSong("a", { likeStatus: 1 });
        await queuedByRules(["a"], T0);
        await runner().removeFromQueue("a");
        await recordQueuedDownload(db, "a", "auto"); // the fetch was already running and landed

        await reconcile(T0 + 20 * MINUTE);
        expect(await reconcile(T0 + 30 * MINUTE)).toMatchObject({ removed: 1, deleted: ["a"] });
    });

    it("never touches a hand-picked download, even of a blocked song", async () => {
        await saveAutoDownloadSettings(db, { tier: "liked" });
        addSong("mine", { likeStatus: 1 });
        await addDownloadedSong(db, "mine");
        await blockAutoDownloads(db, ["mine"]);

        await reconcile(T0);
        expect(await reconcile(T0 + 60 * MINUTE)).toMatchObject({ removed: 0, enqueued: 0, waiting: 0, deleted: [] });
        expect(rows("downloaded_songs")).toEqual([expect.objectContaining({ song_id: "mine", source: "manual" })]);
    });

    it("clearing the list lets the rules download those songs again", async () => {
        await saveAutoDownloadSettings(db, { tier: "liked" });
        addSong("a", { likeStatus: 1 });
        await blockAutoDownloads(db, ["a"]);
        expect((await getAutoDownloadBlocks(db)).size).toBe(1);

        await clearAutoDownloadBlocks(db);

        expect((await getAutoDownloadBlocks(db)).size).toBe(0);
        await queuedByRules(["a"], T0);
    });
});

describe("pickNextDownload: the free-space floor", () => {
    beforeEach(() => {
        sqlite.prepare("INSERT INTO local_session_data (user_id, actively_download, token, expiration) VALUES (?, 1, 't', ?)")
            .run(USER, Date.now() + 60 * MINUTE);
        for (const songId of ["mine", "auto", "mine-low"]) {
            addSong(songId);
        }
        vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    it("always lets a hand-picked download go, even with no space to spare", async () => {
        await addToDownloadQueue(db, ["mine"], DownloadPriority.Medium);
        expect(await pickNextDownload(db, async () => 0)).toMatchObject({ row: { songId: "mine" }, lowSpace: false });
    });

    it("lets an auto download go when it leaves the floor free", async () => {
        await addToDownloadQueue(db, ["auto"], DownloadPriority.Low, "auto");
        expect(await pickNextDownload(db, async () => 6 * GB)).toMatchObject({ row: { songId: "auto" }, lowSpace: false });
    });

    it("holds auto downloads below the floor, but a hand-picked one behind them still goes", async () => {
        await addToDownloadQueue(db, ["auto"], DownloadPriority.Low, "auto");
        expect(await pickNextDownload(db, async () => 5 * GB)).toEqual({ row: undefined, lowSpace: true });

        await addToDownloadQueue(db, ["mine-low"], DownloadPriority.Low);
        sqlite.exec("UPDATE download_queue SET download_queue_id = 'zzz' WHERE song_id = 'mine-low'"); // queued after
        expect(await pickNextDownload(db, async () => 5 * GB)).toMatchObject({ row: { songId: "mine-low" }, lowSpace: false });
    });

    it("uses this device's floor", async () => {
        await saveAutoDownloadSettings(db, { freeFloorBytes: 1 * GB });
        await addToDownloadQueue(db, ["auto"], DownloadPriority.Low, "auto");
        expect(await pickNextDownload(db, async () => 1 * GB + AVERAGE_SONG_BYTES)).toMatchObject({ row: { songId: "auto" } });
        expect(await pickNextDownload(db, async () => 1 * GB + AVERAGE_SONG_BYTES - 1)).toMatchObject({ row: undefined, lowSpace: true });
    });

    it("fails closed when free space can't be read", async () => {
        await addToDownloadQueue(db, ["auto"], DownloadPriority.Low, "auto");
        expect(await pickNextDownload(db, async () => undefined)).toEqual({ row: undefined, lowSpace: true });
        expect(await pickNextDownload(db, async () => { throw new Error("statfs failed"); })).toEqual({ row: undefined, lowSpace: true });
    });
});
