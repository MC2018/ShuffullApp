import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import path from "path";
import type { GenericDb } from "@/app/services/db/GenericDb";
import { getLibrarySongs } from "@/app/services/db/queries/song";
import { getLibraryArtists } from "@/app/services/db/queries/artist";
import { replaceListenStats } from "@/app/services/db/queries/listenStats";
import {
    artistTable,
    downloadedSongTable,
    songArtistTable,
    songDuplicateReportTable,
    songTable,
    userSongTable,
    userTable,
} from "@/app/services/db/schema";
import type { Song } from "@/app/services/db/models";
import { LikeStatus } from "@/app/enums";
import {
    DEFAULT_SONGS_VIEW,
    filterLibrarySongs,
    jumpIndex,
    LibraryArtist,
    LibrarySong,
    parseArtistSort,
    parseSongsViewPrefs,
    playedAt,
    sectionOf,
    sectionStarts,
    songSection,
    sortLibraryArtists,
    sortLibrarySongs,
} from "@/app/tools/libraryView";

const USER = "u1";

function song(id: string, name = `Song ${id}`, over: Partial<Song> = {}): Song {
    return {
        songId: id, fileExtension: ".mp3", fileHash: `hash-${id}`, name,
        syncedLyrics: null, plainLyrics: null, lyricsInstrumental: false, lyricsSource: null,
        bpm: null, heaviness: null, exploratory: false, tagsStale: false, hookStartPercent: null, ...over,
    };
}

function row(id: string, name: string, over: Partial<Omit<LibrarySong, "artists">> & { artists?: string[]; exploratory?: boolean } = {}): LibrarySong {
    const { artists = [], exploratory = false, ...rest } = over;
    return {
        song: song(id, name, { exploratory }),
        artists: artists.map((a, i) => ({ artistId: `${id}-a${i}`, name: a })),
        likeStatus: LikeStatus.Neutral,
        lastPlayed: null,
        plays: 0,
        downloaded: false,
        ...rest,
    };
}

const titles = (songs: LibrarySong[]) => songs.map((s) => s.song.name);

describe("sectionOf", () => {
    it("files a name under its first letter, ignoring case, accents and leading punctuation", () => {
        expect(sectionOf("abba")).toBe("A");
        expect(sectionOf("Édith Piaf")).toBe("E");
        expect(sectionOf("\"Weird Al\" Yankovic")).toBe("W");
        expect(sectionOf("...And Justice")).toBe("A");
    });

    it("puts digits, other scripts and empty names under #", () => {
        expect(sectionOf("99 Luftballons")).toBe("#");
        expect(sectionOf("ヨルシカ")).toBe("#");
        expect(sectionOf("")).toBe("#");
        expect(sectionOf("ßeta")).toBe("#");
    });
});

describe("sortLibrarySongs", () => {
    const songs = [
        row("01A", "beta", { artists: ["Zed"], lastPlayed: new Date("2026-12-01"), plays: 3 }),
        row("01C", "Alpha", { artists: ["adele"], plays: 3, lastPlayed: new Date("2026-12-05") }),
        row("01B", "ヨルシカ曲", { plays: 10 }),
        row("01D", "Ålborg", { artists: ["Bjork"] }),
    ];

    it("sorts by title A–Z, accents folded and other scripts last", () => {
        expect(titles(sortLibrarySongs(songs, "title"))).toEqual(["Ålborg", "Alpha", "beta", "ヨルシカ曲"]);
    });

    it("sorts by artist, with songs that have no artist last", () => {
        expect(titles(sortLibrarySongs(songs, "artist"))).toEqual(["Alpha", "Ålborg", "beta", "ヨルシカ曲"]);
    });

    it("sorts by date added, newest id first", () => {
        expect(titles(sortLibrarySongs(songs, "added"))).toEqual(["Ålborg", "Alpha", "ヨルシカ曲", "beta"]);
    });

    it("sorts by last play, never-played last", () => {
        expect(titles(sortLibrarySongs(songs, "played"))).toEqual(["Alpha", "beta", "Ålborg", "ヨルシカ曲"]);
    });

    it("sorts by plays, ties broken by the latest play", () => {
        expect(titles(sortLibrarySongs(songs, "plays"))).toEqual(["ヨルシカ曲", "Alpha", "beta", "Ålborg"]);
    });

    it("doesn't change the input", () => {
        const before = titles(songs);
        sortLibrarySongs(songs, "title");
        expect(titles(songs)).toEqual(before);
    });

    it("gives rows a jump-bar section only for the A–Z sorts", () => {
        expect(songSection(songs[0], "title")).toBe("B");
        expect(songSection(songs[0], "artist")).toBe("Z");
        expect(songSection(songs[2], "artist")).toBe("#");
        expect(songSection(songs[0], "added")).toBeUndefined();
    });
});

describe("filterLibrarySongs", () => {
    const songs = [
        row("1", "Loved", { likeStatus: LikeStatus.Love }),
        row("2", "Liked", { likeStatus: LikeStatus.Like, downloaded: true }),
        row("3", "Disliked", { likeStatus: LikeStatus.Dislike, artists: ["Paramore"] }),
        row("4", "Trial", { exploratory: true }),
    ];

    it("keeps liked and loved songs under Liked", () => {
        expect(titles(filterLibrarySongs(songs, "liked", ""))).toEqual(["Loved", "Liked"]);
    });

    it("filters downloaded songs and auditions", () => {
        expect(titles(filterLibrarySongs(songs, "downloaded", ""))).toEqual(["Liked"]);
        expect(titles(filterLibrarySongs(songs, "auditions", ""))).toEqual(["Trial"]);
    });

    it("searches titles and artists, ignoring case and spaces around the query", () => {
        expect(titles(filterLibrarySongs(songs, "all", "  PARA "))).toEqual(["Disliked"]);
        expect(titles(filterLibrarySongs(songs, "all", "li"))).toEqual(["Liked", "Disliked"]);
        expect(titles(filterLibrarySongs(songs, "liked", "loved"))).toEqual(["Loved"]);
    });
});

describe("sortLibraryArtists", () => {
    const artist = (artistId: string, name: string, songCount: number, plays: number): LibraryArtist =>
        ({ artistId, name, songCount, plays, coverHashes: [] });
    const artists = [artist("1", "Zed", 5, 2), artist("2", "adele", 2, 40), artist("3", "Bjork", 5, 9), artist("4", "2Pac", 1, 0)];
    const names = (list: LibraryArtist[]) => list.map((a) => a.name);

    it("sorts by name, digits last", () => {
        expect(names(sortLibraryArtists(artists, "name"))).toEqual(["adele", "Bjork", "Zed", "2Pac"]);
    });

    it("sorts by song count, ties by plays", () => {
        expect(names(sortLibraryArtists(artists, "songs"))).toEqual(["Bjork", "Zed", "adele", "2Pac"]);
    });

    it("sorts by plays", () => {
        expect(names(sortLibraryArtists(artists, "plays"))).toEqual(["adele", "Bjork", "Zed", "2Pac"]);
    });
});

describe("jump bar", () => {
    const starts = sectionStarts(["B", "B", "D", undefined, "#"]);

    it("records where each section starts", () => {
        expect([...starts]).toEqual([["B", 0], ["D", 2], ["#", 4]]);
    });

    it("lands on the letter, else the next letter with rows, else the last one before it", () => {
        expect(jumpIndex(starts, "D")).toBe(2);
        expect(jumpIndex(starts, "A")).toBe(0);
        expect(jumpIndex(starts, "C")).toBe(2);
        expect(jumpIndex(starts, "Z")).toBe(4);
        expect(jumpIndex(sectionStarts(["A"]), "Q")).toBe(0);
        expect(jumpIndex(new Map(), "A")).toBeUndefined();
        expect(jumpIndex(starts, "?")).toBeUndefined();
    });
});

describe("saved view prefs", () => {
    it("reads saved prefs and falls back field by field", () => {
        expect(parseSongsViewPrefs(JSON.stringify({ sort: "plays", filter: "liked" }))).toEqual({ sort: "plays", filter: "liked" });
        expect(parseSongsViewPrefs(JSON.stringify({ sort: "bogus", filter: "downloaded" }))).toEqual({ sort: "title", filter: "downloaded" });
        expect(parseSongsViewPrefs("not json")).toEqual(DEFAULT_SONGS_VIEW);
        expect(parseSongsViewPrefs("null")).toEqual(DEFAULT_SONGS_VIEW);
        expect(parseSongsViewPrefs(null)).toEqual(DEFAULT_SONGS_VIEW);
    });

    it("reads the artist sort", () => {
        expect(parseArtistSort("plays")).toBe("plays");
        expect(parseArtistSort("x")).toBe("name");
        expect(parseArtistSort(null)).toBe("name");
    });
});

describe("helpers", () => {
    it("treats the server's never-played date as null", () => {
        expect(playedAt(new Date(-62135596800000))).toBeNull();
        expect(playedAt(new Date(0))).toBeNull();
        expect(playedAt(null)).toBeNull();
        expect(playedAt(new Date("2026-01-01"))?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
    });
});

describe("library queries", () => {
    let db: GenericDb;

    beforeEach(async () => {
        const raw = drizzle(new Database(":memory:"));
        migrate(raw, { migrationsFolder: path.resolve(__dirname, "../app/services/db/drizzle") });
        db = raw as unknown as GenericDb;

        await db.insert(userTable).values([USER, "u2"].map((userId) => ({ userId, username: userId, version: new Date() })));
        await db.insert(songTable).values([song("a", "Alpha"), song("b", "Beta"), song("c", "Gamma"), song("h", "Hidden")]);
        await db.insert(artistTable).values([
            { artistId: "x", name: "Xavier" },
            { artistId: "y", name: "Yara" },
            { artistId: "z", name: "Only hidden" },
        ]);
        await db.insert(songArtistTable).values([
            { songArtistId: "sa1", songId: "a", artistId: "x" },
            { songArtistId: "sa2", songId: "b", artistId: "x" },
            { songArtistId: "sa3", songId: "c", artistId: "x" },
            { songArtistId: "sa4", songId: "a", artistId: "y" },
            { songArtistId: "sa5", songId: "h", artistId: "z" },
            { songArtistId: "sa6", songId: "h", artistId: "x" },
        ]);
        await db.insert(userSongTable).values([
            { userId: USER, songId: "a", lastPlayed: new Date("2026-12-10"), version: new Date(), likeStatus: LikeStatus.Love },
            { userId: USER, songId: "b", lastPlayed: new Date(-62135596800000), version: new Date(), likeStatus: LikeStatus.Neutral },
            { userId: "u2", songId: "c", lastPlayed: new Date("2026-12-11"), version: new Date(), likeStatus: LikeStatus.Like },
        ]);
        const stat = (songId: string, plays: number) => ({
            songId, plays, skips: 0, averageSecondsListened: 100, completionPercent: 90,
            lastPlayed: new Date("2026-12-10"), recentQuickSkips: 0, maybeDrop: false,
        });
        await replaceListenStats(db, USER, { maybeDropRule: { skippedUnderSeconds: 30, quickSkips: 3, ofLastPlays: 5 }, songs: [stat("a", 4), stat("c", 7)] }, new Date());
        await replaceListenStats(db, "u2", { maybeDropRule: { skippedUnderSeconds: 30, quickSkips: 3, ofLastPlays: 5 }, songs: [stat("b", 99)] }, new Date());
        await db.insert(downloadedSongTable).values([
            { downloadedSongId: "d1", songId: "b" },
            { downloadedSongId: "d2", songId: "b" },
        ]);
        await db.insert(songDuplicateReportTable).values({
            reportId: "r1", userId: USER, songId: "h", otherSongId: "a", kind: "duplicate", preferredSongId: "a",
            hiddenSongId: "h", status: "pending", note: null, createdAt: new Date(), version: null,
        });
    });

    it("gives each library song this user's like, last play, plays and download state", async () => {
        const songs = await getLibrarySongs(db, USER);
        const byId = new Map(songs.map((s) => [s.song.songId, s]));

        expect([...byId.keys()].sort()).toEqual(["a", "b", "c"]);
        expect(byId.get("a")).toMatchObject({ likeStatus: LikeStatus.Love, plays: 4, downloaded: false });
        expect(byId.get("a")?.lastPlayed?.toISOString()).toBe("2026-12-10T00:00:00.000Z");
        expect(byId.get("a")?.artists.map((x) => x.name).sort()).toEqual(["Xavier", "Yara"]);
        // Never played (DateTime.MinValue), another user's plays don't count, downloaded twice is still one song.
        expect(byId.get("b")).toMatchObject({ likeStatus: LikeStatus.Neutral, lastPlayed: null, plays: 0, downloaded: true });
        // Only another user's user_songs row.
        expect(byId.get("c")).toMatchObject({ likeStatus: LikeStatus.Neutral, lastPlayed: null, plays: 7 });
    });

    it("counts each artist's songs and plays, leaving out songs hidden as duplicates", async () => {
        const artists = await getLibraryArtists(db, USER);
        const byId = new Map(artists.map((a) => [a.artistId, a]));

        expect([...byId.keys()].sort()).toEqual(["x", "y"]);
        expect(byId.get("x")).toMatchObject({ name: "Xavier", songCount: 3, plays: 11 });
        // Most played first, then newest.
        expect(byId.get("x")?.coverHashes).toEqual(["hash-c", "hash-a", "hash-b"]);
        expect(byId.get("y")).toMatchObject({ songCount: 1, plays: 4, coverHashes: ["hash-a"] });
    });

    it("shows each cover once in the mosaic, at most 4", async () => {
        await db.insert(songTable).values([
            // Newest of the unplayed, so it would be the third tile if repeats counted.
            song("z1", "Copy of Gamma", { fileHash: "hash-c" }),
            song("e"),
            song("f"),
            song("g"),
        ]);
        await db.insert(songArtistTable).values(
            ["z1", "e", "f", "g"].map((songId) => ({ songArtistId: `sa-${songId}`, songId, artistId: "x" })),
        );
        const x = (await getLibraryArtists(db, USER, "x"))[0];

        expect(x.songCount).toBe(7);
        expect(x.coverHashes).toEqual(["hash-c", "hash-a", "hash-g", "hash-f"]);
    });

    it("shows the hidden song's artist to a user who didn't hide it", async () => {
        const artists = await getLibraryArtists(db, "u2");
        expect(artists.find((a) => a.artistId === "x")).toMatchObject({ songCount: 4, plays: 99 });
        expect(artists.some((a) => a.artistId === "z")).toBe(true);
    });

    it("loads one artist for the artist page", async () => {
        const artists = await getLibraryArtists(db, USER, "y");
        expect(artists).toEqual([{ artistId: "y", name: "Yara", songCount: 1, plays: 4, coverHashes: ["hash-a"] }]);
    });
});
