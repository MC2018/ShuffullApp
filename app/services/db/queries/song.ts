import { SongFilters } from "@/app/types/SongFilters";
import { GenericDb } from "../GenericDb";
import { Song, UpdateSongMetadataPayload } from "../models";
import { artistTable, downloadedSongTable, downloadQueueTable, listenStatTable, playlistSongTable, recentlyPlayedSongTable, songArtistTable, songTable, songTagTable, tagTable, TagType, userSongTable } from "../schema";
import { and, eq, inArray, sql, asc, or, count, SQL } from "drizzle-orm";
import { SongDetails } from "../types";
// Import the dependency-free helper directly (not via @/app/tools, which re-exports React-Native-bound utils)
// so this query module stays importable from the Vitest (node) test harness.
import { deterministicId } from "@/app/tools/pure";
import { chunkIds, chunkRows } from "./_chunk";
import { namedRows } from "./_rawRow";
import { log } from "@/app/tools/log";
import { LibrarySong, playedAt } from "@/app/tools/libraryView";
import { LikeStatus } from "@/app/enums/LikeStatus";
import { notHiddenAsDuplicate } from "./duplicateReport";

type FilteredSongs = {
    songId: string,
    lastPlayed?: number,
};

/**
 * FROM and WHERE for every song these filters let the shuffle play (`s` is the song, `us` the user's row for it).
 * Shared by the pool and the count, so the number a jam shows can't drift from what it plays.
 *
 * Note on the interpolations below: a placeholder in a drizzle `sql` template BINDS A PARAMETER — it does not
 * splice SQL text. Every condition here therefore interpolates NUMBERS and compares them (`0 = 1` / `1 = 1`),
 * never a SQL fragment. localOnly used to interpolate the literal string "EXISTS (SELECT ...)", which arrived
 * as a bound text value; SQLite coerces that to 0 in a boolean context, so the whole WHERE went false and the
 * filter silently matched NOTHING. Nothing errored — the pool was just empty, and playback stopped.
 */
function fromFilteredSongs(userId: string, songFilters: SongFilters): SQL {
    const whitelistArtists = JSON.stringify(songFilters.whitelists.artistIds);
    const whitelistPlaylists = JSON.stringify(songFilters.whitelists.playlistIds);
    const whitelistGenres = JSON.stringify(songFilters.whitelists.genreIds);
    const whitelistLanguages = JSON.stringify(songFilters.whitelists.languageIds);
    const whitelistTimePeriods = JSON.stringify(songFilters.whitelists.timePeriodIds);
    const blacklistArtists = JSON.stringify(songFilters.blacklists.artistIds);
    const blacklistPlaylists = JSON.stringify(songFilters.blacklists.playlistIds);
    const blacklistGenres = JSON.stringify(songFilters.blacklists.genreIds);
    const blacklistLanguages = JSON.stringify(songFilters.blacklists.languageIds);
    const blacklistTimePeriods = JSON.stringify(songFilters.blacklists.timePeriodIds);
    const whitelistMoods = JSON.stringify(songFilters.whitelists.moodIds ?? []);
    const blacklistMoods = JSON.stringify(songFilters.blacklists.moodIds ?? []);
    const whitelistThemes = JSON.stringify(songFilters.whitelists.themeIds ?? []);
    const blacklistThemes = JSON.stringify(songFilters.blacklists.themeIds ?? []);
    const languagesOnly = songFilters.languagesOnly ?? false;
    const whitelistsEmpty = !songFilters.hasAnyWhitelistFilter();
    const blacklistsEmpty = !songFilters.hasAnyBlacklistFilter();

    return sql`
        FROM songs s
        LEFT JOIN user_songs us ON s.song_id = us.song_id
        WHERE
            -- Dislike = never play again: exclude disliked songs from shuffle (explicit play still allowed).
            (us.like_status IS NULL OR us.like_status <> 3)
        -- A song the user hid as a duplicate or an unwanted version (ShuffullApp#219). Not a Dislike, and never one.
        AND ${notHiddenAsDuplicate(userId, sql.raw("s.song_id"))}
        AND (
            -- Audition cohorts play only what has never been played. "Never" is last_played <= 0, NOT
            -- NULL: the server seeds every UserSong with DateTime.MinValue, so a missing row is rare and
            -- the epoch is what actually separates never-played from played (same rule as hasBeenPlayed).
            ${songFilters.unheardOnly ? 0 : 1} = 1
            OR us.last_played IS NULL
            OR us.last_played <= 0
        )
        AND (
            -- localOnly: see the note above this function.
            ${songFilters.localOnly ? 0 : 1} = 1
            OR EXISTS (SELECT 1 FROM downloaded_songs ds WHERE ds.song_id = s.song_id)
        )
        AND (
            ${whitelistsEmpty ? 1 : 0} = 1 OR
            (
                (
                    -- Group for artist/playlist: if both are empty, pass; otherwise require a match on at least one.
                    (${whitelistArtists} = '[]' AND ${whitelistPlaylists} = '[]')
                    OR EXISTS (
                        SELECT 1
                        FROM song_artists sa
                        WHERE sa.song_id = s.song_id
                        AND sa.artist_id IN (
                            SELECT value FROM json_each(${whitelistArtists})
                        )
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM playlist_songs ps
                        WHERE ps.song_id = s.song_id
                        AND ps.playlist_id IN (
                            SELECT value FROM json_each(${whitelistPlaylists})
                        )
                    )
                )
                AND 
                -- For each tag filter, if non-empty, require at least one match.
                (${whitelistGenres} = '[]' OR EXISTS (
                    SELECT 1
                    FROM song_tags st
                    WHERE st.song_id = s.song_id
                    AND st.tag_id IN (
                        SELECT value FROM json_each(${whitelistGenres})
                    )
                ))
                AND (${whitelistTimePeriods} = '[]' OR EXISTS (
                    SELECT 1
                    FROM song_tags st
                    WHERE st.song_id = s.song_id
                    AND st.tag_id IN (
                        SELECT value FROM json_each(${whitelistTimePeriods})
                    )
                ))
                AND (${whitelistLanguages} = '[]' OR EXISTS (
                    SELECT 1
                    FROM song_tags st
                    WHERE st.song_id = s.song_id
                    AND st.tag_id IN (
                        SELECT value FROM json_each(${whitelistLanguages})
                    )
                ))
                -- "Only these languages": on top of having one of them, the song carries no OTHER language tag.
                -- Checked against every language tag rather than a list of excluded ones, so a language that first
                -- appears after the jam was saved stays out too.
                AND (${languagesOnly ? 1 : 0} = 0 OR ${whitelistLanguages} = '[]' OR NOT EXISTS (
                    SELECT 1
                    FROM song_tags st
                    JOIN tags t ON t.tag_id = st.tag_id
                    WHERE st.song_id = s.song_id
                    AND t.type = ${TagType.Language}
                    AND st.tag_id NOT IN (
                        SELECT value FROM json_each(${whitelistLanguages})
                    )
                ))
                AND (${whitelistMoods} = '[]' OR EXISTS (
                    SELECT 1
                    FROM song_tags st
                    WHERE st.song_id = s.song_id
                    AND st.tag_id IN (
                        SELECT value FROM json_each(${whitelistMoods})
                    )
                ))
                AND (${whitelistThemes} = '[]' OR EXISTS (
                    SELECT 1
                    FROM song_tags st
                    WHERE st.song_id = s.song_id
                    AND st.tag_id IN (
                        SELECT value FROM json_each(${whitelistThemes})
                    )
                ))
            )
        )
        AND (
            ${blacklistsEmpty ? 1 : 0} = 1 OR NOT (
                EXISTS (
                    SELECT 1
                    FROM song_artists sa
                    WHERE sa.song_id = s.song_id
                    AND sa.artist_id IN (
                        SELECT value FROM json_each(${blacklistArtists})
                    )
                )
                OR EXISTS (
                    SELECT 1
                    FROM playlist_songs ps
                    WHERE ps.song_id = s.song_id
                    AND ps.playlist_id IN (
                        SELECT value FROM json_each(${blacklistPlaylists})
                    )
                )
                OR EXISTS (
                    SELECT 1
                    FROM song_tags st
                    WHERE st.song_id = s.song_id
                    AND st.tag_id IN (
                        SELECT value FROM json_each(${blacklistGenres})
                    )
                )
                OR EXISTS (
                    SELECT 1
                    FROM song_tags st
                    WHERE st.song_id = s.song_id
                    AND st.tag_id IN (
                        SELECT value FROM json_each(${blacklistLanguages})
                    )
                )
                OR EXISTS (
                    SELECT 1
                    FROM song_tags st
                    WHERE st.song_id = s.song_id
                    AND st.tag_id IN (
                        SELECT value FROM json_each(${blacklistTimePeriods})
                    )
                )
                OR EXISTS (
                    SELECT 1
                    FROM song_tags st
                    WHERE st.song_id = s.song_id
                    AND st.tag_id IN (
                        SELECT value FROM json_each(${blacklistMoods})
                    )
                )
                OR EXISTS (
                    SELECT 1
                    FROM song_tags st
                    WHERE st.song_id = s.song_id
                    AND st.tag_id IN (
                        SELECT value FROM json_each(${blacklistThemes})
                    )
                )
            )
        )
        AND (
            -- With no band set, heaviness is not a filter and unknown-heaviness songs stay eligible. Once a bound
            -- IS set, unknown heaviness is a NON-match rather than a free pass. The old form led with
            -- a bare "s.heaviness IS NULL OR ...", which short-circuited the whole condition, so a heaviness jam matched
            -- every untagged song in the library; combined with ORDER BY last_played ASC + LIMIT 500 the
            -- pool then contained NOTHING BUT unknown-heaviness songs -- the exact opposite of the filter.
            (${songFilters.heavinessMin == null ? 1 : 0} = 1 OR (s.heaviness IS NOT NULL AND s.heaviness >= ${songFilters.heavinessMin ?? 0}))
            AND (${songFilters.heavinessMax == null ? 1 : 0} = 1 OR (s.heaviness IS NOT NULL AND s.heaviness <= ${songFilters.heavinessMax ?? 10}))
        )
        AND (
            -- Audition songs are unvetted imports that belong to their own cohort playlist, and carry no
            -- tags at all -- so in general shuffle they match every tag-less filter and crowd out the real
            -- library. Every audition play path scopes by playlist (setSoleFilter(Playlist, ...)), so a
            -- playlist whitelist is precisely where they must stay eligible, and nowhere else.
            s.exploratory = 0
            OR ${(songFilters.whitelists.playlistIds?.length ?? 0) > 0 ? 1 : 0} = 1
        )
    `;
}

/** The candidate pool the player draws the next song from: the 500 matching songs played longest ago. */
export async function getFilteredSong(db: GenericDb, userId: string, songFilters: SongFilters) {
    const rawFilteredSongs = await db.all<FilteredSongs>(sql`
        SELECT s.song_id AS songId, us.last_played AS lastPlayed
        ${fromFilteredSongs(userId, songFilters)}
        ORDER BY us.last_played ASC
        LIMIT 500
    `);

    // Raw sql => no field mapping, so the row shape is driver-dependent. Column order must match the SELECT
    // above. See _rawRow.ts.
    const filteredSongs = namedRows<FilteredSongs>(rawFilteredSongs, ["songId", "lastPlayed"]);

    // A finished cohort has no never-played songs left, and handing back an empty pool would stall playback
    // instead of ending the audition gracefully. Retry once without the narrowing so the playlist still plays.
    if (filteredSongs.length === 0 && songFilters.unheardOnly) {
        return await getFilteredSong(db, userId, songFilters.withoutUnheardOnly());
    }

    return filteredSongs;
}

/** How many songs these filters let the shuffle play, past the pool's 500-song cap. */
export async function countFilteredSongs(db: GenericDb, userId: string, songFilters: SongFilters): Promise<number> {
    // DISTINCT: user_songs is joined by song alone, so a second account's row would count the song twice.
    const rows = await db.all<{ songCount: number }>(sql`
        SELECT COUNT(DISTINCT s.song_id) AS songCount
        ${fromFilteredSongs(userId, songFilters)}
    `);
    return namedRows<{ songCount: number }>(rows, ["songCount"])[0]?.songCount ?? 0;
}

export async function getAllSongDetails(db: GenericDb, userId: string): Promise<SongDetails[]> {
    const result: SongDetails[] = [];
    const rawData = await db
        .select({
            song: songTable,
            artist: artistTable
        })
        .from(songTable)
        .leftJoin(songArtistTable, eq(songTable.songId, songArtistTable.songId))
        .leftJoin(artistTable, eq(songArtistTable.artistId, artistTable.artistId))
        .where(notHiddenAsDuplicate(userId, songTable.songId))
        .orderBy(asc(songTable.songId));
    
    let nextSongDetails: SongDetails | undefined = undefined;

    for (let i = 0; i < rawData.length; i++) {
        if (nextSongDetails == undefined || rawData[i].song.songId != nextSongDetails.song.songId) {
            nextSongDetails = {
                song: rawData[i].song,
                artists: []
            };
        }
        
        const artist = rawData[i].artist;

        if (artist != null) {
            nextSongDetails.artists.push(artist);
        }

        if (i + 1 >= rawData.length || rawData[i + 1].song.songId != nextSongDetails.song.songId) {
            result.push(nextSongDetails);
        }
    }

    return result;
}

// Every song for the Songs tab (ShuffullApp#251), with this user's like status, last play, play count and whether it is
// downloaded, so the tab can sort and filter without another query. Same songs as getAllSongDetails.
export async function getLibrarySongs(db: GenericDb, userId: string): Promise<LibrarySong[]> {
    const details = await getAllSongDetails(db, userId);
    const userSongs = await db
        .select({ songId: userSongTable.songId, likeStatus: userSongTable.likeStatus, lastPlayed: userSongTable.lastPlayed })
        .from(userSongTable)
        .where(eq(userSongTable.userId, userId));
    const stats = await db
        .select({ songId: listenStatTable.songId, plays: listenStatTable.plays })
        .from(listenStatTable)
        .where(eq(listenStatTable.userId, userId));
    const downloaded = await db.selectDistinct({ songId: downloadedSongTable.songId }).from(downloadedSongTable);

    const userSongById = new Map(userSongs.map((u) => [u.songId, u]));
    const playsById = new Map(stats.map((s) => [s.songId, s.plays]));
    const downloadedIds = new Set(downloaded.map((d) => d.songId));
    return details.map((d) => {
        const us = userSongById.get(d.song.songId);
        return {
            ...d,
            // The column is a plain integer holding a LikeStatus (the server's enum values).
            likeStatus: (us?.likeStatus ?? LikeStatus.Neutral) as LikeStatus,
            lastPlayed: playedAt(us?.lastPlayed),
            plays: playsById.get(d.song.songId) ?? 0,
            downloaded: downloadedIds.has(d.song.songId),
        };
    });
}

// TODO: this is duplicated code from above, try to remove in the future
export async function getSongDetailsByPlaylist(db: GenericDb, userId: string, playlistId: string): Promise<SongDetails[]> {
    const result: SongDetails[] = [];
    const rawData = await db
        .selectDistinct({
            song: songTable,
            artist: artistTable
        })
        .from(playlistSongTable)
        .where(and(eq(playlistSongTable.playlistId, playlistId), notHiddenAsDuplicate(userId, songTable.songId)))
        .innerJoin(songTable, eq(songTable.songId, playlistSongTable.songId))
        .leftJoin(songArtistTable, eq(songTable.songId, songArtistTable.songId))
        .leftJoin(artistTable, eq(songArtistTable.artistId, artistTable.artistId))
        .orderBy(asc(songTable.songId));

    let nextSongDetails: SongDetails | undefined = undefined;

    for (let i = 0; i < rawData.length; i++) {
        if (nextSongDetails == undefined || rawData[i].song.songId != nextSongDetails.song.songId) {
            nextSongDetails = {
                song: rawData[i].song,
                artists: []
            };
        }
        
        const artist = rawData[i].artist;

        if (artist != null) {
            nextSongDetails.artists.push(artist);
        }

        if (i + 1 >= rawData.length || rawData[i + 1].song.songId != nextSongDetails.song.songId) {
            result.push(nextSongDetails);
        }
    }

    return result;
}

export async function getSongDetailsByArtist(db: GenericDb, userId: string, artistId: string): Promise<SongDetails[]> {
    // The songs credited to this artist...
    const songIdRows = await db
        .selectDistinct({ songId: songArtistTable.songId })
        .from(songArtistTable)
        .where(eq(songArtistTable.artistId, artistId));
    const songIds = songIdRows.map((r) => r.songId);

    if (songIds.length === 0) {
        return [];
    }

    // ...re-joined to ALL their artists, so each SongDetails carries its full credit (a song can have several).
    const rawData = await db
        .selectDistinct({
            song: songTable,
            artist: artistTable
        })
        .from(songTable)
        .where(and(inArray(songTable.songId, songIds), notHiddenAsDuplicate(userId, songTable.songId)))
        .leftJoin(songArtistTable, eq(songTable.songId, songArtistTable.songId))
        .leftJoin(artistTable, eq(songArtistTable.artistId, artistTable.artistId))
        .orderBy(asc(songTable.songId));

    const result: SongDetails[] = [];
    let nextSongDetails: SongDetails | undefined = undefined;

    for (let i = 0; i < rawData.length; i++) {
        if (nextSongDetails == undefined || rawData[i].song.songId != nextSongDetails.song.songId) {
            nextSongDetails = {
                song: rawData[i].song,
                artists: []
            };
        }

        const artist = rawData[i].artist;

        if (artist != null) {
            nextSongDetails.artists.push(artist);
        }

        if (i + 1 >= rawData.length || rawData[i + 1].song.songId != nextSongDetails.song.songId) {
            result.push(nextSongDetails);
        }
    }

    // Assembly needs songId ordering; present alphabetically.
    result.sort((a, b) => a.song.name.localeCompare(b.song.name));
    return result;
}

// TODO: this is duplicated code from above, try to remove in the future
export async function getDownloadedSongDetails(db: GenericDb, userId: string): Promise<SongDetails[]> {
    const result: SongDetails[] = [];
    const rawData = await db
        .selectDistinct({
            song: songTable,
            artist: artistTable
        })
        .from(downloadedSongTable)
        .innerJoin(songTable, eq(songTable.songId, downloadedSongTable.songId))
        .leftJoin(songArtistTable, eq(songTable.songId, songArtistTable.songId))
        .leftJoin(artistTable, eq(songArtistTable.artistId, artistTable.artistId))
        .where(notHiddenAsDuplicate(userId, songTable.songId))
        .orderBy(asc(songTable.songId));
    
    let nextSongDetails: SongDetails | undefined = undefined;

    for (let i = 0; i < rawData.length; i++) {
        if (nextSongDetails == undefined || rawData[i].song.songId != nextSongDetails.song.songId) {
            nextSongDetails = {
                song: rawData[i].song,
                artists: []
            };
        }
        
        const artist = rawData[i].artist;

        if (artist != null) {
            nextSongDetails.artists.push(artist);
        }

        if (i + 1 >= rawData.length || rawData[i + 1].song.songId != nextSongDetails.song.songId) {
            result.push(nextSongDetails);
        }
    }

    return result;
}

// The songs of ONE playlist, one row each. Until 2026-09-17 this had no WHERE and a per-artist join, so
// "Download playlist" quietly enqueued the whole library (thousands of rows) - and with the queue invisible
// nobody could tell. Its only caller is the Downloader, which needs Song rows, not artists.
export async function getSongsByPlaylist(db: GenericDb, playlistId: string): Promise<Song[]> {
    return await db
        .select({ song: songTable })
        .from(playlistSongTable)
        .innerJoin(songTable, eq(songTable.songId, playlistSongTable.songId))
        .where(eq(playlistSongTable.playlistId, playlistId))
        .then(rows => rows.map(r => r.song));
}


export async function updateSongs(db: GenericDb, songs: Song[]): Promise<void> {
    if (!songs.length) {
        return;
    }

    for (const idChunk of chunkIds(songs.map(x => x.songId))) {
        await db.delete(songTable).where(inArray(songTable.songId, idChunk));
    }

    for (const rowChunk of chunkRows(songs)) {
        await db.insert(songTable).values(rowChunk);
    }
}

/**
 * Brings held songs' hookStartPercent in line with the server's rows, writing that column alone: a held song can carry
 * local state the server hasn't confirmed yet, such as a Keep still in the outbox, which a whole-row rewrite would
 * undo. Only songs whose value differs are written, so a daily check normally writes nothing. An API from before
 * Shuffull#79 parses as null, so it clears the values until a check against a newer one puts them back.
 */
export async function backfillSongFields(db: GenericDb, songs: { songId: string; hookStartPercent: number | null }[]): Promise<void> {
    const local = new Map<string, number | null>();
    for (const idChunk of chunkIds(songs.map(x => x.songId))) {
        const rows = await db.select({ songId: songTable.songId, hookStartPercent: songTable.hookStartPercent })
            .from(songTable)
            .where(inArray(songTable.songId, idChunk));
        for (const row of rows) {
            local.set(row.songId, row.hookStartPercent);
        }
    }
    for (const song of songs) {
        if (local.has(song.songId) && local.get(song.songId) !== song.hookStartPercent) {
            await db.update(songTable).set({ hookStartPercent: song.hookStartPercent }).where(eq(songTable.songId, song.songId));
        }
    }
}

// A random song of the whole library, for the shuffle with no scope set. Never one the user hid as a duplicate.
export async function getRandomSongId(db: GenericDb, userId: string): Promise<string | undefined> {
    const visible = notHiddenAsDuplicate(userId, songTable.songId);
    const songCount = (await db.select({
        count: sql<number>`COUNT(*)`.as("count"),
    }).from(songTable).where(visible))[0].count;
    const randomSongIndex = Math.floor(songCount * Math.random());
    
    const song = await db
        .select({
            songId: songTable.songId
        })
        .from(songTable)
        .where(visible)
        .offset(randomSongIndex)
        .limit(1);

    if (!song.length) {
        return undefined;
    }

    return song[0].songId;
}

export async function getRandomSongIdByPlaylist(db: GenericDb, playlistId: string): Promise<string | undefined> {
    // TODO: figure out if there's simpler way to do this in the following query
    const songCount = (await db.select({
        count: sql<number>`COUNT(*)`.as("count"),
    }).from(songTable)
        .innerJoin(playlistSongTable, eq(songTable.songId, playlistSongTable.songId))
        .where(eq(playlistSongTable.playlistId, playlistId)))[0].count;
    const randomSongIndex = Math.floor(songCount * Math.random() * 0.3);
    
    const song = await db
        .select({
            songId: songTable.songId
        })
        .from(songTable)
        .innerJoin(playlistSongTable, eq(songTable.songId, playlistSongTable.songId))
        .leftJoin(userSongTable, eq(songTable.songId, userSongTable.songId))
        .where(eq(playlistSongTable.playlistId, playlistId))
        .orderBy(asc(userSongTable.lastPlayed), sql`RANDOM()`) // Random is for when lastPlayed is the same
        .offset(randomSongIndex)
        .limit(1);

    if (song.length == 0) {
        return undefined;
    }

    return song[0].songId;
}

export async function getRandomDownloadedSongId(db: GenericDb): Promise<string | undefined> {
    // TODO: figure out if there's simpler way to do this in the following query
    const songCount = (await db.select({
        count: sql<number>`COUNT(*)`.as("count"),
    }).from(songTable)
        .innerJoin(downloadedSongTable, eq(songTable.songId, downloadedSongTable.songId))
    )[0].count;
    const randomSongIndex = Math.floor(songCount * Math.random() * 0.3);
    
    const song = await db
        .select({
            songId: songTable.songId
        })
        .from(songTable)
        .innerJoin(downloadedSongTable, eq(songTable.songId, downloadedSongTable.songId))
        .leftJoin(userSongTable, eq(songTable.songId, userSongTable.songId))
        .orderBy(asc(userSongTable.lastPlayed), sql`RANDOM()`) // Random is for when lastPlayed is the same
        .offset(randomSongIndex)
        .limit(1);

    if (song.length == 0) {
        return undefined;
    }

    return song[0].songId;
}

// TODO: add more than just artists to this
// TODO: this doesn't work if there are multiple artists
export async function fetchSongDetails(db: GenericDb, songId: string): Promise<SongDetails> {
    const song = await db
        .select({
            songId: songTable.songId,
            name: songTable.name,
            fileHash: songTable.fileHash,
            fileExtension: songTable.fileExtension,
            syncedLyrics: songTable.syncedLyrics,
            plainLyrics: songTable.plainLyrics,
            lyricsInstrumental: songTable.lyricsInstrumental,
            lyricsSource: songTable.lyricsSource,
            bpm: songTable.bpm,
            heaviness: songTable.heaviness,
            exploratory: songTable.exploratory,
            tagsStale: songTable.tagsStale,
            hookStartPercent: songTable.hookStartPercent,
            artist: {
                artistId: artistTable.artistId,
                name: artistTable.name
            }
        })
        .from(songTable)
        .where(eq(songTable.songId, songId))
        .leftJoin(songArtistTable, eq(songTable.songId, songArtistTable.songId))
        .leftJoin(artistTable, eq(songArtistTable.artistId, artistTable.artistId));

    if (!song.length) {
        const errMsg = `Song ${songId} cannot be found in getSongDetails.`;
        log.warn("db", errMsg);
        throw Error(errMsg);
    }

    const result: SongDetails = {
        song: song[0],
        artists: []
    };

    if (song[0].artist != null) {
        result.artists.push(song[0].artist);
    }

    for (let i = 1; i < song.length; i++) {
        const artist = song[i].artist;

        if (artist != null) {
            result.artists.push(artist);
        }
    }

    return result;
}

export async function getSong(db: GenericDb, songId: string): Promise<Song | undefined> {
    const song = await db.select().from(songTable).where(eq(songTable.songId, songId));

    if (!song.length) {
        return undefined;
    }

    return song[0];
}

export async function getAllSongIds(db: GenericDb): Promise<string[]> {
    return (await db.select({ songId: songTable.songId }).from(songTable)).map(x => x.songId);
}

// Deletes songs and every local row that references them: joins, sentiment, play history, download state and the
// download queue. Returns the deleted Song rows so the caller can remove their media files. Leaves the outbox alone:
// a queued request for a gone song still goes to the server, which answers for it.
export async function purgeSongs(db: GenericDb, songIds: string[]): Promise<Song[]> {
    const purged: Song[] = [];
    for (const idChunk of chunkIds(songIds)) {
        purged.push(...await db.select().from(songTable).where(inArray(songTable.songId, idChunk)));
        await db.delete(songArtistTable).where(inArray(songArtistTable.songId, idChunk));
        await db.delete(songTagTable).where(inArray(songTagTable.songId, idChunk));
        await db.delete(userSongTable).where(inArray(userSongTable.songId, idChunk));
        await db.delete(playlistSongTable).where(inArray(playlistSongTable.songId, idChunk));
        await db.delete(downloadedSongTable).where(inArray(downloadedSongTable.songId, idChunk));
        await db.delete(downloadQueueTable).where(inArray(downloadQueueTable.songId, idChunk));
        await db.delete(recentlyPlayedSongTable).where(inArray(recentlyPlayedSongTable.songId, idChunk));
        await db.delete(songTable).where(inArray(songTable.songId, idChunk));
    }
    return purged;
}

// Empties the song cache every account on this device shares: the songs, their artists and tags, what is downloaded or
// queued for download, and play history. None of these tables has a user column, so after another account logs in
// they would hold the last account's library (ShuffullApp#193). Leaves the media files: read the songs and delete
// their files before calling this, while the rows still say which files they are.
//
// Per-user rows stay: playlists, user songs, the outbox, dead letters, open listens, listen stats and play-next
// intents are all keyed by user, and the outbox and listens hold decisions not yet on the server. Genre jams and
// duplicate reports stay too: they are keyed by user as well (ShuffullApp#214, #219).
// Returns how many songs it removed.
export async function clearSongCache(db: GenericDb): Promise<number> {
    const songs = (await db.select({ n: count() }).from(songTable))[0]?.n ?? 0;
    await db.delete(downloadQueueTable);
    await db.delete(downloadedSongTable);
    await db.delete(recentlyPlayedSongTable);
    await db.delete(songTagTable);
    await db.delete(songArtistTable);
    await db.delete(tagTable);
    await db.delete(artistTable);
    await db.delete(songTable);
    return songs;
}

// The songs that may have media on disk: the downloaded ones, and the queued ones, whose album art a failed attempt
// can have stored before the audio. Only the downloader stores files, so a song that was only streamed has none.
export async function getSongsWithLocalFiles(db: GenericDb): Promise<Song[]> {
    return await db.select().from(songTable).where(or(
        inArray(songTable.songId, db.select({ songId: downloadedSongTable.songId }).from(downloadedSongTable)),
        inArray(songTable.songId, db.select({ songId: downloadQueueTable.songId }).from(downloadQueueTable)),
    ));
}

// Which of these file hashes a local song still uses. Media is stored by hash, so a purged song's file may belong
// to another song too (the same audio re-imported under a new id).
export async function fileHashesInUse(db: GenericDb, fileHashes: string[]): Promise<Set<string>> {
    const inUse = new Set<string>();
    for (const hashChunk of chunkIds(fileHashes)) {
        const rows = await db.select({ fileHash: songTable.fileHash }).from(songTable).where(inArray(songTable.fileHash, hashChunk));
        rows.forEach(x => inUse.add(x.fileHash));
    }
    return inUse;
}

// Optimistic local promote: clear the audition + stale-tags flags right away so the song drops out of the
// audition view and can't re-promote while the queued re-tag reaches the server (the next sync re-pulls the
// enriched song either way).
export async function markSongPromoted(db: GenericDb, songId: string): Promise<void> {
    await db.update(songTable).set({ exploratory: false, tagsStale: false }).where(eq(songTable.songId, songId));
}

// Optimistic local mark for a KEEP (weak-model re-tag queued): the song leaves the audition state now, but
// its tags will be WEAK — tagsStale is set so a later like still promotes it to strong (the outbox's
// stronger-wins rule upgrades the pending row if the like lands before the sync flushes).
export async function markSongKept(db: GenericDb, songId: string): Promise<void> {
    await db.update(songTable).set({ exploratory: false, tagsStale: true }).where(eq(songTable.songId, songId));
}

// Optimistic local apply of a curator's metadata edit, so the UI reflects it immediately (the same edit is
// also queued to the server via the outbox; the next sync reconciles from the authoritative record).
// Artist ids are deterministic-by-name (matching the sync), so reusing/creating them here never diverges
// from what the server-driven sync rebuilds. Tags are only re-linked when we already hold a matching
// (name, type) tag locally — a brand-new tag is created server-side and pulled in by the next sync, so we
// avoid fabricating a local id that wouldn't match the server's.
export async function applySongMetadataEdit(db: GenericDb, songId: string, payload: UpdateSongMetadataPayload): Promise<void> {
    await db.update(songTable)
        .set({ name: payload.name, bpm: payload.bpm, heaviness: payload.heaviness })
        .where(eq(songTable.songId, songId));

    await db.delete(songArtistTable).where(eq(songArtistTable.songId, songId));
    const seenArtist = new Set<string>();
    for (const rawName of payload.artists) {
        const name = rawName.trim();
        if (name.length === 0 || seenArtist.has(name)) {
            continue;
        }
        seenArtist.add(name);
        const artistId = deterministicId("artist", name);
        await db.insert(artistTable).values({ artistId, name }).onConflictDoUpdate({
            target: artistTable.artistId,
            set: { name: sql`excluded.name` }
        });
        await db.insert(songArtistTable).values({
            songArtistId: deterministicId("song-artist", songId, artistId),
            songId,
            artistId
        }).onConflictDoNothing();
    }

    await db.delete(songTagTable).where(eq(songTagTable.songId, songId));
    const localTags = await db.select().from(tagTable);
    const seenTag = new Set<string>();
    for (const tag of payload.tags) {
        const name = tag.name.trim();
        const key = `${tag.type}:${name}`;
        if (name.length === 0 || seenTag.has(key)) {
            continue;
        }
        seenTag.add(key);
        const match = localTags.find(localTag => localTag.name === name && localTag.type === tag.type);
        if (match == null) {
            continue;
        }
        await db.insert(songTagTable).values({
            songTagId: deterministicId("song-tag", songId, match.tagId),
            songId,
            tagId: match.tagId
        }).onConflictDoNothing();
    }
}
