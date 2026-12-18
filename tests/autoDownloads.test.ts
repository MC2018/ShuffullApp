import { describe, it, expect } from "vitest";
import {
    AUTO_DOWNLOAD_DELAY_MS,
    AutoDownloadSettings,
    AVERAGE_SONG_BYTES,
    autoDownloadFits,
    CandidatePlaylist,
    CandidateSong,
    choosablePlaylists,
    DEFAULT_AUTO_DOWNLOAD_SETTINGS,
    DEFAULT_FREE_FLOOR_BYTES,
    diffAutoDownloads,
    Difference,
    DownloadSource,
    fileHashesToDelete,
    formatBytes,
    isUnheard,
    latestMixes,
    mixWeekOf,
    normalizeSettings,
    PendingDifference,
    planReconcile,
    planSizes,
    sizeSourceFrom,
    wantedSongIds,
    wantsAnything,
} from "@/app/tools/autoDownloads";

// ShuffullApp#225, the engine of auto-downloads (epic shuffull-workspace#150). What the user cares about most: nothing
// downloads or deletes the moment they tap. A difference has to hold for 10 minutes, so a mis-tap can be undone.

const NEUTRAL = 0;
const LIKE = 1;
const LOVE = 2;
const DISLIKE = 3;
const MINUTE = 60 * 1000;
const NOW = Date.UTC(2026, 10, 23, 12); // Mon 23 Nov 2026

function song(songId: string, patch: Partial<CandidateSong> = {}): CandidateSong {
    return { songId, exploratory: false, likeStatus: NEUTRAL, lastPlayedMs: NOW - 1000, hidden: false, ...patch };
}

function settings(patch: Partial<AutoDownloadSettings>): AutoDownloadSettings {
    return { ...DEFAULT_AUTO_DOWNLOAD_SETTINGS, ...patch };
}

function playlist(playlistId: string, name: string, songIds: string[], isExploratory = true, isOwn = isExploratory): CandidatePlaylist {
    return { playlistId, name, isExploratory, isOwn, songIds };
}

const library = [
    song("loved", { likeStatus: LOVE }),
    song("liked", { likeStatus: LIKE }),
    song("kept"), // not exploratory: in the library
    song("audition", { exploratory: true }),
    song("audition-liked", { exploratory: true, likeStatus: LIKE }),
    song("disliked", { likeStatus: DISLIKE }),
    song("hidden-loved", { likeStatus: LOVE, hidden: true }),
];

const wanted = (patch: Partial<AutoDownloadSettings>, playlists: CandidatePlaylist[] = []) =>
    wantedSongIds({ settings: settings(patch), songs: library, playlists, nowMs: NOW });

describe("settings", () => {
    it("default to Off with a 5 GB floor, wanting nothing, so an existing install changes nothing", () => {
        expect(normalizeSettings(undefined)).toEqual({
            tier: "off", mixWeeks: 0, mixUnheardOnly: false, subscriptions: false, playlistIds: [], freeFloorBytes: 5 * 1024 ** 3,
        });
        expect(wantsAnything(normalizeSettings(undefined))).toBe(false);
        expect(wanted({})).toEqual([]);
    });

    it("repair a row another build wrote", () => {
        const raw = { tier: "bogus", mixWeeks: 99, freeFloorBytes: -1, playlistIds: ["p1", 7] } as unknown as Partial<AutoDownloadSettings>;
        expect(normalizeSettings(raw)).toMatchObject({ tier: "off", mixWeeks: 10, freeFloorBytes: DEFAULT_FREE_FLOOR_BYTES, playlistIds: ["p1"] });
    });

    it("want something once any extra is on, even with the tier Off", () => {
        expect(wantsAnything(settings({ mixWeeks: 1 }))).toBe(true);
        expect(wantsAnything(settings({ subscriptions: true }))).toBe(true);
        expect(wantsAnything(settings({ playlistIds: ["p"] }))).toBe(true);
    });
});

describe("wantedSongIds", () => {
    it("climbs the ladder, each step including the ones before, best songs first", () => {
        expect(wanted({ tier: "loved" })).toEqual(["loved"]);
        expect(wanted({ tier: "liked" })).toEqual(["loved", "audition-liked", "liked"]);
        expect(wanted({ tier: "library" })).toEqual(["loved", "audition-liked", "liked", "kept"]);
        expect(wanted({ tier: "all" })).toEqual(["loved", "audition-liked", "liked", "kept", "audition"]);
    });

    it("never wants a disliked song or one hidden as a duplicate, whatever picks it", () => {
        const everything = playlist("p", "Mine", library.map((x) => x.songId), false);
        expect(wanted({ tier: "all", playlistIds: ["p"] }, [everything])).not.toContain("disliked");
        expect(wanted({ tier: "all", playlistIds: ["p"] }, [everything])).not.toContain("hidden-loved");
    });

    it("adds chosen playlists whatever the tier, and skips a song this device has no row for", () => {
        const chosen = playlist("p", "Road trip", ["audition", "gone"], false);
        expect(wanted({ playlistIds: ["p"] }, [chosen])).toEqual(["audition"]);
        expect(wanted({ playlistIds: [] }, [chosen])).toEqual([]);
    });

    it("adds Subscriptions only when asked, and only the user's own playlist of that name", () => {
        const subs = playlist("s", "Subscriptions", ["audition"]);
        const shared = playlist("x", "Subscriptions", ["kept"], false, false);
        expect(wanted({ subscriptions: true }, [subs, shared])).toEqual(["audition"]);
        expect(wanted({ subscriptions: false }, [subs])).toEqual([]);
    });

    it("finds a Subscriptions playlist made before audition imports, which the server never flagged", () => {
        const unflagged = playlist("s", "Subscriptions", ["kept"], false, true);
        expect(wanted({ subscriptions: true }, [unflagged])).toEqual(["kept"]);
        expect(choosablePlaylists([unflagged], NOW)).toEqual([]);
    });

    it("keeps the latest N weeks of mixes, counting weeks, not playlists", () => {
        const mixes = [
            playlist("d23", "Discover Mix · Nov 23", ["audition"]),
            playlist("r23", "New Release Mix · Nov 23", ["audition-liked"]),
            playlist("d16", "Discover Mix · Nov 16", ["kept"]),
            playlist("d9", "Discover Mix · Nov 9", ["liked"]),
            playlist("shared", "Discover Mix · Nov 23", ["loved"], false), // not the user's own: never a mix
        ];
        expect(wanted({ mixWeeks: 1 }, mixes).sort()).toEqual(["audition", "audition-liked"]);
        expect(wanted({ mixWeeks: 2 }, mixes).sort()).toEqual(["audition", "audition-liked", "kept"]);
    });

    it("with unheard-only, keeps mix songs not played yet plus any kept or liked", () => {
        const songs = [
            song("heard", { exploratory: true }),
            song("never", { exploratory: true, lastPlayedMs: 0 }),
            song("heard-but-kept", { exploratory: false }),
            song("heard-but-liked", { exploratory: true, likeStatus: LIKE }),
        ];
        const mix = playlist("m", "Discover Mix · Nov 23", songs.map((x) => x.songId));
        const result = wantedSongIds({ settings: settings({ mixWeeks: 1, mixUnheardOnly: true }), songs, playlists: [mix], nowMs: NOW });
        expect(result.sort()).toEqual(["heard-but-kept", "heard-but-liked", "never"]);
    });
});

describe("mixWeekOf", () => {
    it("reads the funnel's '{base} · {MMM d}' names and nothing else", () => {
        expect(mixWeekOf("Discover Mix · Nov 23", NOW)).toBe(Date.UTC(2026, 10, 23));
        expect(mixWeekOf("New Release Mix · Nov 2", NOW)).toBe(Date.UTC(2026, 10, 2));
        expect(mixWeekOf("Subscriptions", NOW)).toBeUndefined();
        expect(mixWeekOf("Discover Mix · Foo 3", NOW)).toBeUndefined();
        expect(mixWeekOf("Discover Mix · Nov 40", NOW)).toBeUndefined();
    });

    it("also reads the older '{base} · week of {MMM d}' names, so those mixes aren't offered as playlist chips", () => {
        expect(mixWeekOf("Discover Mix · week of Nov 9", NOW)).toBe(Date.UTC(2026, 10, 9));
        expect(mixWeekOf("Discover Mix · week of", NOW)).toBeUndefined();
    });

    it("puts a December mix in last year once January comes", () => {
        const jan = Date.UTC(2027, 0, 6);
        expect(mixWeekOf("Discover Mix · Dec 28", jan)).toBe(Date.UTC(2026, 11, 28));
        expect(mixWeekOf("Discover Mix · Jan 4", jan)).toBe(Date.UTC(2027, 0, 4));
        expect(mixWeekOf("Discover Mix · Jan 4", jan)! > mixWeekOf("Discover Mix · Dec 28", jan)!).toBe(true);
    });

    it("allows a mix dated a few days ahead (a week named for its Monday, clocks a little off)", () => {
        expect(mixWeekOf("Discover Mix · Nov 30", NOW)).toBe(Date.UTC(2026, 10, 30));
    });
});

describe("isUnheard", () => {
    it("treats no play and the epoch placeholder as never played", () => {
        expect(isUnheard(song("a", { lastPlayedMs: null }))).toBe(true);
        expect(isUnheard(song("a", { lastPlayedMs: 0 }))).toBe(true);
        expect(isUnheard(song("a", { lastPlayedMs: NOW }))).toBe(false);
    });
});

describe("diffAutoDownloads", () => {
    const none = new Map<string, DownloadSource>();

    it("adds what is wanted and neither downloaded nor queued, in wanted order", () => {
        const differences = diffAutoDownloads({
            wanted: ["c", "a", "b"],
            downloaded: new Map([["a", "manual"]]),
            queued: none,
            protectedIds: new Set(),
        });
        expect(differences).toEqual([{ songId: "c", action: "add" }, { songId: "b", action: "add" }]);
    });

    it("removes only auto rows no longer wanted, never a hand-picked one", () => {
        const differences = diffAutoDownloads({
            wanted: [],
            downloaded: new Map<string, DownloadSource>([["auto-done", "auto"], ["mine", "manual"]]),
            queued: new Map<string, DownloadSource>([["auto-queued", "auto"], ["mine-queued", "manual"]]),
            protectedIds: new Set(),
        });
        expect(differences).toEqual([{ songId: "auto-done", action: "remove" }, { songId: "auto-queued", action: "remove" }]);
    });

    it("never removes a song the player has lined up", () => {
        const differences = diffAutoDownloads({
            wanted: [],
            downloaded: new Map([["playing", "auto"]]),
            queued: none,
            protectedIds: new Set(["playing"]),
        });
        expect(differences).toEqual([]);
    });

    it("leaves a song that is the user's on either side alone", () => {
        const differences = diffAutoDownloads({
            wanted: [],
            downloaded: new Map([["a", "manual"]]),
            queued: new Map([["a", "auto"]]),
            protectedIds: new Set(),
        });
        expect(differences).toEqual([]);
    });
});

describe("planReconcile: the 10-minute hold", () => {
    const add: Difference = { songId: "s", action: "add" };
    const remove: Difference = { songId: "s", action: "remove" };

    // Runs the plan the way the reconciler would, applying the pending changes it decides.
    function run(differences: Difference[], pending: PendingDifference[], nowMs: number) {
        const plan = planReconcile({ differences, pending, nowMs });
        const next = new Map(pending.map((x) => [x.songId, x]));
        plan.deletePending.forEach((id) => next.delete(id));
        plan.insertPending.forEach((x) => next.set(x.songId, x));
        return { plan, pending: [...next.values()] };
    }

    it("a new like does nothing at first: it waits", () => {
        const { plan, pending } = run([add], [], NOW);
        expect(plan.enqueue).toEqual([]);
        expect(pending).toEqual([{ songId: "s", action: "add", firstSeenAt: NOW }]);
    });

    it("queues the download once the like has held for the full window, and clears its row", () => {
        let state = run([add], [], NOW);
        state = run([add], state.pending, NOW + 9 * MINUTE);
        expect(state.plan.enqueue).toEqual([]);
        state = run([add], state.pending, NOW + AUTO_DOWNLOAD_DELAY_MS);
        expect(state.plan.enqueue).toEqual(["s"]);
        expect(state.pending).toEqual([]);
    });

    it("a like undone at 5 minutes queues nothing and leaves no trace", () => {
        let state = run([add], [], NOW);
        state = run([], state.pending, NOW + 5 * MINUTE);
        expect(state.plan.enqueue).toEqual([]);
        expect(state.pending).toEqual([]);
        state = run([], state.pending, NOW + 20 * MINUTE);
        expect(state.plan.enqueue).toEqual([]);
    });

    it("a dislike undone in time removes nothing", () => {
        let state = run([remove], [], NOW);
        state = run([], state.pending, NOW + 3 * MINUTE);
        state = run([], state.pending, NOW + 30 * MINUTE);
        expect(state.plan.remove).toEqual([]);
        expect(state.pending).toEqual([]);
    });

    it("removes once the dislike has held for the window", () => {
        let state = run([remove], [], NOW);
        state = run([remove], state.pending, NOW + AUTO_DOWNLOAD_DELAY_MS);
        expect(state.plan.remove).toEqual(["s"]);
    });

    it("a flip starts a new clock: like, un-like, re-like waits a full window from the re-like", () => {
        let state = run([add], [], NOW);
        state = run([], state.pending, NOW + 5 * MINUTE);
        state = run([add], state.pending, NOW + 6 * MINUTE);
        state = run([add], state.pending, NOW + 11 * MINUTE);
        expect(state.plan.enqueue).toEqual([]);
        state = run([add], state.pending, NOW + 16 * MINUTE);
        expect(state.plan.enqueue).toEqual(["s"]);
    });

    it("a difference that turns into its opposite replaces its row with a fresh clock", () => {
        const plan = planReconcile({ differences: [remove], pending: [{ songId: "s", action: "add", firstSeenAt: NOW - 60 * MINUTE }], nowMs: NOW });
        expect(plan.remove).toEqual([]);
        expect(plan.deletePending).toEqual(["s"]);
        expect(plan.insertPending).toEqual([{ songId: "s", action: "remove", firstSeenAt: NOW }]);
    });

    it("with a zero delay (the developer hook) acts at once and writes no row", () => {
        const plan = planReconcile({ differences: [add], pending: [], nowMs: NOW, delayMs: 0 });
        expect(plan).toEqual({ insertPending: [], deletePending: [], enqueue: ["s"], remove: [] });
    });
});

describe("the free-space floor", () => {
    const MB = 1024 * 1024;

    it("lets an auto download start only if it leaves the floor free", () => {
        expect(autoDownloadFits({ freeBytes: 5000 * MB, songBytes: 4 * MB, floorBytes: 4096 * MB })).toBe(true);
        expect(autoDownloadFits({ freeBytes: 4098 * MB, songBytes: 4 * MB, floorBytes: 4096 * MB })).toBe(false);
    });

    it("fails closed when free space can't be read", () => {
        expect(autoDownloadFits({ freeBytes: undefined, songBytes: 1, floorBytes: 0 })).toBe(false);
        expect(autoDownloadFits({ freeBytes: Number.NaN, songBytes: 1, floorBytes: 0 })).toBe(false);
    });
});

describe("fileHashesToDelete", () => {
    it("keeps a file another download still uses (files are named by hash)", () => {
        const removing = [{ songId: "a", fileHash: "h1" }, { songId: "b", fileHash: "h2" }];
        expect(fileHashesToDelete({ removing, keptFileHashes: new Set(["h2"]) })).toEqual(new Set(["h1"]));
    });
});

// ShuffullApp#226, the Auto-download screen. Its numbers come from the same rules the reconciler runs, so what it says a
// setting costs is what a run would download.
describe("planSizes: what the screen shows", () => {
    // Powers of two, so every sum names exactly which songs went into it.
    const sizes = sizeSourceFrom(new Map([["loved", 1], ["audition-liked", 2], ["liked", 4], ["kept", 8], ["audition", 16]]));
    const plan = (patch: Partial<AutoDownloadSettings>, more: { playlists?: CandidatePlaylist[]; downloaded?: [string, DownloadSource][]; blocked?: string[] } = {}) =>
        planSizes({
            settings: settings(patch),
            songs: library,
            playlists: more.playlists ?? [],
            downloaded: new Map(more.downloaded ?? []),
            blocked: new Set(more.blocked ?? []),
            sizes,
            nowMs: NOW,
        });

    it("tallies each ladder step on its own, whatever the extras", () => {
        const { tiers } = plan({ tier: "loved", subscriptions: true, playlistIds: ["p"] });
        expect(tiers.off).toEqual({ songs: 0, bytes: 0 });
        expect(tiers.loved).toEqual({ songs: 1, bytes: 1 });
        expect(tiers.liked).toEqual({ songs: 3, bytes: 7 });
        expect(tiers.library).toEqual({ songs: 4, bytes: 15 });
        expect(tiers.all).toEqual({ songs: 5, bytes: 31 });
    });

    it("counts a song once in the total, however many rules want it", () => {
        const road = playlist("p", "Road trip", ["loved", "kept"], false);
        const gym = playlist("q", "Gym", ["kept", "audition"], false);
        const mix = playlist("m", "Discover Mix · Nov 23", ["loved", "audition"]);
        const subs = playlist("s", "Subscriptions", ["audition", "kept"]);
        const result = plan({ tier: "liked", mixWeeks: 1, subscriptions: true, playlistIds: ["p", "q"] }, { playlists: [road, gym, mix, subs] });
        // loved, audition-liked, liked from the ladder; kept and audition from the extras, each once.
        expect(result.total).toEqual({ songs: 5, bytes: 31 });
    });

    it("says what each extra adds on top of the ladder, leaving out songs the ladder already keeps", () => {
        const road = playlist("p", "Road trip", ["loved", "liked", "kept"], false);
        const mix = playlist("m", "Discover Mix · Nov 23", ["audition-liked", "audition"]);
        const subs = playlist("s", "Subscriptions", ["loved"]);
        const result = plan({ tier: "liked", mixWeeks: 1 }, { playlists: [road, mix, subs] });
        expect(result.playlists).toEqual([{ playlistId: "p", name: "Road trip", adds: { songs: 1, bytes: 8 } }]);
        expect(result.mixes).toEqual({ playlists: 1, adds: { songs: 1, bytes: 16 } });
        // Shown even while off, so the switch can say what it would add: nothing, here.
        expect(result.subscriptions).toEqual({ found: true, adds: { songs: 0, bytes: 0 } });
    });

    it("prices an extra against the ladder alone, not against the other extras", () => {
        const road = playlist("p", "Road trip", ["kept"], false);
        const gym = playlist("q", "Gym", ["kept"], false);
        const result = plan({ tier: "loved", playlistIds: ["p", "q"] }, { playlists: [road, gym] });
        // Each chip says what it alone would add; the total still counts kept once.
        expect(result.playlists.map((x) => x.adds)).toEqual([{ songs: 1, bytes: 8 }, { songs: 1, bytes: 8 }]);
        expect(result.total).toEqual({ songs: 2, bytes: 9 });
    });

    it("leaves out songs cancelled by hand everywhere, as the reconciler does", () => {
        const road = playlist("p", "Road trip", ["kept", "audition"], false);
        const result = plan({ tier: "liked", playlistIds: ["p"] }, { playlists: [road], blocked: ["liked", "kept"] });
        expect(result.tiers.liked).toEqual({ songs: 2, bytes: 3 });
        expect(result.playlists[0].adds).toEqual({ songs: 1, bytes: 16 });
        expect(result.total).toEqual({ songs: 3, bytes: 19 });
    });

    it("downloads only what isn't here yet, and removes only auto downloads the plan dropped", () => {
        const result = plan(
            { tier: "liked" },
            { downloaded: [["loved", "auto"], ["kept", "auto"], ["audition", "manual"]] },
        );
        expect(result.toDownload).toEqual({ songs: 2, bytes: 6 }); // audition-liked, liked
        expect(result.toRemove).toEqual({ songs: 1, bytes: 8 }); // kept; the hand-picked audition stays
        expect(result.savedNow).toEqual({ songs: 3, bytes: 25 });
    });

    it("plans nothing when everything is off", () => {
        const result = plan({ tier: "off" }, { downloaded: [["loved", "auto"]] });
        expect(result.total).toEqual({ songs: 0, bytes: 0 });
        expect(result.toRemove).toEqual({ songs: 1, bytes: 1 });
    });
});

describe("sizeSourceFrom", () => {
    it("estimates a song the server didn't size at the average of the known ones", () => {
        const source = sizeSourceFrom(new Map([["a", 100], ["b", 300]]));
        expect(source.bytesFor("a")).toBe(100);
        expect(source.bytesFor("new")).toBe(200);
    });

    it("falls back to the built-in average with no sizes at all", () => {
        expect(sizeSourceFrom(new Map()).bytesFor("x")).toBe(AVERAGE_SONG_BYTES);
    });
});

describe("the screen's playlist lists", () => {
    const lists = [
        playlist("d23", "Discover Mix · Nov 23", []),
        playlist("d16", "Discover Mix · Nov 16", []),
        playlist("r16", "New Release Mix · Nov 16", []),
        playlist("s", "Subscriptions", []),
        playlist("z", "Zen", [], false),
        playlist("a", "Afternoon", [], false),
        playlist("shared", "Discover Mix · Nov 23", [], false), // someone else's: a plain playlist
    ];

    it("offers as chips only plain playlists, by name", () => {
        expect(choosablePlaylists(lists, NOW).map((x) => x.playlistId)).toEqual(["a", "shared", "z"]);
    });

    it("finds the latest weeks of mixes, newest first", () => {
        expect(latestMixes(lists, 1, NOW).map((x) => x.playlistId)).toEqual(["d23"]);
        expect(latestMixes(lists, 2, NOW).map((x) => x.playlistId)).toEqual(["d23", "d16", "r16"]);
        expect(latestMixes(lists, 0, NOW)).toEqual([]);
    });
});

describe("formatBytes", () => {
    it("shows MB under a gigabyte, one decimal under ten, whole gigabytes after", () => {
        expect(formatBytes(0)).toBe("0 MB");
        expect(formatBytes(340 * 1024 ** 2)).toBe("340 MB");
        expect(formatBytes(1.25 * 1024 ** 3)).toBe("1.3 GB");
        expect(formatBytes(12.4 * 1024 ** 3)).toBe("12 GB");
    });
});
