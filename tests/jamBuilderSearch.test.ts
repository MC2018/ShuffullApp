import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import type { GenericDb } from "@/app/services/db/GenericDb";
import { escapeLike, getArtistsByIds, searchArtists } from "@/app/services/db/queries/artist";
import { cycleChip, filterByName, sectionNote, visibleChips, type FilterItem, type SectionNoteInput } from "@/app/services/genre-jam/filterChips";

// The Jam Builder no longer loads every artist: it searches them (ShuffullApp#247). These pin the query's ranking,
// limit, wildcard escaping and which artists count, plus the chip rules that keep picks visible during a search.
const USER = "u1";

let sqlite: Database.Database;
let db: GenericDb;

beforeEach(() => {
    sqlite = new Database(":memory:");
    // DDL mirroring app/services/db/schema.tsx for the tables these queries touch.
    sqlite.exec(`
        CREATE TABLE artists (artist_id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE song_artists (song_artist_id TEXT PRIMARY KEY, song_id TEXT NOT NULL, artist_id TEXT NOT NULL);
        CREATE TABLE song_duplicate_reports (
            report_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, song_id TEXT NOT NULL, other_song_id TEXT,
            kind TEXT NOT NULL, preferred_song_id TEXT, hidden_song_id TEXT NOT NULL, status TEXT NOT NULL,
            note TEXT, created_at INTEGER NOT NULL, version TEXT
        );
    `);
    db = drizzle(sqlite) as unknown as GenericDb;
});

// Adds an artist with one song of its own (song id = "s-" + artist id), unless `songs` is 0.
function artist(id: string, name: string, songs = 1) {
    sqlite.prepare("INSERT INTO artists VALUES (?, ?)").run(id, name);
    for (let i = 0; i < songs; i++) {
        sqlite.prepare("INSERT INTO song_artists VALUES (?, ?, ?)").run(`sa-${id}-${i}`, `s-${id}${i ? `-${i}` : ""}`, id);
    }
}

function hide(songId: string, userId = USER, status = "pending") {
    sqlite
        .prepare("INSERT INTO song_duplicate_reports (report_id, user_id, song_id, kind, hidden_song_id, status, created_at) VALUES (?, ?, ?, 'duplicate', ?, ?, 0)")
        .run(`r-${songId}-${userId}`, userId, songId, songId, status);
}

const names = (rows: { name: string }[]) => rows.map((r) => r.name);

describe("searchArtists", () => {
    it("returns nothing for an empty or blank query, without listing the library", async () => {
        artist("a1", "Abba");
        expect(await searchArtists(db, USER, "", 30)).toEqual([]);
        expect(await searchArtists(db, USER, "   ", 30)).toEqual([]);
    });

    it("ranks names that start with the query, then a word that does, then any other match", async () => {
        artist("a1", "Mamamoo");
        artist("a2", "The Mars Volta");
        artist("a3", "Marina");
        artist("a4", "Bruno Mars");
        artist("a5", "Unrelated");
        expect(names(await searchArtists(db, USER, "ma", 30))).toEqual(["Mamamoo", "Marina", "Bruno Mars", "The Mars Volta"]);
    });

    it("matches ASCII case-insensitively and trims the query", async () => {
        artist("a1", "YOASOBI");
        expect(names(await searchArtists(db, USER, "  yoa ", 30))).toEqual(["YOASOBI"]);
    });

    it("finds a CJK name from one character", async () => {
        artist("a1", "泰葉");
        artist("a2", "楽音");
        expect(names(await searchArtists(db, USER, "葉", 30))).toEqual(["泰葉"]);
    });

    it("stops at the limit, keeping the best-ranked rows", async () => {
        for (let i = 0; i < 40; i++) {
            artist(`x${i}`, `Band ${String(i).padStart(2, "0")}`);
        }
        artist("a1", "A Band Apart");
        const rows = await searchArtists(db, USER, "band", 31);
        expect(rows).toHaveLength(31);
        expect(rows[0].name).toBe("Band 00");
        expect(names(rows)).not.toContain("A Band Apart");
    });

    it("treats % and _ in the query as literal characters", async () => {
        artist("a1", "100% Pure");
        artist("a2", "1000 Homo DJs");
        artist("a3", "snake_case");
        artist("a4", "snakeXcase");
        expect(names(await searchArtists(db, USER, "100%", 30))).toEqual(["100% Pure"]);
        expect(names(await searchArtists(db, USER, "e_c", 30))).toEqual(["snake_case"]);
        expect(escapeLike("a\\b%c_d")).toBe("a\\\\b\\%c\\_d");
    });

    it("leaves out artists with no songs, or whose only songs this user hid as duplicates", async () => {
        artist("a1", "Songless", 0);
        artist("a2", "Hidden Only");
        hide("s-a2");
        artist("a3", "Hidden For Someone Else");
        hide("s-a3", "u2");
        artist("a4", "Hidden Then Withdrawn");
        hide("s-a4", USER, "withdrawn");
        artist("a5", "Half Hidden", 2);
        hide("s-a5");
        expect(names(await searchArtists(db, USER, "h", 30)).sort()).toEqual(["Half Hidden", "Hidden For Someone Else", "Hidden Then Withdrawn"]);
    });
});

describe("getArtistsByIds", () => {
    it("loads the picked artists, skipping ids with no local row and repeats", async () => {
        artist("a1", "Abba");
        artist("a2", "Blur", 0);
        const rows = await getArtistsByIds(db, ["a2", "a1", "missing", "a1"]);
        expect(names(rows).sort()).toEqual(["Abba", "Blur"]);
        expect(await getArtistsByIds(db, [])).toEqual([]);
    });
});

describe("Jam Builder chips", () => {
    const item = (id: string, status: FilterItem["status"] = "none"): FilterItem => ({ id, name: id, status });

    it("filterByName matches a substring, ignoring case; an empty query keeps everything", () => {
        const all = [item("Rock"), item("Pop Rock"), item("Jazz")];
        expect(filterByName(all, " ROCK").map((i) => i.id)).toEqual(["Rock", "Pop Rock"]);
        expect(filterByName(all, "")).toBe(all);
    });

    it("keeps picks the search misses at the front, and shows matches in place with their status", () => {
        const items = [item("Rock", "include"), item("Jazz", "exclude"), item("Pop"), item("Punk", "include")];
        const chips = visibleChips(items, [{ id: "Pop", name: "Pop" }, { id: "Punk", name: "Punk" }]);
        expect(chips).toEqual([item("Rock", "include"), item("Jazz", "exclude"), item("Pop"), item("Punk", "include")]);
    });

    it("shows only the picks when nothing matches", () => {
        expect(visibleChips([item("Rock", "include"), item("Pop")], [])).toEqual([item("Rock", "include")]);
    });

    it("a tapped search result joins the picks as included; cycling it back to none drops it when asked", () => {
        let picks: FilterItem[] = [];
        picks = cycleChip(picks, { id: "a1", name: "Abba" }, true);
        expect(picks).toEqual([{ id: "a1", name: "Abba", status: "include" }]);
        picks = cycleChip(picks, { id: "a1", name: "Abba" }, true);
        expect(picks).toEqual([{ id: "a1", name: "Abba", status: "exclude" }]);
        expect(cycleChip(picks, { id: "a1", name: "Abba" }, true)).toEqual([]);
    });

    it("a full catalog keeps a chip cycled back to none", () => {
        expect(cycleChip([item("Rock", "exclude")], { id: "Rock", name: "Rock" }, false)).toEqual([item("Rock")]);
    });
});

describe("sectionNote", () => {
    const base: SectionNoteInput = {
        lookup: true, noun: "artists", query: "", picks: 0, matches: 0,
        searching: false, more: false, failed: false, limit: 30,
    };

    it("asks for a name in an empty lookup with nothing picked", () => {
        expect(sectionNote(base)).toBe("Type a name to find artists.");
        expect(sectionNote({ ...base, picks: 2 })).toBeNull();
        expect(sectionNote({ ...base, lookup: false, noun: "genres" })).toBeNull();
    });

    it("says nothing while the newest text is still searching", () => {
        expect(sectionNote({ ...base, query: "ma", searching: true, matches: 0 })).toBeNull();
    });

    it("reports a failed search instead of an empty result", () => {
        expect(sectionNote({ ...base, query: "ma", failed: true })).toBe("Search failed. Try again.");
    });

    it("names the query when nothing matches", () => {
        expect(sectionNote({ ...base, lookup: false, noun: "genres", query: " jazz " })).toBe("No genres match “jazz”.");
    });

    it("says when the limit cut the list short", () => {
        expect(sectionNote({ ...base, query: "a", matches: 30, more: true })).toBe("Showing the first 30. Type more to narrow it down.");
        expect(sectionNote({ ...base, query: "a", matches: 12 })).toBeNull();
    });
});
