import { Song } from "../db/models";

/** Local copies of a prefetched song, ready to hand to the player. */
export interface PrefetchedFiles {
    audioUri: string;
    /** Undefined when the server had no art for it. */
    artUri: string | undefined;
}

/**
 * Fetches the lookahead into a cache that is not Downloads (ShuffullApp#124). Native in `Prefetcher.ts`; the web
 * build (`Prefetcher.web.ts`) uses the Electron shell's prefetch store on desktop (ShuffullApp#137) and reports
 * `supported: false` in a plain browser, which then keeps picking at skip time.
 */
export interface Prefetcher {
    readonly supported: boolean;
    /** The songs to have on hand, in play order. Replaces the previous list; anything not on it is thrown away. */
    want(songs: readonly Song[]): void;
    /** The song the player is starting. Its file is kept while it plays and dropped once it has. */
    markPlaying(songId: string | undefined): void;
    /** The cached files for this exact song (same file hash), if they are fully on disk. */
    filesFor(song: Song): Promise<PrefetchedFiles | undefined>;
    /**
     * Calls `listener` with a song's id each time its files land in the cache, so a track already handed to the
     * player as a stream can be swapped for them (ShuffullApp#242). Returns the unsubscribe.
     */
    onReady(listener: (songId: string) => void): () => void;
}
