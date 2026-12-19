import { useEffect, useState } from "react";
import { Downloader } from "@/app/services/downloader/Downloader";
import { log } from "@/app/tools/log";

// Album art sources by file hash, for long lists (ShuffullApp#251). Resolving one checks the device for a downloaded
// copy, so each hash is resolved once per app session and then reused as rows scroll back into view.
const resolved = new Map<string, { uri: string }>();

/** The album art for a file hash: the device's copy if downloaded, else the server's. Undefined while resolving. */
export function useAlbumArt(fileHash: string | undefined): { uri: string } | undefined {
    const [source, setSource] = useState(() => (fileHash ? resolved.get(fileHash) : undefined));
    useEffect(() => {
        if (fileHash === undefined) {
            setSource(undefined);
            return;
        }
        const hit = resolved.get(fileHash);
        if (hit !== undefined) {
            setSource(hit);
            return;
        }
        let cancelled = false;
        Downloader.resolveAlbumArt({ fileHash })
            .then((s) => {
                resolved.set(fileHash, s);
                if (!cancelled) {
                    setSource(s);
                }
            })
            .catch((e) => log.warn("library", "Resolving album art failed.", e));
        return () => {
            cancelled = true;
        };
    }, [fileHash]);
    return source;
}

/** Forgets a resolved source that failed to load (a deleted download), so the next row to show it resolves again. */
export function forgetAlbumArt(fileHash: string): void {
    resolved.delete(fileHash);
}
