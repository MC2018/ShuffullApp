import type { SongDetails } from "@/app/services/db/types";
import { LikeStatus } from "@/app/enums/LikeStatus";

// Sorting, filtering and A–Z sections for the Songs tab and the Artists list (ShuffullApp#251). Pure, so it is tested
// without React Native.

/** A song row on the Songs tab: its details plus this user's facts about it. */
export interface LibrarySong extends SongDetails {
    likeStatus: number;
    /** Null when never played. The server writes DateTime.MinValue for "never", so anything before 2000 counts as null. */
    lastPlayed: Date | null;
    /** From the synced listen stats; 0 when there are none yet. */
    plays: number;
    downloaded: boolean;
}

/** An artist row on the Artists list. */
export interface LibraryArtist {
    artistId: string;
    name: string;
    songCount: number;
    plays: number;
    /** Up to 4 album-art file hashes from the artist's songs, most played first, for the cover mosaic. */
    coverHashes: string[];
}

export type SongSort = "title" | "artist" | "added" | "played" | "plays";
export type SongFilter = "all" | "liked" | "downloaded" | "auditions";
export type ArtistSort = "name" | "songs" | "plays";

export const SONG_SORTS: { value: SongSort; label: string }[] = [
    { value: "title", label: "Title A–Z" },
    { value: "artist", label: "Artist A–Z" },
    { value: "added", label: "Recently added" },
    { value: "played", label: "Recently played" },
    { value: "plays", label: "Most played" },
];

export const SONG_FILTERS: { value: SongFilter; label: string }[] = [
    { value: "all", label: "All" },
    { value: "liked", label: "Liked" },
    { value: "downloaded", label: "Downloaded" },
    { value: "auditions", label: "Auditions" },
];

export const ARTIST_SORTS: { value: ArtistSort; label: string }[] = [
    { value: "name", label: "A–Z" },
    { value: "songs", label: "Most songs" },
    { value: "plays", label: "Most played" },
];

export interface SongsViewPrefs {
    sort: SongSort;
    filter: SongFilter;
}

export const DEFAULT_SONGS_VIEW: SongsViewPrefs = { sort: "title", filter: "all" };
export const DEFAULT_ARTIST_SORT: ArtistSort = "name";

/** Reads saved Songs-tab prefs, falling back field by field on anything missing or unknown. */
export function parseSongsViewPrefs(raw: string | null): SongsViewPrefs {
    let parsed: Partial<Record<keyof SongsViewPrefs, unknown>> = {};
    try {
        parsed = raw ? JSON.parse(raw) ?? {} : {};
    } catch {
        parsed = {};
    }
    const sort = SONG_SORTS.find((s) => s.value === parsed.sort)?.value ?? DEFAULT_SONGS_VIEW.sort;
    const filter = SONG_FILTERS.find((f) => f.value === parsed.filter)?.value ?? DEFAULT_SONGS_VIEW.filter;
    return { sort, filter };
}

export function parseArtistSort(raw: string | null): ArtistSort {
    return ARTIST_SORTS.find((s) => s.value === raw)?.value ?? DEFAULT_ARTIST_SORT;
}

const NEVER_PLAYED_BEFORE = Date.UTC(2000, 0, 1);

/** A user_songs last_played as a real play time, or null for the server's "never" (DateTime.MinValue). */
export function playedAt(lastPlayed: Date | null | undefined): Date | null {
    if (lastPlayed == null) {
        return null;
    }
    const ms = lastPlayed.getTime();
    return Number.isFinite(ms) && ms >= NEVER_PLAYED_BEFORE ? lastPlayed : null;
}

export function artistLine(song: SongDetails): string {
    return song.artists.length > 0 ? song.artists.map((a) => a.name).join(", ") : "";
}

// The letters the jump bar offers, in order. "#" collects digits, other scripts and anything else, and sorts last.
export const SECTION_LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ", "#"] as const;
const OTHER = "#";

/** The jump-bar section a name falls under: its first letter A–Z (accents dropped, leading punctuation skipped), else "#". */
export function sectionOf(text: string): string {
    const first = text
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/^[^\p{L}\p{N}]+/u, "")
        .charAt(0)
        .toUpperCase();
    return first >= "A" && first <= "Z" && first.length === 1 ? first : OTHER;
}

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

/** Orders names the way the jump bar groups them: by section (A–Z, then "#"), then alphabetically within it. */
export function compareNames(a: string, b: string): number {
    const sa = sectionOf(a);
    const sb = sectionOf(b);
    if (sa !== sb) {
        return SECTION_LETTERS.indexOf(sa as never) - SECTION_LETTERS.indexOf(sb as never);
    }
    return collator.compare(a, b);
}

const isLiked = (s: LibrarySong) => s.likeStatus === LikeStatus.Like || s.likeStatus === LikeStatus.Love;

/** Applies the filter chip and the search box (matching the title or any artist, case-insensitive). */
export function filterLibrarySongs(songs: LibrarySong[], filter: SongFilter, query: string): LibrarySong[] {
    const q = query.trim().toLowerCase();
    return songs.filter((s) => {
        if (filter === "liked" && !isLiked(s)) {return false;}
        if (filter === "downloaded" && !s.downloaded) {return false;}
        if (filter === "auditions" && !s.song.exploratory) {return false;}
        if (q === "") {return true;}
        return s.song.name.toLowerCase().includes(q) || s.artists.some((a) => a.name.toLowerCase().includes(q));
    });
}

const byTitle = (a: LibrarySong, b: LibrarySong) => compareNames(a.song.name, b.song.name) || cmpId(a, b);
const cmpId = (a: LibrarySong, b: LibrarySong) => (a.song.songId < b.song.songId ? -1 : a.song.songId > b.song.songId ? 1 : 0);
const time = (d: Date | null) => (d == null ? -Infinity : d.getTime());

/** A sorted copy. Song ids are ULIDs, so id order is the order songs were added. Ties fall back to the title. */
export function sortLibrarySongs(songs: LibrarySong[], sort: SongSort): LibrarySong[] {
    const out = [...songs];
    switch (sort) {
        case "title":
            return out.sort(byTitle);
        case "artist":
            // Songs with no artist go last, in the "#" section.
            return out.sort((a, b) => {
                const an = artistLine(a);
                const bn = artistLine(b);
                if ((an === "") !== (bn === "")) {return an === "" ? 1 : -1;}
                return compareNames(an, bn) || byTitle(a, b);
            });
        case "added":
            return out.sort((a, b) => -cmpId(a, b));
        case "played":
            return out.sort((a, b) => time(b.lastPlayed) - time(a.lastPlayed) || byTitle(a, b));
        case "plays":
            return out.sort((a, b) => b.plays - a.plays || time(b.lastPlayed) - time(a.lastPlayed) || byTitle(a, b));
    }
}

/** The jump-bar section of a song row under this sort, or undefined when the sort has no A–Z sections. */
export function songSection(song: LibrarySong, sort: SongSort): string | undefined {
    if (sort === "title") {return sectionOf(song.song.name);}
    if (sort === "artist") {
        const line = artistLine(song);
        return line === "" ? OTHER : sectionOf(line);
    }
    return undefined;
}

export function sortLibraryArtists(artists: LibraryArtist[], sort: ArtistSort): LibraryArtist[] {
    const byName = (a: LibraryArtist, b: LibraryArtist) => compareNames(a.name, b.name) || (a.artistId < b.artistId ? -1 : 1);
    const out = [...artists];
    switch (sort) {
        case "name":
            return out.sort(byName);
        case "songs":
            return out.sort((a, b) => b.songCount - a.songCount || b.plays - a.plays || byName(a, b));
        case "plays":
            return out.sort((a, b) => b.plays - a.plays || b.songCount - a.songCount || byName(a, b));
    }
}

/** For each section present, the index of its first row. Rows must already be grouped by section (sorted by name). */
export function sectionStarts(sections: (string | undefined)[]): Map<string, number> {
    const starts = new Map<string, number>();
    sections.forEach((s, i) => {
        if (s !== undefined && !starts.has(s)) {
            starts.set(s, i);
        }
    });
    return starts;
}

/** Where a tap on `letter` should land: its own first row, else the next section that has rows, else the last one. */
export function jumpIndex(starts: Map<string, number>, letter: string): number | undefined {
    const from = SECTION_LETTERS.indexOf(letter as never);
    if (from < 0) {return undefined;}
    for (let i = from; i < SECTION_LETTERS.length; i++) {
        const at = starts.get(SECTION_LETTERS[i]);
        if (at !== undefined) {return at;}
    }
    for (let i = from - 1; i >= 0; i--) {
        const at = starts.get(SECTION_LETTERS[i]);
        if (at !== undefined) {return at;}
    }
    return undefined;
}

/** Up to `max` distinct cover hashes, keeping the given order. */
export function pickCoverHashes(fileHashes: string[], max = 4): string[] {
    return [...new Set(fileHashes)].slice(0, max);
}
