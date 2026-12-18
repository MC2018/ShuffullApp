import { describe, it, expect, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import path from "path";
import type { GenericDb } from "@/app/services/db/GenericDb";
import type { ApiClient } from "@/app/services/api/ApiClient";
import { ApiStatusFailureError } from "@/app/services/api/errors";
import { refreshSongSizes } from "@/app/services/downloader/songSizes";
import { AVERAGE_SONG_BYTES, getSongSizeSource } from "@/app/tools/autoDownloads";

// When the size cache refetches (ShuffullApp#226). A failed fetch must not hold off the next try for hours, or the
// screen shows averages all afternoon after one dropped request; only an API with no sizes endpoint waits.
const MIGRATIONS = path.resolve(__dirname, "../app/services/db/drizzle");

let db: GenericDb;
let user = 0;

beforeEach(() => {
    const sqlite = new Database(":memory:");
    migrate(drizzle(sqlite), { migrationsFolder: MIGRATIONS });
    db = drizzle(sqlite) as unknown as GenericDb;
    user++; // refreshSongSizes remembers its last fetch per user in memory; a fresh user per test starts clean.
});

const api = (songGetSizes: () => Promise<unknown>) => ({ songGetSizes: vi.fn(songGetSizes) }) as unknown as ApiClient & {
    songGetSizes: ReturnType<typeof vi.fn>;
};

describe("refreshSongSizes", () => {
    it("uses the fetched sizes and waits before fetching again", async () => {
        const client = api(async () => [{ songId: "a", audioBytes: 1000, artBytes: 24 }]);
        await refreshSongSizes(db, client, `u${user}`);
        await refreshSongSizes(db, client, `u${user}`);

        expect(client.songGetSizes).toHaveBeenCalledTimes(1);
        expect(getSongSizeSource().bytesFor("a")).toBe(1024);
        expect(getSongSizeSource().bytesFor("unknown")).toBe(1024); // the average of what is known
    });

    it("tries again on the next sync after a failure", async () => {
        const client = api(async () => {
            throw new Error("network down");
        });
        await refreshSongSizes(db, client, `u${user}`);
        await refreshSongSizes(db, client, `u${user}`);

        expect(client.songGetSizes).toHaveBeenCalledTimes(2);
    });

    it("waits the full interval against an API without the endpoint", async () => {
        const client = api(async () => {
            throw new ApiStatusFailureError("/api/v1/songs/sizes", { status: 404 });
        });
        await refreshSongSizes(db, client, `u${user}`);
        await refreshSongSizes(db, client, `u${user}`);

        expect(client.songGetSizes).toHaveBeenCalledTimes(1);
    });

    it("never rejects, and a failure keeps the sizes already in use", async () => {
        await refreshSongSizes(db, api(async () => [{ songId: "a", audioBytes: 2048, artBytes: 0 }]), `u${user}`);
        const failing = api(async () => {
            throw new Error("boom");
        });

        await expect(refreshSongSizes(db, failing, `u${user}`, { force: true })).resolves.toBeUndefined();
        expect(getSongSizeSource().bytesFor("a")).toBe(2048);
        expect(getSongSizeSource().bytesFor("a")).not.toBe(AVERAGE_SONG_BYTES);
    });
});
