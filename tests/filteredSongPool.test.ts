import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import type { GenericDb } from "@/app/services/db/GenericDb";
import { countFilteredSongs, getFilteredSong, getRandomSongId } from "@/app/services/db/queries/song";
import { SongFilters, SongFilterType } from "@/app/types/SongFilters";

const USER = "u";

/**
 * The pool `skip()` draws the NEXT song from. If a scoped query comes back empty, playback stops with no
 * error anywhere — which is exactly how "tap a song in a playlist, it plays, then silence" presented.
 *
 * Runs the real SQL against an in-memory better-sqlite3, so the json_each/whitelist logic is genuinely
 * exercised rather than mocked.
 */
function makeDb(): { db: GenericDb; sqlite: Database.Database } {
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
        CREATE TABLE user_songs (
            user_id TEXT NOT NULL,
            song_id TEXT NOT NULL,
            last_played INTEGER NOT NULL,
            version INTEGER NOT NULL,
            like_status INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (user_id, song_id)
        );
        CREATE TABLE playlist_songs (
            playlist_song_id TEXT PRIMARY KEY,
            playlist_id TEXT NOT NULL,
            song_id TEXT NOT NULL
        );
        CREATE TABLE song_artists (
            song_artist_id TEXT PRIMARY KEY,
            song_id TEXT NOT NULL,
            artist_id TEXT NOT NULL
        );
        CREATE TABLE song_tags (
            song_tag_id TEXT PRIMARY KEY,
            song_id TEXT NOT NULL,
            tag_id TEXT NOT NULL
        );
        CREATE TABLE tags (
            tag_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            type INTEGER NOT NULL
        );
        CREATE TABLE downloaded_songs (
            downloaded_song_id TEXT PRIMARY KEY,
            song_id TEXT NOT NULL
        );
        CREATE TABLE song_duplicate_reports (
            report_id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            song_id TEXT NOT NULL,
            other_song_id TEXT,
            kind TEXT NOT NULL,
            preferred_song_id TEXT,
            hidden_song_id TEXT NOT NULL,
            status TEXT NOT NULL,
            note TEXT,
            created_at INTEGER NOT NULL,
            version TEXT
        );

        INSERT INTO songs (song_id, file_extension, file_hash, name) VALUES
            ('s1','mp3','h1','In Playlist A'),
            ('s2','mp3','h2','Also In Playlist A'),
            ('s3','mp3','h3','Elsewhere');
        INSERT INTO playlist_songs (playlist_song_id, playlist_id, song_id) VALUES
            ('ps1','pl-a','s1'), ('ps2','pl-a','s2'), ('ps3','pl-b','s3');
        INSERT INTO downloaded_songs (downloaded_song_id, song_id) VALUES ('d1','s2');
    `);
    // `sqlite` too, for seeding rows with raw SQL.
    return { db: drizzle(sqlite) as unknown as GenericDb, sqlite };
}

describe("scoped next-song pool", () => {
    let db: GenericDb;
    let sqlite: Database.Database;
    beforeEach(() => { ({ db, sqlite } = makeDb()); });

    it("a playlist scope returns that playlist's songs, so playback can continue", async () => {
        const filters = new SongFilters();
        filters.setSoleFilter(SongFilterType.Playlist, ["pl-a"]);

        const pool = await getFilteredSong(db, USER, filters);
        expect(pool.map((x) => x.songId).sort()).toEqual(["s1", "s2"]);
    });

    it("a playlist scope excludes songs outside it", async () => {
        const filters = new SongFilters();
        filters.setSoleFilter(SongFilterType.Playlist, ["pl-b"]);

        const pool = await getFilteredSong(db, USER, filters);
        expect(pool.map((x) => x.songId)).toEqual(["s3"]);
    });

    it("a disliked song is never picked as the next song", async () => {
        // like_status 3 = Dislike.
        sqlite.exec(`
            INSERT INTO user_songs (user_id, song_id, last_played, version, like_status)
            VALUES ('u','s1',0,0,3)`);

        const filters = new SongFilters();
        filters.setSoleFilter(SongFilterType.Playlist, ["pl-a"]);

        const pool = await getFilteredSong(db, USER, filters);
        expect(pool.map((x) => x.songId)).toEqual(["s2"]);
    });

    it("the downloads scope yields only songs on disk", async () => {
        const filters = new SongFilters();
        filters.localOnly = true;

        const pool = await getFilteredSong(db, USER, filters);
        expect(pool.map((x) => x.songId)).toEqual(["s2"]);
    });

    it("with no scope the whole library is available, so playback never dead-ends", async () => {
        // The unscoped fallback mediaManager now uses instead of returning undefined.
        const songId = await getRandomSongId(db, USER);
        expect(["s1", "s2", "s3"]).toContain(songId);
    });

    it("with no scope, a disliked or audition song is never the pick (ShuffullApp#258)", async () => {
        sqlite.exec(`
            INSERT INTO user_songs (user_id, song_id, last_played, version, like_status) VALUES ('u','s1',0,0,3);
            UPDATE songs SET exploratory = 1 WHERE song_id = 's2'`);
        for (let i = 0; i < 20; i++) {
            expect(await getRandomSongId(db, USER)).toBe("s3");
        }
        expect(await countFilteredSongs(db, USER, new SongFilters())).toBe(1);
    });

    // ShuffullApp#219: a duplicate the user hid leaves the shuffle at once, for that user only, and comes back on undo.
    describe("songs hidden as duplicates", () => {
        function hide(reportId: string, hiddenSongId: string, status: string, userId = USER) {
            (db as unknown as { $client: { exec(sql: string): void } }).$client.exec(`
                INSERT INTO song_duplicate_reports (report_id, user_id, song_id, other_song_id, kind, preferred_song_id,
                    hidden_song_id, status, created_at)
                VALUES ('${reportId}','${userId}','${hiddenSongId}','s3','duplicate',NULL,'${hiddenSongId}','${status}',0)`);
        }

        it("are left out of a scoped shuffle", async () => {
            hide("r1", "s1", "pending");
            const filters = new SongFilters();
            filters.setSoleFilter(SongFilterType.Playlist, ["pl-a"]);

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId)).toEqual(["s2"]);
        });

        it("are never the unscoped library pick", async () => {
            hide("r1", "s1", "pending");
            hide("r2", "s2", "keptBoth");
            for (let i = 0; i < 20; i++) {
                expect(await getRandomSongId(db, USER)).toBe("s3");
            }
        });

        it("stay hidden after a curator answers \"not a duplicate\" or \"kept both\"", async () => {
            hide("r1", "s1", "notDuplicate");
            hide("r2", "s2", "keptBoth");
            const filters = new SongFilters();
            filters.setSoleFilter(SongFilterType.Playlist, ["pl-a"]);

            expect(await getFilteredSong(db, USER, filters)).toEqual([]);
        });

        it("come back once the report is withdrawn, merged or rejected", async () => {
            hide("r1", "s1", "withdrawn");
            hide("r2", "s2", "rejected");
            hide("r3", "s3", "merged");

            const pool = await getFilteredSong(db, USER, new SongFilters());
            expect(pool.map((x) => x.songId).sort()).toEqual(["s1", "s2", "s3"]);
        });

        it("stay in another user's shuffle", async () => {
            hide("r1", "s1", "pending", "someone-else");
            const filters = new SongFilters();
            filters.setSoleFilter(SongFilterType.Playlist, ["pl-a"]);

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId).sort()).toEqual(["s1", "s2"]);
        });
    });

    /**
     * Audition cohorts exist to give every track ONE first listen, so they draw only from never-played songs.
     * "Never played" has two shapes in this schema: no user_songs row at all, and the row the server seeds
     * with DateTime.MinValue — a large NEGATIVE epoch, not null and not zero. The old shuffle checked
     * `lastPlayed != null`, which no seeded row ever satisfies, so the never-played branch never ran.
     */
    describe("audition (unheard-only) narrowing", () => {
        const played = (songId: string, at: number) =>
            `INSERT INTO user_songs (user_id, song_id, last_played, version, like_status) VALUES ('u','${songId}',${at},0,0)`;
        const MIN_VALUE = -62135629200000; // C# DateTime.MinValue as ms since epoch — the server's "never".

        it("plays only never-played songs (no user_songs row counts as never)", async () => {
            sqlite.exec(played("s1", 1750000000000));

            const filters = new SongFilters();
            filters.setSoleFilter(SongFilterType.Playlist, ["pl-a"]);
            filters.unheardOnly = true;

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId)).toEqual(["s2"]);
        });

        it("treats a DateTime.MinValue seed as never played, not as played long ago", async () => {
            sqlite.exec(played("s1", 1750000000000));
            sqlite.exec(played("s2", MIN_VALUE));

            const filters = new SongFilters();
            filters.setSoleFilter(SongFilterType.Playlist, ["pl-a"]);
            filters.unheardOnly = true;

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId)).toEqual(["s2"]);
        });

        it("leaves an ordinary playlist alone — everything stays in the pool", async () => {
            sqlite.exec(played("s1", 1750000000000));

            const filters = new SongFilters();
            filters.setSoleFilter(SongFilterType.Playlist, ["pl-a"]);

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId).sort()).toEqual(["s1", "s2"]);
        });

        it("falls back to the whole playlist once the cohort is fully heard, rather than stalling playback", async () => {
            sqlite.exec(played("s1", 1750000000000));
            sqlite.exec(played("s2", 1750000001000));

            const filters = new SongFilters();
            filters.setSoleFilter(SongFilterType.Playlist, ["pl-a"]);
            filters.unheardOnly = true;

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId).sort()).toEqual(["s1", "s2"]);
        });

        it("is cleared by setSoleFilter, so it cannot leak out of an audition session", () => {
            const filters = new SongFilters();
            filters.unheardOnly = true;
            filters.setSoleFilter(SongFilterType.Playlist, ["pl-b"]);

            expect(filters.unheardOnly).toBe(false);
        });
    });

    /**
     * An unrated song cannot be shown to fall inside a requested heaviness band, so it must not match one. The
     * original condition led with `s.heaviness IS NULL OR ...`, which short-circuited the band entirely: a heaviness
     * jam admitted every untagged song, and because those sort first under ORDER BY last_played ASC the 500-row
     * pool ended up holding nothing but unknown-heaviness songs.
     */
    describe("heaviness band", () => {
        beforeEach(() => {
            // s1..s3 from makeDb have no heaviness; these two are the only rated songs.
            sqlite.exec(`
                INSERT INTO songs (song_id, file_extension, file_hash, name, heaviness) VALUES
                    ('e5','mp3','h5','Heaviness Five',5),
                    ('e9','mp3','h9','Heaviness Nine',9)`);
        });

        it("excludes unknown-heaviness songs once a band is set", async () => {
            const filters = new SongFilters();
            filters.heavinessMin = 4;
            filters.heavinessMax = 6;

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId)).toEqual(["e5"]);
        });

        it("excludes unknown-heaviness songs when only a lower bound is set", async () => {
            const filters = new SongFilters();
            filters.heavinessMin = 4;

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId).sort()).toEqual(["e5", "e9"]);
        });

        it("excludes unknown-heaviness songs when only an upper bound is set", async () => {
            const filters = new SongFilters();
            filters.heavinessMax = 6;

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId)).toEqual(["e5"]);
        });

        it("keeps unknown-heaviness songs eligible while no bound is set", async () => {
            const filters = new SongFilters();

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId).sort()).toEqual(["e5", "e9", "s1", "s2", "s3"]);
        });
    });

    /**
     * Audition songs are unvetted and carry no tags, so in general shuffle they match every tag-less filter and
     * crowd out the real library -- on one device 377 of a 500-song pool were audition tracks. They must stay
     * reachable through the playlist scope every audition play path sets, and nowhere else.
     */
    describe("audition songs outside their cohort", () => {
        beforeEach(() => {
            sqlite.exec(`
                INSERT INTO songs (song_id, file_extension, file_hash, name, exploratory, heaviness)
                    VALUES ('x1','mp3','hx','Audition Track',1,5);
                INSERT INTO playlist_songs (playlist_song_id, playlist_id, song_id) VALUES ('psx','pl-x','x1');
                INSERT INTO song_tags (song_tag_id, song_id, tag_id) VALUES ('stx','x1','g1')`);
        });

        it("are excluded from an unscoped shuffle", async () => {
            const pool = await getFilteredSong(db, USER, new SongFilters());
            expect(pool.map((x) => x.songId)).not.toContain("x1");
        });

        it("are excluded from a genre scope, even when they carry that tag", async () => {
            const filters = new SongFilters();
            filters.setSoleFilter(SongFilterType.Genre, ["g1"]);

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId)).not.toContain("x1");
        });

        it("are excluded from a heaviness band they would otherwise match", async () => {
            const filters = new SongFilters();
            filters.heavinessMin = 4;
            filters.heavinessMax = 6;

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId)).not.toContain("x1");
        });

        it("remain playable when scoped to their audition playlist", async () => {
            const filters = new SongFilters();
            filters.setSoleFilter(SongFilterType.Playlist, ["pl-x"]);

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId)).toEqual(["x1"]);
        });

        it("still play under the audition cohort's unheard-only narrowing", async () => {
            const filters = new SongFilters();
            filters.setSoleFilter(SongFilterType.Playlist, ["pl-x"]);
            filters.unheardOnly = true;

            const pool = await getFilteredSong(db, USER, filters);
            expect(pool.map((x) => x.songId)).toEqual(["x1"]);
        });
    });
    /**
     * "Only these languages" (ShuffullApp#249): the whitelisted languages are the only ones a song may carry. The
     * point is a jam like "English only" that keeps out an English + Japanese song, which plain include still plays.
     */
    describe("only these languages", () => {
        // Tag type 2 = Language, 0 = Genre. s1..s3 from makeDb carry no tags at all.
        beforeEach(() => {
            sqlite.exec(`
                INSERT INTO tags (tag_id, name, type) VALUES
                    ('en','English',2), ('ja','Japanese',2), ('inst','Instrumental',2), ('rock','Rock',0);
                INSERT INTO songs (song_id, file_extension, file_hash, name) VALUES
                    ('l-en','mp3','hl1','English'),
                    ('l-mix','mp3','hl2','English and Japanese'),
                    ('l-ja','mp3','hl3','Japanese'),
                    ('l-inst','mp3','hl4','Instrumental'),
                    ('l-en-rock','mp3','hl5','English, tagged Rock too');
                INSERT INTO song_tags (song_tag_id, song_id, tag_id) VALUES
                    ('t1','l-en','en'),
                    ('t2','l-mix','en'), ('t3','l-mix','ja'),
                    ('t4','l-ja','ja'),
                    ('t5','l-inst','inst'),
                    ('t6','l-en-rock','en'), ('t7','l-en-rock','rock')`);
        });

        const languageFilters = (ids: string[], only: boolean) => {
            const filters = new SongFilters();
            filters.whitelists.languageIds = ids;
            filters.languagesOnly = only;
            return filters;
        };
        const poolOf = async (filters: SongFilters) => (await getFilteredSong(db, USER, filters)).map((x) => x.songId).sort();

        it("English only keeps out a song that is also Japanese, and untagged songs; other tag types don't count", async () => {
            expect(await poolOf(languageFilters(["en"], true))).toEqual(["l-en", "l-en-rock"]);
        });

        it("with Instrumental picked too, instrumental songs play alongside English ones", async () => {
            expect(await poolOf(languageFilters(["en", "inst"], true))).toEqual(["l-en", "l-en-rock", "l-inst"]);
        });

        it("Any mode is unchanged: one included language is enough", async () => {
            expect(await poolOf(languageFilters(["en"], false))).toEqual(["l-en", "l-en-rock", "l-mix"]);
        });

        it("a language tagged after the jam was saved stays out, with nothing to exclude it by name", async () => {
            sqlite.exec(`
                INSERT INTO tags (tag_id, name, type) VALUES ('ko','Korean',2);
                INSERT INTO song_tags (song_tag_id, song_id, tag_id) VALUES ('t8','l-en-rock','ko')`);

            expect(await poolOf(languageFilters(["en"], true))).toEqual(["l-en"]);
        });

        it("Only with no language picked filters nothing", async () => {
            expect(await poolOf(languageFilters([], true))).toEqual(await poolOf(new SongFilters()));
        });
    });

    describe("how many songs a jam holds (ShuffullApp#258)", () => {
        it("counts exactly the songs the filters let play: no disliked, hidden, audition or non-matching ones", async () => {
            sqlite.exec(`
                INSERT INTO songs (song_id, file_extension, file_hash, name, heaviness, exploratory) VALUES
                    ('c-ok','mp3','c1','Plays',5,0), ('c-ok2','mp3','c2','Plays too',6,0),
                    ('c-dis','mp3','c3','Disliked',5,0), ('c-hid','mp3','c4','Hidden duplicate',5,0),
                    ('c-aud','mp3','c5','Audition',5,1), ('c-soft','mp3','c6','Too soft',1,0);
                INSERT INTO user_songs (user_id, song_id, last_played, version, like_status) VALUES ('u','c-dis',0,0,3);
                INSERT INTO song_duplicate_reports (report_id, user_id, song_id, kind, hidden_song_id, status, created_at)
                    VALUES ('r1','u','c-hid','duplicate','c-hid','pending',0)`);
            const filters = new SongFilters();
            filters.heavinessMin = 4;
            filters.heavinessMax = 6;

            expect((await getFilteredSong(db, USER, filters)).map((x) => x.songId).sort()).toEqual(["c-ok", "c-ok2"]);
            expect(await countFilteredSongs(db, USER, filters)).toBe(2);
        });

        it("goes past the 500 songs the shuffle draws from at once", async () => {
            const insert = sqlite.prepare("INSERT INTO songs (song_id, file_extension, file_hash, name) VALUES (?, 'mp3', ?, 'Many')");
            for (let i = 0; i < 600; i++) {
                insert.run(`many-${i}`, `many-${i}`);
            }

            expect(await getFilteredSong(db, USER, new SongFilters())).toHaveLength(500);
            expect(await countFilteredSongs(db, USER, new SongFilters())).toBe(603);
        });

        it("counts a song once when two accounts on this device have it", async () => {
            sqlite.exec("INSERT INTO user_songs (user_id, song_id, last_played, version) VALUES ('u','s1',0,0), ('other','s1',0,0)");

            expect(await countFilteredSongs(db, USER, new SongFilters())).toBe(3);
        });

        it("is 0 when nothing matches, and reads the web driver's positional rows", async () => {
            const filters = new SongFilters();
            filters.setSoleFilter(SongFilterType.Playlist, ["pl-empty"]);
            expect(await countFilteredSongs(db, USER, filters)).toBe(0);

            const webDb = { all: async () => [[42]] } as unknown as GenericDb;
            expect(await countFilteredSongs(webDb, USER, new SongFilters())).toBe(42);
        });
    });
});
