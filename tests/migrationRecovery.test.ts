import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { drizzle as drizzleProxy } from "drizzle-orm/sqlite-proxy";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import fs from "fs";
import os from "os";
import path from "path";
import type { GenericDb } from "@/app/services/db/GenericDb";
import { addRequests, deadLetterRequests, getDeadLetterRequests, getRequests } from "@/app/services/db/queries/request";
import { getGenreJams, saveGenreJam } from "@/app/services/db/queries/genreJam";
import { getSongHidingReports } from "@/app/services/db/queries/duplicateReport";
import { songDuplicateReportTable } from "@/app/services/db/schema";
import { getOpenListens, saveOpenListen } from "@/app/services/db/queries/listen";
import { blockAutoDownloads, getAutoDownloadBlocks, getAutoDownloadSettings, saveAutoDownloadSettings } from "@/app/services/db/queries/autoDownload";
import { getPlayNextIntents, savePlayNextIntent } from "@/app/services/db/queries/playNext";
import { prepareDatabase, rebuildKeepingLocalData, restoreRescuedTables } from "@/app/services/db/recovery";
import { RequestType } from "@/app/enums";

/**
 * ShuffullApp#92: a migration that fails used to delete the database file outright, and the outbox with it —
 * queued Keeps, Likes and playlist deletes that exist nowhere else until they are sent — plus the dead letters
 * and the user's genre jams. Genre jams sync now (ShuffullApp#214), so only an unsent one's outbox row is kept;
 * open listens, play-next intents and duplicate reports are kept too.
 *
 * These run against a real database FILE, so "the app was killed" can be shown by closing it and opening it again.
 */
const MIGRATIONS = path.resolve(__dirname, "../app/services/db/drizzle");

let dir: string;
let file: string;
let sqlite: Database.Database;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "shuffull-92-"));
    file = path.join(dir, "shuffull-db");
    sqlite = new Database(file);
    deleteFile.mockClear();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
});

// Native-shaped handle: raw `sql` rows come back as objects.
const asDb = (handle: Database.Database) => drizzle(handle) as unknown as GenericDb;

// Web-shaped handle: sqlite-proxy, whose raw rows are positional arrays (as the OPFS driver returns them).
// `refuse` makes matching statements fail, to stand in for a file too damaged to change.
function asProxyDb(handle: () => Database.Database, refuse?: RegExp): GenericDb {
    return drizzleProxy(async (query, params, method) => {
        if (refuse?.test(query)) {
            throw new Error("database disk image is malformed");
        }
        const statement = handle().prepare(query);
        if (method === "run") {
            statement.run(...params);
            return { rows: [] };
        }
        const rows = statement.raw().all(...params) as unknown[][];
        return { rows: method === "get" ? (rows[0] ?? []) : rows };
    }) as unknown as GenericDb;
}

// The migrations folder cut off after `lastTag`, for building a database on an older schema.
function migrationsUpTo(lastTag: string): string {
    const out = path.join(dir, "migrations");
    fs.mkdirSync(path.join(out, "meta"), { recursive: true });
    const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, "meta/_journal.json"), "utf8"));
    const end = journal.entries.findIndex((e: { tag: string }) => e.tag === lastTag);
    journal.entries = journal.entries.slice(0, end + 1);
    for (const entry of journal.entries) {
        fs.copyFileSync(path.join(MIGRATIONS, `${entry.tag}.sql`), path.join(out, `${entry.tag}.sql`));
    }
    fs.writeFileSync(path.join(out, "meta/_journal.json"), JSON.stringify(journal));
    return out;
}

// Migrates whatever file is open now. Async, so a failure arrives as a rejection the way it does on the device.
const migrateTo = (folder: string) => migrate(drizzle(sqlite), { migrationsFolder: folder });
const migrateLatest = async () => migrateTo(MIGRATIONS);

// What resetDb() does: close, delete the file, open a new empty one at the same path.
const deleteFile = vi.fn(() => {
    sqlite.close();
    fs.rmSync(file);
    sqlite = new Database(file);
    return asDb(sqlite);
});

// Close and reopen the file, as an app restart would.
function restart(): GenericDb {
    sqlite.close();
    sqlite = new Database(file);
    return asDb(sqlite);
}

const rescued = () => (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_\\_rescued\\_%' ESCAPE '\\'")
    .all() as { name: string }[]).map((x) => x.name);

const keep = {
    requestId: "keep-1",
    timeRequested: new Date("2026-10-01T00:00:00Z"),
    requestType: RequestType.SongRetag,
    userId: "u1",
    songId: "s1",
    payload: { model: "weak" as const },
};
const deletePlaylist = {
    requestId: "delete-1",
    timeRequested: new Date("2026-10-01T00:01:00Z"),
    requestType: RequestType.DeletePlaylist,
    userId: "u1",
    playlistId: "p1",
    payload: { songIds: ["s1", "s2"] },
};
const jam = {
    genreJamId: "jam-1",
    userId: "u1",
    name: "Morning",
    whitelists: { artistIds: ["a1"], playlistIds: [], genreIds: [], timePeriodIds: [], languageIds: [], moodIds: [], themeIds: [] },
    blacklists: { artistIds: [], playlistIds: [], genreIds: [], timePeriodIds: [], languageIds: [], moodIds: [], themeIds: [] },
    heavinessMin: 3,
    heavinessMax: 7,
    languagesOnly: false,
};
// A listen the app died in, checkpointed but not yet closed into the outbox (ShuffullApp#57).
const openListen = {
    listenId: "listen-1",
    userId: "u1",
    songId: "s1",
    startedAt: new Date("2026-10-01T00:00:00Z"),
    secondsListened: 42.5,
    songDurationSeconds: 200,
    context: "playlist" as const,
    playlistId: "p1",
    platform: "android",
    deviceId: "device-1",
    checkpointedAt: new Date("2026-10-01T00:00:43Z"),
};

// A duplicate report, which hides s2 from u1 until the server rules on it (ShuffullApp#219).
const duplicateReport = {
    reportId: "report-1",
    userId: "u1",
    songId: "s1",
    otherSongId: "s2",
    kind: "duplicate" as const,
    preferredSongId: "s1",
    hiddenSongId: "s2",
    status: "pending" as const,
    note: null,
    createdAt: new Date("2026-11-02T09:00:00Z"),
    version: null,
};

// A "Request & play next" waiting for its song (ShuffullApp#108).
const playNextIntent = {
    userId: "u1",
    externalSongId: "yt-1",
    songRequestId: "r1",
    title: "A song",
    songId: null,
    createdAt: new Date("2026-11-02T10:00:00Z"),
};

// A Keep written by hand on an older schema, which the app's queries can't write to.
function insertOldKeep() {
    sqlite.prepare(`INSERT INTO requests (request_id, time_request, request_type, user_id, song_id, payload)
                    VALUES ('keep-1', ?, ?, 'u1', 's1', '{"model":"weak"}')`).run(keep.timeRequested.getTime(), keep.requestType);
}

describe("a failed migration rebuilds the database and keeps the data only this device has", () => {
    it("outbox, dead letters, an open listen, play-next intents and duplicate reports survive; the server cache is dropped", async () => {
        const db = asDb(sqlite);
        await migrateLatest();
        await addRequests(db, [keep, deletePlaylist]);
        await addRequests(db, [{ ...keep, requestId: "keep-2", songId: "s9" }]);
        await deadLetterRequests(db, [{ request: { ...keep, requestId: "keep-2", songId: "s9" }, reason: "not in your library" }]);
        await saveOpenListen(db, openListen);
        await savePlayNextIntent(db, playNextIntent);
        await db.insert(songDuplicateReportTable).values(duplicateReport);
        sqlite.exec("INSERT INTO users (user_id, username, version) VALUES ('u1', 'max', 0)");

        const fresh = await rebuildKeepingLocalData(db, migrateLatest, deleteFile);

        expect(deleteFile).not.toHaveBeenCalled();
        expect(sqlite.prepare("SELECT count(*) AS n FROM users").get()).toEqual({ n: 0 });
        // Read back through the app's own queries: dates, JSON payloads and every column intact.
        expect(await getRequests(fresh, "u1")).toEqual([expect.objectContaining(keep), expect.objectContaining(deletePlaylist)]);
        const dead = await getDeadLetterRequests(fresh, "u1");
        expect(dead).toHaveLength(1);
        expect(dead[0]).toMatchObject({ requestId: "keep-2", songId: "s9", reason: "not in your library" });
        expect(dead[0].request).toMatchObject({ requestId: "keep-2", songId: "s9" });
        expect(await getSongHidingReports(fresh, "u1", "s2")).toEqual([duplicateReport]);
        expect(await getOpenListens(fresh)).toEqual([openListen]);
        expect(await getPlayNextIntents(fresh, "u1")).toEqual([playNextIntent]);
        expect(rescued()).toEqual([]);
    });

    // ShuffullApp#225/#226: the auto-download rules and the songs cancelled by hand are user decisions that live only
    // on this device. The pending differences aren't: losing them only restarts the 10-minute clocks.
    it("this device's auto-download rules and hand cancels survive; their pending differences restart", async () => {
        const db = asDb(sqlite);
        await migrateLatest();
        await saveAutoDownloadSettings(db, { tier: "liked", playlistIds: ["p1"], freeFloorBytes: 1024 });
        await blockAutoDownloads(db, ["s1", "s2"]);
        sqlite.exec("INSERT INTO auto_download_pending (song_id, action, first_seen_at) VALUES ('s1', 'add', 0)");

        const fresh = await rebuildKeepingLocalData(db, migrateLatest, deleteFile);

        expect(await getAutoDownloadSettings(fresh)).toEqual({
            tier: "liked", mixWeeks: 0, mixUnheardOnly: false, subscriptions: false, playlistIds: ["p1"], freeFloorBytes: 1024,
        });
        expect(await getAutoDownloadBlocks(fresh)).toEqual(new Set(["s1", "s2"]));
        expect(sqlite.prepare("SELECT count(*) AS n FROM auto_download_pending").get()).toEqual({ n: 0 });
    });

    // ShuffullApp#226: a table rescued from a build where the rules were one row per account restores as this device's
    // one row, the newest (no sign-in survives a rebuild to pick by, so this is migration 0040's fallback).
    it("a rescued per-account rules table restores as the device's one row", async () => {
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0039_auto_downloads"));
        sqlite.exec("INSERT INTO auto_download_settings (user_id, tier, free_floor_bytes) VALUES ('u1', 'loved', 1024), ('u2', 'all', 2048)");
        // Fails at 0040 for some other reason, so the device goes through the rebuild with the old table rescued.
        sqlite.exec("CREATE TABLE `auto_download_blocks` (`song_id` text PRIMARY KEY NOT NULL, `blocked_at` integer NOT NULL)");

        await expect(migrateLatest()).rejects.toThrow(/auto_download_blocks/);
        const fresh = await rebuildKeepingLocalData(db, migrateLatest, deleteFile);

        expect(sqlite.prepare("SELECT count(*) AS n FROM auto_download_settings").get()).toEqual({ n: 1 });
        expect((await getAutoDownloadSettings(fresh)).tier).toBe("all");
        expect(rescued()).toEqual([]);
    });

    it("a stale on-device schema that fails to migrate is rebuilt with its queued Keep", async () => {
        // On the schema before 0027, with the column 0027 adds already present: migrating fails on
        // "duplicate column name", the kind of drift that sent devices through the reset.
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0026_add_exploratory_flags"));
        sqlite.exec("ALTER TABLE requests ADD playlist_id text");
        insertOldKeep();

        await expect(migrateLatest()).rejects.toThrow(/ADD `playlist_id`/);
        const fresh = await rebuildKeepingLocalData(db, migrateLatest, deleteFile);

        expect(await getRequests(fresh, "u1")).toEqual([expect.objectContaining(keep)]);
    });

    it("copies the columns both schemas share; a column the old one lacked takes its default", async () => {
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0026_add_exploratory_flags"));
        insertOldKeep();

        const fresh = await rebuildKeepingLocalData(db, migrateLatest, deleteFile);

        const [row] = await getRequests(fresh, "u1");
        expect(row).toMatchObject(keep);
        expect(row.playlistId).toBeNull();
    });

    it("a genre jam isn't carried through, but its unsent save is, so the next sync brings it back", async () => {
        const db = asDb(sqlite);
        await migrateLatest();
        await saveGenreJam(db, jam);

        const fresh = await rebuildKeepingLocalData(db, migrateLatest, deleteFile);

        expect(await getGenreJams(fresh, "u1")).toEqual([]);
        expect(await getRequests(fresh, "u1")).toEqual([expect.objectContaining({
            requestType: RequestType.SaveGenreJam,
            payload: expect.objectContaining({ genreJamId: "jam-1", name: "Morning" }),
        })]);
        expect(rescued()).toEqual([]);
    });

    it("works on the web driver, whose raw rows are arrays rather than objects", async () => {
        const db = asProxyDb(() => sqlite);
        await migrateLatest();
        await addRequests(db, [keep, deletePlaylist]);

        const fresh = await rebuildKeepingLocalData(db, migrateLatest, deleteFile);

        expect(await getRequests(fresh, "u1")).toEqual([expect.objectContaining(keep), expect.objectContaining(deletePlaylist)]);
        expect(rescued()).toEqual([]);
    });

    it("a schema from before the outbox existed rebuilds with nothing to carry", async () => {
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0007_add_notnull_req"));

        const fresh = await rebuildKeepingLocalData(db, migrateLatest, deleteFile);

        expect(await getRequests(fresh, "u1")).toEqual([]);
        expect(rescued()).toEqual([]);
    });
});

describe("upgrading across the heaviness rename", () => {
    it("a song's score and a genre jam's band move to the new columns with their values", async () => {
        // Migration 0031 renames songs.energy and genre_jam.energy_min/max (shuffull-workspace#50). Nothing is
        // rebuilt on this path, so the rename itself has to carry the values.
        migrateTo(migrationsUpTo("0030_add_dead_letter_requests"));
        sqlite.prepare("INSERT INTO songs (song_id, file_extension, file_hash, name, energy) VALUES ('s1', '.mp3', 'h', 'Song', 7)").run();
        sqlite.prepare(`INSERT INTO genre_jam (genre_jam_id, name, whitelists, blacklists, energy_min, energy_max)
                        VALUES ('jam-1', 'Morning', ?, ?, 3, 5)`).run(JSON.stringify(jam.whitelists), JSON.stringify(jam.blacklists));

        migrateTo(migrationsUpTo("0034_add_listen_stats"));

        expect(sqlite.prepare("SELECT heaviness FROM songs WHERE song_id = 's1'").get()).toEqual({ heaviness: 7 });
        expect(sqlite.prepare("SELECT heaviness_min, heaviness_max FROM genre_jam WHERE genre_jam_id = 'jam-1'").get())
            .toEqual({ heaviness_min: 3, heaviness_max: 5 });
    });
});

describe("migration 0035 (genre jams sync per user)", () => {
    it("drops the jams saved before it, which have no owner, and keeps everything else", async () => {
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0034_add_listen_stats"));
        sqlite.prepare("INSERT INTO songs (song_id, file_extension, file_hash, name) VALUES ('s1', '.mp3', 'h', 'Song')").run();
        sqlite.prepare(`INSERT INTO genre_jam (genre_jam_id, name, whitelists, blacklists)
                        VALUES ('jam-1', 'Morning', ?, ?)`).run(JSON.stringify(jam.whitelists), JSON.stringify(jam.blacklists));

        await migrateLatest();

        expect(sqlite.prepare("SELECT count(*) AS n FROM genre_jam").get()).toEqual({ n: 0 });
        expect(sqlite.prepare("SELECT count(*) AS n FROM songs").get()).toEqual({ n: 1 });
        await saveGenreJam(db, jam);
        expect(await getGenreJams(db, "u1")).toEqual([expect.objectContaining(jam)]);
    });
});

// 0036_song_duplicate_reports is the newest migration a released build has run, so the migrations after it
// (0037 and 0038, from batch/2026-11-02) must apply in place to an install that stopped there.
describe("upgrading a released install (on 0036) to the play-next table", () => {
    it("an install with data gets the empty table and keeps everything else", async () => {
        // Migration 0037 only adds play_next_intents (ShuffullApp#108), so an existing install migrates in place.
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0036_song_duplicate_reports"));
        await addRequests(db, [keep]);
        // A jam as 0036 stored it, before languages_only (0041) existed: it comes back as Any.
        const { languagesOnly: _, ...jamOn0036 } = jam;
        sqlite.prepare(`INSERT INTO genre_jam (genre_jam_id, user_id, name, whitelists, blacklists, heaviness_min, heaviness_max)
                        VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(jamOn0036.genreJamId, jamOn0036.userId, jamOn0036.name, JSON.stringify(jamOn0036.whitelists),
                JSON.stringify(jamOn0036.blacklists), jamOn0036.heavinessMin, jamOn0036.heavinessMax);
        await db.insert(songDuplicateReportTable).values(duplicateReport);
        sqlite.prepare("INSERT INTO songs (song_id, file_extension, file_hash, name) VALUES ('s1', '.mp3', 'h', 'Song')").run();

        await migrateLatest();

        expect(await getRequests(db, "u1")).toEqual([expect.objectContaining(keep)]);
        expect(await getGenreJams(db, "u1")).toEqual([expect.objectContaining(jam)]);
        expect(await getSongHidingReports(db, "u1", "s2")).toEqual([duplicateReport]);
        expect(sqlite.prepare("SELECT name FROM songs WHERE song_id = 's1'").get()).toEqual({ name: "Song" });
        expect(await getPlayNextIntents(db, "u1")).toEqual([]);
        await savePlayNextIntent(db, playNextIntent);
        expect(await getPlayNextIntents(db, "u1")).toEqual([playNextIntent]);
    });
});

describe("upgrading a released install (on 0036) to listen device ids (ShuffullApp#58)", () => {
    it("takes 0037 and 0038 in place: its open listen keeps, with device_id null", async () => {
        // Migration 0038 only adds listens.device_id; nothing is rebuilt.
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0036_song_duplicate_reports"));
        const { deviceId: _, ...withoutDevice } = openListen;
        sqlite.prepare(`INSERT INTO listens (listen_id, user_id, song_id, started_at, seconds_listened, song_duration_seconds,
                        context, playlist_id, platform, checkpointed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(openListen.listenId, openListen.userId, openListen.songId, openListen.startedAt.getTime(),
                openListen.secondsListened, openListen.songDurationSeconds, openListen.context, openListen.playlistId,
                openListen.platform, openListen.checkpointedAt.getTime());

        await migrateLatest();

        expect(await getOpenListens(db)).toEqual([{ ...withoutDevice, deviceId: null }]);
        const next = { ...openListen, listenId: "listen-2" };
        await saveOpenListen(db, next);
        expect(await getOpenListens(db)).toEqual(expect.arrayContaining([next]));
    });
});

// ShuffullApp#226: the rules were one row per account (0039) and are one row per device from 0040 on. The migration
// carries the rules over rather than resetting the device to Off.
describe("upgrading auto-download rules from per account to per device (0040)", () => {
    const signIn = (userId: string, expiration: number) =>
        sqlite.prepare("INSERT INTO local_session_data (user_id, actively_download, token, expiration) VALUES (?, 1, 't', ?)")
            .run(userId, expiration);

    it("one account's rules become the device's", async () => {
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0039_auto_downloads"));
        sqlite.exec(`INSERT INTO auto_download_settings (user_id, tier, mix_weeks, mix_unheard_only, subscriptions, playlist_ids, free_floor_bytes)
                     VALUES ('u1', 'library', 2, 1, 1, '["p1"]', 1024)`);

        await migrateLatest();

        expect(await getAutoDownloadSettings(db)).toEqual({
            tier: "library", mixWeeks: 2, mixUnheardOnly: true, subscriptions: true, playlistIds: ["p1"], freeFloorBytes: 1024,
        });
    });

    it("with several accounts' rules, keeps the rules of the account signed in last", async () => {
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0039_auto_downloads"));
        sqlite.exec("INSERT INTO auto_download_settings (user_id, tier) VALUES ('u1', 'loved'), ('u2', 'all'), ('u3', 'liked')");
        signIn("u2", 2_000);
        signIn("u1", 1_000); // an older sign-in, still on file

        await migrateLatest();

        expect(sqlite.prepare("SELECT count(*) AS n FROM auto_download_settings").get()).toEqual({ n: 1 });
        expect((await getAutoDownloadSettings(db)).tier).toBe("all");
    });

    it("with no sign-in on file, keeps the newest row", async () => {
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0039_auto_downloads"));
        sqlite.exec("INSERT INTO auto_download_settings (user_id, tier) VALUES ('u1', 'loved'), ('u2', 'liked')");

        await migrateLatest();

        expect((await getAutoDownloadSettings(db)).tier).toBe("liked");
    });

    it("with no rules at all, the device starts Off", async () => {
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0039_auto_downloads"));
        signIn("u1", 1_000);

        await migrateLatest();

        expect((await getAutoDownloadSettings(db)).tier).toBe("off");
        expect(sqlite.prepare("SELECT count(*) AS n FROM auto_download_settings").get()).toEqual({ n: 0 });
    });
});

describe("the preserved rows are never only in memory", () => {
    it("if the rebuild dies before restoring, the rows are still in the file, and the next start restores them", async () => {
        const db = asDb(sqlite);
        await migrateLatest();
        await addRequests(db, [keep]);

        await expect(rebuildKeepingLocalData(db, async () => { throw new Error("killed mid-migration"); }, deleteFile))
            .rejects.toThrow("killed mid-migration");
        expect(rescued()).toHaveLength(7); // requests, plus dead_letter_requests, listens, play_next_intents, song_duplicate_reports, auto_download_settings and auto_download_blocks (all empty)

        // Next launch: the provider migrates (now it works) and restores whatever is rescued.
        const next = restart();
        await migrateLatest();
        await restoreRescuedTables(next);

        expect(await getRequests(next, "u1")).toEqual([expect.objectContaining(keep)]);
        expect(rescued()).toEqual([]);
    });

    it("a row that fits neither the outbox nor the dead letters stays rescued and is retried on every start", async () => {
        const db = asDb(sqlite);
        // A hand-made requests table where one row has no user_id, which the new table requires.
        sqlite.exec("CREATE TABLE requests (request_id text PRIMARY KEY, time_request integer, request_type integer, user_id text)");
        sqlite.exec(`INSERT INTO requests VALUES ('good', 1, ${RequestType.SongRetag}, 'u1'), ('orphan', 2, ${RequestType.SongRetag}, NULL)`);

        const fresh = await rebuildKeepingLocalData(db, migrateLatest, deleteFile);

        expect((await getRequests(fresh, "u1")).map((x) => x.requestId)).toEqual(["good"]);
        const [table] = rescued();
        expect(sqlite.prepare(`SELECT request_id FROM "${table}"`).all()).toEqual([{ request_id: "orphan" }]);
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining("1 row(s) could not be restored"), expect.anything());

        expect(await restoreRescuedTables(restart())).toEqual({ restored: 0, deadLettered: 0, leftInPlace: [table] });
        expect(rescued()).toEqual([table]);
    });

    it("only a file too damaged to change falls back to deleting it, and says what that lost", async () => {
        const db = asProxyDb(() => sqlite, /^ALTER TABLE/);
        await migrateLatest();
        await addRequests(db, [keep]);

        const fresh = await rebuildKeepingLocalData(db, migrateLatest, deleteFile);

        expect(deleteFile).toHaveBeenCalledOnce();
        expect(await getRequests(fresh, "u1")).toEqual([]);
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining("are lost"), expect.anything());
    });

    it("with nothing rescued, the start-up check does nothing", async () => {
        await migrateLatest();
        expect(await restoreRescuedTables(asDb(sqlite))).toEqual({ restored: 0, deadLettered: 0, leftInPlace: [] });
    });

    it("an outbox row the new schema refuses is dead-lettered with the reason, so the delete hold sees it", async () => {
        const db = asDb(sqlite);
        await migrateLatest();
        await addRequests(db, [keep, { ...keep, requestId: "keep-2", songId: "s9" }]);
        // Stands in for a later schema that no longer accepts this row.
        const migrateRefusingS9 = async () => {
            await migrateLatest();
            sqlite.exec(`CREATE TRIGGER refuse_s9 BEFORE INSERT ON requests WHEN NEW.song_id = 's9'
                         BEGIN SELECT RAISE(ABORT, 'song_id s9 no longer fits'); END`);
        };

        const fresh = await rebuildKeepingLocalData(db, migrateRefusingS9, deleteFile);

        expect((await getRequests(fresh, "u1")).map((x) => x.requestId)).toEqual(["keep-1"]);
        const [dead] = await getDeadLetterRequests(fresh, "u1");
        expect(dead).toMatchObject({ requestId: "keep-2", requestType: RequestType.SongRetag, songId: "s9" });
        expect(dead.reason).toContain("song_id s9 no longer fits");
        expect(dead.request).toMatchObject({ requestId: "keep-2", songId: "s9", payload: { model: "weak" } });
        expect(rescued()).toEqual([]);
    });
});

describe("a rescued row whose id is already live", () => {
    it("is dead-lettered without touching the live row of the same id", async () => {
        // Found on the emulator: dead-lettering went through deadLetterRequests(), which also deletes the outbox row
        // with that id, so the LIVE request was deleted along with the clash.
        const db = asDb(sqlite);
        await migrateLatest();
        await addRequests(db, [keep]);
        sqlite.exec("CREATE TABLE \"__rescued_1__requests\" AS SELECT * FROM requests WHERE 0");
        sqlite.exec(`INSERT INTO "__rescued_1__requests" (request_id, time_request, request_type, user_id, song_id)
                     VALUES ('keep-1', 2, ${RequestType.SongRetag}, 'u1', 'other-song')`);

        expect(await restoreRescuedTables(db)).toEqual({ restored: 0, deadLettered: 1, leftInPlace: [] });

        expect(await getRequests(db, "u1")).toEqual([expect.objectContaining(keep)]);
        const [dead] = await getDeadLetterRequests(db, "u1");
        expect(dead).toMatchObject({ requestId: "keep-1", songId: "other-song" });
        expect(dead.reason).toContain("UNIQUE constraint failed");
    });

    it("stays rescued if the dead letters already hold that id, rather than being dropped", async () => {
        const db = asDb(sqlite);
        await migrateLatest();
        await addRequests(db, [keep]);
        await deadLetterRequests(db, [{ request: { ...keep }, reason: "earlier" }]);
        await addRequests(db, [keep]);
        sqlite.exec("CREATE TABLE \"__rescued_1__requests\" AS SELECT * FROM requests WHERE 0");
        sqlite.exec(`INSERT INTO "__rescued_1__requests" (request_id, time_request, request_type, user_id, song_id)
                     VALUES ('keep-1', 2, ${RequestType.SongRetag}, 'u1', 'other-song')`);

        expect(await restoreRescuedTables(db)).toEqual({ restored: 0, deadLettered: 0, leftInPlace: ["__rescued_1__requests"] });
        expect(await getRequests(db, "u1")).toEqual([expect.objectContaining(keep)]);
        expect(sqlite.prepare("SELECT song_id FROM \"__rescued_1__requests\"").all()).toEqual([{ song_id: "other-song" }]);
    });
});

describe("dead letters from a restore", () => {
    it("each refused row carries its own reason, and keeps columns the new schema dropped", async () => {
        const db = asDb(sqlite);
        await migrateLatest();
        await addRequests(db, [keep]);
        sqlite.exec("CREATE TABLE \"__rescued_1__requests\" AS SELECT * FROM requests WHERE 0");
        sqlite.exec("ALTER TABLE \"__rescued_1__requests\" ADD old_column text");
        sqlite.exec(`INSERT INTO "__rescued_1__requests" (request_id, time_request, request_type, user_id, song_id, old_column)
                     VALUES ('keep-1', 2, ${RequestType.SongRetag}, 'u1', 'clash', 'kept-a'),
                            ('keep-9', 3, ${RequestType.SongRetag}, 'u1', 's9', 'kept-b')`);
        sqlite.exec(`CREATE TRIGGER refuse_s9 BEFORE INSERT ON requests WHEN NEW.song_id = 's9'
                     BEGIN SELECT RAISE(ABORT, 'song_id s9 no longer fits'); END`);

        expect(await restoreRescuedTables(db)).toMatchObject({ deadLettered: 2, leftInPlace: [] });

        const dead = Object.fromEntries((await getDeadLetterRequests(db, "u1")).map((x) => [x.songId, x]));
        expect(dead["clash"].reason).toContain("UNIQUE constraint failed");
        expect(dead["s9"].reason).toContain("song_id s9 no longer fits");
        expect(dead["clash"].request).toMatchObject({ old_column: "kept-a" });
        expect(dead["s9"].request).toMatchObject({ old_column: "kept-b" });
    });
});

describe("indexes on preserved tables", () => {
    it("don't collide with the ones the migrations recreate", async () => {
        // Index names are global and follow a table through a rename. Today no preserved table is indexed; the
        // first migration that indexes one must not brick every later rebuild with "index already exists".
        const db = asDb(sqlite);
        await migrateLatest();
        sqlite.exec("CREATE INDEX idx_requests_song ON requests (song_id)");
        await addRequests(db, [keep]);
        const migrateWithIndex = async () => {
            await migrateLatest();
            sqlite.exec("CREATE INDEX idx_requests_song ON requests (song_id)");
        };

        const fresh = await rebuildKeepingLocalData(db, migrateWithIndex, deleteFile);

        expect(await getRequests(fresh, "u1")).toEqual([expect.objectContaining(keep)]);
    });
});

describe("prepareDatabase (what both providers run on start)", () => {
    it("a normal start migrates and finishes a rebuild a crash left behind", async () => {
        const db = asDb(sqlite);
        await migrateLatest();
        await addRequests(db, [keep]);
        await expect(rebuildKeepingLocalData(db, async () => { throw new Error("killed"); }, deleteFile)).rejects.toThrow();

        const next = await prepareDatabase(restart(), migrateLatest, deleteFile);

        expect(await getRequests(next, "u1")).toEqual([expect.objectContaining(keep)]);
        expect(rescued()).toEqual([]);
    });

    it("a migration failure goes through the rebuild and keeps the outbox", async () => {
        const db = asDb(sqlite);
        migrateTo(migrationsUpTo("0026_add_exploratory_flags"));
        sqlite.exec("ALTER TABLE requests ADD playlist_id text");
        insertOldKeep();

        const next = await prepareDatabase(db, migrateLatest, deleteFile);

        expect(deleteFile).not.toHaveBeenCalled();
        expect(await getRequests(next, "u1")).toEqual([expect.objectContaining(keep)]);
    });

    it("throws only if the rebuilt database can't be migrated either", async () => {
        await expect(prepareDatabase(asDb(sqlite), async () => { throw new Error("broken bundle"); }, deleteFile))
            .rejects.toThrow("broken bundle");
    });
});
