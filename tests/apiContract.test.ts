import { afterEach, describe, expect, it } from "vitest";
import axios, { AxiosHeaders, InternalAxiosRequestConfig } from "axios";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ApiClient } from "@/app/services/api/ApiClient";
import {
    AuthenticateResponseSchema,
    CapabilitiesSchema,
    ChangedSongKeysSchema,
    ChangedSongPageSchema,
    CreatePlaylistResponseSchema,
    DeletedSongSchema,
    DeletedSongsPageSchema,
    GenreJamFiltersSchema,
    GenreJamListResponseSchema,
    GenreJamSchema,
    KeepResponseSchema,
    ListenStatsResponseSchema,
    PlaylistListResponseSchema,
    PlaylistSchema,
    RecapSchema,
    RecordListensResponseSchema,
    ReportDuplicatesResponseSchema,
    RetagResponseSchema,
    RetagStaleResponse,
    RetagStaleResponseSchema,
    SaveGenreJamResponseSchema,
    SongDuplicateReportPageSchema,
    SongDuplicateReportSchema,
    SongSizeSchema,
    SongListResponseSchema,
    SongRequestListSchema,
    SongRequestSchema,
    SongRequestSearchResponseSchema,
    SongRequestSearchResultSchema,
    TagListResponseSchema,
    TagSchema,
    UserResponseSchema,
    UserDeviceSchema,
    UserSchema,
    UserSongKeysSchema,
    UserSongPageSchema,
} from "@/app/services/api/models";
import { TagType } from "@/app/services/db/schema";
import { LikeStatus, RequestType, SongRequestStatus } from "@/app/enums";
import { RecordListenPayload, ReportDuplicatePayload, SaveGenreJamPayload, UpdateSongLastPlayedRequest } from "@/app/services/db/models";
import { duplicateReportOutcomes, failedKeeps, failedListens, summarizeRetagFailures } from "@/app/services/sync-manager/syncLogic";
import { finishedListen } from "@/app/tools/listens";
import { statsStartedLine } from "@/app/tools/recap";
import { describeSongRequest, toCreateSongRequest } from "@/app/tools/songRequests";

/**
 * The app's API parsing against what the Shuffull API actually sends. The files in tests/contracts/shuffull-api
 * are written by the API's own serializer (Shuffull's ApiContractGoldenFilesTest) and copied here by the hub's
 * scripts/sync-contract-fixtures.sh; don't edit them by hand (shuffull-workspace#5).
 *
 * Several response fields are defaulted so that an older API still parses, which also means a field the API renamed
 * would parse as its default with no error. So besides parsing, each test checks the API still sends every field the
 * schema reads.
 */
const golden = (name: string): unknown =>
    JSON.parse(readFileSync(path.resolve(__dirname, "contracts/shuffull-api", `${name}.json`), "utf8"));

const originalAdapter = axios.defaults.adapter;
afterEach(() => { axios.defaults.adapter = originalAdapter; });

/**
 * A client whose every call answers 200 with `data`, and the requests it sent. It stubs axios's default adapter, so
 * call it before making the client; the file-level afterEach puts the real adapter back.
 */
function stubbedClient(data: unknown = {}) {
    const sent: InternalAxiosRequestConfig[] = [];
    axios.defaults.adapter = async (config) => {
        sent.push(config);
        return { data, status: 200, statusText: "OK", headers: {}, config };
    };
    return { api: new ApiClient("http://api", "t"), sent };
}

/** The fields a row schema reads that the API's row doesn't send. */
function unsentFields(schema: z.AnyZodObject | z.ZodEffects<z.AnyZodObject, unknown, unknown>, row: object): string[] {
    const inner = schema instanceof z.ZodEffects ? schema.innerType() : schema;
    return Object.keys(inner.shape).filter(k => !(k in row));
}

describe("API contract: songs (shuffull-workspace#5)", () => {
    it("POST /songs/list parses with every field the app stores", () => {
        const raw = golden("songs-list") as { songs: object[] };
        const { songs } = SongListResponseSchema.parse(raw);

        expect(unsentFields(SongListResponseSchema.shape.songs.element, raw.songs[0])).toEqual([]);
        expect(songs[0]).toMatchObject({
            songId: "song-full",
            name: "Everybody Wants You",
            fileExtension: ".mp3",
            fileHash: "0f343b0931126a20f133d67c2b018a3b",
            externalSongId: "dQw4w9WgXcQ",
            artists: ["Billy Squier", "Beyoncé"],
            tags: ["Rock", "1980s", "English"],
            syncedLyrics: "[00:01.00] First line",
            plainLyrics: "First line",
            lyricsInstrumental: false,
            lyricsSource: "lrclib",
            bpm: 128,
            heaviness: 6,
            exploratory: false,
            tagsStale: true,
            hookStartPercent: 37.5,
        });
        expect(songs[1]).toMatchObject({
            songId: "song-sparse",
            externalSongId: null,
            artists: [],
            syncedLyrics: null,
            bpm: null,
            heaviness: null,
            exploratory: true,
            tagsStale: false,
            hookStartPercent: null,
        });
    });

    it("GET /songs/changed parses, and its cursor keeps the server's microseconds", () => {
        const raw = golden("songs-changed") as { songs: object[] };
        const page = ChangedSongPageSchema.parse(raw);
        const keys = ChangedSongKeysSchema.parse(raw);

        expect(unsentFields(ChangedSongPageSchema.shape.songs.element, raw.songs[0])).toEqual([]);
        expect(page.endOfList).toBe(false);
        expect(page.songs[0].version.toISOString()).toBe("2026-10-01T12:34:56.123Z");
        expect(keys.songs).toEqual([
            { version: "2026-10-01T12:34:56.123456Z", songId: "song-full" },
            { version: "2026-10-02T08:00:00.000001Z", songId: "song-sparse" },
        ]);
    });
});

describe("API contract: user songs (shuffull-workspace#5)", () => {
    it("GET /user-songs parses with like status as an int, and its cursor keeps the server's microseconds", () => {
        const raw = golden("user-songs") as { userSongs: object[] };
        const page = UserSongPageSchema.parse(raw);
        const keys = UserSongKeysSchema.parse(raw);

        expect(unsentFields(UserSongPageSchema.shape.userSongs.element, raw.userSongs[0])).toEqual([]);
        expect(page.endOfList).toBe(true);
        expect(page.userSongs.map(u => [u.songId, u.likeStatus])).toEqual([["song-full", 1], ["song-sparse", 0]]);
        expect(keys.userSongs[0]).toEqual({ version: "2026-10-01T12:34:56.123456Z", songId: "song-full" });
    });
});

describe("API contract: playlists (shuffull-workspace#5)", () => {
    it.each(["playlists", "playlists-list"])("%s parses, with the song ids the app builds playlist_song rows from", name => {
        const raw = golden(name) as { playlists: object[] };
        const playlists = PlaylistListResponseSchema.parse(raw).playlists;

        expect(unsentFields(PlaylistSchema, raw.playlists[0])).toEqual([]);
        expect(playlists.map(p => [p.playlistId, p.songIds, p.isExploratory])).toEqual([
            ["playlist-full", ["song-full", "song-sparse"], false],
            ["playlist-audition", [], true],
        ]);
        expect(playlists[0]).toMatchObject({ currentSongId: "song-full", percentUntilReplayable: 0.75 });
        expect(playlists[1].currentSongId).toBeNull();
    });

    it("PUT /playlists returns the new playlist in its envelope", () => {
        const raw = golden("playlists-create") as { playlist: object };
        const { playlist } = CreatePlaylistResponseSchema.parse(raw);

        expect(unsentFields(PlaylistSchema, raw.playlist)).toEqual([]);
        expect(playlist).toMatchObject({ name: "New playlist", songIds: [], isExploratory: false });
    });
});

describe("API contract: genre jams (ShuffullApp#214)", () => {
    it("GET /genre-jams parses every jam with its filters and heaviness band", () => {
        const raw = golden("genre-jams") as { genreJams: { whitelists: object }[] };
        const { genreJams } = GenreJamListResponseSchema.parse(raw);

        expect(unsentFields(GenreJamSchema, raw.genreJams[0])).toEqual([]);
        expect(unsentFields(GenreJamFiltersSchema, raw.genreJams[0].whitelists)).toEqual([]);
        expect(genreJams[0]).toMatchObject({
            genreJamId: "jam-loud",
            name: "Loud",
            whitelists: { genreIds: ["tag-rock", "tag-metal"], artistIds: ["a1b2c3d4e5f6g"], moodIds: ["tag-energetic"] },
            blacklists: { genreIds: ["tag-ballad"], moodIds: ["tag-calm"], artistIds: [] },
            heavinessMin: 6,
            heavinessMax: 10,
            languagesOnly: true,
        });
        expect(genreJams[1]).toMatchObject({ genreJamId: "jam-any", heavinessMin: null, heavinessMax: null, languagesOnly: false });
    });

    it("a jam from an API older than the languagesOnly field parses as Any (ShuffullApp#249)", () => {
        const raw = golden("genre-jams") as { genreJams: Record<string, unknown>[] };
        const { languagesOnly: _, ...older } = raw.genreJams[0];

        expect(GenreJamSchema.parse(older).languagesOnly).toBe(false);
    });

    it("PUT /genre-jams/{id} returns the saved jam in its envelope", () => {
        const raw = golden("genre-jams-save") as { genreJam: object };
        const { genreJam } = SaveGenreJamResponseSchema.parse(raw);

        expect(unsentFields(GenreJamSchema, raw.genreJam)).toEqual([]);
        expect(genreJam).toMatchObject({ genreJamId: "jam-loud", name: "Loud" });
    });

    it("a filter list the server leaves out or sends as null reads as empty", () => {
        const filters = GenreJamFiltersSchema.parse({ genreIds: ["tag-rock"], moodIds: null });

        expect(filters).toEqual({
            artistIds: [], playlistIds: [], genreIds: ["tag-rock"], timePeriodIds: [], languageIds: [], moodIds: [], themeIds: [],
        });
    });
});

describe("API contract: duplicate reports (ShuffullApp#219)", () => {
    it("POST /song-duplicate-reports: recorded and updated are stored, rejected fails with the server's reason", () => {
        const raw = golden("song-duplicate-reports") as { results: { report: object | null }[] };
        const { results } = ReportDuplicatesResponseSchema.parse(raw);

        expect(unsentFields(SongDuplicateReportSchema, raw.results[0].report!)).toEqual([]);
        expect(results[0].report).toMatchObject({ reportId: "report-1", hiddenSongId: "song-full", status: "pending" });
        // The paging key keeps the server's microseconds.
        expect(results[0].report?.version).toBe("2026-10-01T12:34:56.123456Z");

        const sent = ["report-1", "report-3", "report-4"].map(reportId => ({ payload: { reportId } }));
        const { stored, failed } = duplicateReportOutcomes(sent, results);
        expect(stored.map(x => [x.request.payload.reportId, x.report.reportId])).toEqual([["report-1", "report-1"], ["report-3", "report-1"]]);
        expect(failed.map(x => [x.request.payload.reportId, x.reason])).toEqual([["report-4", "Song 'song-x' is not in your library."]]);
    });

    it("GET /song-duplicate-reports/mine parses every status, and the client pages on (version, reportId)", async () => {
        const raw = golden("song-duplicate-reports-mine") as { reports: object[] };
        const page = SongDuplicateReportPageSchema.parse(raw);

        expect(unsentFields(SongDuplicateReportSchema, raw.reports[0])).toEqual([]);
        expect(page.reports.map(x => [x.reportId, x.status, x.hiddenSongId])).toEqual([
            ["report-1", "pending", "song-full"],
            ["report-2", "withdrawn", "song-sparse"],
        ]);
        expect(page.endOfList).toBe(true);

        const originalAdapter = axios.defaults.adapter;
        const sent: InternalAxiosRequestConfig[] = [];
        axios.defaults.adapter = async (config) => {
            sent.push(config);
            return { data: raw, status: 200, statusText: "OK", headers: {}, config };
        };
        try {
            const result = await new ApiClient("http://api", "t").duplicateReportGetMine({ afterDate: "2026-10-01T00:00:00Z", afterId: "report-0" });
            expect([sent[0].method, sent[0].url, sent[0].params]).toEqual(["get", "/api/v1/song-duplicate-reports/mine", { afterDate: "2026-10-01T00:00:00Z", afterId: "report-0" }]);
            expect(result.keys).toEqual([
                { version: "2026-10-01T12:34:56.123456Z", songId: "report-1" },
                { version: page.reports[1].version, songId: "report-2" },
            ]);
        } finally {
            axios.defaults.adapter = originalAdapter;
        }
    });
});

describe("API contract: users (shuffull-workspace#5)", () => {
    it("GET /users/me parses, with the curator flag", () => {
        const raw = golden("users-me") as { user: object };
        const { user } = UserResponseSchema.parse(raw);

        expect(unsentFields(UserSchema, raw.user)).toEqual([]);
        expect(user).toMatchObject({ userId: "user-1", username: "listener", isCurator: true });
    });

    it("POST /users/authenticate parses the session", () => {
        const raw = golden("users-authenticate") as { user: object };
        const session = AuthenticateResponseSchema.parse(raw);

        expect(unsentFields(UserSchema, raw.user)).toEqual([]);
        expect(session.token).toBe("token-abc");
        expect(session.expiration.toISOString()).toBe("2026-11-30T00:00:00.000Z");
        expect(session.user.isCurator).toBe(true);
    });
});

describe("API contract: tags (shuffull-workspace#5)", () => {
    it("GET /tags parses, with the type as the app's TagType number", () => {
        const raw = golden("tags") as { tags: object[] };
        const { tags } = TagListResponseSchema.parse(raw);

        expect(unsentFields(TagSchema, raw.tags[0])).toEqual([]);
        expect(tags.map(t => [t.tagId, t.name, t.type])).toEqual([
            ["tag-rock", "Rock", TagType.Genre],
            ["tag-1980s", "1980s", TagType.TimePeriod],
            ["tag-english", "English", TagType.Language],
        ]);
    });
});

describe("API contract: keep and retag outcomes (shuffull-workspace#5)", () => {
    it("POST /songs/keep: only the song the server reports kept counts as kept", () => {
        const { results } = KeepResponseSchema.parse(golden("songs-keep"));

        expect(failedKeeps([{ songId: "song-full" }, { songId: "song-sparse" }], results)).toEqual([
            { request: { songId: "song-sparse" }, reason: "Song is not in your library." },
        ]);
    });

    it("POST /songs/retag: outcomes are the strings the app branches on, and failures carry their reason", () => {
        // ApiClient.songRetag parses with this schema, which keeps the outcome a plain string; the strings are checked here.
        const { results } = RetagResponseSchema.parse(golden("songs-retag"));

        expect(results.map(r => r.outcome)).toEqual(["enriched", "skipped", "failed"]);
        expect(summarizeRetagFailures(results)).toEqual({
            songIds: ["song-sparse"],
            reasons: ["AI is not enabled; cannot enrich songs."],
        });
    });

    it("POST /songs/retag-stale sends every field of the response the app reads", () => {
        const raw = golden("songs-retag-stale");
        const expected: RetagStaleResponse = { enriched: 3, failed: 1, remaining: 120, strongModel: "gpt-5.6-terra" };

        expect(RetagStaleResponseSchema.parse(raw)).toStrictEqual(expected);
        expect(raw).toStrictEqual(expected);
    });
});

describe("API contract: the yearly recap (ShuffullApp#116)", () => {
    it("GET /recap/{year} parses with every field the recap screen reads", () => {
        const raw = golden("recap") as Record<string, unknown> & { topSongsByMinutes: object[]; keepRate: object };
        const recap = RecapSchema.parse(raw);

        expect(unsentFields(RecapSchema, raw)).toEqual([]);
        expect(unsentFields(RecapSchema.shape.topSongsByMinutes.element, raw.topSongsByMinutes[0])).toEqual([]);
        expect(recap).toMatchObject({
            year: 2026,
            timeZone: "America/New_York",
            totalMinutes: 125.5,
            plays: 40,
            auditionMinutes: 12.5,
            keepRate: { auditionedSongs: 4, keptSongs: 1, percent: 25 },
            longestStreak: { days: 3, start: "2026-11-02", end: "2026-11-04" },
            longestSession: { minutes: 90, plays: 22 },
            biggestGrower: { month: 12, previousMonthMinutes: 5 },
            mostSkipped: { skips: 7 },
        });
        expect(recap.from.toISOString()).toBe("2026-01-01T05:00:00.000Z");
        expect(recap.to.toISOString()).toBe("2027-01-01T05:00:00.000Z");
        expect(recap.firstListen?.toISOString()).toBe("2026-10-01T12:34:56.123Z");
        expect(recap.minutesByMonth).toHaveLength(12);
        expect(recap.heatmap[5][21]).toBe(125.5);
        // A song the server no longer has: a null name and no artists, not a parse failure.
        expect(recap.topSongsByPlays[0]).toEqual({ songId: "song-sparse", name: null, artists: [], minutes: 45.5, plays: 30 });
        expect(recap.songOfEachSeason.map(s => [s.season, s.song?.songId ?? null])).toEqual([
            ["winter", "song-full"], ["spring", null], ["summer", null], ["autumn", "song-sparse"],
        ]);
        expect(recap.genresByMonth[0].genres[0]).toEqual({ tagId: "tag-rock", name: "Rock", minutes: 2.5, percent: 25 });
        // The sample's first listen is in its year, so the screen says when stats started. 12:34 UTC is 1 or 2 October
        // depending on the zone the tests run in.
        expect(statsStartedLine(recap)).toMatch(/^Your stats started on [12] October 2026/);
    });

    it("an API from before firstListen (Shuffull#104) still parses, with no stats-started line", () => {
        const { firstListen: _, ...older } = golden("recap") as Record<string, unknown>;
        const recap = RecapSchema.parse(older);

        expect(recap.firstListen).toBeUndefined();
        expect(statsStartedLine(recap)).toBeNull();
    });
});

describe("API contract: the listen log (ShuffullApp#57)", () => {
    it("POST /listens: recorded and duplicate are done; rejected is dead-lettered with the server's reason", () => {
        const raw = golden("listens") as { results: object[] };
        const { results } = RecordListensResponseSchema.parse(raw);

        expect(unsentFields(RecordListensResponseSchema.shape.results.element, raw.results[0])).toEqual([]);
        const queued = ["listen-full", "listen-sparse", "listen-bad"].map(requestId => ({ requestId }));
        expect(failedListens(queued, results)).toEqual([
            { request: { requestId: "listen-bad" }, reason: "endedAt is before startedAt." },
        ]);
    });

    it("the app sends exactly the fields the API binds, in the shapes it binds them", () => {
        const [full] = (golden("listens-request") as { listens: Record<string, unknown>[] }).listens;
        const sent = finishedListen({
            listenId: "listen-full",
            userId: "user-1",
            songId: "song-full",
            startedAt: new Date("2026-10-01T12:34:56.123Z"),
            songDurationSeconds: 214,
            context: "playlist",
            playlistId: "playlist-1",
            platform: "android",
            deviceId: "device-1",
        }, Date.parse("2026-10-01T12:38:30.123Z"), 201.5, "finished");

        expect(Object.keys(sent).sort()).toEqual(Object.keys(full).sort());
        // The API's sample has microseconds; JS dates carry milliseconds. Everything else is the same value.
        expect({ ...sent, startedAt: undefined, endedAt: undefined })
            .toEqual({ ...full, startedAt: undefined, endedAt: undefined });
        expect(Date.parse(sent.startedAt)).toBe(Date.parse(full.startedAt as string));
        expect(Date.parse(sent.endedAt)).toBe(Date.parse(full.endedAt as string));
    });
});

describe("API contract: device check-in (ShuffullApp#58)", () => {
    it("parses the device the API returns, which sends every field the app reads", () => {
        const raw = golden("devices-checkin") as object;
        const device = UserDeviceSchema.parse(raw);

        expect(unsentFields(UserDeviceSchema, raw)).toEqual([]);
        expect(device).toMatchObject({ deviceId: "device-1", name: "Pixel 8", platform: "android" });
        expect(device.createdAt.toISOString()).toBe("2026-10-01T12:34:56.123Z");
        expect(device.lastSeenAt.toISOString()).toBe("2026-10-02T08:00:00.000Z");
    });

    it("encodes a device id that isn't URL-safe", async () => {
        const original = axios.defaults.adapter;
        const sent: InternalAxiosRequestConfig[] = [];
        axios.defaults.adapter = async (config) => {
            sent.push(config);
            return { data: golden("devices-checkin"), status: 200, statusText: "OK", headers: {}, config };
        };
        try {
            await new ApiClient("http://api", "t").deviceCheckIn("a/b c", { name: "x", platform: "web" });
        } finally {
            axios.defaults.adapter = original;
        }
        expect(sent[0].url).toBe("/api/v1/devices/a%2Fb%20c");
    });
});

/**
 * What the app sends, against the request bodies the API binds (the `*-request` files and the others the Golden README
 * marks "app sends"). The API reads an unknown key as nothing, so a field renamed on either side would land as a quiet
 * null; these fail instead (shuffull-workspace#92). Requests go through the real ApiClient with axios's adapter stubbed.
 *
 * The listen log above already checks each listen's fields (finishedListen); the listens row here pins only the
 * `{ listens }` envelope and the URL ApiClient puts them under.
 */
describe("API contract: request bodies the app sends (shuffull-workspace#92)", () => {
    /** The body as sent, without its null-valued keys: the API binds an optional field left out and one sent as null alike. */
    const body = (config: InternalAxiosRequestConfig) => withoutNulls(JSON.parse(config.data));

    /** One call: the request golden its body must match, and the response golden the call needs to parse, if any. */
    interface Case {
        request: string;
        method: string;
        url: string;
        call: (api: ApiClient) => Promise<unknown>;
        response?: string;
    }

    const cases: Case[] = [
        { request: "users-authenticate-request", method: "post", url: "/api/v1/users/authenticate",
            call: api => api.userAuthenticate("listener", "hash-abc"), response: "users-authenticate" },
        { request: "users-authenticate-request", method: "post", url: "/api/v1/users",
            call: api => api.userCreate("listener", "hash-abc"), response: "users-authenticate" },
        { request: "users-me-password-request", method: "post", url: "/api/v1/users/me/password",
            call: api => api.userChangePassword("hash-abc", "hash-def"), response: "users-authenticate" },
        { request: "songs-list-request", method: "post", url: "/api/v1/songs/list",
            call: api => api.songGetList(["song-full", "song-sparse"]), response: "songs-list" },
        { request: "playlists-list-request", method: "post", url: "/api/v1/playlists/list",
            call: api => api.playlistGetList(["playlist-full", "playlist-audition"]), response: "playlists-list" },
        { request: "user-songs-create", method: "put", url: "/api/v1/user-songs",
            call: api => api.userSongCreateMany(["song-full", "song-sparse"]) },
        { request: "user-songs-like", method: "post", url: "/api/v1/user-songs/song-full/like",
            call: api => api.userSongSetLikeStatus("song-full", LikeStatus.Like) },
        { request: "songs-update", method: "put", url: "/api/v1/songs/song-full", call: api => api.songUpdate("song-full", {
            name: "Everybody Wants You",
            bpm: 128,
            heaviness: 6,
            artists: ["Billy Squier"],
            tags: [{ name: "Rock", type: TagType.Genre }, { name: "1980s", type: TagType.TimePeriod }],
        }) },
        { request: "songs-keep-request", method: "post", url: "/api/v1/songs/keep",
            call: api => api.songKeep(["song-full", "song-sparse"]), response: "songs-keep" },
        { request: "songs-retag-request", method: "post", url: "/api/v1/songs/retag",
            call: api => api.songRetag([{ songId: "song-full", model: "strong" }, { songId: "song-sparse", model: "weak" }]),
            response: "songs-retag" },
        { request: "replacements-request", method: "post", url: "/api/v1/replacements",
            call: api => api.flagSongForReplacement("song-full") },
        { request: "listens-request", method: "post", url: "/api/v1/listens",
            call: api => api.listenRecord((golden("listens-request") as { listens: RecordListenPayload[] }).listens),
            response: "listens" },
        // The first search result is what the API's create golden was built from, so this is the search → Request path.
        { request: "song-requests-create-request", method: "post", url: "/api/v1/song-requests",
            call: api => api.songRequestCreate(toCreateSongRequest(SongRequestSearchResponseSchema.parse(golden("song-requests-search"))[0])),
            response: "song-requests-create" },
        { request: "devices-checkin-request", method: "put", url: "/api/v1/devices/device-1",
            call: api => api.deviceCheckIn("device-1", { name: "Pixel 8", platform: "android" }), response: "devices-checkin" },
        // The outbox's payload carries the jam's id too; it goes in the URL, not the body.
        { request: "genre-jams-save-request", method: "put", url: "/api/v1/genre-jams/jam-loud",
            call: api => api.genreJamSave({
                genreJamId: "jam-loud",
                ...(golden("genre-jams-save-request") as Omit<SaveGenreJamPayload, "genreJamId">),
            }),
            response: "genre-jams-save" },
        { request: "song-duplicate-reports-request", method: "post", url: "/api/v1/song-duplicate-reports",
            call: api => api.duplicateReportSave((golden("song-duplicate-reports-request") as { reports: ReportDuplicatePayload[] }).reports),
            response: "song-duplicate-reports" },
    ];

    /** [FromBody] binds JSON only, and axios sets no content type for a body passed as a string, which most calls do. */
    const sentAsJson = (config: InternalAxiosRequestConfig) =>
        expect(AxiosHeaders.from(config.headers).getContentType()).toMatch(/^application\/json/);

    it.each(cases)("$request: $method $url sends the body the API binds", async ({ request, method, url, call, response }) => {
        const { api, sent } = stubbedClient(response ? golden(response) : {});

        await call(api);

        expect(sent).toHaveLength(1);
        expect([sent[0].method, sent[0].url]).toEqual([method, url]);
        sentAsJson(sent[0]);
        expect(body(sent[0])).toStrictEqual(withoutNulls(golden(request)));
    });

    it("a genre jam delete goes to the jam's own URL, with its id escaped", async () => {
        const { api, sent } = stubbedClient();

        await api.genreJamDelete("jam/1");

        expect([sent[0].method, sent[0].url]).toEqual(["delete", "/api/v1/genre-jams/jam%2F1"]);
    });

    it("a duplicate report withdraw goes to the report's own URL, with its id escaped", async () => {
        const { api, sent } = stubbedClient(golden("song-duplicate-reports-withdraw"));

        await api.duplicateReportWithdraw("report/1");

        expect([sent[0].method, sent[0].url]).toEqual(["delete", "/api/v1/song-duplicate-reports/report%2F1"]);
    });

    it("user-songs-last-played: the outbox's rows carry the two fields the API binds", async () => {
        // SyncManager hands ApiClient the outbox rows whole, so the body also carries the row's own columns. The API
        // ignores those; what it binds must still match.
        const row = (songId: string, lastPlayed: string): UpdateSongLastPlayedRequest => ({
            requestId: `request-${songId}`,
            timeRequested: new Date(lastPlayed),
            requestType: RequestType.UpdateSongLastPlayed,
            userId: "user-1",
            songId,
            lastPlayed: new Date(lastPlayed),
        });
        const { api, sent } = stubbedClient();

        await api.userSongUpdateLastPlayed([row("song-full", "2026-10-01T12:34:56.123Z"), row("song-sparse", "2026-10-01T12:38:56.123Z")]);

        expect(sent).toHaveLength(1);
        expect([sent[0].method, sent[0].url]).toEqual(["post", "/api/v1/user-songs/last-played"]);
        sentAsJson(sent[0]);
        expect(JSON.parse(sent[0].data)).toMatchObject(golden("user-songs-last-played") as object[]);
    });
});

function withoutNulls(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(withoutNulls);
    }
    if (value !== null && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null).map(([k, v]) => [k, withoutNulls(v)]));
    }
    return value;
}

describe("API contract: listen stats (ShuffullApp#115)", () => {
    it("GET /listens/stats: every field read, the server's flag and rule taken as sent", () => {
        const raw = golden("listens-stats") as { maybeDropRule: object; songs: object[] };
        const { maybeDropRule, songs } = ListenStatsResponseSchema.parse(raw);

        expect(unsentFields(ListenStatsResponseSchema, raw)).toEqual([]);
        expect(unsentFields(ListenStatsResponseSchema.shape.maybeDropRule, raw.maybeDropRule)).toEqual([]);
        for (const row of raw.songs) {
            expect(unsentFields(ListenStatsResponseSchema.shape.songs.element, row)).toEqual([]);
        }
        expect(maybeDropRule).toEqual({ skippedUnderSeconds: 30, quickSkips: 3, ofLastPlays: 5 });
        expect(songs.map(x => [x.songId, x.maybeDrop, x.completionPercent])).toEqual([
            ["song-full", true, 70.5],
            ["song-sparse", false, null],
        ]);
        expect(songs[0].lastPlayed.toISOString()).toBe("2026-10-01T12:34:56.123Z");
    });
});

describe("API contract: song requests (ShuffullApp#107)", () => {
    it("GET /capabilities: songRequests read as sent", async () => {
        const raw = golden("capabilities") as object;
        expect(unsentFields(CapabilitiesSchema, raw)).toEqual([]);

        const { api, sent } = stubbedClient(raw);
        expect(await api.capabilitiesGet()).toEqual({ songRequests: true });
        expect([sent[0].method, sent[0].url]).toEqual(["get", "/api/v1/capabilities"]);
    });

    it("GET /song-requests/search: every field read, with the longer search timeout", async () => {
        const raw = golden("song-requests-search") as object[];
        for (const row of raw) {
            expect(unsentFields(SongRequestSearchResultSchema, row)).toEqual([]);
        }

        const { api, sent } = stubbedClient(raw);
        const results = await api.songRequestSearch("everybody", 15);

        expect([sent[0].method, sent[0].url, sent[0].params]).toEqual(["get", "/api/v1/song-requests/search", { q: "everybody", limit: 15 }]);
        expect(sent[0].timeout).toBeGreaterThan(10_000);
        expect(results.map(r => [r.externalSongId, r.inLibrary, r.alreadyRequested, r.isExplicit, r.songId, r.inUserLibrary])).toEqual([
            ["dQw4w9WgXcQ", true, false, false, "song-1", true],
            ["fJ9rUzIMcZQ", true, false, false, "song-2", false],
            ["9bZkp7q19f0", false, true, true, null, false],
            ["kJQP7kiw5Fk", false, false, false, null, false],
        ]);
        expect(results[3]).toMatchObject({ artists: [], album: null, durationSeconds: null, thumbnailUrl: null });
    });

    it("GET /song-requests: every field read, the status and reason as the list shows them", async () => {
        const raw = golden("song-requests") as object[];
        for (const row of raw) {
            expect(unsentFields(SongRequestSchema, row)).toEqual([]);
        }

        const { api, sent } = stubbedClient(raw);
        const requests = await api.songRequestListMine();

        expect([sent[0].method, sent[0].url]).toEqual(["get", "/api/v1/song-requests"]);
        expect(requests.map(r => [r.songRequestId, r.status, describeSongRequest(r).label, r.songId])).toEqual([
            ["request-2", SongRequestStatus.Failed, "Failed: Video unavailable", null],
            ["request-1", SongRequestStatus.Completed, "Added", "song-full"],
        ]);
        expect(requests[1].targetPlaylistName).toBe("Requests · week of 2026-09-28");
        expect(requests[1].createdAt.toISOString()).toBe("2026-10-01T12:34:56.123Z");
        expect(SongRequestListSchema.parse(raw)).toEqual(requests);
    });

    it("POST /song-requests and DELETE /song-requests/{id} answer with the request they changed", async () => {
        const raw = golden("song-requests-create") as object;
        expect(unsentFields(SongRequestSchema, raw)).toEqual([]);

        const { api, sent } = stubbedClient(raw);
        const cancelled = await api.songRequestCancel("request-3");

        expect([sent[0].method, sent[0].url]).toEqual(["delete", "/api/v1/song-requests/request-3"]);
        expect(cancelled).toMatchObject({ songRequestId: "request-3", status: SongRequestStatus.Pending, artists: ["PSY"], durationSeconds: 252 });
    });
});

describe("API contract: deleted songs (ShuffullApp#59)", () => {
    it("GET /songs/deleted: every field read, nulls on an old record, the cursor passed back", async () => {
        const raw = golden("songs-deleted") as { songs: object[]; nextBefore: string };
        expect(unsentFields(DeletedSongsPageSchema, raw)).toEqual([]);
        for (const row of raw.songs) {
            expect(unsentFields(DeletedSongSchema, row)).toEqual([]);
        }

        const { api, sent } = stubbedClient(raw);
        const first = await api.songGetDeleted();
        await api.songGetDeleted(first.nextBefore ?? undefined);

        expect([sent[0].method, sent[0].url, sent[0].params]).toEqual(["get", "/api/v1/songs/deleted", undefined]);
        expect(sent[1].params).toEqual({ before: raw.nextBefore });
        expect(first.songs.map(s => [s.songId, s.artistNames, s.externalSongId, s.playlistName])).toEqual([
            ["song-full", "Billy Squier, Burnard", "dQw4w9WgXcQ", "Audition · week of Oct 20"],
            ["song-sparse", null, null, null],
        ]);
        expect(first.songs[0].deletedAt).toBeInstanceOf(Date);
        expect(first.songs[0].deletedAt.toISOString()).toBe("2026-10-02T08:00:00.000Z");
    });
});

describe("API contract: song sizes (ShuffullApp#226)", () => {
    it("GET /songs/sizes: every field read, art 0 when a song has none", async () => {
        const raw = golden("songs-sizes") as object[];
        for (const row of raw) {
            expect(unsentFields(SongSizeSchema, row)).toEqual([]);
        }

        const { api, sent } = stubbedClient(raw);
        const sizes = await api.songGetSizes();

        expect([sent[0].method, sent[0].url]).toEqual(["get", "/api/v1/songs/sizes"]);
        expect(sizes).toEqual([
            { songId: "song-full", audioBytes: 3570000, artBytes: 41000 },
            { songId: "song-sparse", audioBytes: 2000000, artBytes: 0 },
        ]);
    });
});
