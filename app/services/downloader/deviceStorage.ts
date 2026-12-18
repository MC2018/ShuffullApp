import * as FileSystem from "expo-file-system/legacy";
import { log } from "../../tools/log";

// Free and total space on this device, for the Auto-download screen (ShuffullApp#226). Phones read the app's disk;
// the web build (deviceStorage.web.ts) asks the desktop shell. Undefined when unreadable.

export interface DeviceStorage {
    freeBytes: number | undefined;
    totalBytes: number | undefined;
}

export async function readDeviceStorage(): Promise<DeviceStorage> {
    const [free, total] = await Promise.all([
        FileSystem.getFreeDiskStorageAsync().catch((e) => {
            log.warn("auto-downloads", "Reading free space failed.", e);
            return undefined;
        }),
        FileSystem.getTotalDiskCapacityAsync().catch((e) => {
            log.warn("auto-downloads", "Reading the disk size failed.", e);
            return undefined;
        }),
    ]);
    return { freeBytes: free, totalBytes: total };
}
