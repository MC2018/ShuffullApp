import { desktopShell } from "../desktopShell";
import { log } from "../../tools/log";
import type { DeviceStorage } from "./deviceStorage";

export type { DeviceStorage };

// Web build of deviceStorage.ts: the desktop shell reads the disk that holds its media store. A plain browser has no
// downloads, so nothing to read. A shell built before ShuffullApp#226 has no totalBytes; the bar then does without.

export async function readDeviceStorage(): Promise<DeviceStorage> {
    const media = desktopShell()?.media;
    const read = async (fn: (() => Promise<number | undefined>) | undefined) => {
        try {
            return (await fn?.()) ?? undefined;
        } catch (e) {
            log.warn("auto-downloads", "Reading the desktop's disk space failed.", e);
            return undefined;
        }
    };
    return { freeBytes: await read(media?.freeBytes), totalBytes: await read(media?.totalBytes) };
}
