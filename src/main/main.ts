import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, screen, shell, Tray } from "electron";
import squirrelStartup = require("electron-squirrel-startup");
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { stat, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isAudioFilePath, LibraryManager, LibraryUnavailableError } from "./library.js";
import { LibraryWatcher } from "./library-watcher.js";
import { MediaServer } from "./media-server.js";
import {
  CastController,
  FLAC_CAST_DEVELOPMENT_RECEIVER_APP_ID,
  FLAC_CAST_PRODUCTION_RECEIVER_APP_ID
} from "./cast-controller.js";
import { CastDiagnostics, diagnosticMediaId, timeCastStage, type CastTiming } from "./cast-diagnostics.js";
import { LosslessTranscoder } from "./lossless-transcoder.js";
import { LyricsService } from "./lyrics.js";
import { AudioEnvelopeService, type EnvelopeConsumer } from "./audio-envelope.js";
import { PreferencesStore } from "./preferences.js";
import type { CastDeliveryMode, CastQueueRequest, CastTrack, LibraryResult, MiniPlayerState, PlaybackCommand, TaskbarPlaybackState } from "../shared/contracts.js";

if (squirrelStartup) app.quit();
app.setName("Flac Cast");
// Conserva la ubicación histórica para no perder bibliotecas ni caché al renombrar la app.
app.setPath("userData", join(app.getPath("appData"), "Hires Local"));
app.setAppUserModelId("com.squirrel.FlacCast.FlacCast");
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

const castDiagnostics = new CastDiagnostics(app.getPath("userData"));
const transcoder = new LosslessTranscoder((filePath) => {
  for (const [id, prepared] of preparedCastTracks) {
    if (prepared.filePath === filePath) preparedCastTracks.delete(id);
  }
  castDiagnostics.record("main", "prepared-cache-evicted");
});
const mediaServer = new MediaServer((event, data) => castDiagnostics.record("main", event, data),
  (path) => transcoder.holdFile(path));
const lyricsService = new LyricsService(app.getPath("userData"), app.getVersion());
const audioEnvelopeService = new AudioEnvelopeService();
app.on("before-quit", () => audioEnvelopeService.cancel());
app.on("browser-window-created", (_event, window) => {
  const visibility = (visible: boolean) => {
    if (!visible) audioEnvelopeService.cancel();
    if (!window.webContents.isDestroyed()) window.webContents.send("player:visual-visibility", visible);
  };
  window.on("minimize", () => visibility(false));
  window.on("hide", () => visibility(false));
  window.on("restore", () => visibility(true));
  window.on("show", () => visibility(true));
  window.webContents.on("did-finish-load", () => visibility(window.isVisible() && !window.isMinimized()));
  window.on("closed", () => audioEnvelopeService.cancel());
});
let preferences: PreferencesStore;
let libraryManager: LibraryManager;
let libraryWatcher: LibraryWatcher;
let libraryActivityCount = 0;
let castPrewarmGeneration = 0;
let preparedCastDeviceId: string | undefined;
const preparedCastTracks = new Map<string, {
  sourcePath: string;
  filePath: string;
  deliveryMode: CastDeliveryMode;
  bits?: number;
  sampleRate?: number;
}>();
let upcomingCastTrackIds: string[] = [];
let tray: Tray | undefined;
// The main library window. Dock, "Open Flac Cast" and media keys always target it, never the popover.
let trayWindow: BrowserWindow | undefined;
// macOS menu bar player: a small popover under the tray icon.
let miniPlayer: BrowserWindow | undefined;
let miniPlayerState: MiniPlayerState | undefined;
let miniPlayerHiddenAt = 0;
let isQuitting = false;
let mediaShortcutsRegistered = false;
let appLanguage: "en" | "es" = "en";
const taskbarStateCache = new Map<number, string>();
const taskbarPlaybackStates = new Map<number, TaskbarPlaybackState>();
const taskbarIconCache = new Map<string, Electron.NativeImage>();
const configuredCastReceiverAppId = process.env.FLAC_CAST_RECEIVER_APP_ID?.trim();
const castReceiverAppId = configuredCastReceiverAppId
  || (app.isPackaged ? FLAC_CAST_PRODUCTION_RECEIVER_APP_ID : FLAC_CAST_DEVELOPMENT_RECEIVER_APP_ID);
const castController: CastController = new CastController(
  async (track) => {
    const timing: CastTiming = { trackId: track.id, preparationId: randomUUID(),
      report: (event, data) => castDiagnostics.record("main", event, data) };
    const selected = (url: string, cacheStatus: string, repacked: boolean) => {
      timing.report("cast-source-selected", { trackId: track.id, preparationId: timing.preparationId,
        cacheStatus, repacked, mediaId: diagnosticMediaId(url), bits: track.bitsPerSample, sampleRate: track.sampleRate });
    };
    return timeCastStage(timing, "prepare-selected-track", async () => {
    if (!track.castUrl) throw new Error("La pista no tiene una URL local para Chromecast");
    const sourcePath = mediaServer.resolveFile(track.castUrl);
    if (!sourcePath) throw new Error("No se encontró el archivo original para preparar el FLAC");
    const prewarmed = preparedCastTracks.get(track.id);
    if (prewarmed?.sourcePath === sourcePath && (prewarmed.deliveryMode === "flac-cached" || prewarmed.deliveryMode === "flac-repacked")) {
      const release = transcoder.holdFile(prewarmed.filePath);
      try {
      if (!(await stat(prewarmed.filePath)).isFile()) throw new Error("Prepared file is unavailable");
      transcoder.setActiveFile(prewarmed.filePath);
      const endpoint = mediaServer.register(prewarmed.filePath, castController.getReceiverHost(), { immutable: true });
      if (endpoint.castUrl) {
        selected(endpoint.castUrl, "prewarm-map-hit", prewarmed.deliveryMode === "flac-repacked");
        return { url: endpoint.castUrl, repacked: prewarmed.deliveryMode === "flac-repacked", cached: true };
      }
      } catch {
        preparedCastTracks.delete(track.id);
        timing.report("cast-cache-stale", { trackId: track.id });
      } finally { release(); }
    }

    const inspection = await timeCastStage(timing, "inspect-and-find-cache", () => transcoder.inspectPreparedFlac(sourcePath, timing));
    timing.report("cast-cache-lookup", { trackId: track.id, preparationId: timing.preparationId,
      cacheHit: Boolean(inspection.prepared), repackRequired: inspection.repacked });
    if (!inspection.prepared && !inspection.repacked) {
      // A clean FLAC can be served immediately from its source. Upcoming files
      // are copied in the background by the bounded prewarm pipeline.
      selected(track.castUrl, "original-source", false);
      return { url: track.castUrl, repacked: false, cached: false };
    }
    if (!inspection.prepared && inspection.repacked) {
      try {
        const endpoint = await timeCastStage(timing, "prepare-streaming-header", () => mediaServer.registerFlacStream(sourcePath, castController.getReceiverHost()));
        if (!endpoint.castUrl) throw new Error("No LAN address for streamed FLAC");
        selected(endpoint.castUrl, "streamed-source", true);
        return { url: endpoint.castUrl, repacked: true, cached: false };
      } catch {
        timing.report("streamed-flac-fallback", { trackId: track.id });
      }
    }
    const prepared = inspection.prepared ?? await timeCastStage(timing, "prepare-cache-file", () => transcoder.prepareFlac(sourcePath, timing));
    rememberPreparedCastTrack(track, sourcePath, prepared.filePath, prepared.repacked ? "flac-repacked" : "flac-cached", track.bitsPerSample, track.sampleRate);
    transcoder.setActiveFile(prepared.filePath);
    const endpoint = mediaServer.register(prepared.filePath, castController.getReceiverHost(), { immutable: true });
    if (!endpoint.castUrl) throw new Error("No hay una dirección LAN para transmitir el FLAC preparado");
    selected(endpoint.castUrl, prepared.cacheStatus, prepared.repacked);
    return { url: endpoint.castUrl, repacked: prepared.repacked, cached: true };
    });
  },
  async (track, targetBits, targetSampleRate) => {
    if (!track.castUrl) throw new Error("La pista no tiene una URL local para Chromecast");
    const sourcePath = mediaServer.resolveFile(track.castUrl);
    if (!sourcePath) throw new Error("No se encontró el archivo local para convertirlo");
    const wavPath = await timeCastStage({ trackId: track.id, preparationId: randomUUID(),
      report: (event, data) => castDiagnostics.record("main", event, data) }, "prepare-wav-fallback",
    () => transcoder.toWav(sourcePath, targetBits, track.sampleRate, targetSampleRate));
    transcoder.setActiveFile(wavPath);
    rememberPreparedCastTrack(track, sourcePath, wavPath, "wav-lossless", targetBits, targetSampleRate);
    const endpoint = mediaServer.register(wavPath, castController.getReceiverHost(), { immutable: true });
    if (!endpoint.castUrl) throw new Error("No hay una dirección LAN para transmitir el WAV");
    return endpoint.castUrl;
  },
  async (track, targetBits, targetSampleRate) => {
    if (!track.castUrl) throw new Error("La pista no tiene una URL local para Chromecast");
    const sourcePath = mediaServer.resolveFile(track.castUrl);
    if (!sourcePath) throw new Error("No se encontró el archivo local para preparar FLAC compatible");
    const compatiblePath = await timeCastStage({ trackId: track.id, preparationId: randomUUID(),
      report: (event, data) => castDiagnostics.record("main", event, data) }, "prepare-compatible-flac-fallback",
    () => transcoder.toCompatibleFlac(sourcePath, targetBits, targetSampleRate));
    transcoder.setActiveFile(compatiblePath);
    rememberPreparedCastTrack(track, sourcePath, compatiblePath, "flac-compatible", targetBits, targetSampleRate);
    const endpoint = mediaServer.register(compatiblePath, castController.getReceiverHost(), { immutable: true });
    if (!endpoint.castUrl) throw new Error("No hay una dirección LAN para transmitir el FLAC compatible");
    return endpoint.castUrl;
  },
  (event, data) => castDiagnostics.record("main", event, data),
  castReceiverAppId
);

async function createWindow(): Promise<void> {
  await mediaServer.start();
  const savedWindow = preferences.getWindowState();

  const window = new BrowserWindow({
    width: savedWindow?.width ?? 1120,
    height: savedWindow?.height ?? 760,
    x: savedWindow?.x,
    y: savedWindow?.y,
    minWidth: 360,
    minHeight: 480,
    title: "Flac Cast",
    icon: join(app.getAppPath(), "assets", "icon.png"),
    autoHideMenuBar: true,
    // macOS: no title bar; the renderer header is the drag region and keeps
    // room for the traffic lights.
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 12, y: 12 } } : {}),
    backgroundColor: "#101210",
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Los temporizadores ocultos ya usan frecuencias reducidas; mantener el
      // renderer despierto evita un tirón y retrasos de autoavance al restaurar.
      backgroundThrottling: false
    }
  });
  // Known before the page loads, so a Dock click during startup cannot open a second window.
  trayWindow = window;

  window.webContents.on("preload-error", (_event, preloadPath, error) => {
    console.error(`Error cargando preload: ${preloadPath}`, error);
  });

  let windowSaveTimer: NodeJS.Timeout | undefined;
  const saveWindowState = () => {
    if (window.isDestroyed()) return;
    const bounds = window.getNormalBounds();
    void preferences.setWindowState({ ...bounds, maximized: window.isMaximized() });
  };
  const scheduleWindowSave = () => {
    if (windowSaveTimer) clearTimeout(windowSaveTimer);
    windowSaveTimer = setTimeout(saveWindowState, 350);
  };
  window.on("move", scheduleWindowSave);
  window.on("resize", scheduleWindowSave);
  window.on("minimize", () => libraryWatcher.setActive(false));
  window.on("hide", () => libraryWatcher.setActive(false));
  window.on("restore", () => libraryWatcher.setActive(true));
  window.on("show", () => libraryWatcher.setActive(true));
  window.on("focus", () => libraryWatcher.setActive(true));
  window.on("close", (event) => {
    if (windowSaveTimer) clearTimeout(windowSaveTimer);
    if (window.isDestroyed()) return;
    const bounds = window.getNormalBounds();
    preferences.setWindowStateSync({ ...bounds, maximized: window.isMaximized() });
    if (!isQuitting && process.env.HIRES_SMOKE_TEST !== "1") {
      event.preventDefault();
      window.hide();
    }
  });
  window.on("closed", () => {
    taskbarStateCache.delete(window.id);
    taskbarPlaybackStates.delete(window.id);
  });

  if (savedWindow?.maximized) window.maximize();

  await window.loadFile(join(__dirname, "../renderer/index.html"));
  createTray(window);
  setTaskbarButtons(window, { hasTrack: false, isPlaying: false, canGoPrevious: false, canGoNext: false });

  if (process.env.HIRES_SMOKE_TEST === "1") {
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    const taskbarControls = setTaskbarButtons(window, { hasTrack: true, isPlaying: true, canGoPrevious: true, canGoNext: true });
    const diagnostics = await window.webContents.executeJavaScript(`(() => {
      const transportItems = [...document.querySelectorAll('.transport-controls > *')];
      const centers = transportItems.map((item) => { const rect = item.getBoundingClientRect(); return rect.top + rect.height / 2; });
      document.querySelector('.track-row .more-button')?.click();
      const trackContextMenu = !document.querySelector('#context-menu')?.hidden && document.querySelector('#context-menu')?.textContent?.includes('Add to queue');
      document.querySelector('#queue-panel-button')?.click();
      const queuePanelVisible = !document.querySelector('#queue-panel')?.hidden;
      document.querySelector('#queue-panel-button')?.click();
      const queuePanelStateSynced = Boolean(document.querySelector('#queue-panel')?.hidden)
        && !document.querySelector('#queue-panel-button')?.classList.contains('active')
        && document.querySelector('#queue-panel-button')?.getAttribute('aria-expanded') === 'false';
      const languageSelect = document.querySelector('#language');
      const initialLanguage = document.documentElement.lang;
      languageSelect.value = 'es';
      languageSelect.dispatchEvent(new Event('change', { bubbles: true }));
      const spanishSwitch = document.documentElement.lang === 'es' && document.querySelector('#tracks-tab')?.textContent === 'Pistas';
      languageSelect.value = 'en';
      languageSelect.dispatchEvent(new Event('change', { bubbles: true }));
      const collectionOrder = document.querySelector('#collection-order');
      const collectionView = document.querySelector('#collection-view');
      const collectionSize = document.querySelector('#collection-size');
      const initialCollectionOrder = collectionOrder.value;
      const initialCollectionView = collectionView.value;
      const initialCollectionSize = collectionSize.value;
      document.querySelector('#albums-tab')?.click();
      const collectionControlsVisible = !document.querySelector('#collection-view-controls')?.hidden;
      const albumGridCards = document.querySelectorAll('.album-grid .album-card').length;
      document.querySelector('.album-grid .album-card')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }));
      const albumContextMenu = !document.querySelector('#context-menu')?.hidden
        && document.querySelector('#context-menu')?.textContent?.includes('Album metadata');
      [...document.querySelectorAll('#context-menu .context-menu-item')]
        .find((item) => item.textContent?.includes('Album metadata'))?.click();
      const albumMetadataOpens = document.querySelector('#metadata-dialog')?.open === true;
      document.querySelector('#metadata-dialog')?.close();
      collectionView.value = 'list';
      collectionView.dispatchEvent(new Event('change', { bubbles: true }));
      const albumListRows = document.querySelectorAll('.collection-list .collection-list-row').length;
      const collectionSizeDisabledInList = collectionSize.disabled;
      document.querySelector('#artists-tab')?.click();
      const artistListRows = document.querySelectorAll('.collection-list .collection-list-row').length;
      collectionOrder.value = initialCollectionOrder;
      collectionOrder.dispatchEvent(new Event('change', { bubbles: true }));
      collectionView.value = initialCollectionView;
      collectionView.dispatchEvent(new Event('change', { bubbles: true }));
      collectionSize.value = initialCollectionSize;
      collectionSize.dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('#tracks-tab')?.click();
      const search = document.querySelector('#library-search');
      search.value = 'Mirror';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      const searchResults = document.querySelectorAll('.search-results .track-row').length;
      return JSON.stringify({
        api: typeof window.hires,
        chooseLibrary: typeof window.hires?.chooseLibrary,
        castQueue: typeof window.hires?.castQueue,
        updateCastQueueModes: typeof window.hires?.updateCastQueueModes,
        prepareLocalTrack: typeof window.hires?.prepareLocalTrack,
        canUninstallApp: typeof window.hires?.canUninstallApp,
        uninstallApp: typeof window.hires?.uninstallApp,
        button: Boolean(document.querySelector('#choose-folder')),
        buttonDisabled: document.querySelector('#choose-folder')?.disabled,
        languageSelector: Boolean(document.querySelector('#language')),
        documentLanguage: initialLanguage,
        spanishSwitch,
        ffmpeg: ${transcoder.isAvailable()},
        folder: document.querySelector('#folder')?.textContent,
        count: document.querySelector('#count')?.textContent,
        renderedTracks: document.querySelectorAll('.track').length,
        libraryFolders: document.querySelectorAll('.library-folder').length,
        playlistsTab: Boolean(document.querySelector('#playlists-tab')),
        trackMenuButtons: document.querySelectorAll('.track-row .more-button').length,
        trackContextMenu,
        activeTrackHighlighted: Boolean(document.querySelector('.track-row.current-track')),
        equalizerBars: document.querySelectorAll('.track-row.current-track .playing-equalizer i').length,
        queuePanelVisible,
        queuePanelStateSynced,
        lyricsButton: Boolean(document.querySelector('#lyrics-button')),
        lyricsPanel: Boolean(document.querySelector('#lyrics-panel')),
        smartLibraryToolbar: Boolean(document.querySelector('.library-toolbar')),
        playlistEditDialog: Boolean(document.querySelector('#playlist-edit-dialog')),
        searchResults,
        activityIndicator: Boolean(document.querySelector('#library-activity')),
        manualLibraryRefreshButton: Boolean(document.querySelector('#refresh-library')),
        albumSort: Boolean(document.querySelector('#track-sort option[value="album"]')),
        orderSelector: Boolean(document.querySelector('#track-order')),
        collectionOrderSelector: Boolean(document.querySelector('#collection-order')),
        collectionViewSelector: Boolean(document.querySelector('#collection-view')),
        collectionSizeSelector: Boolean(document.querySelector('#collection-size')),
        metadataDialog: Boolean(document.querySelector('#metadata-dialog')),
        googleSearchApi: typeof window.hires?.searchGoogle,
        collectionControlsVisible,
        albumGridCards,
        albumContextMenu,
        albumMetadataOpens,
        albumListRows,
        collectionSizeDisabledInList,
        artistListRows,
        titleMarqueeContainer: Boolean(document.querySelector('#now-title-wrap #now-title')),
        customTransport: Boolean(document.querySelector('#local-player .timeline')),
        transportAligned: Math.max(...centers) - Math.min(...centers) < 1,
        tabIndicatorWidth: getComputedStyle(document.querySelector('.view-tabs')).getPropertyValue('--tab-pill-width'),
        taskbarControls: ${taskbarControls},
        mediaShortcuts: ${mediaShortcutsRegistered}
      });
    })()`);
    console.log(`HIRES_SMOKE ${diagnostics}`);
    setTimeout(() => {
      mediaServer.stop();
      castController.destroy();
      app.exit(0);
    }, 250);
  }
}

ipcMain.handle("library:choose", async (event, kind?: unknown): Promise<LibraryResult> => {
  const parentWindow = BrowserWindow.fromWebContents(event.sender);
  const options: Electron.OpenDialogOptions = kind === "files"
    ? {
      title: nativeText("selectMusicFiles"),
      properties: ["openFile", "multiSelections"],
      filters: [{ name: nativeText("audioFiles"), extensions: ["flac", "wav", "wave", "mp3", "m4a", "aac", "ogg", "oga", "opus", "aif", "aiff", "alac"] }]
    }
    : { title: nativeText("selectMusicFolder"), properties: ["openDirectory"] };
  const selection = parentWindow
    ? await dialog.showOpenDialog(parentWindow, options)
    : await dialog.showOpenDialog(options);
  if (selection.canceled || selection.filePaths.length === 0) return getLibraryResult();
  return addLibraryEntries(selection.filePaths);
});

// Paths dropped from Finder. Only existing folders and supported audio files
// become library entries; anything else is ignored.
ipcMain.handle("library:add-paths", async (_event, paths: unknown): Promise<LibraryResult> => {
  if (!Array.isArray(paths)) return getLibraryResult();
  const entries: string[] = [];
  for (const path of paths.slice(0, 500)) {
    if (typeof path !== "string" || !isAbsolute(path)) continue;
    try {
      const details = await stat(path);
      if (details.isDirectory() || (details.isFile() && isAudioFilePath(path))) entries.push(path);
    } catch { /* Missing or unreadable paths are skipped. */ }
  }
  if (entries.length === 0) return getLibraryResult();
  const result = await addLibraryEntries(entries);
  result.addedTrackIds = result.tracks
    .filter((track) => {
      const filePath = mediaServer.resolveFile(track.localUrl);
      return filePath !== undefined && entries.some((entry) => isWithinOrSame(entry, resolve(filePath)));
    })
    .map((track) => track.id);
  return result;
});

// Entries already inside a library folder are not added again; that folder
// is refreshed instead so a newly copied file shows up at once.
async function addLibraryEntries(entries: string[]): Promise<LibraryResult> {
  const existing = preferences.getLibraryFolders();
  const covering = (entry: string) => existing.find((folder) => isWithinOrSame(folder, resolve(entry)));
  const added = entries.filter((entry) => !covering(entry));
  if (added.length > 0) {
    await preferences.setLibraryFolders([...existing, ...added]);
    libraryWatcher.setFolders(preferences.getLibraryFolders());
  }
  const refresh = new Set([...added, ...entries.flatMap((entry) => covering(entry) ?? [])]);
  return refreshLibraries([...refresh]);
}

function envelopeConsumer(value: unknown): EnvelopeConsumer {
  return value === "waveform" ? "waveform" : "colors";
}

function isWithinOrSame(folder: string, filePath: string): boolean {
  const relativePath = relative(resolve(folder), filePath);
  return relativePath === "" || (relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath));
}

ipcMain.handle("library:saved", async (): Promise<LibraryResult> => {
  return getLibraryResult();
});

ipcMain.handle("library:refresh", async (): Promise<LibraryResult> => {
  return refreshLibraries(preferences.getLibraryFolders());
});

ipcMain.handle("library:remove", async (_event, folder: string): Promise<LibraryResult> => {
  await preferences.removeLibraryFolder(folder);
  await libraryManager.remove(folder);
  libraryWatcher.setFolders(preferences.getLibraryFolders());
  return getLibraryResult();
});

ipcMain.handle("app:version", (): string => app.getVersion());

ipcMain.handle("app:can-uninstall", (): boolean => Boolean(resolveSquirrelUpdateExe()));

ipcMain.handle("app:uninstall", async (event): Promise<boolean> => {
  const updateExe = resolveSquirrelUpdateExe();
  if (!updateExe) return false;
  const parentWindow = BrowserWindow.fromWebContents(event.sender);
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    title: nativeText("uninstallFlacCast"),
    message: nativeText("confirmUninstall"),
    detail: nativeText("uninstallDetail"),
    buttons: [nativeText("cancel"), nativeText("uninstall")],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  };
  const result = parentWindow
    ? await dialog.showMessageBox(parentWindow, options)
    : await dialog.showMessageBox(options);
  if (result.response !== 1) return false;

  isQuitting = true;
  spawn(updateExe, ["--uninstall", "-s"], { detached: true, stdio: "ignore" }).unref();
  setTimeout(() => app.quit(), 150);
  return true;
});

ipcMain.handle("app:open-repository", async (): Promise<boolean> => {
  await shell.openExternal("https://github.com/vicemora97/flac-cast");
  return true;
});

function resolveSquirrelUpdateExe(): string | undefined {
  if (process.platform !== "win32" || !app.isPackaged) return undefined;
  const updateExe = resolve(dirname(process.execPath), "..", "Update.exe");
  return existsSync(updateExe) ? updateExe : undefined;
}

ipcMain.handle("app:open-project-page", async (_event, page: "license" | "privacy" | "code-signing"): Promise<boolean> => {
  const projectPages = {
    license: "https://github.com/vicemora97/flac-cast/blob/main/LICENSE",
    privacy: "https://github.com/vicemora97/flac-cast/blob/main/PRIVACY.md",
    "code-signing": "https://github.com/vicemora97/flac-cast/blob/main/docs/CODE_SIGNING_POLICY.md"
  } as const;
  const url = projectPages[page];
  if (!url) throw new Error("Unknown project page");
  await shell.openExternal(url);
  return true;
});

ipcMain.handle("app:search-google", async (_event, query: string): Promise<boolean> => {
  if (typeof query !== "string") throw new Error("Invalid search query");
  const normalized = query.trim().replace(/\s+/g, " ");
  if (!normalized || normalized.length > 240) throw new Error("Invalid search query");
  const url = new URL("https://www.google.com/search");
  url.searchParams.set("q", normalized);
  await shell.openExternal(url.toString());
  return true;
});

ipcMain.handle("lyrics:open-contribution", async (): Promise<boolean> => {
  await shell.openExternal("https://github.com/tranxuanthang/lrcget#download");
  return true;
});

ipcMain.handle("app:set-language", (_event, language: "en" | "es"): "en" | "es" => {
  appLanguage = language === "es" ? "es" : "en";
  for (const window of BrowserWindow.getAllWindows()) {
    if (window === miniPlayer) continue;
    updateTrayMenu(window);
    taskbarStateCache.delete(window.id);
    const state = taskbarPlaybackStates.get(window.id);
    if (state) setTaskbarButtons(window, state);
  }
  return appLanguage;
});

ipcMain.handle("track:reveal", (_event, localUrl: string): boolean => {
  const source = resolveLibraryTrack(localUrl);
  if (!source) throw new Error("La pista ya no pertenece a una biblioteca registrada");
  shell.showItemInFolder(source.filePath);
  return true;
});

ipcMain.handle("track:trash", async (event, localUrl: string, title: string, trackId: string): Promise<LibraryResult | undefined> => {
  const source = resolveLibraryTrack(localUrl);
  if (!source) throw new Error("La pista ya no pertenece a una biblioteca registrada");
  const parentWindow = BrowserWindow.fromWebContents(event.sender);
  const confirmation: Electron.MessageBoxOptions = {
    type: "warning",
    title: nativeText("deleteMusicFile"),
    message: nativeText("moveTrackToTrash", { title: title || nativeText("thisTrack") }),
    detail: `${nativeText("deleteOriginalDetail")}\n\n${source.filePath}`,
    buttons: [nativeText("cancel"), nativeText("moveToTrash")],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  };
  const firstChoice = parentWindow
    ? await dialog.showMessageBox(parentWindow, confirmation)
    : await dialog.showMessageBox(confirmation);
  if (firstChoice.response !== 1) return undefined;

  try {
    await shell.trashItem(source.filePath);
  } catch (trashError) {
    const permanentConfirmation: Electron.MessageBoxOptions = {
      type: "warning",
      title: nativeText("trashUnavailable"),
      message: nativeText("locationNoTrash"),
      detail: `${nativeText("nasPermanentDetail")}\n\n${source.filePath}\n\n${formatError(trashError)}`,
      buttons: [nativeText("cancel"), nativeText("deletePermanently")],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    };
    const secondChoice = parentWindow
      ? await dialog.showMessageBox(parentWindow, permanentConfirmation)
      : await dialog.showMessageBox(permanentConfirmation);
    if (secondChoice.response !== 1) return undefined;
    await unlink(source.filePath);
  }

  if (typeof trackId === "string") await preferences.removeTrackFromAllPlaylists(trackId);
  return refreshLibraries([source.libraryFolder]);
});

ipcMain.handle("ui:set-scale", (event, scale: number) => {
  const safeScale = Math.max(0.8, Math.min(1.5, Number.isFinite(scale) ? scale : 1));
  event.sender.setZoomFactor(safeScale);
  return safeScale;
});

ipcMain.handle("audio:cancel-analysis", (_event, consumer?: unknown) => audioEnvelopeService.cancel(envelopeConsumer(consumer)));
ipcMain.handle("audio:analyze", async (event, localUrl: string, consumer?: unknown) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window?.isVisible() || window.isMinimized()) return;
  const source = resolveLibraryTrack(localUrl);
  if (!source) return;
  // Prefer a prepared disk copy; otherwise this opt-in feature reads the source.
  const prepared = [...preparedCastTracks.values()].find((entry) => entry.sourcePath === source.filePath && existsSync(entry.filePath));
  const path = prepared?.filePath ?? source.filePath;
  const release = transcoder.holdFile(path);
  try { return await audioEnvelopeService.analyze(path, envelopeConsumer(consumer)); }
  finally { release(); }
});

ipcMain.handle("cast:devices", () => castController.listDevices());
ipcMain.handle("cast:state", async (_event, refreshVolume = true) => {
  const state = refreshVolume ? await castController.getFreshState() : castController.getState();
  syncActiveCastCache(state);
  return state;
});
ipcMain.on("cast:diagnostic", (_event, event: string, data?: Record<string, unknown>) => {
  castDiagnostics.record("renderer", String(event).slice(0, 80), data && typeof data === "object" ? data : {});
});
ipcMain.handle("cast:connect", async (_event, deviceId: string) => {
  if (preparedCastDeviceId !== deviceId) preparedCastTracks.clear();
  const state = await castController.connect(deviceId);
  preparedCastDeviceId = deviceId;
  return state;
});
ipcMain.handle("cast:track", (_event, track: CastTrack, startTimeSeconds?: number) => {
  const receiverHost = castController.getReceiverHost();
  const routedTrack = routeCastTrack(track, receiverHost, false);
  return castController.castTrack(routedTrack, startTimeSeconds);
});
ipcMain.handle("cast:queue", (_event, request: CastQueueRequest) => {
  upcomingCastTrackIds = request.tracks.slice(request.currentIndex + 1, request.currentIndex + 6).map((track) => track.id);
  protectUpcomingCastFiles();
  const receiverHost = castController.getReceiverHost();
  const tracks = request.tracks.map((track, index) => routeCastTrack(track, receiverHost, index !== request.currentIndex));
  return castController.castQueue({ ...request, tracks });
});
ipcMain.handle("cast:queue-update", (_event, request: CastQueueRequest) => {
  upcomingCastTrackIds = request.tracks.slice(request.currentIndex + 1, request.currentIndex + 6).map((track) => track.id);
  protectUpcomingCastFiles();
  const receiverHost = castController.getReceiverHost();
  const tracks = request.tracks.map((track, index) => routeCastTrack(track, receiverHost, index !== request.currentIndex));
  return castController.updateQueue({ ...request, tracks });
});
ipcMain.handle("cast:queue-modes", (_event, request: CastQueueRequest) => {
  const receiverHost = castController.getReceiverHost();
  const tracks = request.tracks.map((track, index) => routeCastTrack(track, receiverHost, index !== request.currentIndex));
  return castController.updateQueueModes({ ...request, tracks });
});
ipcMain.handle("cast:command", (_event, command: "play" | "pause", origin?: string) => castController.command(command, origin));
ipcMain.handle("cast:seek", (_event, seconds: number) => castController.seek(seconds));
ipcMain.handle("cast:volume", (_event, level: number) => castController.setVolume(level));
ipcMain.handle("cast:prewarm", async (_event, tracks: CastTrack[]): Promise<number> => {
  const generation = ++castPrewarmGeneration;
  upcomingCastTrackIds = tracks.slice(0, 5).map((track) => track.id);
  protectUpcomingCastFiles();
  let prepared = 0;
  for (const [index, track] of tracks.slice(0, 5).entries()) {
    if (generation !== castPrewarmGeneration || !castController.getState().connected) break;
    if (index > 0) await new Promise((resolve) => setTimeout(resolve, 250));
    if (generation !== castPrewarmGeneration) break;
    if (!track.castUrl) continue;
    const sourcePath = mediaServer.resolveFile(track.castUrl);
    if (!sourcePath) continue;
    try {
      if (track.fileExtension === ".flac" || track.contentType?.includes("flac")) {
        const startedAt = Date.now();
        const preferred = castController.getPreferredPrewarmDelivery(track);
        const targetBits: 16 | 24 = track.bitsPerSample && track.bitsPerSample > 16 ? 24 : 16;
        const targetRate = Math.max(8_000, Math.min(48_000, Math.round(track.sampleRate ?? 48_000)));
        if (preferred === "compatible") {
          const filePath = await transcoder.toCompatibleFlac(sourcePath, targetBits, targetRate);
          rememberPreparedCastTrack(track, sourcePath, filePath, "flac-compatible", targetBits, targetRate);
          mediaServer.register(filePath, castController.getReceiverHost(), { immutable: true });
        } else if (preferred === "wav") {
          const filePath = await transcoder.toWav(sourcePath, 16, track.sampleRate, targetRate);
          rememberPreparedCastTrack(track, sourcePath, filePath, "wav-lossless", 16, targetRate);
          mediaServer.register(filePath, castController.getReceiverHost(), { immutable: true });
        } else {
          const result = await transcoder.prepareFlac(sourcePath);
          rememberPreparedCastTrack(track, sourcePath, result.filePath, result.repacked ? "flac-repacked" : "flac-cached", track.bitsPerSample, track.sampleRate);
          mediaServer.register(result.filePath, castController.getReceiverHost(), { immutable: true });
        }
        console.info(`[cast:prewarm] ${track.id} ${preferred} ready in ${Date.now() - startedAt} ms`);
        prepared += 1;
      }
    } catch (error) {
      console.warn(`No se pudo precalentar ${track.title}`, error);
    }
  }
  return prepared;
});
ipcMain.handle("local:prepare-track", async (_event, track: CastTrack): Promise<string> => {
  const sourcePath = mediaServer.resolveFile(track.localUrl);
  if (!sourcePath) throw new Error("The local source file could not be resolved");
  const targetBits = track.bitsPerSample && track.bitsPerSample > 16 ? 24 : 16;
  const wavPath = await transcoder.toWav(sourcePath, targetBits, track.sampleRate);
  return mediaServer.register(wavPath).localUrl;
});
ipcMain.handle("cast:disconnect", () => {
  castPrewarmGeneration += 1;
  preparedCastTracks.clear();
  preparedCastDeviceId = undefined;
  transcoder.setActiveFile(undefined);
  return castController.disconnect();
});
ipcMain.handle("media:last-access", () => mediaServer.getLastMediaAccess());
ipcMain.handle("lyrics:get", (_event, track) => lyricsService.getSyncedLyrics(track));
ipcMain.on("playback:taskbar-state", (event, state: TaskbarPlaybackState) => {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (window) setTaskbarButtons(window, state);
});
ipcMain.on("mini-player:state", (event, value: unknown) => {
  if (!trayWindow || event.sender !== trayWindow.webContents) return;
  miniPlayerState = sanitizeMiniPlayerState(value);
  if (miniPlayer && !miniPlayer.isDestroyed()) miniPlayer.webContents.send("mini-player:state", miniPlayerState);
});
ipcMain.on("mini-player:command", (event, command: unknown) => {
  if (!miniPlayer || event.sender !== miniPlayer.webContents) return;
  if (command === "hide") miniPlayer.hide();
  else if (command === "open") {
    miniPlayer.hide();
    if (trayWindow) showTrayWindow(trayWindow);
  } else if ((command === "previous" || command === "toggle" || command === "next") && trayWindow && !trayWindow.isDestroyed()) {
    trayWindow.webContents.send("playback:taskbar-command", command);
  }
});
ipcMain.on("mini-player:request-seek", (event, seconds: unknown) => {
  if (!miniPlayer || event.sender !== miniPlayer.webContents) return;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return;
  if (trayWindow && !trayWindow.isDestroyed()) trayWindow.webContents.send("mini-player:seek", seconds);
});
ipcMain.handle("playlist:list", () => preferences.getPlaylists());
ipcMain.handle("playlist:create", async (_event, name: string) => {
  await preferences.createPlaylist(name);
  return preferences.getPlaylists();
});
ipcMain.handle("playlist:update", async (_event, id: string, changes: { name?: string; artworkDataUrl?: string | null }) => {
  await preferences.updatePlaylist(id, changes);
  return preferences.getPlaylists();
});
ipcMain.handle("playlist:choose-artwork", async (event): Promise<string | undefined> => {
  const parentWindow = BrowserWindow.fromWebContents(event.sender);
  const options: Electron.OpenDialogOptions = {
    title: nativeText("selectPlaylistArtwork"),
    properties: ["openFile"],
    filters: [{ name: nativeText("images"), extensions: ["png", "jpg", "jpeg"] }]
  };
  const selection = parentWindow
    ? await dialog.showOpenDialog(parentWindow, options)
    : await dialog.showOpenDialog(options);
  const imagePath = selection.filePaths[0];
  if (selection.canceled || !imagePath) return undefined;
  const source = nativeImage.createFromPath(imagePath);
  if (source.isEmpty()) throw new Error("No se pudo leer la imagen seleccionada");
  const size = source.getSize();
  const side = Math.min(size.width, size.height);
  const square = source.crop({
    x: Math.floor((size.width - side) / 2),
    y: Math.floor((size.height - side) / 2),
    width: side,
    height: side
  });
  return square.resize({ width: 512, height: 512, quality: "good" }).toDataURL();
});
ipcMain.handle("playlist:delete", async (_event, id: string) => {
  await preferences.deletePlaylist(id);
  return preferences.getPlaylists();
});
ipcMain.handle("playlist:add-track", async (_event, playlistId: string, trackId: string) => {
  await preferences.addTrackToPlaylist(playlistId, trackId);
  return preferences.getPlaylists();
});
ipcMain.handle("playlist:remove-track", async (_event, playlistId: string, trackId: string) => {
  await preferences.removeTrackFromPlaylist(playlistId, trackId);
  return preferences.getPlaylists();
});

app.on("second-instance", () => {
  const window = mainWindow();
  if (!window) return;
  miniPlayer?.hide();
  showTrayWindow(window);
});

if (hasSingleInstanceLock) app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  registerMediaShortcuts();
  preferences = new PreferencesStore(app.getPath("userData"));
  await preferences.load();
  libraryManager = new LibraryManager(app.getPath("userData"), mediaServer);
  if (preferences.getLibraryFolders().length === 0) {
    const recoveredFolders = await libraryManager.getCachedFolders();
    if (recoveredFolders.length > 0) await preferences.setLibraryFolders(recoveredFolders);
  }
  libraryWatcher = new LibraryWatcher((folder) => {
    void refreshLibraries([folder]).then((result) => {
      if (!result.changed) return;
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send("library:updated", result);
    }).catch((error) => console.warn("No se pudo actualizar la biblioteca observada", error));
  });
  libraryWatcher.setFolders(preferences.getLibraryFolders());
  await createWindow();
});
app.on("window-all-closed", () => {
  mediaServer.stop();
  castController.destroy();
  libraryWatcher?.destroy();
  if (process.platform !== "darwin") app.quit();
});
app.on("before-quit", () => { isQuitting = true; });
app.on("will-quit", () => { globalShortcut.unregisterAll(); });
// Dock icon: always the main window. The popover opens only from the menu bar icon.
app.on("activate", () => {
  const window = mainWindow();
  if (window) {
    miniPlayer?.hide();
    showTrayWindow(window);
  } else if (BrowserWindow.getAllWindows().every((candidate) => candidate === miniPlayer)) {
    void createWindow();
  }
});

function mainWindow(): BrowserWindow | undefined {
  return trayWindow && !trayWindow.isDestroyed() ? trayWindow : undefined;
}

function registerMediaShortcuts(): void {
  const shortcuts: Array<[string, PlaybackCommand]> = [
    ["MediaPlayPause", "toggle"],
    ["MediaNextTrack", "next"],
    ["MediaPreviousTrack", "previous"]
  ];
  const results = shortcuts.map(([accelerator, command]) => globalShortcut.register(accelerator, () => {
    mainWindow()?.webContents.send("playback:taskbar-command", command);
  }));
  mediaShortcutsRegistered = results.every(Boolean);
  if (!mediaShortcutsRegistered) {
    console.warn("Windows no entregó todas las teclas multimedia a Flac Cast; otra aplicación puede tenerlas registradas.");
  }
}

async function getLibraryResult(): Promise<LibraryResult> {
  const folders = preferences.getLibraryFolders();
  return {
    folder: folders[0],
    folders,
    tracks: await libraryManager.loadCached(folders)
  };
}

async function refreshLibraries(foldersToRefresh: string[]): Promise<LibraryResult> {
  setLibraryActivity(true);
  const folders = preferences.getLibraryFolders();
  const unavailableFolders: string[] = [];
  let changed = false;
  try {
    for (const folder of foldersToRefresh.filter((item) => folders.some((folder) => sameFolder(folder, item)))) {
      try {
        const refresh = await libraryManager.refresh(folder);
        changed ||= refresh.changed;
      } catch (error) {
        if (error instanceof LibraryUnavailableError) unavailableFolders.push(folder);
        else throw error;
      }
    }
    return {
      folder: folders[0],
      folders,
      tracks: await libraryManager.loadCached(folders),
      cacheUsed: unavailableFolders.length > 0,
      unavailableFolders,
      changed,
      refreshWarning: unavailableFolders.length > 0 ? "Algunas bibliotecas no están disponibles; se muestra su índice guardado" : undefined
    };
  } finally {
    setLibraryActivity(false);
  }
}

function setLibraryActivity(active: boolean): void {
  libraryActivityCount = Math.max(0, libraryActivityCount + (active ? 1 : -1));
  const isActive = libraryActivityCount > 0;
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send("library:activity", isActive);
}

function sameFolder(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, "").localeCompare(b.replace(/[\\/]+$/, ""), undefined, { sensitivity: "accent" }) === 0;
}

function rememberPreparedCastTrack(
  track: CastTrack,
  sourcePath: string,
  filePath: string,
  deliveryMode: CastDeliveryMode,
  bits?: number,
  sampleRate?: number
): void {
  preparedCastTracks.delete(track.id);
  preparedCastTracks.set(track.id, { sourcePath, filePath, deliveryMode, bits, sampleRate });
  protectUpcomingCastFiles();
  while (preparedCastTracks.size > 16) {
    const oldestTrackId = preparedCastTracks.keys().next().value;
    if (typeof oldestTrackId !== "string") break;
    preparedCastTracks.delete(oldestTrackId);
  }
}

function protectUpcomingCastFiles(): void {
  transcoder.setUpcomingFiles(upcomingCastTrackIds.flatMap((id) => preparedCastTracks.get(id)?.filePath ?? []));
}

function routeCastTrack(track: CastTrack, receiverHost: string | undefined, usePrepared: boolean): CastTrack {
  const originalCastUrl = mediaServer.routeForReceiver(track.castUrl, receiverHost);
  const routed: CastTrack = {
    ...track,
    castUrl: originalCastUrl,
    castArtworkUrl: mediaServer.routeForReceiver(track.castArtworkUrl, receiverHost),
    castDeliveryMode: track.fileExtension === ".flac" || track.contentType?.includes("flac") ? "flac-original" : "original",
    castDeliveryBits: track.bitsPerSample,
    castDeliverySampleRate: track.sampleRate
  };
  if (!usePrepared || !track.castUrl) return routed;

  const sourcePath = mediaServer.resolveFile(track.castUrl);
  if (sourcePath && (track.fileExtension === ".flac" || track.contentType?.includes("flac"))) {
    routed.castUrl = mediaServer.register(sourcePath, receiverHost, { sanitizeFlac: true }).castUrl;
  }
  // Only publish cache URLs for the bounded protected look-ahead window.
  // Later items retain a stable source route even when cache files are evicted.
  if (!upcomingCastTrackIds.includes(track.id)) return routed;
  const prepared = preparedCastTracks.get(track.id);
  if (!sourcePath || prepared?.sourcePath !== sourcePath) return routed;
  if (!existsSync(prepared.filePath)) {
    preparedCastTracks.delete(track.id);
    return routed;
  }
  const endpoint = mediaServer.register(prepared.filePath, receiverHost, { immutable: true });
  if (!endpoint.castUrl) return routed;
  return {
    ...routed,
    castUrl: endpoint.castUrl,
    contentType: prepared.deliveryMode === "wav-lossless" ? "audio/wav" : "audio/flac",
    fileExtension: prepared.deliveryMode === "wav-lossless" ? ".wav" : ".flac",
    castDeliveryMode: prepared.deliveryMode,
    castDeliveryBits: prepared.bits,
    castDeliverySampleRate: prepared.sampleRate
  };
}

function syncActiveCastCache(state: { connected: boolean; currentTrackId?: string; deliveryMode?: CastDeliveryMode }): void {
  if (!state.connected) {
    transcoder.setActiveFile(undefined);
    return;
  }
  // Original-quality FLAC may still be a prepared file. Protect it after
  // a native queue transition moves it out of the upcoming window.
  const prepared = state.currentTrackId ? preparedCastTracks.get(state.currentTrackId) : undefined;
  transcoder.setActiveFile(prepared && existsSync(prepared.filePath) ? prepared.filePath : undefined);
}

function resolveLibraryTrack(localUrl: string): { filePath: string; libraryFolder: string } | undefined {
  if (typeof localUrl !== "string") return undefined;
  const registeredFile = mediaServer.resolveFile(localUrl);
  if (!registeredFile) return undefined;
  const filePath = resolve(registeredFile);
  for (const libraryFolder of preferences.getLibraryFolders()) {
    const folderPath = resolve(libraryFolder);
    const pathWithinFolder = relative(folderPath, filePath);
    if (filePath === folderPath) return { filePath, libraryFolder };
    if (pathWithinFolder && pathWithinFolder !== ".." && !pathWithinFolder.startsWith(`..${sep}`) && !isAbsolute(pathWithinFolder)) {
      return { filePath, libraryFolder };
    }
  }
  return undefined;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setTaskbarButtons(window: BrowserWindow, state: TaskbarPlaybackState): boolean {
  if (process.platform !== "win32" || window.isDestroyed()) return false;
  taskbarPlaybackStates.set(window.id, state);
  const signature = JSON.stringify(state);
  if (taskbarStateCache.get(window.id) === signature) return true;
  const assets = join(app.getAppPath(), "assets");
  const icon = (fileName: string) => {
    let image = taskbarIconCache.get(fileName);
    if (!image) {
      image = nativeImage.createFromPath(join(assets, fileName));
      taskbarIconCache.set(fileName, image);
    }
    return image;
  };
  const send = (command: PlaybackCommand) => {
    if (!window.isDestroyed()) window.webContents.send("playback:taskbar-command", command);
  };
  const applied = window.setThumbarButtons([
    {
      tooltip: nativeText("previousTrack"),
      icon: icon("thumbar-previous.png"),
      flags: state.canGoPrevious ? [] : ["disabled"],
      click: () => send("previous")
    },
    {
      tooltip: state.isPlaying ? nativeText("pause") : nativeText("play"),
      icon: icon(state.isPlaying ? "thumbar-pause.png" : "thumbar-play.png"),
      flags: state.hasTrack ? [] : ["disabled"],
      click: () => send("toggle")
    },
    {
      tooltip: nativeText("nextTrack"),
      icon: icon("thumbar-next.png"),
      flags: state.canGoNext ? [] : ["disabled"],
      click: () => send("next")
    }
  ]);
  if (applied) taskbarStateCache.set(window.id, signature);
  if (!applied) console.warn("Windows rechazó la actualización de los controles de la barra de tareas");
  return applied;
}

function createTray(window: BrowserWindow): void {
  if (tray) {
    updateTrayMenu(window);
    return;
  }
  tray = new Tray(createTrayIcon());
  tray.setToolTip("Flac Cast");
  updateTrayMenu(window);
  if (process.platform === "darwin") miniPlayer = createMiniPlayer();
}

/**
 * The menu bar needs a small template image (macOS tints it for light and dark
 * menu bars); the 512 px app icon would be drawn at full size. Other platforms
 * keep the app icon.
 */
function createTrayIcon(): Electron.NativeImage {
  if (process.platform !== "darwin") return nativeImage.createFromPath(join(app.getAppPath(), "assets", "icon.png"));
  const scale = 2;
  const size = 18 * scale;
  const bitmap = Buffer.alloc(size * size * 4);
  // The app icon's five bars, by height.
  const heights = [0.44, 0.69, 0.9, 0.57, 0.4];
  const barWidth = 4;
  const pitch = 7;
  const left = Math.floor((size - (heights.length * pitch - (pitch - barWidth))) / 2);
  heights.forEach((fraction, bar) => {
    const height = Math.round(fraction * size);
    const top = Math.round((size - height) / 2);
    const x0 = left + bar * pitch;
    for (let y = top; y < top + height; y += 1) {
      for (let x = x0; x < x0 + barWidth; x += 1) {
        const cap = (y === top || y === top + height - 1) && (x === x0 || x === x0 + barWidth - 1);
        if (!cap) bitmap.writeUInt32LE(0xff000000, (y * size + x) * 4);
      }
    }
  });
  const image = nativeImage.createFromBitmap(bitmap, { width: size, height: size, scaleFactor: scale });
  image.setTemplateImage(true);
  return image;
}

function createMiniPlayer(): BrowserWindow {
  const popover = new BrowserWindow({
    width: 340,
    height: 138,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: "#1c1c1f",
    webPreferences: {
      preload: join(__dirname, "mini-preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  popover.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  popover.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  popover.webContents.on("will-navigate", (event) => event.preventDefault());
  popover.webContents.on("did-finish-load", () => {
    if (miniPlayerState) popover.webContents.send("mini-player:state", miniPlayerState);
  });
  // Like a menu: any click elsewhere closes it.
  popover.on("blur", () => {
    if (!popover.isVisible()) return;
    popover.hide();
    miniPlayerHiddenAt = Date.now();
  });
  popover.on("closed", () => {
    if (miniPlayer === popover) miniPlayer = undefined;
  });
  void popover.loadFile(join(__dirname, "../renderer/mini.html"));
  return popover;
}

function toggleMiniPlayer(): void {
  if (!tray) return;
  if (!miniPlayer || miniPlayer.isDestroyed()) miniPlayer = createMiniPlayer();
  // A click on the tray icon blurs the open popover first; that click closes it.
  if (miniPlayer.isVisible() || Date.now() - miniPlayerHiddenAt < 250) {
    miniPlayer.hide();
    return;
  }
  const icon = tray.getBounds();
  const { width, height } = miniPlayer.getBounds();
  const area = screen.getDisplayMatching(icon).workArea;
  const x = Math.min(Math.max(icon.x + icon.width / 2 - width / 2, area.x + 8), area.x + area.width - width - 8);
  const y = Math.min(Math.max(icon.y + icon.height + 6, area.y + 6), area.y + area.height - height - 8);
  miniPlayer.setPosition(Math.round(x), Math.round(y));
  if (miniPlayerState) miniPlayer.webContents.send("mini-player:state", miniPlayerState);
  miniPlayer.show();
  miniPlayer.focus();
}

function showTrayWindow(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  window.show();
  if (window.isMinimized()) window.restore();
  window.focus();
}

function sanitizeMiniPlayerState(value: unknown): MiniPlayerState {
  const input = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const text = (item: unknown) => typeof item === "string" && item.trim() ? item.slice(0, 300) : undefined;
  const seconds = (item: unknown) => typeof item === "number" && Number.isFinite(item) && item > 0 ? item : 0;
  const artworkUrl = text(input.artworkUrl);
  return {
    hasTrack: input.hasTrack === true,
    isPlaying: input.isPlaying === true,
    canGoPrevious: input.canGoPrevious === true,
    canGoNext: input.canGoNext === true,
    title: text(input.title),
    artist: text(input.artist),
    // Only the local media server's artwork; the popover's CSP allows nothing else.
    artworkUrl: artworkUrl && /^http:\/\/127\.0\.0\.1:\d+\//.test(artworkUrl) ? artworkUrl : undefined,
    currentTime: seconds(input.currentTime),
    duration: seconds(input.duration),
    theme: input.theme === "lime" ? "lime" : "graphite",
    font: text(input.font),
    language: input.language === "es" ? "es" : "en"
  };
}

function updateTrayMenu(window: BrowserWindow): void {
  if (!tray) return;
  trayWindow = window;
  const showWindow = () => showTrayWindow(window);
  const menu = Menu.buildFromTemplate([
    { label: nativeText("openFlacCast"), click: showWindow },
    { type: "separator" },
    {
      label: nativeText("quit"),
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
  tray.removeAllListeners("click");
  tray.removeAllListeners("right-click");
  if (process.platform === "darwin") {
    // macOS: click opens the player popover, right click the menu.
    tray.setContextMenu(null);
    tray.on("click", toggleMiniPlayer);
    tray.on("right-click", () => tray?.popUpContextMenu(menu));
  } else {
    tray.setContextMenu(menu);
    tray.on("click", showWindow);
  }
}

type NativeTextKey = "selectMusicFolder" | "selectMusicFiles" | "audioFiles" | "deleteMusicFile" | "moveTrackToTrash" | "thisTrack" | "deleteOriginalDetail"
  | "cancel" | "moveToTrash" | "trashUnavailable" | "locationNoTrash" | "nasPermanentDetail" | "deletePermanently"
  | "selectPlaylistArtwork" | "images" | "previousTrack" | "nextTrack" | "pause" | "play" | "openFlacCast" | "quit"
  | "uninstallFlacCast" | "confirmUninstall" | "uninstallDetail" | "uninstall";

function nativeText(key: NativeTextKey, variables: Record<string, string> = {}): string {
  const english: Record<NativeTextKey, string> = {
    selectMusicFolder: "Select a music folder", selectMusicFiles: "Select songs", audioFiles: "Audio", deleteMusicFile: "Delete music file", moveTrackToTrash: "Move “{title}” to the Recycle Bin?",
    thisTrack: "this track", deleteOriginalDetail: "This deletes the original file, not only its Flac Cast entry.", cancel: "Cancel",
    moveToTrash: "Move to Recycle Bin", trashUnavailable: "The Recycle Bin is unavailable",
    locationNoTrash: "This location cannot move the file to the Recycle Bin.",
    nasPermanentDetail: "This commonly occurs with network or NAS folders. If you continue, the file will be deleted permanently.",
    deletePermanently: "Delete permanently", selectPlaylistArtwork: "Select playlist artwork", images: "Images",
    previousTrack: "Previous track", nextTrack: "Next track", pause: "Pause", play: "Play", openFlacCast: "Open Flac Cast", quit: "Quit",
    uninstallFlacCast: "Uninstall Flac Cast", confirmUninstall: "Uninstall Flac Cast from this PC?",
    uninstallDetail: "Playback will stop and Windows will remove the application. Your music files will not be modified.", uninstall: "Uninstall"
  };
  const spanish: Record<NativeTextKey, string> = {
    selectMusicFolder: "Selecciona tu carpeta de música", selectMusicFiles: "Selecciona canciones", audioFiles: "Audio", deleteMusicFile: "Eliminar archivo de música", moveTrackToTrash: "¿Mover “{title}” a la Papelera?",
    thisTrack: "esta canción", deleteOriginalDetail: "Se eliminará el archivo original, no solo su entrada en Flac Cast.", cancel: "Cancelar",
    moveToTrash: "Mover a la Papelera", trashUnavailable: "La Papelera no está disponible",
    locationNoTrash: "Esta ubicación no permite mover el archivo a la Papelera.",
    nasPermanentDetail: "Esto suele ocurrir con carpetas de red o NAS. Si continúas, el archivo se eliminará permanentemente.",
    deletePermanently: "Eliminar permanentemente", selectPlaylistArtwork: "Selecciona una portada para la playlist", images: "Imágenes",
    previousTrack: "Canción anterior", nextTrack: "Canción siguiente", pause: "Pausar", play: "Reproducir", openFlacCast: "Abrir Flac Cast", quit: "Salir",
    uninstallFlacCast: "Desinstalar Flac Cast", confirmUninstall: "¿Desinstalar Flac Cast de este PC?",
    uninstallDetail: "La reproducción se detendrá y Windows eliminará la aplicación. Tus archivos de música no serán modificados.", uninstall: "Desinstalar"
  };
  return Object.entries(variables).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, value),
    (appLanguage === "es" ? spanish : english)[key]
  );
}
