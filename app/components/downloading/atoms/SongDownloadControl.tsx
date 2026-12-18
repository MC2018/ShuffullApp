import { useEffect, useState } from "react";
import type { AlertButton } from "react-native";
import { Downloader } from "@/app/services/downloader/Downloader";
import { useDownloader } from "@/app/services/downloader/DownloaderProvider";
import { useDownloadStatus } from "@/app/services/downloader/downloadStatus";
import { useDb } from "@/app/services/db/DbProvider";
import DbQueries from "@/app/services/db/queries";
import { DownloadPriority } from "@/app/services/db/types";
import type { DownloadSource } from "@/app/tools/autoDownloads";
import { Song } from "@/app/services/db/models";
import IconButton from "@/app/components/ui/IconButton";
import { useTheme } from "@/app/theme";
import { log } from "@/app/tools/log";
import { showAlert } from "@/app/tools/dialog";
import { MediaManager } from "@/app/services/media-manager";
import { removeDownloadByHand } from "@/app/services/downloader/reconcileAutoDownloads";

type DownloadState = "none" | "queued" | "downloaded";

// Per-song download toggle. "downloaded" = the audio file exists locally; "queued" = a row is in the download
// queue (checked in the DB, not just remembered from the tap, so reopening the song shows the truth).
// Re-checked whenever the Downloader reports a change (queue size, in-flight song, or a completion), which
// is how a "queued" here turns into "downloaded" without polling. Tapping a queued song un-queues it. Tapping a
// downloaded one offers to delete it, and when the auto-download rules fetched it, also to keep it for good ("Keep
// offline", so the rules never take it away). After a hand removal the rules leave the song alone until the user
// downloads it by hand again (ShuffullApp#226). A song that is playing or up next can't be removed, so it isn't offered.
export default function SongDownloadControl({ song }: { song: Song }) {
    const theme = useTheme();
    const db = useDb();
    const downloader = useDownloader();
    const status = useDownloadStatus((s) => s.status);
    const [state, setState] = useState<DownloadState>("none");
    const [source, setSource] = useState<DownloadSource | null>(null);
    const localUri = Downloader.generateLocalSongUri(song);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            const exists = await Downloader.fileExists(localUri);
            const queued = exists ? false : await DbQueries.isSongInDownloadQueue(db, song.songId);
            const from = exists ? await DbQueries.getDownloadedSongSource(db, song.songId) : null;
            if (!cancelled) {
                setState(exists ? "downloaded" : queued ? "queued" : "none");
                setSource(from);
            }
        })().catch((e) => log.warn("downloader", "Checking the song's download state failed.", e));
        return () => {
            cancelled = true;
        };
    }, [db, song.songId, localUri, status.queuedCount, status.completedCount, status.current?.songId]);

    const onPress = async () => {
        if (!downloader) {
            return;
        }
        if (state === "none") {
            setState("queued");
            await downloader.addSongToDownloadQueue(song.songId, DownloadPriority.Medium);
        } else if (state === "queued") {
            setState("none");
            await downloader.removeFromQueue(song.songId);
        } else {
            offerDownloadedActions();
        }
    };

    const inUse = () => showAlert("Song in use", "It's playing or up next. You can remove its download once it has played.");

    const remove = () => {
        void (async () => {
            const result = await removeDownloadByHand({
                db,
                song,
                protectedIds: MediaManager.protectedSongIds(),
                deleteFiles: (x) => Downloader.deleteLocalSongFiles(x),
            });
            if (result === "in-use") {
                inUse();
                return;
            }
            setState("none");
            setSource(null);
            await downloader?.notifyQueueChanged();
        })().catch((e) => log.warn("downloader", "Removing the download failed.", e));
    };

    const keepOffline = () => {
        void (async () => {
            await DbQueries.markDownloadsManual(db, [song.songId]);
            setSource("manual");
            await downloader?.notifyQueueChanged();
        })().catch((e) => log.warn("downloader", "Keeping the download failed.", e));
    };

    const offerDownloadedActions = () => {
        const inPlay = MediaManager.protectedSongIds().has(song.songId);
        const buttons: AlertButton[] = [{ text: "Cancel", style: "cancel" }];
        if (source === "auto") {
            buttons.push({ text: "Keep offline", onPress: keepOffline });
        }
        if (!inPlay) {
            buttons.push({ text: "Remove", style: "destructive", onPress: remove });
        }
        if (buttons.length === 1) {
            showAlert("Downloaded", "Saved on this device. You can remove it once it has played and isn't up next.");
            return;
        }
        const message =
            source === "auto"
                ? `Auto-download saved this song.${inPlay ? "" : " Remove it, and auto-download won't fetch it again until you download it yourself."} Keep offline makes it yours, so the auto-download rules never remove it.`
                : "Auto-download won't fetch this song again until you download it yourself.";
        showAlert(source === "auto" ? "Auto-downloaded" : "Remove download?", message, buttons);
    };

    // Stay download-iconography throughout: muted = not saved (matches the adjacent like/add buttons),
    // wine = queued, green (filled) = downloaded.
    const icon = state === "downloaded" ? "download" : "download-outline";
    const color =
        state === "downloaded" ? theme.color.positive : state === "queued" ? theme.color.accent : theme.color.textMuted;
    const labels: Record<DownloadState, string> = {
        downloaded: source === "auto" ? "Downloaded automatically: keep or remove" : "Remove download",
        queued: "Remove from download queue",
        none: "Download song",
    };
    const label = labels[state];

    return <IconButton name={icon} size={22} color={color} onPress={onPress} accessibilityLabel={label} />;
}
