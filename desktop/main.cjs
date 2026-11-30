const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  globalShortcut,
  ipcMain,
  nativeImage,
  net,
  powerMonitor,
  protocol,
  screen,
  shell,
} = require("electron");
const crypto = require("crypto");
const { execFile, execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { initUpdater } = require("./updater.cjs");
const { initLauncher, openUrlInChromeProfile } = require("./launcher.cjs");

const APP_SCHEME = "app";
const APP_HOST = "launchpad";
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
const DEV_URL = process.env.LAUNCHPAD_DEV_URL || "";
const IS_SMOKE_TEST = process.env.LAUNCHPAD_SMOKE_TEST === "1";

const IS_KDE_LINUX =
  process.platform === "linux" &&
  (process.env.XDG_CURRENT_DESKTOP || "").toUpperCase().includes("KDE");

if (IS_SMOKE_TEST) {
  app.setPath("userData", path.join(os.tmpdir(), `launchpad-smoke-${process.pid}`));
}

app.setName("LaunchPad");

if (process.platform === "win32") {
  app.setAppUserModelId("com.launchpad.aggregator");
}

if (!IS_SMOKE_TEST) {
  // Keep the hidden launcher renderer warm across hours of idle, window occlusion, and
  // macOS App Nap so reopening is instant and Firebase sync never stalls or reloads from 0.
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.commandLine.appendSwitch("disable-background-timer-throttling");
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
}

// Acquire single-instance lock BEFORE any KDE XWayland relaunch so clicking the OS app icon
// while LaunchPad is already running notifies the live process immediately without booting twice.
const hasLock = IS_SMOKE_TEST ? true : app.requestSingleInstanceLock();
if (!hasLock) {
  app.exit(0);
}

// On KDE Plasma Wayland, running through XWayland (--ozone-platform=x11) enables:
// 1. Native 60 FPS GPU KWin Gaussian blur behind the window (_KDE_NET_WM_BLUR_BEHIND_REGION)
// 2. Reliable global shortcuts (Alt+Space) across all apps
// 3. Exact active-monitor centering via KWin
const NEEDS_KDE_X11_RELAUNCH =
  hasLock &&
  !IS_SMOKE_TEST &&
  IS_KDE_LINUX &&
  Boolean(process.env.DISPLAY) &&
  process.env.XDG_SESSION_TYPE === "wayland" &&
  process.env.LAUNCHPAD_X11_RELAUNCHED !== "1" &&
  !process.argv.some((a) => a.startsWith("--ozone-platform=x11"));

if (NEEDS_KDE_X11_RELAUNCH) {
  try {
    app.releaseSingleInstanceLock();
  } catch {
    // ignore
  }
  process.env.ELECTRON_OZONE_PLATFORM_HINT = "x11";
  process.env.LAUNCHPAD_X11_RELAUNCHED = "1";
  app.relaunch({
    args: [...process.argv.slice(1), "--ozone-platform=x11"],
  });
  app.exit(0);
}

const USING_X11_ON_LINUX =
  process.platform === "linux" &&
  Boolean(process.env.DISPLAY) &&
  (process.env.XDG_SESSION_TYPE === "x11" ||
    process.env.ELECTRON_OZONE_PLATFORM_HINT === "x11" ||
    process.argv.some((a) => a.startsWith("--ozone-platform=x11")));

const HAS_KDE_NATIVE_BLUR = IS_KDE_LINUX && USING_X11_ON_LINUX;
const IS_KDE_WAYLAND =
  IS_KDE_LINUX && process.env.XDG_SESSION_TYPE === "wayland";

const DIST_DIR = path.resolve(__dirname, "..", "dist");
const PRELOAD_PATH = path.join(__dirname, "preload.cjs");
const ICON_PATH = path.join(__dirname, "assets", "icon.png");

const LAUNCHER_DEFAULT_WIDTH = 860;
const LAUNCHER_DEFAULT_HEIGHT = 560;

// Register privileged local protocol so local UI runs under a secure origin
// (enabling IndexedDB Firebase Auth persistence, localStorage, Clipboard, and Fetch APIs)
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

let mainWindow = null;
let tray = null;
let updaterController = null;
let isQuitting = false;
let isRecreatingWindow = false;
let autoHidePauseCount = 0;
let registeredShortcut = null;
let shortcutError = null;
let kwinCursorPlacementActive = false;
let lastBlurredAt = 0;
let lastHiddenByBlurAt = 0;

function getLinuxPidFilePath() {
  if (process.platform !== "linux") return null;
  const runtimeDir = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  let uid = "user";
  try {
    uid = String(os.userInfo().uid);
  } catch {
    // ignore
  }
  return path.join(runtimeDir, `launchpad-${uid}.pid`);
}

function writeLinuxPidFile() {
  if (IS_SMOKE_TEST || process.platform !== "linux") return;
  const pidFile = getLinuxPidFilePath();
  if (!pidFile) return;
  try {
    fs.writeFileSync(pidFile, String(process.pid), { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    console.warn("Could not write Linux PID file:", err?.message || err);
  }
}

function removeLinuxPidFile() {
  if (IS_SMOKE_TEST || process.platform !== "linux") return;
  const pidFile = getLinuxPidFilePath();
  if (!pidFile) return;
  try {
    if (fs.existsSync(pidFile)) {
      const stored = fs.readFileSync(pidFile, "utf8").trim();
      if (stored === String(process.pid)) {
        fs.unlinkSync(pidFile);
      }
    }
  } catch {
    // ignore
  }
}

const KWIN_PLACEMENT_PLUGIN = "launchpad_cursor_placement";
const KWIN_REPOSITION_PLUGIN = "launchpad_cursor_reposition";

function runKwinScriptingCall(method, args = [], { async: isAsync = false } = {}) {
  const gdbusArgs = [
    "call",
    "--session",
    "--dest",
    "org.kde.KWin",
    "--object-path",
    "/Scripting",
    "--method",
    `org.kde.kwin.Scripting.${method}`,
    ...args,
  ];
  const qdbusArgs = [
    "org.kde.KWin",
    "/Scripting",
    `org.kde.kwin.Scripting.${method}`,
    ...args,
  ];

  const isOutputOk = (out) => {
    const trimmed = String(out || "").trim();
    if (method === "loadScript") {
      const m = /-?\d+/.exec(trimmed);
      return m ? parseInt(m[0], 10) >= 0 : false;
    }
    return true;
  };

  if (isAsync) {
    return new Promise((resolve) => {
      execFile("gdbus", gdbusArgs, { encoding: "utf8", timeout: 1500 }, (err, stdout) => {
        if (!err) {
          resolve(isOutputOk(stdout));
          return;
        }
        execFile("qdbus6", qdbusArgs, { encoding: "utf8", timeout: 1500 }, (err2, stdout2) => {
          resolve(!err2 && isOutputOk(stdout2));
        });
      });
    });
  }

  try {
    const out = execFileSync("gdbus", gdbusArgs, { encoding: "utf8", timeout: 1500 });
    return isOutputOk(out);
  } catch {
    try {
      const out = execFileSync("qdbus6", qdbusArgs, { encoding: "utf8", timeout: 1500 });
      return isOutputOk(out);
    } catch {
      return false;
    }
  }
}

function buildKwinPlaceFunctionSource(targetPid) {
  return `
  var TARGET_PID = ${targetPid};
  function isLaunchPadWindow(w) {
    if (!w || w.pid !== TARGET_PID) return false;
    if (w.popupWindow || w.tooltip || w.dock || w.desktopWindow || w.menu || w.dialog) return false;
    if (typeof w.normalWindow === "boolean" && !w.normalWindow) return false;
    var cap = String(w.caption || "");
    if (cap && cap.indexOf("LaunchPad") === -1) return false;
    return true;
  }
  function placeLaunchPadWindow(w) {
    if (!isLaunchPadWindow(w)) return;
    var p = workspace.cursorPos;
    if (!p) return;
    var scr = typeof workspace.screenAt === "function" ? workspace.screenAt(p) : null;
    if (!scr && workspace.activeScreen) scr = workspace.activeScreen;
    if (!scr) return;
    var area = workspace.clientArea(KWin.MaximizeArea, scr, workspace.currentDesktop);
    if (!area || area.width <= 0 || area.height <= 0) return;
    var cap = String(w.caption || "");
    var isLauncher = Boolean(w.noBorder) || cap === "LaunchPad";
    var minW = isLauncher ? 640 : 760;
    var minH = isLauncher ? 440 : 520;
    var curW = Math.round(w.width) || (isLauncher ? 860 : 1280);
    var curH = Math.round(w.height) || (isLauncher ? 560 : 820);
    var ww = Math.min(curW, Math.max(minW, Math.round(area.width) - 48));
    var hh = Math.min(curH, Math.max(minH, Math.round(area.height) - 64));
    var tx = Math.round(area.x + (area.width - ww) / 2);
    var ty = Math.round(area.y + (area.height - hh) / (isLauncher ? 2.25 : 2));
    if (typeof w.frameGeometry !== "undefined") {
      w.frameGeometry = { x: tx, y: ty, width: ww, height: hh };
    } else if (typeof w.geometry !== "undefined") {
      w.geometry = { x: tx, y: ty, width: ww, height: hh };
    }
  }
`;
}

/**
 * On KDE Plasma Wayland with XWayland (--ozone-platform=x11), X11's pointer API
 * (screen.getCursorScreenPoint / xdotool) stays stale whenever the mouse is over
 * native Wayland apps or the desktop. Registering a lightweight KWin script lets
 * KWin itself place LaunchPad synchronously on workspace.screenAt(workspace.cursorPos)
 * at the exact moment the window maps (0 ms latency, zero wrong-monitor flicker).
 */
function installKwinCursorPlacement() {
  if (!IS_KDE_WAYLAND || IS_SMOKE_TEST) return false;
  try {
    const scriptPath = path.join(app.getPath("userData"), "kwin-cursor-placement.js");
    const source = `(function () {
${buildKwinPlaceFunctionSource(process.pid)}
  if (workspace.windowAdded && typeof workspace.windowAdded.connect === "function") {
    workspace.windowAdded.connect(placeLaunchPadWindow);
  } else if (workspace.clientAdded && typeof workspace.clientAdded.connect === "function") {
    workspace.clientAdded.connect(placeLaunchPadWindow);
  }
})();
`;
    fs.writeFileSync(scriptPath, source, "utf8");
    runKwinScriptingCall("unloadScript", [KWIN_PLACEMENT_PLUGIN]);
    const loaded = runKwinScriptingCall("loadScript", [scriptPath, KWIN_PLACEMENT_PLUGIN]);
    const started = loaded && runKwinScriptingCall("start");
    kwinCursorPlacementActive = Boolean(started);
    return kwinCursorPlacementActive;
  } catch (err) {
    console.warn("Could not install KWin cursor placement helper:", err?.message || err);
    kwinCursorPlacementActive = false;
    return false;
  }
}

function uninstallKwinCursorPlacement() {
  if (!IS_KDE_WAYLAND || IS_SMOKE_TEST) return;
  try {
    runKwinScriptingCall("unloadScript", [KWIN_PLACEMENT_PLUGIN]);
    runKwinScriptingCall("unloadScript", [KWIN_REPOSITION_PLUGIN]);
  } catch {
    // ignore
  }
  kwinCursorPlacementActive = false;
}

/**
 * Repositions an already-visible LaunchPad window on KDE Wayland to the monitor
 * currently under the live Wayland cursor (used when autoHideOnBlur is disabled
 * and the window is already mapped on another monitor).
 */
async function repositionVisibleKwinWindowToCursor() {
  if (!IS_KDE_WAYLAND || IS_SMOKE_TEST) return false;
  try {
    const scriptPath = path.join(app.getPath("userData"), "kwin-cursor-reposition.js");
    const source = `(function () {
${buildKwinPlaceFunctionSource(process.pid)}
  var list = typeof workspace.windowList === "function"
    ? workspace.windowList()
    : (typeof workspace.clientList === "function" ? workspace.clientList() : []);
  for (var i = 0; i < list.length; i++) {
    placeLaunchPadWindow(list[i]);
  }
})();
`;
    fs.writeFileSync(scriptPath, source, "utf8");
    await runKwinScriptingCall("unloadScript", [KWIN_REPOSITION_PLUGIN], { async: true });
    const loaded = await runKwinScriptingCall(
      "loadScript",
      [scriptPath, KWIN_REPOSITION_PLUGIN],
      { async: true }
    );
    if (loaded) {
      await runKwinScriptingCall("start", [], { async: true });
      setTimeout(() => {
        void runKwinScriptingCall("unloadScript", [KWIN_REPOSITION_PLUGIN], { async: true });
      }, 150);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

// --- Desktop Preferences Persistence ---

function getDesktopPrefsPath() {
  return path.join(app.getPath("userData"), "desktop-prefs.json");
}

function isWindows11() {
  if (process.platform !== "win32") return false;
  try {
    const parts = os.release().split(".");
    const build = parseInt(parts[2] || "0", 10);
    return build >= 22000;
  } catch {
    return false;
  }
}

function hasNativeOsBlur() {
  return process.platform === "darwin" || isWindows11() || HAS_KDE_NATIVE_BLUR;
}

/**
 * Builds an exact 15-rectangle (60 cardinals, <= 64 xprop limit) rounded-corner
 * blur region so KWin GPU-blurs ONLY inside the rounded glass card.
 */
function buildRoundedBlurRegion(w, h, radius = 22) {
  const rad = Math.min(radius, Math.floor(w / 2), Math.floor(h / 2));
  const steps = 7;
  const rects = [];

  for (let i = 0; i < steps; i++) {
    const y0 = Math.round((i * rad) / steps);
    const y1 = Math.round(((i + 1) * rad) / steps);
    const bandH = Math.max(1, y1 - y0);
    const yMid = rad - (y0 + bandH / 2);
    const dx = Math.ceil(rad - Math.sqrt(Math.max(0, rad * rad - yMid * yMid)));
    rects.push(dx, y0, Math.max(1, w - dx * 2), bandH);
  }

  rects.push(0, rad, w, Math.max(1, h - rad * 2));

  for (let i = 0; i < steps; i++) {
    const y0 = Math.round((i * rad) / steps);
    const y1 = Math.round(((i + 1) * rad) / steps);
    const bandH = Math.max(1, y1 - y0);
    const yMid = y0 + bandH / 2;
    const dx = Math.ceil(rad - Math.sqrt(Math.max(0, rad * rad - yMid * yMid)));
    rects.push(dx, h - rad + y0, Math.max(1, w - dx * 2), bandH);
  }

  return rects.join(",");
}

function applyKdeBlurRegion(win) {
  if (!HAS_KDE_NATIVE_BLUR || !win || win.isDestroyed()) return;
  if (desktopPrefs?.windowMode !== "launcher") return;
  try {
    const buf = win.getNativeWindowHandle();
    if (!buf || buf.length < 4) return;
    const xid = buf.readUInt32LE(0);
    if (!xid || xid <= 1) return;

    const [w, h] = win.getContentSize();
    const region = buildRoundedBlurRegion(w, h, 22);
    execFile(
      "xprop",
      [
        "-id",
        String(xid),
        "-f",
        "_KDE_NET_WM_BLUR_BEHIND_REGION",
        "32c",
        "-set",
        "_KDE_NET_WM_BLUR_BEHIND_REGION",
        region,
      ],
      (err) => {
        if (err) {
          console.warn("Could not apply KWin blur region:", err.message);
        }
      }
    );
  } catch (err) {
    console.warn("applyKdeBlurRegion failed:", err?.message || err);
  }
}

function sanitizeLocalProfileRef(raw) {
  if (!raw || typeof raw !== "object") return null;
  const mode = raw.mode === "system" || raw.mode === "profile" || raw.mode === "auto" ? raw.mode : null;
  if (!mode) return null;
  const clean = { mode };
  if (typeof raw.browserId === "string" && raw.browserId.trim()) clean.browserId = raw.browserId.trim();
  if (typeof raw.browserName === "string" && raw.browserName.trim()) clean.browserName = raw.browserName.trim();
  if (typeof raw.directory === "string" && raw.directory.trim()) clean.directory = raw.directory.trim();
  if (typeof raw.name === "string" && raw.name.trim()) clean.name = raw.name.trim();
  if (typeof raw.email === "string" && raw.email.trim()) clean.email = raw.email.trim();
  return clean;
}

function sanitizeLocalProfileMap(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || "").trim();
    if (!key) continue;
    const clean = sanitizeLocalProfileRef(v);
    if (clean) out[key] = clean;
  }
  return out;
}

function getDefaultDesktopPrefs() {
  return {
    windowMode: "launcher", // "launcher" (floating Spotlight/Apps glass panel) | "window" (standard window)
    shortcut: process.platform === "darwin" ? "Option+Space" : "Alt+Space",
    autoHideOnBlur: true,
    autoHideOnLaunch: true,
    openAtLogin: false,
    glassOpacity: hasNativeOsBlur() ? 0.34 : 0.62,
    preferredBrowserId: null, // null = OS default browser; or "chrome", "brave", "edge", "arc", "vivaldi", "chromium"
    localSpaceProfiles: {},
    localLinkProfiles: {},
  };
}

function normalizeShortcutAccelerator(raw) {
  if (typeof raw !== "string") return "";
  let s = raw.trim();
  if (!s) return "";
  // Support macOS glyphs or friendly aliases if typed manually
  s = s
    .replace(/⌘/g, "Command+")
    .replace(/⌥/g, "Option+")
    .replace(/⌃/g, "Control+")
    .replace(/⇧/g, "Shift+")
    .replace(/\bOpt\b/gi, "Option")
    .replace(/\bCmd\b/gi, "Command")
    .replace(/\bCtrl\b/gi, "Control")
    .replace(/\+\+/g, "+")
    .replace(/^\+|\+$/g, "");
  return s;
}

function formatTrayShortcutHint(accelerator) {
  if (!accelerator) return "";
  if (process.platform === "darwin") {
    return accelerator
      .replace(/CommandOrControl/gi, "⌘")
      .replace(/Command|Cmd|Super|Meta/gi, "⌘")
      .replace(/Control|Ctrl/gi, "⌃")
      .replace(/Shift/gi, "⇧")
      .replace(/Option|Alt/gi, "⌥")
      .replace(/\+/g, "");
  }
  return accelerator.replace(/CommandOrControl/gi, "Ctrl").replace(/Control/gi, "Ctrl");
}

function loadDesktopPrefs() {
  const defaults = getDefaultDesktopPrefs();
  try {
    const raw = fs.readFileSync(getDesktopPrefsPath(), "utf8");
    const parsed = JSON.parse(raw);
    const parsedOpacity =
      typeof parsed.glassOpacity === "number" && Number.isFinite(parsed.glassOpacity)
        ? Math.min(0.88, Math.max(0.10, parsed.glassOpacity))
        : defaults.glassOpacity;
    return {
      windowMode: parsed.windowMode === "window" ? "window" : "launcher",
      shortcut:
        typeof parsed.shortcut === "string" ? parsed.shortcut.trim() : defaults.shortcut,
      autoHideOnBlur:
        typeof parsed.autoHideOnBlur === "boolean"
          ? parsed.autoHideOnBlur
          : defaults.autoHideOnBlur,
      autoHideOnLaunch:
        typeof parsed.autoHideOnLaunch === "boolean"
          ? parsed.autoHideOnLaunch
          : defaults.autoHideOnLaunch,
      openAtLogin:
        typeof parsed.openAtLogin === "boolean"
          ? parsed.openAtLogin
          : defaults.openAtLogin,
      glassOpacity: parsedOpacity,
      preferredBrowserId:
        typeof parsed.preferredBrowserId === "string" && parsed.preferredBrowserId.trim()
          ? parsed.preferredBrowserId.trim()
          : null,
      localSpaceProfiles: sanitizeLocalProfileMap(parsed.localSpaceProfiles),
      localLinkProfiles: sanitizeLocalProfileMap(parsed.localLinkProfiles),
    };
  } catch {
    return defaults;
  }
}

let desktopPrefs = null;

function saveDesktopPrefs(next) {
  desktopPrefs = next;
  try {
    fs.writeFileSync(getDesktopPrefsPath(), JSON.stringify(next, null, 2), "utf8");
  } catch (err) {
    console.warn("Could not save desktop preferences:", err);
  }
}

function getPrefsPayload() {
  return {
    ...desktopPrefs,
    hasNativeBlur: hasNativeOsBlur(),
    registeredShortcut,
    shortcutError,
  };
}

function broadcastPrefs() {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
    mainWindow.webContents.send("desktop:window:prefs-changed", getPrefsPayload());
  }
}

function applyLoginItemSetting(openAtLogin) {
  if (IS_SMOKE_TEST || !app.isPackaged) return;
  try {
    app.setLoginItemSettings({
      openAtLogin: Boolean(openAtLogin),
      openAsHidden: true,
    });
  } catch (err) {
    console.warn("Could not update login item setting:", err?.message || err);
  }
}

function registerGlobalToggleShortcut(accelerator) {
  if (IS_SMOKE_TEST) return;
  try {
    globalShortcut.unregisterAll();
  } catch {
    // ignore
  }
  registeredShortcut = null;
  shortcutError = null;

  const clean = normalizeShortcutAccelerator(accelerator);
  if (!clean) {
    refreshTrayMenu();
    return;
  }

  try {
    const ok = globalShortcut.register(clean, () => {
      toggleMainWindow();
    });
    if (ok) {
      registeredShortcut = clean;
    } else {
      const example =
        process.platform === "darwin"
          ? "Option+Space o Command+Shift+Space"
          : "Ctrl+Shift+Space o Alt+L";
      shortcutError = `El sistema ya usa "${formatTrayShortcutHint(clean)}". Prueba otro atajo (ej. ${example}).`;
    }
  } catch (err) {
    shortcutError = `Atajo inválido "${clean}": ${err?.message || "formato no reconocido"}`;
  }
  refreshTrayMenu();
}

// --- URL Helpers ---

function isAllowedExternalUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

function isInternalAppUrl(rawUrl) {
  if (DEV_URL && rawUrl.startsWith(DEV_URL)) {
    return true;
  }
  return rawUrl.startsWith(APP_ORIGIN);
}

// --- Normal Window State Persistence ---

function getWindowStatePath() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function loadWindowState() {
  const defaults = { width: 1280, height: 820, isMaximized: false };
  try {
    const raw = fs.readFileSync(getWindowStatePath(), "utf8");
    const parsed = JSON.parse(raw);
    return {
      width: typeof parsed.width === "number" && parsed.width >= 640 ? parsed.width : defaults.width,
      height: typeof parsed.height === "number" && parsed.height >= 480 ? parsed.height : defaults.height,
      x: typeof parsed.x === "number" ? parsed.x : undefined,
      y: typeof parsed.y === "number" ? parsed.y : undefined,
      isMaximized: Boolean(parsed.isMaximized),
    };
  } catch {
    return defaults;
  }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed() || desktopPrefs?.windowMode === "launcher") return;
  try {
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    const payload = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized,
    };
    fs.writeFileSync(getWindowStatePath(), JSON.stringify(payload, null, 2), "utf8");
  } catch (err) {
    console.warn("Could not save window state:", err);
  }
}

function getCursorScreenPointSafe() {
  try {
    const pt = screen.getCursorScreenPoint();
    // On pure Wayland, Chromium may return {0, 0}; fall back to xdotool if available
    if (process.platform === "linux" && pt.x === 0 && pt.y === 0) {
      try {
        const out = execFileSync("xdotool", ["getmouselocation", "--shell"], {
          encoding: "utf8",
          timeout: 300,
        });
        const xMatch = /X=(\d+)/.exec(out);
        const yMatch = /Y=(\d+)/.exec(out);
        if (xMatch && yMatch) {
          return { x: parseInt(xMatch[1], 10), y: parseInt(yMatch[1], 10) };
        }
      } catch {
        // ignore if xdotool is unavailable
      }
    }
    return pt;
  } catch {
    return { x: 0, y: 0 };
  }
}

function getDisplayAtCursor() {
  try {
    const cursor = getCursorScreenPointSafe();
    const displays = screen.getAllDisplays();
    // Prefer exact bounds containment first (most reliable on multi-monitor grids)
    const exact = displays.find((d) => {
      const b = d.bounds;
      return (
        cursor.x >= b.x &&
        cursor.x < b.x + b.width &&
        cursor.y >= b.y &&
        cursor.y < b.y + b.height
      );
    });
    return exact || screen.getDisplayNearestPoint(cursor);
  } catch {
    return screen.getPrimaryDisplay();
  }
}

function computeCenteredBoundsForDisplay(display, width, height, { isLauncher = true } = {}) {
  const area = display.workArea;
  const minW = isLauncher ? 640 : 760;
  const minH = isLauncher ? 440 : 520;
  const clampedW = Math.min(width, Math.max(minW, area.width - 48));
  const clampedH = Math.min(height, Math.max(minH, area.height - 64));
  const x = Math.round(area.x + (area.width - clampedW) / 2);
  const y = Math.round(area.y + (area.height - clampedH) / (isLauncher ? 2.25 : 2));
  return { x, y, width: clampedW, height: clampedH };
}

function positionWindowOnCursorDisplay(win) {
  if (!win || win.isDestroyed()) return null;
  try {
    const isLauncher = desktopPrefs?.windowMode === "launcher";
    const display = getDisplayAtCursor();
    const wasMaximized = !isLauncher && win.isMaximized();
    if (wasMaximized) {
      win.unmaximize();
    }
    const [w, h] = win.getSize();
    const bounds = computeCenteredBoundsForDisplay(display, w, h, { isLauncher });
    win.setBounds(bounds, false);
    if (wasMaximized) {
      win.maximize();
    }
    return bounds;
  } catch {
    win.center();
    return null;
  }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow({ showImmediately: true });
    return;
  }

  const isLauncher = desktopPrefs.windowMode === "launcher";
  const wasVisible = mainWindow.isVisible();

  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }

  if (IS_KDE_WAYLAND && !IS_SMOKE_TEST && !kwinCursorPlacementActive) {
    installKwinCursorPlacement();
  }

  if (kwinCursorPlacementActive) {
    // KWin's workspace.windowAdded listener places the window synchronously on
    // workspace.screenAt(workspace.cursorPos) when mapping from hidden. Do NOT
    // overwrite with Electron's stale XWayland setBounds() coordinates.
    mainWindow.show();
    if (wasVisible && !mainWindow.isMaximized()) {
      void repositionVisibleKwinWindowToCursor();
    }
  } else {
    // Position on the display where the mouse cursor currently is BEFORE mapping
    const targetBounds = positionWindowOnCursorDisplay(mainWindow);

    if (process.platform === "darwin" && isLauncher) {
      mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      mainWindow.show();
      if (targetBounds) mainWindow.setBounds(targetBounds, false);
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setVisibleOnAllWorkspaces(false, { visibleOnFullScreen: true });
        }
      }, 120);
    } else {
      mainWindow.show();
      // Re-apply bounds right after mapping so Windows mixed-DPI and X11 WMs
      // do not restore the window onto its previous monitor
      if (targetBounds && !mainWindow.isMaximized()) {
        mainWindow.setBounds(targetBounds, false);
        setTimeout(() => {
          if (
            mainWindow &&
            !mainWindow.isDestroyed() &&
            mainWindow.isVisible() &&
            !mainWindow.isMaximized()
          ) {
            mainWindow.setBounds(targetBounds, false);
          }
        }, 30);
      }
    }
  }

  mainWindow.focus();
  if (HAS_KDE_NATIVE_BLUR && isLauncher) {
    setTimeout(() => applyKdeBlurRegion(mainWindow), 50);
  }
  if (mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send("desktop:window:shown");
  }
  updaterController?.checkIfStale?.();
}

function hideMainWindow({ restorePreviousApp = true } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (
    process.platform === "darwin" &&
    desktopPrefs.windowMode === "launcher" &&
    restorePreviousApp
  ) {
    mainWindow.hide();
    // Return focus gracefully to previous macOS app only when dismissing without launching
    try {
      app.hide();
    } catch {
      // ignore
    }
  } else {
    mainWindow.hide();
  }
}

function toggleMainWindow({ fromExternalTrigger = false } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow({ showImmediately: true });
    return;
  }

  const now = Date.now();
  // When clicking the OS taskbar/dock/tray icon while LaunchPad is open, the panel click
  // blurs/hides the launcher milliseconds before the trigger arrives; keep it hidden cleanly
  // instead of flickering closed-and-open.
  if (fromExternalTrigger && desktopPrefs?.windowMode === "launcher") {
    if (mainWindow.isVisible() && (mainWindow.isFocused() || now - lastBlurredAt < 260)) {
      hideMainWindow();
      return;
    }
    if (!mainWindow.isVisible() && now - lastHiddenByBlurAt < 260) {
      return;
    }
  }

  if (mainWindow.isVisible() && mainWindow.isFocused()) {
    // On platforms where Electron has live global cursor coordinates (Windows, macOS, X11),
    // relocate if the user moved the mouse to another monitor instead of hiding.
    if (!kwinCursorPlacementActive) {
      try {
        const cursorDisplay = getDisplayAtCursor();
        const winDisplay = screen.getDisplayMatching(mainWindow.getBounds());
        if (cursorDisplay && winDisplay && cursorDisplay.id !== winDisplay.id) {
          showMainWindow();
          return;
        }
      } catch {
        // ignore and toggle normally
      }
    }
    hideMainWindow();
  } else {
    showMainWindow();
  }
}

// --- Local Protocol & Persistent Favicon Disk Cache ---

const FAVICON_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days before silent background refresh
const inFlightFaviconFetches = new Map();

function getFaviconCacheDir() {
  const dir = path.join(app.getPath("userData"), "favicon-cache");
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  } catch {
    // ignore
  }
  return dir;
}

function sniffImageContentType(buf) {
  if (!buf || buf.length < 4) return "image/png";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return "image/gif";
  }
  if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
    return "image/x-icon";
  }
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  const head = buf.toString("utf8", 0, Math.min(buf.length, 64)).trimStart();
  if (head.startsWith("<svg") || head.startsWith("<?xml")) {
    return "image/svg+xml";
  }
  return "image/png";
}

async function fetchAndCacheFavicon(domain, size, cacheFilePath) {
  const cacheKey = `${domain}:${size}`;
  if (inFlightFaviconFetches.has(cacheKey)) {
    return inFlightFaviconFetches.get(cacheKey);
  }

  const job = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const remoteUrl = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=${size}`;
      const res = await net.fetch(remoteUrl, { signal: controller.signal });
      if (!res.ok) return null;
      const arr = await res.arrayBuffer();
      const buf = Buffer.from(arr);
      if (!buf.length) return null;

      try {
        const tmpPath = `${cacheFilePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpPath, buf);
        fs.renameSync(tmpPath, cacheFilePath);
      } catch {
        // Non-fatal: still serve the fetched buffer
      }
      return buf;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      inFlightFaviconFetches.delete(cacheKey);
    }
  })();

  inFlightFaviconFetches.set(cacheKey, job);
  return job;
}

async function handleCachedFaviconRequest(url) {
  const rawDomain = (url.searchParams.get("domain") || "").trim().toLowerCase();
  const szParam = parseInt(url.searchParams.get("sz") || "128", 10);
  const size = szParam <= 64 ? 64 : 128;

  if (!rawDomain || rawDomain.length > 253 || !/^[a-z0-9.-]+$/.test(rawDomain)) {
    return new Response(null, { status: 400 });
  }

  const hash = crypto
    .createHash("sha1")
    .update(`${rawDomain}:${size}`)
    .digest("hex");
  const cacheFilePath = path.join(getFaviconCacheDir(), `${hash}.img`);

  try {
    if (fs.existsSync(cacheFilePath)) {
      const stat = fs.statSync(cacheFilePath);
      if (stat.size > 0) {
        const buf = fs.readFileSync(cacheFilePath);
        if (Date.now() - stat.mtimeMs > FAVICON_CACHE_TTL_MS) {
          // Stale-while-revalidate: serve from SSD in <1ms and refresh silently in background
          void fetchAndCacheFavicon(rawDomain, size, cacheFilePath);
        }
        return new Response(buf, {
          status: 200,
          headers: {
            "Content-Type": sniffImageContentType(buf),
            "Cache-Control": "public, max-age=604800, immutable",
          },
        });
      }
    }
  } catch {
    // Fall through to network fetch
  }

  const fetched = await fetchAndCacheFavicon(rawDomain, size, cacheFilePath);
  if (!fetched) {
    return new Response(null, { status: 404 });
  }

  return new Response(fetched, {
    status: 200,
    headers: {
      "Content-Type": sniffImageContentType(fetched),
      "Cache-Control": "public, max-age=604800, immutable",
    },
  });
}

function registerLocalAppProtocol() {
  protocol.handle(APP_SCHEME, (request) => {
    const url = new URL(request.url);
    if (url.pathname === "/__favicon") {
      return handleCachedFaviconRequest(url);
    }

    let requestedPath = decodeURIComponent(url.pathname || "/");
    if (requestedPath === "/" || requestedPath === "") {
      requestedPath = "/index.html";
    }

    const normalizedRelative = requestedPath.replace(/^\/+/, "");
    let candidatePath = path.resolve(DIST_DIR, normalizedRelative);

    // Prevent path traversal outside dist/
    if (!candidatePath.startsWith(DIST_DIR + path.sep) && candidatePath !== DIST_DIR) {
      candidatePath = path.join(DIST_DIR, "index.html");
    }

    // SPA fallback to local index.html
    if (!fs.existsSync(candidatePath) || fs.statSync(candidatePath).isDirectory()) {
      candidatePath = path.join(DIST_DIR, "index.html");
    }

    return net.fetch(pathToFileURL(candidatePath).toString());
  });
}

// --- System Tray ---

function refreshTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const isLauncher = desktopPrefs.windowMode === "launcher";
  const shortcutHint = registeredShortcut
    ? ` (${formatTrayShortcutHint(registeredShortcut)})`
    : "";

  const menu = Menu.buildFromTemplate([
    {
      label: `Abrir / Ocultar LaunchPad${shortcutHint}`,
      click: () => toggleMainWindow(),
    },
    { type: "separator" },
    {
      label: isLauncher ? "Cambiar a Ventana Normal" : "Cambiar a Launcher Flotante",
      click: () => {
        void updateDesktopPrefs({ windowMode: isLauncher ? "window" : "launcher" });
      },
    },
    {
      label: "Buscar actualizaciones...",
      click: () => {
        showMainWindow();
        updaterController?.checkForUpdates({ silent: false });
      },
    },
    { type: "separator" },
    {
      label: "Salir de LaunchPad",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(menu);
}

function createTray() {
  if (IS_SMOKE_TEST || tray) return;
  if (!fs.existsSync(ICON_PATH)) return;

  try {
    let trayIcon = nativeImage.createFromPath(ICON_PATH);
    if (process.platform === "darwin") {
      trayIcon = trayIcon.resize({ width: 18, height: 18 });
    } else if (process.platform === "win32") {
      trayIcon = trayIcon.resize({ width: 16, height: 16 });
    } else {
      trayIcon = trayIcon.resize({ width: 22, height: 22 });
    }

    tray = new Tray(trayIcon);
    tray.setToolTip("LaunchPad — Clic para abrir / ocultar");
    tray.on("click", () => toggleMainWindow({ fromExternalTrigger: true }));
    refreshTrayMenu();
  } catch (err) {
    console.warn("Could not create system tray icon:", err?.message || err);
  }
}

// --- Native Menu ---

function buildApplicationMenu() {
  const isMac = process.platform === "darwin";
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              {
                label: "Configuración...",
                accelerator: "Command+,",
                click: () => {
                  showMainWindow();
                  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
                    mainWindow.webContents.send("desktop:window:open-settings", "desktop");
                  }
                },
              },
              {
                label: "Buscar actualizaciones...",
                click: () => {
                  updaterController?.checkForUpdates({ silent: false });
                },
              },
              { type: "separator" },
              { role: "services" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              {
                label: "Salir de LaunchPad",
                accelerator: "Command+Q",
                click: () => {
                  isQuitting = true;
                  app.quit();
                },
              },
            ],
          },
        ]
      : []),
    {
      label: "Editar",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "Ver",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        ...(DEV_URL ? [{ role: "toggleDevTools" }] : []),
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Ventana",
      submenu: [
        { role: "minimize" },
        ...(isMac
          ? [{ role: "zoom" }, { type: "separator" }, { role: "front" }]
          : [
              {
                label: "Buscar actualizaciones...",
                click: () => {
                  updaterController?.checkForUpdates({ silent: false });
                },
              },
              { type: "separator" },
              { role: "close" },
            ]),
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- Window Creation (Hybrid Launcher / Normal) ---

function createMainWindow({ showImmediately = true } = {}) {
  const isLauncher = desktopPrefs.windowMode === "launcher";
  const normalState = loadWindowState();

  const basePrefs = {
    preload: PRELOAD_PATH,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    spellcheck: true,
    backgroundThrottling: false,
  };

  const win11Acrylic = isWindows11();
  const initialDisplay = getDisplayAtCursor();
  const initialBounds = isLauncher
    ? computeCenteredBoundsForDisplay(
        initialDisplay,
        LAUNCHER_DEFAULT_WIDTH,
        LAUNCHER_DEFAULT_HEIGHT,
        { isLauncher: true }
      )
    : computeCenteredBoundsForDisplay(
        initialDisplay,
        normalState.width,
        normalState.height,
        { isLauncher: false }
      );

  const windowOptions = isLauncher
    ? {
        width: initialBounds.width,
        height: initialBounds.height,
        x: initialBounds.x,
        y: initialBounds.y,
        minWidth: 660,
        minHeight: 440,
        title: "LaunchPad",
        frame: false,
        transparent: !win11Acrylic,
        backgroundColor: "#00000000",
        hasShadow: true,
        roundedCorners: true,
        alwaysOnTop: true,
        resizable: true,
        maximizable: false,
        fullscreenable: false,
        show: false,
        icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
        ...(process.platform === "darwin"
          ? {
              vibrancy: "under-window",
              visualEffectState: "active",
            }
          : {}),
        ...(win11Acrylic
          ? {
              backgroundMaterial: "acrylic",
            }
          : {}),
        webPreferences: basePrefs,
      }
    : {
        width: initialBounds.width,
        height: initialBounds.height,
        x: initialBounds.x,
        y: initialBounds.y,
        minWidth: 760,
        minHeight: 520,
        title: "LaunchPad Agregador",
        backgroundColor: "#111827",
        show: false,
        autoHideMenuBar: process.platform !== "darwin",
        icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
        webPreferences: basePrefs,
      };

  const win = new BrowserWindow(windowOptions);
  mainWindow = win;

  if (isLauncher) {
    // Keep window title as "LaunchPad" instead of index.html's <title>
    win.on("page-title-updated", (event) => {
      event.preventDefault();
    });
  }

  win.once("ready-to-show", () => {
    if (IS_SMOKE_TEST || !showImmediately || win.isDestroyed()) return;
    showMainWindow();
    if (!isLauncher && normalState.isMaximized) {
      win.maximize();
    }
  });

  // Auto-hide floating launcher when clicking outside (unless a modal/dialog is open)
  let blurTimer = null;
  win.on("blur", () => {
    lastBlurredAt = Date.now();
    if (IS_SMOKE_TEST || isRecreatingWindow || isQuitting) return;
    if (desktopPrefs.windowMode !== "launcher" || !desktopPrefs.autoHideOnBlur) return;
    if (autoHidePauseCount > 0) return;

    if (blurTimer) clearTimeout(blurTimer);
    blurTimer = setTimeout(() => {
      if (
        !win.isDestroyed() &&
        !win.isFocused() &&
        win.isVisible() &&
        autoHidePauseCount === 0 &&
        desktopPrefs.windowMode === "launcher" &&
        desktopPrefs.autoHideOnBlur
      ) {
        lastHiddenByBlurAt = Date.now();
        win.hide();
      }
    }, 90);
  });

  win.on("focus", () => {
    if (blurTimer) {
      clearTimeout(blurTimer);
      blurTimer = null;
    }
  });

  // Always open clicked links in the native OS default browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  win.webContents.on("will-navigate", (event, url) => {
    if (!isInternalAppUrl(url)) {
      event.preventDefault();
      if (isAllowedExternalUrl(url)) {
        shell.openExternal(url);
      }
    }
  });

  let saveTimer = null;
  let blurResizeTimer = null;
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveWindowState(win), 300);
  };
  const scheduleBlurRegion = () => {
    if (!HAS_KDE_NATIVE_BLUR || desktopPrefs?.windowMode !== "launcher") return;
    if (blurResizeTimer) clearTimeout(blurResizeTimer);
    blurResizeTimer = setTimeout(() => applyKdeBlurRegion(win), 80);
  };

  win.on("resize", () => {
    scheduleSave();
    scheduleBlurRegion();
  });
  win.on("show", () => {
    if (HAS_KDE_NATIVE_BLUR && desktopPrefs?.windowMode === "launcher") {
      setTimeout(() => applyKdeBlurRegion(win), 50);
    }
  });
  win.on("move", scheduleSave);
  win.on("maximize", scheduleSave);
  win.on("unmaximize", scheduleSave);

  // Keep resident in background when user closes window (unless actually quitting or switching mode)
  win.on("close", (event) => {
    saveWindowState(win);
    if (!isQuitting && !isRecreatingWindow && !IS_SMOKE_TEST) {
      event.preventDefault();
      win.hide();
    }
  });

  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  // Self-heal if the OS ever evicts/kills the renderer process under extreme memory pressure;
  // persistent local workspace cache restores all apps instantaneously on reload.
  win.webContents.on("render-process-gone", (_event, details) => {
    if (IS_SMOKE_TEST || isQuitting || isRecreatingWindow) return;
    if (details?.reason === "clean-exit") return;
    console.warn("Renderer process exited unexpectedly:", details?.reason);
    setTimeout(() => {
      if (win && !win.isDestroyed()) {
        if (DEV_URL) {
          win.loadURL(DEV_URL);
        } else {
          win.loadURL(`${APP_ORIGIN}/index.html`);
        }
      }
    }, 300);
  });

  if (DEV_URL) {
    win.loadURL(DEV_URL);
  } else {
    win.loadURL(`${APP_ORIGIN}/index.html`);
  }

  if (IS_SMOKE_TEST) {
    win.webContents.once("did-finish-load", async () => {
      try {
        await new Promise((r) => setTimeout(r, 1200));
        const report = await win.webContents.executeJavaScript(`(() => {
          const root = document.getElementById('root');
          const stylesheets = Array.from(document.styleSheets).map((s) => s.href || 'inline');
          const externalScripts = Array.from(document.scripts)
            .map((s) => s.src)
            .filter((src) => src && /^https?:\\/\\//i.test(src));
          return {
            origin: window.location.origin,
            hasDesktopBridge: Boolean(window.launchpadDesktop && window.launchpadDesktop.isDesktop),
            hasUpdaterBridge: Boolean(window.launchpadDesktop && window.launchpadDesktop.updater),
            hasLauncherBridge: Boolean(window.launchpadDesktop && window.launchpadDesktop.launcher),
            hasWindowBridge: Boolean(window.launchpadDesktop && window.launchpadDesktop.window),
            platform: window.launchpadDesktop ? window.launchpadDesktop.platform : null,
            rootChildCount: root ? root.childElementCount : 0,
            stylesheetCount: stylesheets.length,
            stylesheets,
            externalScripts,
          };
        })()`);
        console.log("SMOKE_TEST_RESULT=" + JSON.stringify(report));
        const ok =
          report.origin === APP_ORIGIN &&
          report.hasDesktopBridge &&
          report.hasUpdaterBridge &&
          report.hasLauncherBridge &&
          report.hasWindowBridge &&
          report.rootChildCount > 0 &&
          report.stylesheetCount > 0 &&
          report.externalScripts.length === 0;
        app.exit(ok ? 0 : 1);
      } catch (err) {
        console.error("SMOKE_TEST_ERROR=", err);
        app.exit(1);
      }
    });
  }
}

async function updateDesktopPrefs(patch) {
  const prevMode = desktopPrefs.windowMode;
  const prevShortcut = desktopPrefs.shortcut;
  const prevOpenAtLogin = desktopPrefs.openAtLogin;

  const nextLocalSpaceProfiles = { ...(desktopPrefs.localSpaceProfiles || {}) };
  if (patch.localSpaceProfiles && typeof patch.localSpaceProfiles === "object") {
    Object.assign(
      nextLocalSpaceProfiles,
      sanitizeLocalProfileMap(patch.localSpaceProfiles)
    );
  }
  if (patch.setLocalSpaceProfile && typeof patch.setLocalSpaceProfile.key === "string") {
    const k = patch.setLocalSpaceProfile.key.trim();
    if (k) {
      const clean = sanitizeLocalProfileRef(patch.setLocalSpaceProfile.profile);
      if (clean) nextLocalSpaceProfiles[k] = clean;
      else delete nextLocalSpaceProfiles[k];
    }
  }
  if (patch.clearAllLocalOverrides === true) {
    Object.keys(nextLocalSpaceProfiles).forEach((k) => delete nextLocalSpaceProfiles[k]);
  }

  const nextLocalLinkProfiles = { ...(desktopPrefs.localLinkProfiles || {}) };
  if (patch.localLinkProfiles && typeof patch.localLinkProfiles === "object") {
    Object.assign(
      nextLocalLinkProfiles,
      sanitizeLocalProfileMap(patch.localLinkProfiles)
    );
  }
  if (patch.setLocalLinkProfile && typeof patch.setLocalLinkProfile.linkId === "string") {
    const k = patch.setLocalLinkProfile.linkId.trim();
    if (k) {
      const clean = sanitizeLocalProfileRef(patch.setLocalLinkProfile.profile);
      if (clean) nextLocalLinkProfiles[k] = clean;
      else delete nextLocalLinkProfiles[k];
    }
  }
  if (patch.clearAllLocalOverrides === true) {
    Object.keys(nextLocalLinkProfiles).forEach((k) => delete nextLocalLinkProfiles[k]);
  }

  const next = {
    ...desktopPrefs,
    ...(patch.windowMode === "launcher" || patch.windowMode === "window"
      ? { windowMode: patch.windowMode }
      : {}),
    ...(typeof patch.shortcut === "string"
      ? { shortcut: normalizeShortcutAccelerator(patch.shortcut) }
      : {}),
    ...(typeof patch.autoHideOnBlur === "boolean"
      ? { autoHideOnBlur: patch.autoHideOnBlur }
      : {}),
    ...(typeof patch.autoHideOnLaunch === "boolean"
      ? { autoHideOnLaunch: patch.autoHideOnLaunch }
      : {}),
    ...(typeof patch.openAtLogin === "boolean" ? { openAtLogin: patch.openAtLogin } : {}),
    ...(typeof patch.glassOpacity === "number" && Number.isFinite(patch.glassOpacity)
      ? { glassOpacity: Math.min(0.88, Math.max(0.10, patch.glassOpacity)) }
      : {}),
    ...(patch.preferredBrowserId === null || typeof patch.preferredBrowserId === "string"
      ? {
          preferredBrowserId:
            typeof patch.preferredBrowserId === "string" && patch.preferredBrowserId.trim()
              ? patch.preferredBrowserId.trim()
              : null,
        }
      : {}),
    localSpaceProfiles: nextLocalSpaceProfiles,
    localLinkProfiles: nextLocalLinkProfiles,
  };

  saveDesktopPrefs(next);

  if (next.shortcut !== prevShortcut) {
    registerGlobalToggleShortcut(next.shortcut);
  }
  if (next.openAtLogin !== prevOpenAtLogin) {
    applyLoginItemSetting(next.openAtLogin);
  }

  refreshTrayMenu();

  if (next.windowMode !== prevMode) {
    isRecreatingWindow = true;
    autoHidePauseCount = 0;
    const oldWin = mainWindow;
    if (oldWin && !oldWin.isDestroyed()) {
      oldWin.close();
      oldWin.destroy();
    }
    isRecreatingWindow = false;
    createMainWindow({ showImmediately: true });
  } else {
    broadcastPrefs();
  }

  return getPrefsPayload();
}

if (hasLock && !NEEDS_KDE_X11_RELAUNCH) {
  const handleExternalOpenTrigger = () => {
    if (desktopPrefs?.windowMode === "launcher") {
      toggleMainWindow({ fromExternalTrigger: true });
    } else {
      showMainWindow();
    }
  };

  app.on("second-instance", handleExternalOpenTrigger);

  if (process.platform === "linux" && !IS_SMOKE_TEST) {
    process.on("SIGUSR2", () => {
      if (!app.isReady()) return;
      handleExternalOpenTrigger();
    });
  }

  ipcMain.handle("desktop:open-external", async (_event, rawUrl, options) => {
    if (typeof rawUrl === "string" && isAllowedExternalUrl(rawUrl)) {
      if (options && typeof options === "object") {
        // Resolve effective browser profile with strict precedence:
        // 1. Device-local link override -> 2. Cloud link override ->
        // 3. Device-local space override -> 4. Cloud space profile / auto
        const linkId = typeof options.linkId === "string" ? options.linkId.trim() : "";
        const spaceKey = typeof options.spaceKey === "string" ? options.spaceKey.trim() : "";
        const localLinkOverride =
          linkId && desktopPrefs?.localLinkProfiles ? desktopPrefs.localLinkProfiles[linkId] : null;
        const localSpaceOverride =
          spaceKey && desktopPrefs?.localSpaceProfiles
            ? desktopPrefs.localSpaceProfiles[spaceKey]
            : null;

        let effectiveProfile = options.chromeProfile ?? null;
        let isLocalOverride = false;

        if (localLinkOverride) {
          effectiveProfile = localLinkOverride;
          isLocalOverride = true;
        } else if (options.linkChromeProfile) {
          effectiveProfile = options.linkChromeProfile;
          isLocalOverride = false;
        } else if (localSpaceOverride) {
          effectiveProfile = localSpaceOverride;
          isLocalOverride = true;
        } else if (options.spaceChromeProfile !== undefined) {
          effectiveProfile = options.spaceChromeProfile;
          isLocalOverride = false;
        }

        const openedInChrome = await openUrlInChromeProfile(rawUrl, {
          chromeProfile: effectiveProfile,
          spaceEmail: options.spaceEmail,
          preferredBrowserId: desktopPrefs?.preferredBrowserId || null,
          isLocalOverride,
        });
        if (openedInChrome) {
          return true;
        }
      }
      await shell.openExternal(rawUrl);
      return true;
    }
    return false;
  });

  ipcMain.handle("desktop:get-version", () => app.getVersion());

  // Window / Floating Launcher IPCs
  ipcMain.handle("desktop:window:get-prefs", () => getPrefsPayload());
  ipcMain.handle("desktop:window:update-prefs", (_event, patch) =>
    updateDesktopPrefs(patch || {})
  );
  ipcMain.handle("desktop:window:hide", (_event, options) => {
    hideMainWindow(options && typeof options === "object" ? options : undefined);
    return true;
  });
  ipcMain.handle("desktop:window:show", () => {
    showMainWindow();
    return true;
  });
  ipcMain.handle("desktop:window:toggle", () => {
    toggleMainWindow();
    return true;
  });
  ipcMain.handle("desktop:window:set-autohide-paused", (_event, paused) => {
    if (paused) {
      autoHidePauseCount += 1;
    } else {
      autoHidePauseCount = Math.max(0, autoHidePauseCount - 1);
    }
    return autoHidePauseCount;
  });
  ipcMain.handle("desktop:window:quit", () => {
    isQuitting = true;
    app.quit();
    return true;
  });

  app.on("before-quit", () => {
    isQuitting = true;
    removeLinuxPidFile();
    uninstallKwinCursorPlacement();
    try {
      globalShortcut.unregisterAll();
    } catch {
      // ignore
    }
  });

  app.whenReady().then(() => {
    desktopPrefs = loadDesktopPrefs();
    writeLinuxPidFile();
    installKwinCursorPlacement();

    if (!DEV_URL) {
      registerLocalAppProtocol();
    }

    updaterController = initUpdater({
      getMainWindow: () => mainWindow,
      skipAutoCheck: IS_SMOKE_TEST,
      onBeforeInstallUpdate: () => {
        isQuitting = true;
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setAlwaysOnTop(false);
          mainWindow.hide();
        }
      },
      onInstallCancelled: () => {
        isQuitting = false;
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (desktopPrefs?.windowMode === "launcher") {
            mainWindow.setAlwaysOnTop(true);
          }
          showMainWindow();
        }
      },
      onBeforeRelaunch: () => {
        removeLinuxPidFile();
        uninstallKwinCursorPlacement();
      },
    });

    initLauncher({
      getMainWindow: () => mainWindow,
      onBeforeNativeDialog: () => {
        autoHidePauseCount += 1;
      },
      onAfterNativeDialog: () => {
        autoHidePauseCount = Math.max(0, autoHidePauseCount - 1);
      },
    });

    buildApplicationMenu();
    createTray();
    registerGlobalToggleShortcut(desktopPrefs.shortcut);

    const startedHidden =
      !IS_SMOKE_TEST &&
      (process.argv.includes("--hidden") ||
        (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAsHidden));

    createMainWindow({ showImmediately: !startedHidden });

    // macOS Dock icon click: toggle/show floating launcher instantly!
    app.on("activate", () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createMainWindow({ showImmediately: true });
      } else if (desktopPrefs.windowMode === "launcher") {
        toggleMainWindow();
      } else {
        showMainWindow();
      }
    });

    // Wake / unlock-screen recovery: gently wake Firebase sync without reloading or wiping UI
    if (!IS_SMOKE_TEST && powerMonitor) {
      let lastResumeNoticeAt = 0;
      const handleSystemWake = () => {
        const now = Date.now();
        if (now - lastResumeNoticeAt < 3000) return;
        lastResumeNoticeAt = now;
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
          mainWindow.webContents.send("desktop:window:resumed");
        }
        if (IS_KDE_WAYLAND && !kwinCursorPlacementActive) {
          installKwinCursorPlacement();
        }
        updaterController?.checkIfStale?.();
      };
      powerMonitor.on("resume", handleSystemWake);
      powerMonitor.on("unlock-screen", handleSystemWake);
    }
  });

  app.on("window-all-closed", () => {
    if (isQuitting && process.platform !== "darwin") {
      app.quit();
    }
  });
}
