const { app, BrowserWindow, protocol, net, session, globalShortcut, ipcMain, Notification, shell } = require("electron");
const path = require("node:path");
const url = require("node:url");
const media = require("./media");
const { startMediaKeyRouter } = require("./mediaKeys");
const { VolumeController, watchVolume } = require("./volume");

/**
 * App name, and the data dir it would otherwise move.
 *
 * main.js runs through Electron's default app (no package.json of its own), so the name defaults to "Electron".
 * Chromium hands that name to PulseAudio/PipeWire as the stream's `application.name`, and PipeWire remembers
 * "this app plays on that speaker" by that name, so a per-app output rule would also catch every other Electron
 * app. Hence the rename. It must run before anything reads a path or starts audio.
 *
 * The trap: the default `userData` is derived from the app name, so the rename alone would move it from
 * ~/.config/Electron to ~/.config/Shuffull, and the app would open logged out, with an empty library and no
 * downloads (the local DB lives in OPFS under userData). Pin it to the folder every existing install uses.
 *
 * Not fixable here: `application.icon_name` stays "electron". Chromium sets it, and the PULSE_PROP env vars don't
 * override it. The X11 window class also stays "electron", which the installed .desktop entry matches on.
 */
app.setName("Shuffull");
app.setPath("userData", path.join(app.getPath("appData"), "Electron"));

/**
 * Global rating shortcuts.
 *
 * NO SUPER-BASED ACCELERATORS. This is the trap that made the first attempt (Super+Alt+…) silently do nothing:
 * under Cinnamon/Muffin on X11 the window manager owns the Super key, so it swallows Super chords before they
 * reach another client's passive grab. `globalShortcut.register` still returns TRUE — it only reports whether
 * XGrabKey succeeded, not whether the key will ever be delivered — so the failure looks exactly like a working
 * registration. Verified empirically: Super+Alt+J registered and never fired, while Control+Alt+J and
 * Alt+Shift+J both fired. An accelerator being unbound in gsettings is NOT evidence that it is deliverable.
 *
 * Alt+Shift keeps the letters mnemonic, which is the whole point: L=Like, H=Heart, D=Dislike, K=Keep,
 * N=Neutral. Ctrl+Alt would have been the more conventional space, but Ctrl+Alt+L is the screensaver here, and
 * losing L is what makes the set worth less than the chord it saves. Nothing is bound to Alt+Shift+<letter> on
 * this machine, and there is no Alt+Shift keyboard-layout toggle to fight (single US layout, no xkb-options).
 *
 * Known cost: Firefox triggers a page's accesskeys with Alt+Shift+<key>, so grabbing these five removes them
 * from web pages. Accepted deliberately - the letters are worth more here.
 *
 * H rather than Shift+L for Love, because Like and Love both start with L.
 *
 * All five were verified to actually FIRE (not merely register) by synthetic keypress before being adopted.
 */
const RATING_SHORTCUTS = [
    { accelerator: "Alt+Shift+L", action: "like" },
    { accelerator: "Alt+Shift+H", action: "love" },
    { accelerator: "Alt+Shift+D", action: "dislike" },
    { accelerator: "Alt+Shift+K", action: "keep" },
    { accelerator: "Alt+Shift+N", action: "neutral" },
];

/**
 * Desktop shell around the Expo web build (`dist/`, produced by `expo export --platform web`).
 *
 * Two things make this more than "open a folder in a browser":
 *
 * 1. It serves the build over a custom `app://` protocol rather than `file://`. OPFS — which expo-sqlite's
 *    web driver stores the database in — requires a SECURE CONTEXT, and `file://` is not one. A registered
 *    privileged scheme is, so the database works here exactly as it would on https.
 *
 * 2. It sets COOP/COEP. expo-sqlite's web build needs SharedArrayBuffer, which browsers only expose to
 *    cross-origin-isolated pages. In a browser those headers are viral and would block cross-origin audio
 *    and album art; here we own the whole origin, so we can grant isolation without that cost — one of the
 *    concrete reasons desktop is an easier target than the browser.
 */
const DIST = path.join(__dirname, "..", "dist");
const SCHEME = "app";
// Offline songs and album art (see media.js). Under userData so it survives rebuilding dist/ and app updates.
const MEDIA_ROOT = path.join(app.getPath("userData"), "media");
// "Load upcoming songs ahead" (ShuffullApp#137). A sibling of MEDIA_ROOT, never inside it, so Downloads can't see it.
const PREFETCH_ROOT = path.join(app.getPath("userData"), "prefetch");
// Set once the media-key router is up (see app.whenReady); stopped on quit.
let mediaKeyRouter = null;
// `pactl subscribe`, started with the volume IPC; stopped on quit.
let volumeWatcher = null;

// Must be declared before `ready`. `standard` gives normal URL parsing, `secure` makes it a secure context
// (the part OPFS cares about), `supportFetchAPI` lets the wasm/worker assets be fetched.
protocol.registerSchemesAsPrivileged([
    // `stream` lets <audio> read downloaded songs (served under this scheme, see media.js) as a stream with Range
    // requests instead of waiting for the whole response to buffer.
    { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

function createWindow() {
    const win = new BrowserWindow({
        width: 1200,
        height: 860,
        backgroundColor: "#000000",
        // Window and taskbar icon (Linux/Windows; macOS takes it from the .app bundle). Generated by scripts/make-icons.py.
        icon: path.join(__dirname, "icon.png"),
        webPreferences: {
            // Nothing in the web bundle needs Node, and letting the renderer have it would be a liability.
            nodeIntegration: false,
            contextIsolation: true,
            // The single, deliberately narrow bridge: rating shortcuts in, notifications, the offline media
            // store and the volume slider out. See preload.js.
            preload: path.join(__dirname, "preload.js"),
        },
    });

    // Renderer console -> terminal. Without this the web build's console output is only visible by opening
    // devtools by hand, which makes anything that fails on a timer (the 10s sync loop) practically invisible.
    win.webContents.on("console-message", (_event, level, message, line, sourceId) => {
        const tag = ["verbose", "info", "warning", "error"][level] ?? "info";
        console.log(`[renderer:${tag}] ${message}${sourceId ? ` (${sourceId}:${line})` : ""}`);
    });

    // A web link the app opens (Linking.openURL is window.open on web, e.g. a deleted song's YouTube page) goes to the
    // system browser. Electron's default would open it in a new app window that shares this preload bridge, which no
    // outside page should get. Nothing in the app needs a second window, so every request is denied here.
    win.webContents.setWindowOpenHandler(({ url: target }) => {
        if (/^https?:\/\//i.test(target)) {
            shell.openExternal(target).catch((error) => console.warn(`Opening ${target} in the browser failed:`, error));
        }
        return { action: "deny" };
    });

    // SHUFFULL_DEVTOOLS=1 pnpm desktop:run — opens devtools for network/OPFS inspection.
    if (process.env.SHUFFULL_DEVTOOLS === "1") {
        win.webContents.openDevTools({ mode: "detach" });
    }

    // Load the SPA ROOT, not /index.html: expo-router treats the path as a route, and "/index.html"
    // matches nothing — you get its "Unmatched Route" screen instead of the app.
    win.loadURL(`${SCHEME}://local/`);
    return win;
}

/**
 * The offline store's IPC, for the web Downloader. media.js validates the kind and file name and rejects a
 * non-http(s) host. The host itself is the renderer's (it is the API address the user logged in with), so the
 * most a hostile page could do is make main fetch `<some http host>/<music|albumart>/<hash>.<ext>` into the store.
 */
function registerMediaIpc() {
    void media.clearTemp(MEDIA_ROOT);

    ipcMain.handle("shuffull:media:download", (event, { host, kind, fileName } = {}) => {
        let lastPercent = -1;
        return media.downloadMedia({
            root: MEDIA_ROOT,
            fetchImpl: (target) => net.fetch(target),
            host,
            kind,
            fileName,
            // Main decides, not the page: every song is hash-checked (as on native); album art never is, because its
            // file name is the SONG's hash and can't match the image's bytes.
            verify: kind === "music",
            onProgress: (received, total) => {
                // Whole-percent steps only: a chunk-by-chunk stream would be thousands of IPC messages per song.
                const percent = total > 0 ? Math.floor((received / total) * 100) : -1;
                if (percent === lastPercent || event.sender.isDestroyed()) return;
                lastPercent = percent;
                event.sender.send("shuffull:media:progress", { kind, fileName, received, total });
            },
        });
    });
    ipcMain.handle("shuffull:media:exists", (_event, { kind, fileName } = {}) => media.mediaExists(MEDIA_ROOT, kind, fileName));
    ipcMain.handle("shuffull:media:list", (_event, { kind } = {}) => media.listMedia(MEDIA_ROOT, kind));
    ipcMain.handle("shuffull:media:delete", (_event, { kind, fileName } = {}) => media.deleteMedia(MEDIA_ROOT, kind, fileName));
    ipcMain.handle("shuffull:media:free-bytes", () => media.freeBytes(MEDIA_ROOT));
    ipcMain.handle("shuffull:media:total-bytes", () => media.totalBytes(MEDIA_ROOT));
}

/** The prefetch cache's IPC, for the web Prefetcher. Same validation as above; media.js decides what is verified. */
function registerPrefetchIpc() {
    const store = media.createPrefetchStore({ root: PREFETCH_ROOT, fetchImpl: (target, init) => net.fetch(target, init) });

    ipcMain.handle("shuffull:prefetch:download", (_event, { host, kind, fileName } = {}) => store.download(host, kind, fileName));
    ipcMain.handle("shuffull:prefetch:cancel", (_event, { kind, fileName } = {}) => store.cancel(kind, fileName));
    ipcMain.handle("shuffull:prefetch:exists", (_event, { kind, fileName } = {}) => store.exists(kind, fileName));
    ipcMain.handle("shuffull:prefetch:delete", (_event, { kind, fileName } = {}) => store.remove(kind, fileName));
    ipcMain.handle("shuffull:prefetch:clear", () => store.clear());
}

/**
 * The volume slider's IPC (ShuffullApp#217): the level of the speaker Shuffull plays on (desktop/volume.js).
 * The renderer sends only a number and a boolean; main picks the device and caps the level at 100%.
 */
function registerVolumeIpc() {
    const volume = new VolumeController();
    let last = "";
    const broadcast = (state) => {
        const key = JSON.stringify(state);
        if (key === last) return;
        last = key;
        for (const win of BrowserWindow.getAllWindows()) {
            if (!win.webContents.isDestroyed()) win.webContents.send("shuffull:volume:changed", state);
        }
    };

    ipcMain.handle("shuffull:volume:get", () => volume.read());
    ipcMain.handle("shuffull:volume:set", async (_event, { volume: level, muted } = {}) => {
        const change = {};
        if (typeof level === "number" && Number.isFinite(level)) change.volume = level;
        if (typeof muted === "boolean") change.muted = muted;
        const state = await volume.apply(change);
        last = JSON.stringify(state);
        return state;
    });

    // Changes made anywhere else (Sound settings, volume keys, the panel), and Shuffull's stream moving speaker.
    if (volume.supported) {
        volumeWatcher = watchVolume(() => {
            volume.read().then(broadcast, () => {});
        });
    }
}

app.whenReady().then(() => {
    // Cross-origin isolation, so SharedArrayBuffer (and therefore the SQLite web driver) is available.
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        callback({
            responseHeaders: {
                ...details.responseHeaders,
                "Cross-Origin-Opener-Policy": ["same-origin"],
                "Cross-Origin-Embedder-Policy": ["require-corp"],
                // Our own assets must be embeddable under that isolation.
                "Cross-Origin-Resource-Policy": ["cross-origin"],
            },
        });
    });

    protocol.handle(SCHEME, (request) => {
        const { pathname } = new URL(request.url);

        // Downloaded media, served under the page's own origin so COEP never gets a say (see media.js).
        if (pathname.startsWith(media.MEDIA_ROUTE)) {
            return media.serveMedia(MEDIA_ROOT, pathname, request.headers.get("range"));
        }
        if (pathname.startsWith(media.PREFETCH_ROUTE)) {
            return media.serveMedia(PREFETCH_ROOT, pathname, request.headers.get("range"), media.PREFETCH_ROUTE);
        }

        // SPA: unknown paths are routes, not files — hand back index.html and let expo-router resolve them.
        const rel = pathname === "/" || !path.extname(pathname) ? "/index.html" : pathname;
        const filePath = path.join(DIST, decodeURIComponent(rel));

        // Never serve outside dist/, even if a request tries to walk up.
        if (!filePath.startsWith(DIST)) {
            return new Response("Forbidden", { status: 403 });
        }

        return net.fetch(url.pathToFileURL(filePath).toString());
    });

    registerMediaIpc();
    registerPrefetchIpc();
    registerVolumeIpc();
    const mainWindow = createWindow();

    // Notifications raised by the renderer after a shortcut lands. The shortcuts are GLOBAL, so the user is
    // normally looking at another window - without feedback a rating that silently failed is indistinguishable
    // from one that worked, which matters because a Like spends AI credit on audition songs.
    ipcMain.on("shuffull:notify", (_event, { title, body } = {}) => {
        if (!Notification.isSupported()) return;
        new Notification({ title: title || app.getName(), body: body || "" }).show();
    });

    // Global rating shortcuts. register() returns false when something else already owns the combo; report
    // that rather than leaving a key that silently does nothing.
    for (const { accelerator, action } of RATING_SHORTCUTS) {
        const registered = globalShortcut.register(accelerator, () => {
            const target = BrowserWindow.getAllWindows()[0] ?? mainWindow;
            target?.webContents.send("shuffull:rating-shortcut", action);
        });

        if (!registered) {
            console.warn(`[shortcuts] ${accelerator} (${action}) is already taken by another application.`);
        }
    }

    // Media keys go to the player used last, not the first one Cinnamon saw (desktop/mediaKeys.js). Optional:
    // if it can't start, the keys keep Cinnamon's default behaviour and the app is otherwise unaffected.
    startMediaKeyRouter()
        .then((router) => {
            mediaKeyRouter = router;
        })
        .catch((err) => console.warn(`[media-keys] not routing media keys: ${err.message}`));

    app.on("activate", () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

// Global shortcuts are process-wide OS grabs; releasing them on quit stops a crashed/closed instance holding
// Super+Alt+L hostage for every other app.
app.on("will-quit", () => {
    globalShortcut.unregisterAll();
    mediaKeyRouter?.stop();
    volumeWatcher?.stop();
});

app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
});
