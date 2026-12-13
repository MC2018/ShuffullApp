import { afterAll, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { localMediaUri, MEDIA_ROUTE, parseLocalMediaUri, PREFETCH_ROUTE, prefetchMediaUri } from "@/app/tools/desktopMedia";

// desktop/media.js is the Electron main process's CommonJS module; it has no Electron imports, so it runs here.
const media = createRequire(import.meta.url)("../desktop/media.js");

const HASH = "0123456789abcdef0123456789abcdef";

const tempRoots: string[] = [];
function tempRoot(): string {
    const root = mkdtempSync(path.join(tmpdir(), "shuffull-media-"));
    tempRoots.push(root);
    return root;
}
afterAll(() => tempRoots.forEach((root) => rmSync(root, { recursive: true, force: true })));

describe("file names and paths", () => {
    it("accepts only <hex hash>.<ext>", () => {
        expect(media.isMediaFileName(`${HASH}.mp3`)).toBe(true);
        expect(media.isMediaFileName(`${HASH}.jpg`)).toBe(true);
        for (const bad of ["../etc.mp3", `${HASH}/x.mp3`, `${HASH}`, ".mp3", `${HASH}.mp3/..`, `..\\${HASH}.mp3`, `${HASH}.mp3\0`, 42, undefined]) {
            expect(media.isMediaFileName(bad)).toBe(false);
        }
    });

    it("refuses unknown kinds rather than mapping them to a path", () => {
        expect(media.mediaFilePath("/root", "music", `${HASH}.mp3`)).toBe(path.join("/root", "music", `${HASH}.mp3`));
        expect(media.mediaFilePath("/root", "temp", `${HASH}.mp3`)).toBeUndefined();
        expect(media.mediaFilePath("/root", "..", `${HASH}.mp3`)).toBeUndefined();
    });

    it("parses only the media route", () => {
        expect(media.parseMediaPath(`/__media/music/${HASH}.mp3`)).toEqual({ kind: "music", fileName: `${HASH}.mp3` });
        expect(media.parseMediaPath(`/__media/albumart/${HASH}.jpg`)).toEqual({ kind: "albumart", fileName: `${HASH}.jpg` });
        expect(media.parseMediaPath(`/__media/music/../../x/${HASH}.mp3`)).toBeUndefined();
        expect(media.parseMediaPath(`/__media/temp/${HASH}.mp3`)).toBeUndefined();
        expect(media.parseMediaPath("/index.html")).toBeUndefined();
    });

    it("renderer and main agree on the route", () => {
        expect(MEDIA_ROUTE).toBe(media.MEDIA_ROUTE);
        const uri = localMediaUri("app://local", "music", `${HASH}.mp3`);
        expect(uri).toBe(`app://local/__media/music/${HASH}.mp3`);
        expect(media.parseMediaPath(new URL(uri).pathname)).toEqual({ kind: "music", fileName: `${HASH}.mp3` });
    });
});

describe("parseLocalMediaUri", () => {
    it("round-trips localMediaUri", () => {
        expect(parseLocalMediaUri(localMediaUri("app://local", "albumart", `${HASH}.jpg`))).toEqual({ kind: "albumart", fileName: `${HASH}.jpg` });
    });

    it("ignores server URLs and the browser build's empty URI", () => {
        expect(parseLocalMediaUri(`https://shuffull-api.clausius.app/music/${HASH}.mp3`)).toBeUndefined();
        expect(parseLocalMediaUri("")).toBeUndefined();
        expect(parseLocalMediaUri(`app://local/__media/other/${HASH}.mp3`)).toBeUndefined();
    });
});

describe("parseRange", () => {
    it("serves the whole file without a usable header", () => {
        expect(media.parseRange(undefined, 100)).toBeUndefined();
        expect(media.parseRange(null, 100)).toBeUndefined();
        expect(media.parseRange("bytes=-", 100)).toBeUndefined();
        expect(media.parseRange("items=0-1", 100)).toBeUndefined();
        expect(media.parseRange("bytes=0-1,5-6", 100)).toBeUndefined();
    });

    it("handles open, closed and suffix ranges", () => {
        expect(media.parseRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
        expect(media.parseRange("bytes=10-19", 100)).toEqual({ start: 10, end: 19 });
        expect(media.parseRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 });
        expect(media.parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
        expect(media.parseRange("bytes=-500", 100)).toEqual({ start: 0, end: 99 });
    });

    it("reports ranges outside the file", () => {
        expect(media.parseRange("bytes=100-", 100)).toBe("unsatisfiable");
        expect(media.parseRange("bytes=20-10", 100)).toBe("unsatisfiable");
        expect(media.parseRange("bytes=-0", 100)).toBe("unsatisfiable");
    });
});

describe("downloadMedia", () => {
    const body = new TextEncoder().encode("pretend this is an mp3");
    const goodName = `${createHash("sha256").update(body).digest("hex").slice(0, 32)}.mp3`;
    const fakeFetch = (status: number, bytes: Uint8Array<ArrayBuffer>) => async (url: string) => {
        fakeFetch.lastUrl = url;
        return new Response(status === 200 ? bytes : "nope", { status, headers: { "content-length": String(bytes.length) } });
    };
    fakeFetch.lastUrl = "";

    it("stores a verified file under its kind and builds the URL from host + kind + name", async () => {
        const root = tempRoot();
        const progress: number[] = [];
        const result = await media.downloadMedia({
            root, fetchImpl: fakeFetch(200, body), host: "https://example.test/api", kind: "music", fileName: goodName, verify: true,
            onProgress: (received: number) => progress.push(received),
        });
        expect(result).toEqual({ ok: true, bytes: body.length });
        expect(fakeFetch.lastUrl).toBe(`https://example.test/api/music/${goodName}`);
        expect(readFileSync(path.join(root, "music", goodName))).toEqual(Buffer.from(body));
        expect(progress.at(-1)).toBe(body.length);
        expect(readdirSync(path.join(root, "temp"))).toEqual([]);
        expect(await media.mediaExists(root, "music", goodName)).toBe(true);

        await media.deleteMedia(root, "music", goodName);
        await media.deleteMedia(root, "music", goodName); // idempotent
        expect(await media.mediaExists(root, "music", goodName)).toBe(false);
    });

    it("leaves nothing behind when the bytes don't match the name", async () => {
        const root = tempRoot();
        const result = await media.downloadMedia({ root, fetchImpl: fakeFetch(200, body), host: "https://example.test", kind: "music", fileName: `${HASH}.mp3`, verify: true });
        expect(result).toEqual({ ok: false, error: `integrity check failed for music/${HASH}.mp3`, hashMismatch: true });
        expect(existsSync(path.join(root, "music", `${HASH}.mp3`))).toBe(false);
        expect(readdirSync(path.join(root, "temp"))).toEqual([]);
    });

    it("fails on an HTTP error instead of storing the error page", async () => {
        const root = tempRoot();
        const result = await media.downloadMedia({ root, fetchImpl: fakeFetch(404, body), host: "https://example.test", kind: "albumart", fileName: `${HASH}.jpg`, verify: false });
        expect(result).toEqual({ ok: false, error: `HTTP 404 for albumart/${HASH}.jpg`, status: 404 });
        expect(existsSync(path.join(root, "albumart", `${HASH}.jpg`))).toBe(false);
    });

    it("refuses bad names and non-http hosts before fetching anything", async () => {
        const root = tempRoot();
        const fetchImpl = async () => { throw new Error("should not fetch"); };
        expect((await media.downloadMedia({ root, fetchImpl, host: "https://example.test", kind: "music", fileName: "../../x.mp3" })).ok).toBe(false);
        expect((await media.downloadMedia({ root, fetchImpl, host: "file:///etc", kind: "music", fileName: goodName })).ok).toBe(false);
    });
});

// The auto-download floor (ShuffullApp#225) reads this before every automatic download.
describe("freeBytes", () => {
    it("reads the free space of the store's disk, even before the store folder exists", async () => {
        const root = tempRoot();
        const free = await media.freeBytes(root);
        expect(typeof free).toBe("number");
        expect(free).toBeGreaterThan(0);
        // A fresh install has no media folder yet: the nearest existing folder above it answers for the same disk.
        expect(await media.freeBytes(path.join(root, "not", "made", "yet"))).toBeGreaterThan(0);
    });
});

describe("serveMedia", () => {
    it("answers Range requests with 206 and the right slice", async () => {
        const root = tempRoot();
        const bytes = new TextEncoder().encode("0123456789");
        const name = `${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}.mp3`;
        await media.downloadMedia({ root, fetchImpl: async () => new Response(bytes), host: "https://example.test", kind: "music", fileName: name, verify: true });

        const whole = await media.serveMedia(root, `/__media/music/${name}`, null);
        expect(whole.status).toBe(200);
        expect(whole.headers.get("content-type")).toBe("audio/mpeg");
        expect(whole.headers.get("accept-ranges")).toBe("bytes");
        expect(await whole.text()).toBe("0123456789");

        const part = await media.serveMedia(root, `/__media/music/${name}`, "bytes=4-");
        expect(part.status).toBe(206);
        expect(part.headers.get("content-range")).toBe("bytes 4-9/10");
        expect(await part.text()).toBe("456789");

        expect((await media.serveMedia(root, `/__media/music/${name}`, "bytes=50-")).status).toBe(416);
        expect((await media.serveMedia(root, `/__media/music/${HASH}.mp3`, null)).status).toBe(404);
        expect((await media.serveMedia(root, "/__media/music/../secret", null)).status).toBe(404);
    });
});

describe("prefetch store", () => {
    const body = new TextEncoder().encode("pretend this is the next song");
    const goodName = `${createHash("sha256").update(body).digest("hex").slice(0, 32)}.mp3`;
    const serve = (bytes: Uint8Array<ArrayBuffer>) => async () => new Response(bytes);

    it("shares the route constant with the renderer, and the renderer's URIs are never downloads", () => {
        expect(media.PREFETCH_ROUTE).toBe(PREFETCH_ROUTE);
        const uri = prefetchMediaUri("app://local", "music", `${HASH}.mp3`);
        expect(uri).toBe(`app://local/__prefetch/music/${HASH}.mp3`);
        expect(parseLocalMediaUri(uri)).toBeUndefined();
        expect(media.parseMediaPath(new URL(uri).pathname)).toBeUndefined();
        expect(media.parseMediaPath(new URL(uri).pathname, media.PREFETCH_ROUTE)).toEqual({ kind: "music", fileName: `${HASH}.mp3` });
    });

    it("hash-checks every song, reports its size, and serves it only under its own route", async () => {
        const root = tempRoot();
        const store = media.createPrefetchStore({ root, fetchImpl: serve(body) });

        expect(await store.download("https://example.test", "music", `${HASH}.mp3`)).toEqual({ ok: false, error: `integrity check failed for music/${HASH}.mp3`, hashMismatch: true });
        expect(await store.exists("music", `${HASH}.mp3`)).toBe(false);

        expect(await store.download("https://example.test", "music", goodName)).toEqual({ ok: true, bytes: body.length });
        expect(await store.exists("music", goodName)).toBe(true);
        const served = await media.serveMedia(root, `/__prefetch/music/${goodName}`, "bytes=0-6", media.PREFETCH_ROUTE);
        expect(served.status).toBe(206);
        expect(await served.text()).toBe("pretend");
        // The Downloads handler doesn't answer for the prefetch route (main.js gives each route its own root).
        expect((await media.serveMedia(root, `/__prefetch/music/${goodName}`, null)).status).toBe(404);
    });

    it("stores album art unverified, since its name is the song's hash", async () => {
        const root = tempRoot();
        const store = media.createPrefetchStore({ root, fetchImpl: serve(new TextEncoder().encode("jpeg")) });

        expect((await store.download("https://example.test", "albumart", `${HASH}.jpg`)).ok).toBe(true);
        await store.remove("albumart", `${HASH}.jpg`);
        expect(await store.exists("albumart", `${HASH}.jpg`)).toBe(false);
    });

    it("cancels an in-flight fetch and leaves nothing behind", async () => {
        const root = tempRoot();
        let started!: () => void;
        const fetching = new Promise<void>((resolve) => (started = resolve));
        const fetchImpl = (_url: string, init?: { signal?: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
            started();
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
        const store = media.createPrefetchStore({ root, fetchImpl });

        const download = store.download("https://example.test", "music", goodName);
        await fetching;
        store.cancel("music", goodName);

        expect(await download).toEqual({ ok: false, error: "aborted" });
        expect(await store.exists("music", goodName)).toBe(false);
        expect(readdirSync(path.join(root, "temp"))).toEqual([]);
    });

    it("clear empties the whole cache", async () => {
        const root = tempRoot();
        const store = media.createPrefetchStore({ root, fetchImpl: serve(body) });
        await store.download("https://example.test", "music", goodName);

        await store.clear();

        expect(existsSync(root)).toBe(false);
        expect(await store.exists("music", goodName)).toBe(false);
        await store.clear(); // idempotent
    });
});

describe("listing the store (ShuffullApp#56)", () => {
    it("lists only stored files under a name exists would accept", async () => {
        const root = tempRoot();
        mkdirSync(path.join(root, "music", `${HASH}.dir`), { recursive: true });
        mkdirSync(path.join(root, "albumart"));
        writeFileSync(path.join(root, "music", `${HASH}.mp3`), "a");
        writeFileSync(path.join(root, "music", "notes.txt"), "b");
        writeFileSync(path.join(root, "albumart", `${HASH}.jpg`), "c");

        expect(await media.listMedia(root, "music")).toEqual([`${HASH}.mp3`]);
        expect(await media.listMedia(root, "albumart")).toEqual([`${HASH}.jpg`]);
        expect(await media.listMedia(root, "temp")).toEqual([]);
    });

    it("treats a folder that was never created as empty, and rejects any other read error", async () => {
        const root = tempRoot();
        expect(await media.listMedia(root, "music")).toEqual([]);

        // A file where the folder should be: not "nothing stored", so the renderer must not forget its downloads.
        writeFileSync(path.join(root, "music"), "");
        await expect(media.listMedia(root, "music")).rejects.toThrow();
    });
});
