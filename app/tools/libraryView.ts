import type { SongDetails } from "@/app/services/db/types";
import { LikeStatus } from "@/app/enums/LikeStatus";

// Sorting, filtering and A–Z sections for the Songs tab and the Artists list (ShuffullApp#251). Pure, so it is tested
// without React Native.

/** A song row on the Songs tab: its details plus this user's facts about it. */
export interface LibrarySong extends SongDetails {
    likeStatus: LikeStatus;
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
const DEFAULT_ARTIST_SORT: ArtistSort = "name";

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

function artistLine(song: SongDetails): string {
    return song.artists.length > 0 ? song.artists.map((a) => a.name).join(", ") : "";
}

// The letters the jump bar offers, in order. "#" collects digits, other scripts and anything else, and sorts last.
export const SECTION_LETTERS = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ", "#"] as const;
const OTHER = "#";
const SECTION_ORDER = new Map<string, number>(SECTION_LETTERS.map((letter, i) => [letter, i]));
const COMBINING_MARKS = /[\u0300-\u036f]/g;

/** The jump-bar section a name falls under: its first letter A–Z (accents dropped, leading punctuation skipped), else "#". */
export function sectionOf(text: string): string {
    const first = text
        .normalize("NFD")
        .replace(COMBINING_MARKS, "")
        .replace(/^[^\p{L}\p{N}]+/u, "")
        .charAt(0)
        .toUpperCase();
    return first >= "A" && first <= "Z" && first.length === 1 ? first : OTHER;
}

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

// A name's sort key: its jump-bar section, then the name itself. Worked out once per row before sorting, because the
// section takes a Unicode normalise and two regexes, and a sort of a few thousand songs compares each one many times.
interface NameKey {
    section: number;
    name: string;
}
// Rows with no name at all (a song with no artist) get a section past "#", so they sort after everything else.
const NO_NAME: NameKey = { section: SECTION_LETTERS.length, name: "" };
const nameKey = (name: string): NameKey => ({ section: SECTION_ORDER.get(sectionOf(name)) ?? SECTION_LETTERS.length - 1, name });
const compareKeys = (a: NameKey, b: NameKey) => a.section - b.section || collator.compare(a.name, b.name);

/** Orders names the way the jump bar groups them: by section (A–Z, then "#"), then alphabetically within it. */
export function compareNames(a: string, b: string): number {
    return compareKeys(nameKey(a), nameKey(b));
}

const isLiked = (s: LibrarySong) => s.likeStatus === LikeStatus.Like || s.likeStatus === LikeStatus.Love;

/** Applies the filter chip and the search box (matching the title or any artist, case-insensitive). Keeps the order. */
export function filterLibrarySongs(songs: LibrarySong[], filter: SongFilter, query: string): LibrarySong[] {
    const q = query.trim().toLowerCase();
    return songs.filter((s) => {
        if (filter === "liked" && !isLiked(s)) {
            return false;
        }
        if (filter === "downloaded" && !s.downloaded) {
            return false;
        }
        if (filter === "auditions" && !s.song.exploratory) {
            return false;
        }
        return q === "" || s.song.name.toLowerCase().includes(q) || s.artists.some((a) => a.name.toLowerCase().includes(q));
    });
}

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const time = (d: Date | null) => (d == null ? -Infinity : d.getTime());

interface SongRow {
    song: LibrarySong;
    title: NameKey;
    artist: NameKey;
}

/** A sorted copy. Song ids are ULIDs, so id order is the order songs were added. Ties fall back to the title. */
export function sortLibrarySongs(songs: LibrarySong[], sort: SongSort): LibrarySong[] {
    const rows: SongRow[] = songs.map((song) => {
        const line = artistLine(song);
        return { song, title: nameKey(song.song.name), artist: line === "" ? NO_NAME : nameKey(line) };
    });
    const byTitle = (a: SongRow, b: SongRow) => compareKeys(a.title, b.title) || byId(a.song.song.songId, b.song.song.songId);
    const compare: Record<SongSort, (a: SongRow, b: SongRow) => number> = {
        title: byTitle,
        artist: (a, b) => compareKeys(a.artist, b.artist) || byTitle(a, b),
        added: (a, b) => byId(b.song.song.songId, a.song.song.songId),
        played: (a, b) => time(b.song.lastPlayed) - time(a.song.lastPlayed) || byTitle(a, b),
        plays: (a, b) => b.song.plays - a.song.plays || time(b.song.lastPlayed) - time(a.song.lastPlayed) || byTitle(a, b),
    };
    return rows.sort(compare[sort]).map((r) => r.song);
}

/** The jump-bar section of a song row under this sort, or undefined when the sort has no A–Z sections. */
export function songSection(song: LibrarySong, sort: SongSort): string | undefined {
    if (sort === "title") {
        return sectionOf(song.song.name);
    }
    if (sort === "artist") {
        const line = artistLine(song);
        return line === "" ? OTHER : sectionOf(line);
    }
    return undefined;
}

export function sortLibraryArtists(artists: LibraryArtist[], sort: ArtistSort): LibraryArtist[] {
    const rows = artists.map((artist) => ({ artist, key: nameKey(artist.name) }));
    type Row = (typeof rows)[number];
    const byName = (a: Row, b: Row) => compareKeys(a.key, b.key) || byId(a.artist.artistId, b.artist.artistId);
    const compare: Record<ArtistSort, (a: Row, b: Row) => number> = {
        name: byName,
        songs: (a, b) => b.artist.songCount - a.artist.songCount || b.artist.plays - a.artist.plays || byName(a, b),
        plays: (a, b) => b.artist.plays - a.artist.plays || b.artist.songCount - a.artist.songCount || byName(a, b),
    };
    return rows.sort(compare[sort]).map((r) => r.artist);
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
    const from = SECTION_ORDER.get(letter);
    if (from === undefined) {
        return undefined;
    }
    for (let i = from; i < SECTION_LETTERS.length; i++) {
        const at = starts.get(SECTION_LETTERS[i]);
        if (at !== undefined) {
            return at;
        }
    }
    for (let i = from - 1; i >= 0; i--) {
        const at = starts.get(SECTION_LETTERS[i]);
        if (at !== undefined) {
            return at;
        }
    }
    return undefined;
}
