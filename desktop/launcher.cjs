const { app, dialog, ipcMain, nativeImage, shell } = require("electron");
const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ICON_SIZE = 64;
const MAX_SVG_DATA_BYTES = 16 * 1024; // Avoid stuffing huge SVGs into Firestore

/**
 * Splits a shell-like argument string respecting single and double quotes.
 */
function parseCommandTokens(input) {
  if (!input || typeof input !== "string") return [];
  const tokens = [];
  let current = "";
  let quote = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[++i];
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else if (ch === "\\" && process.platform !== "win32" && i + 1 < input.length) {
      current += input[++i];
    } else {
      current += ch;
    }
  }

  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Removes Electron / AppImage environment variables that can break launched child apps
 * (especially other Electron apps like VS Code, Discord, Slack, Obsidian, Chrome).
 */
function buildCleanChildEnv() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  delete env.LAUNCHPAD_DEV_URL;
  delete env.LAUNCHPAD_SMOKE_TEST;

  if (process.env.APPIMAGE) {
    delete env.APPIMAGE;
    delete env.APPDIR;
    delete env.OWD;
    // Restore original library paths if running inside an AppImage
    if (env.LD_LIBRARY_PATH && process.env.APPDIR) {
      env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH.split(":")
        .filter((p) => p && !p.startsWith(process.env.APPDIR))
        .join(":");
      if (!env.LD_LIBRARY_PATH) delete env.LD_LIBRARY_PATH;
    }
  }
  return env;
}

function imageFileToDataUrl(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return undefined;
  try {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".svg") {
      const stat = fs.statSync(filePath);
      if (stat.size <= MAX_SVG_DATA_BYTES) {
        const raw = fs.readFileSync(filePath, "utf8");
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(raw)}`;
      }
      // Large SVGs: let nativeImage attempt rasterization if supported
    }

    const img = nativeImage.createFromPath(filePath);
    if (!img || img.isEmpty()) return undefined;
    const resized = img.resize({ width: ICON_SIZE, height: ICON_SIZE, quality: "good" });
    return resized.toDataURL();
  } catch {
    return undefined;
  }
}

async function getNativeFileIconDataUrl(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return undefined;
  try {
    const icon = await app.getFileIcon(filePath, { size: "normal" });
    if (!icon || icon.isEmpty()) return undefined;
    const resized = icon.resize({ width: ICON_SIZE, height: ICON_SIZE, quality: "good" });
    return resized.toDataURL();
  } catch {
    return undefined;
  }
}

// --- Linux .desktop helpers ---

function parseDesktopFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    let inDesktopEntry = false;
    const entries = {};

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("[")) {
        inDesktopEntry = line === "[Desktop Entry]";
        continue;
      }
      if (!inDesktopEntry) continue;
      const eqIdx = line.indexOf("=");
      if (eqIdx === -1) continue;
      const key = line.slice(0, eqIdx).trim();
      const val = line.slice(eqIdx + 1).trim();
      if (!(key in entries)) {
        entries[key] = val;
      }
    }

    if (entries.Type && entries.Type !== "Application") return null;
    if (entries.NoDisplay === "true" || entries.Hidden === "true") return null;
    if (!entries.Name || !entries.Exec) return null;

    const localizedName = entries["Name[es]"] || entries["Name[es_ES]"] || entries.Name;

    return {
      name: localizedName,
      exec: entries.Exec,
      iconName: entries.Icon || "",
      terminal: entries.Terminal === "true",
      desktopPath: filePath,
    };
  } catch {
    return null;
  }
}

function buildLinuxIconIndex() {
  const index = new Map();
  const home = os.homedir();
  const sizes = ["64x64", "48x48", "128x128", "256x256", "scalable", "32x32"];
  const themes = ["hicolor", "Yaru", "Papirus", "Adwaita", "breeze"];
  const bases = [
    path.join(home, ".local/share/icons"),
    path.join(home, ".local/share/flatpak/exports/share/icons"),
    "/var/lib/flatpak/exports/share/icons",
    "/usr/share/icons",
    "/usr/local/share/icons",
  ];

  const extsPriority = { ".png": 1, ".svg": 2, ".xpm": 3 };

  const recordDir = (dir) => {
    if (!fs.existsSync(dir)) return;
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const file of entries) {
      const ext = path.extname(file).toLowerCase();
      if (!(ext in extsPriority)) continue;
      const stem = path.basename(file, ext);
      const full = path.join(dir, file);
      const existing = index.get(stem);
      if (!existing) {
        index.set(stem, full);
      } else {
        const prevExt = path.extname(existing).toLowerCase();
        if ((extsPriority[ext] || 9) < (extsPriority[prevExt] || 9)) {
          index.set(stem, full);
        }
      }
    }
  };

  for (const base of bases) {
    for (const theme of themes) {
      for (const size of sizes) {
        recordDir(path.join(base, theme, size, "apps"));
      }
    }
  }

  recordDir("/usr/share/pixmaps");
  recordDir("/var/lib/snapd/desktop/icons");
  return index;
}

function resolveLinuxIcon(iconName, iconIndex) {
  if (!iconName) return undefined;
  if (path.isAbsolute(iconName)) {
    return imageFileToDataUrl(iconName);
  }
  const cleanName = iconName.replace(/\.(png|svg|xpm|ico)$/i, "");
  const matchedPath = iconIndex.get(cleanName) || iconIndex.get(iconName);
  if (matchedPath) {
    return imageFileToDataUrl(matchedPath);
  }
  return undefined;
}

function listLinuxApps() {
  const home = os.homedir();
  const dirs = [
    path.join(home, ".local/share/applications"),
    "/usr/local/share/applications",
    "/usr/share/applications",
    "/var/lib/snapd/desktop/applications",
    "/var/lib/flatpak/exports/share/applications",
    path.join(home, ".local/share/flatpak/exports/share/applications"),
  ];

  const iconIndex = buildLinuxIconIndex();
  const seenNames = new Set();
  const apps = [];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.endsWith(".desktop")) continue;
      const fullPath = path.join(dir, file);
      const parsed = parseDesktopFile(fullPath);
      if (!parsed) continue;

      const dedupeKey = parsed.name.toLowerCase();
      if (seenNames.has(dedupeKey)) continue;
      seenNames.add(dedupeKey);

      apps.push({
        name: parsed.name,
        target: fullPath,
        iconUrl: resolveLinuxIcon(parsed.iconName, iconIndex),
        source: "desktop",
      });
    }
  }

  apps.sort((a, b) => a.name.localeCompare(b.name));
  return apps;
}

// --- Windows Start Menu scanner ---

function walkLnkFiles(dir, depth = 0, out = []) {
  if (depth > 4 || !dir || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkLnkFiles(full, depth + 1, out);
    } else if (entry.name.toLowerCase().endsWith(".lnk")) {
      const lower = entry.name.toLowerCase();
      if (
        lower.includes("uninstall") ||
        lower.includes("desinstalar") ||
        lower.includes("readme") ||
        lower.includes("help") ||
        lower.includes("website")
      ) {
        continue;
      }
      out.push(full);
    }
  }
  return out;
}

async function listWindowsApps() {
  const dirs = [
    path.join(process.env.ProgramData || "C:\\ProgramData", "Microsoft", "Windows", "Start Menu", "Programs"),
    path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs"),
  ];

  const lnkFiles = [];
  for (const dir of dirs) {
    walkLnkFiles(dir, 0, lnkFiles);
  }

  const seen = new Set();
  const candidates = [];
  for (const file of lnkFiles) {
    const name = path.basename(file, path.extname(file)).trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    candidates.push({ name, target: file });
  }

  candidates.sort((a, b) => a.name.localeCompare(b.name));

  // Limit icon extraction concurrency cleanly
  const results = [];
  for (const item of candidates.slice(0, 200)) {
    let target = item.target;
    let iconSource = item.target;
    try {
      const details = shell.readShortcutLink(item.target);
      if (details?.target && fs.existsSync(details.target)) {
        // Keep .lnk as target if shortcut carries arguments/icon cleanly, or resolve exe
        iconSource = details.target;
        if (!details.args && details.target.toLowerCase().endsWith(".exe")) {
          target = details.target;
        }
      }
    } catch {
      // Keep original .lnk
    }
    const iconUrl = await getNativeFileIconDataUrl(iconSource);
    results.push({
      name: item.name,
      target,
      iconUrl,
      source: "start-menu",
    });
  }

  return results;
}

// --- macOS Applications scanner ---

async function listMacApps() {
  const dirs = [
    "/Applications",
    "/System/Applications",
    path.join(os.homedir(), "Applications"),
  ];

  const seen = new Set();
  const candidates = [];

  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.name.endsWith(".app")) continue;
      const full = path.join(dir, entry.name);
      const name = entry.name.replace(/\.app$/i, "");
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ name, target: full });
    }
  }

  candidates.sort((a, b) => a.name.localeCompare(b.name));

  const results = [];
  for (const item of candidates.slice(0, 200)) {
    const iconUrl = await getNativeFileIconDataUrl(item.target);
    results.push({
      name: item.name,
      target: item.target,
      iconUrl,
      source: "applications",
    });
  }

  return results;
}

async function listInstalledApps() {
  if (process.platform === "linux") return listLinuxApps();
  if (process.platform === "win32") return listWindowsApps();
  if (process.platform === "darwin") return listMacApps();
  return [];
}

// --- Native File Picker ---

async function pickLocalApp(win) {
  const filters =
    process.platform === "win32"
      ? [
          { name: "Aplicaciones", extensions: ["exe", "lnk", "bat", "cmd", "msi"] },
          { name: "Todos los archivos", extensions: ["*"] },
        ]
      : process.platform === "darwin"
      ? [
          { name: "Aplicaciones", extensions: ["app"] },
          { name: "Todos los archivos", extensions: ["*"] },
        ]
      : [
          { name: "Aplicaciones", extensions: ["desktop", "AppImage", "sh"] },
          { name: "Todos los archivos", extensions: ["*"] },
        ];

  const defaultPath =
    process.platform === "darwin"
      ? "/Applications"
      : process.platform === "linux"
      ? "/usr/share/applications"
      : process.env.ProgramFiles || undefined;

  const result = await dialog.showOpenDialog(win || undefined, {
    title: "Seleccionar programa o acceso directo",
    defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
    properties: ["openFile"],
    filters,
  });

  if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
    return { canceled: true };
  }

  const filePath = result.filePaths[0];
  let name = path.basename(filePath, path.extname(filePath));
  let iconUrl;

  if (process.platform === "linux" && filePath.endsWith(".desktop")) {
    const parsed = parseDesktopFile(filePath);
    if (parsed) {
      name = parsed.name;
      const iconIndex = buildLinuxIconIndex();
      iconUrl = resolveLinuxIcon(parsed.iconName, iconIndex);
    }
  } else {
    iconUrl = await getNativeFileIconDataUrl(filePath);
  }

  return {
    canceled: false,
    app: {
      name,
      target: filePath,
      iconUrl,
    },
  };
}

// --- Cross-platform Application Spawner ---

function spawnDetached(command, args, opts = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: "ignore",
        env: buildCleanChildEnv(),
        windowsHide: false,
        ...opts,
      });

      child.once("error", (err) => {
        if (err && err.code === "ENOENT") {
          finish({
            ok: false,
            error: `No se encontró el programa "${command}" en este PC.`,
          });
        } else if (err && err.code === "EACCES") {
          finish({
            ok: false,
            error: `Sin permisos de ejecución para "${command}".`,
          });
        } else {
          finish({
            ok: false,
            error: err?.message || `No se pudo abrir "${command}".`,
          });
        }
      });

      child.unref();

      // Give spawn a brief window to surface immediate ENOENT/EACCES errors
      setTimeout(() => finish({ ok: true }), 180);
    } catch (err) {
      finish({
        ok: false,
        error: err?.message || `Error al lanzar "${command}".`,
      });
    }
  });
}

async function launchApplication(rawTarget, rawArgs = "") {
  const target = String(rawTarget || "").trim();
  if (!target) {
    return { ok: false, error: "La ruta o comando del programa está vacía." };
  }

  const extraArgs = parseCommandTokens(rawArgs);

  // 1. Linux .desktop shortcut
  if (process.platform === "linux" && target.endsWith(".desktop")) {
    if (!fs.existsSync(target)) {
      return { ok: false, error: `No existe el acceso directo "${target}" en este PC.` };
    }
    const parsed = parseDesktopFile(target);
    if (!parsed || !parsed.exec) {
      return { ok: false, error: `No se pudo leer el comando de "${path.basename(target)}".` };
    }
    // Strip freedesktop field codes (%u, %U, %f, %F, %i, %c, %k, etc.)
    const cleanedExec = parsed.exec.replace(/%[fFuUdDnNickvm]/g, "").trim();
    const tokens = parseCommandTokens(cleanedExec);
    if (tokens.length === 0) {
      return { ok: false, error: `Comando inválido en "${path.basename(target)}".` };
    }
    const [bin, ...desktopArgs] = tokens;
    return spawnDetached(bin, [...desktopArgs, ...extraArgs]);
  }

  // 2. macOS .app bundle
  if (process.platform === "darwin" && target.endsWith(".app")) {
    if (!fs.existsSync(target)) {
      return { ok: false, error: `No se encontró "${target}" en este Mac.` };
    }
    const openArgs = ["-a", target];
    if (extraArgs.length > 0) {
      openArgs.push("--args", ...extraArgs);
    }
    return spawnDetached("open", openArgs);
  }

  // 3. Windows .lnk shortcut or existing non-exe document without extra args
  if (process.platform === "win32") {
    if (fs.existsSync(target)) {
      const ext = path.extname(target).toLowerCase();
      if (ext === ".lnk" && extraArgs.length === 0) {
        const errMsg = await shell.openPath(target);
        return errMsg ? { ok: false, error: errMsg } : { ok: true };
      }
      if (ext === ".lnk" && extraArgs.length > 0) {
        try {
          const details = shell.readShortcutLink(target);
          if (details?.target && fs.existsSync(details.target)) {
            const shortcutArgs = parseCommandTokens(details.args || "");
            return spawnDetached(details.target, [...shortcutArgs, ...extraArgs]);
          }
        } catch {
          // Fall back to openPath
        }
        const errMsg = await shell.openPath(target);
        return errMsg ? { ok: false, error: errMsg } : { ok: true };
      }
      if (ext === ".exe") {
        return spawnDetached(target, extraArgs);
      }
      if (ext === ".bat" || ext === ".cmd") {
        return spawnDetached(target, extraArgs, { shell: true });
      }
      const errMsg = await shell.openPath(target);
      return errMsg ? { ok: false, error: errMsg } : { ok: true };
    }

    // Bare command on Windows (e.g., "notepad", "calc", "code", "wt")
    const tokens = parseCommandTokens(target);
    if (tokens.length === 0) {
      return { ok: false, error: "Comando inválido." };
    }
    const [bin, ...inlineArgs] = tokens;
    return spawnDetached(bin, [...inlineArgs, ...extraArgs], { shell: true });
  }

  // 4. Linux / macOS existing executable file or directory
  if (fs.existsSync(target)) {
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      const errMsg = await shell.openPath(target);
      return errMsg ? { ok: false, error: errMsg } : { ok: true };
    }
    return spawnDetached(target, extraArgs);
  }

  // 5. Linux / macOS bare command (e.g., "code", "vlc", "flatpak run ...")
  const tokens = parseCommandTokens(target);
  if (tokens.length === 0) {
    return { ok: false, error: "Comando inválido." };
  }
  const [bin, ...inlineArgs] = tokens;
  return spawnDetached(bin, [...inlineArgs, ...extraArgs]);
}

// --- Cross-platform Chromium Browser & Profile Detection + URL Opening ---

function getSafeAppDataDir() {
  try {
    if (app && typeof app.getPath === "function") {
      return app.getPath("appData");
    }
  } catch {
    // ignore outside Electron runtime
  }
  const home = os.homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support");
  }
  if (process.platform === "win32") {
    return process.env.APPDATA || path.join(home, "AppData", "Roaming");
  }
  return path.join(home, ".config");
}

function detectDefaultBrowserInfo() {
  if (process.platform === "darwin") {
    try {
      const plistPath = path.join(
        os.homedir(),
        "Library",
        "Preferences",
        "com.apple.LaunchServices",
        "com.apple.launchservices.secure.plist"
      );
      if (fs.existsSync(plistPath)) {
        const rawJson = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plistPath], {
          encoding: "utf8",
          timeout: 2000,
        });
        const parsed = JSON.parse(rawJson);
        const handlers = Array.isArray(parsed?.LSHandlers) ? parsed.LSHandlers : [];
        const httpsHandler =
          handlers.find((h) => String(h?.LSHandlerURLScheme || "").toLowerCase() === "https") ||
          handlers.find((h) => String(h?.LSHandlerURLScheme || "").toLowerCase() === "http");
        const bundleId = String(
          httpsHandler?.LSHandlerRoleAll || httpsHandler?.LSHandlerRoleViewer || ""
        )
          .trim()
          .toLowerCase();

        if (bundleId) {
          const map = {
            "com.google.chrome": { id: "chrome", name: "Google Chrome" },
            "com.google.chrome.beta": { id: "chrome-beta", name: "Google Chrome Beta" },
            "com.google.chrome.canary": { id: "chrome-canary", name: "Google Chrome Canary" },
            "com.brave.browser": { id: "brave", name: "Brave" },
            "com.microsoft.edgemac": { id: "edge", name: "Microsoft Edge" },
            "com.vivaldi.vivaldi": { id: "vivaldi", name: "Vivaldi" },
            "company.thebrowser.browser": { id: "arc", name: "Arc" },
            "org.chromium.chromium": { id: "chromium", name: "Chromium" },
            "com.apple.safari": { id: "safari", name: "Safari" },
            "org.mozilla.firefox": { id: "firefox", name: "Firefox" },
          };
          if (map[bundleId]) return map[bundleId];
          return { id: bundleId, name: bundleId };
        }
      }
    } catch {
      // ignore
    }
    return { id: "safari", name: "Safari" };
  }

  if (process.platform === "linux") {
    try {
      const raw = execFileSync("xdg-settings", ["get", "default-web-browser"], {
        encoding: "utf8",
        timeout: 1500,
      })
        .trim()
        .toLowerCase();
      if (raw.includes("google-chrome-beta")) return { id: "chrome-beta", name: "Google Chrome Beta" };
      if (raw.includes("google-chrome")) return { id: "chrome", name: "Google Chrome" };
      if (raw.includes("brave")) return { id: "brave", name: "Brave" };
      if (raw.includes("microsoft-edge")) return { id: "edge", name: "Microsoft Edge" };
      if (raw.includes("vivaldi")) return { id: "vivaldi", name: "Vivaldi" };
      if (raw.includes("chromium")) return { id: "chromium", name: "Chromium" };
      if (raw.includes("firefox")) return { id: "firefox", name: "Firefox" };
      if (raw) return { id: raw.replace(/\.desktop$/, ""), name: raw.replace(/\.desktop$/, "") };
    } catch {
      // ignore
    }
    return { id: null, name: null };
  }

  if (process.platform === "win32") {
    try {
      const out = execFileSync(
        "reg",
        [
          "query",
          "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice",
          "/v",
          "ProgId",
        ],
        { encoding: "utf8", timeout: 1500 }
      ).toLowerCase();
      if (out.includes("chromehtml")) return { id: "chrome", name: "Google Chrome" };
      if (out.includes("bravehtml")) return { id: "brave", name: "Brave" };
      if (out.includes("msedgehtm")) return { id: "edge", name: "Microsoft Edge" };
      if (out.includes("vivaldihtm")) return { id: "vivaldi", name: "Vivaldi" };
      if (out.includes("firefoxurl")) return { id: "firefox", name: "Firefox" };
    } catch {
      // ignore
    }
    return { id: null, name: null };
  }

  return { id: null, name: null };
}

function getBrowserCandidates() {
  const home = os.homedir();
  const appData = getSafeAppDataDir();

  if (process.platform === "darwin") {
    const appSupport = appData || path.join(home, "Library", "Application Support");
    const appDirs = ["/Applications", path.join(home, "Applications")];
    const macAppBundles = (bundleName) => appDirs.map((d) => path.join(d, bundleName));

    return [
      {
        id: "chrome",
        name: "Google Chrome",
        bundleId: "com.google.Chrome",
        localState: path.join(appSupport, "Google", "Chrome", "Local State"),
        appBundles: macAppBundles("Google Chrome.app"),
        binaries: macAppBundles("Google Chrome.app").map((a) =>
          path.join(a, "Contents", "MacOS", "Google Chrome")
        ),
      },
      {
        id: "chrome-beta",
        name: "Google Chrome Beta",
        bundleId: "com.google.Chrome.beta",
        localState: path.join(appSupport, "Google", "Chrome Beta", "Local State"),
        appBundles: macAppBundles("Google Chrome Beta.app"),
        binaries: macAppBundles("Google Chrome Beta.app").map((a) =>
          path.join(a, "Contents", "MacOS", "Google Chrome Beta")
        ),
      },
      {
        id: "chrome-canary",
        name: "Google Chrome Canary",
        bundleId: "com.google.Chrome.canary",
        localState: path.join(appSupport, "Google", "Chrome Canary", "Local State"),
        appBundles: macAppBundles("Google Chrome Canary.app"),
        binaries: macAppBundles("Google Chrome Canary.app").map((a) =>
          path.join(a, "Contents", "MacOS", "Google Chrome Canary")
        ),
      },
      {
        id: "brave",
        name: "Brave",
        bundleId: "com.brave.Browser",
        localState: path.join(appSupport, "BraveSoftware", "Brave-Browser", "Local State"),
        appBundles: macAppBundles("Brave Browser.app"),
        binaries: macAppBundles("Brave Browser.app").map((a) =>
          path.join(a, "Contents", "MacOS", "Brave Browser")
        ),
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        bundleId: "com.microsoft.edgemac",
        localState: path.join(appSupport, "Microsoft Edge", "Local State"),
        appBundles: macAppBundles("Microsoft Edge.app"),
        binaries: macAppBundles("Microsoft Edge.app").map((a) =>
          path.join(a, "Contents", "MacOS", "Microsoft Edge")
        ),
      },
      {
        id: "vivaldi",
        name: "Vivaldi",
        bundleId: "com.vivaldi.Vivaldi",
        localState: path.join(appSupport, "Vivaldi", "Local State"),
        appBundles: macAppBundles("Vivaldi.app"),
        binaries: macAppBundles("Vivaldi.app").map((a) =>
          path.join(a, "Contents", "MacOS", "Vivaldi")
        ),
      },
      {
        id: "arc",
        name: "Arc",
        bundleId: "company.thebrowser.Browser",
        localState: path.join(appSupport, "Arc", "User Data", "Local State"),
        appBundles: macAppBundles("Arc.app"),
        binaries: macAppBundles("Arc.app").map((a) => path.join(a, "Contents", "MacOS", "Arc")),
      },
      {
        id: "chromium",
        name: "Chromium",
        bundleId: "org.chromium.Chromium",
        localState: path.join(appSupport, "Chromium", "Local State"),
        appBundles: macAppBundles("Chromium.app"),
        binaries: macAppBundles("Chromium.app").map((a) =>
          path.join(a, "Contents", "MacOS", "Chromium")
        ),
      },
    ];
  }

  if (process.platform === "linux") {
    return [
      {
        id: "chrome",
        name: "Google Chrome",
        localState: path.join(home, ".config/google-chrome/Local State"),
        binaries: ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome"],
      },
      {
        id: "chrome-beta",
        name: "Google Chrome Beta",
        localState: path.join(home, ".config/google-chrome-beta/Local State"),
        binaries: ["/usr/bin/google-chrome-beta"],
      },
      {
        id: "brave",
        name: "Brave",
        localState: path.join(home, ".config/BraveSoftware/Brave-Browser/Local State"),
        binaries: ["/usr/bin/brave-browser", "/usr/bin/brave-browser-stable", "/snap/bin/brave"],
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        localState: path.join(home, ".config/microsoft-edge/Local State"),
        binaries: ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable"],
      },
      {
        id: "vivaldi",
        name: "Vivaldi",
        localState: path.join(home, ".config/vivaldi/Local State"),
        binaries: ["/usr/bin/vivaldi", "/usr/bin/vivaldi-stable"],
      },
      {
        id: "chromium",
        name: "Chromium",
        localState: path.join(home, ".config/chromium/Local State"),
        binaries: ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"],
      },
      {
        id: "chromium",
        name: "Chromium",
        localState: path.join(home, "snap/chromium/common/chromium/Local State"),
        binaries: ["/snap/bin/chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser"],
      },
    ];
  }

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const progFiles = process.env.PROGRAMFILES || "C:\\Program Files";
    const progFiles86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    return [
      {
        id: "chrome",
        name: "Google Chrome",
        localState: path.join(localAppData, "Google", "Chrome", "User Data", "Local State"),
        binaries: [
          path.join(progFiles, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(progFiles86, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
        ],
      },
      {
        id: "brave",
        name: "Brave",
        localState: path.join(
          localAppData,
          "BraveSoftware",
          "Brave-Browser",
          "User Data",
          "Local State"
        ),
        binaries: [
          path.join(progFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
          path.join(progFiles86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
          path.join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        ],
      },
      {
        id: "edge",
        name: "Microsoft Edge",
        localState: path.join(localAppData, "Microsoft", "Edge", "User Data", "Local State"),
        binaries: [
          path.join(progFiles86, "Microsoft", "Edge", "Application", "msedge.exe"),
          path.join(progFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
        ],
      },
      {
        id: "vivaldi",
        name: "Vivaldi",
        localState: path.join(localAppData, "Vivaldi", "User Data", "Local State"),
        binaries: [
          path.join(localAppData, "Vivaldi", "Application", "vivaldi.exe"),
          path.join(progFiles, "Vivaldi", "Application", "vivaldi.exe"),
        ],
      },
    ];
  }

  return [];
}

function findInstalledChromiumBrowsers() {
  const defaultBrowser = detectDefaultBrowserInfo();
  const candidates = getBrowserCandidates();
  const seenIds = new Set();
  const installed = [];

  for (const candidate of candidates) {
    if (seenIds.has(candidate.id)) continue;
    if (!fs.existsSync(candidate.localState)) continue;

    const appBundle = Array.isArray(candidate.appBundles)
      ? candidate.appBundles.find((a) => fs.existsSync(a)) || null
      : null;
    const binary = Array.isArray(candidate.binaries)
      ? candidate.binaries.find((b) => fs.existsSync(b)) || null
      : null;
    const bundleId = candidate.bundleId || null;

    // On macOS, LaunchServices (`open -nb <bundleId>`) can launch the browser regardless of
    // where the .app bundle is stored (e.g. subfolders, ~/Downloads, custom locations).
    if (!appBundle && !binary && !(process.platform === "darwin" && bundleId)) continue;

    seenIds.add(candidate.id);
    installed.push({
      id: candidate.id,
      name: candidate.name,
      bundleId,
      localState: candidate.localState,
      appBundle,
      binary,
      isDefaultBrowser: Boolean(defaultBrowser.id && defaultBrowser.id === candidate.id),
    });
  }

  // Prioritize the OS default Chromium browser first, then Google Chrome, then others
  installed.sort((a, b) => {
    if (a.isDefaultBrowser !== b.isDefaultBrowser) return a.isDefaultBrowser ? -1 : 1;
    if (a.id === "chrome" && b.id !== "chrome") return -1;
    if (b.id === "chrome" && a.id !== "chrome") return 1;
    return a.name.localeCompare(b.name);
  });

  return { defaultBrowser, installed };
}

function readProfilesFromPreferencesFallback(browser) {
  const userDataDir = path.dirname(browser.localState);
  const profiles = [];
  try {
    const entries = fs.readdirSync(userDataDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name !== "Default" && !entry.name.startsWith("Profile ")) continue;
      const prefPath = path.join(userDataDir, entry.name, "Preferences");
      if (!fs.existsSync(prefPath)) continue;
      try {
        const pref = JSON.parse(fs.readFileSync(prefPath, "utf8"));
        const name = String(pref?.profile?.name || entry.name).trim();
        const email = String(pref?.account_info?.[0]?.email || "").trim();
        const gaiaName = String(pref?.account_info?.[0]?.full_name || "").trim();
        profiles.push({
          directory: entry.name,
          name: name || entry.name,
          email,
          gaiaName,
          browserId: browser.id,
          browserName: browser.name,
          isDefaultBrowser: browser.isDefaultBrowser,
        });
      } catch {
        // ignore unreadable profile Preferences
      }
    }
  } catch {
    // ignore
  }
  return profiles;
}

function readProfilesFromLocalState(browser) {
  let profiles = [];
  try {
    const raw = fs.readFileSync(browser.localState, "utf8");
    const parsed = JSON.parse(raw);
    const infoCache = parsed?.profile?.info_cache;
    if (infoCache && typeof infoCache === "object") {
      for (const [directory, meta] of Object.entries(infoCache)) {
        if (!directory || directory === "System Profile" || directory === "Guest Profile") {
          continue;
        }
        if (!meta || typeof meta !== "object") continue;

        const name = String(meta.name || meta.shortcut_name || directory).trim();
        const email = String(meta.user_name || "").trim();
        const gaiaName = String(meta.gaia_name || "").trim();

        profiles.push({
          directory,
          name: name || directory,
          email,
          gaiaName,
          browserId: browser.id,
          browserName: browser.name,
          isDefaultBrowser: browser.isDefaultBrowser,
        });
      }
    }
  } catch (err) {
    console.warn(`Could not read profiles for ${browser.name}:`, err?.message || err);
  }

  if (profiles.length === 0) {
    profiles = readProfilesFromPreferencesFallback(browser);
  }

  profiles.sort((a, b) => {
    if (a.directory === "Default") return -1;
    if (b.directory === "Default") return 1;
    return a.name.localeCompare(b.name);
  });

  return profiles;
}

function getBrowserEnvironment() {
  const { defaultBrowser, installed } = findInstalledChromiumBrowsers();
  const profiles = [];
  for (const browser of installed) {
    profiles.push(...readProfilesFromLocalState(browser));
  }
  return {
    defaultBrowserId: defaultBrowser.id,
    defaultBrowserName: defaultBrowser.name,
    browsers: installed.map((b) => ({
      id: b.id,
      name: b.name,
      isDefaultBrowser: b.isDefaultBrowser,
    })),
    profiles,
    _installedMap: installed,
  };
}

function listChromeProfiles() {
  return getBrowserEnvironment().profiles;
}

function resolveBrowserProfileTarget(profileRef, spaceEmail, options = {}) {
  const {
    preferredBrowserId = null,
    isLocalOverride = false,
  } = options || {};

  if (profileRef && profileRef.mode === "system") {
    return null;
  }

  const env = getBrowserEnvironment();
  const { profiles, _installedMap } = env;
  if (profiles.length === 0) return null;

  const normalize = (v) => String(v || "").trim().toLowerCase();
  const devicePreferredId = String(preferredBrowserId || "").trim() || null;

  /**
   * Picks the best browser match for a set of matching profiles:
   * - For device-local overrides: honor the exact browser chosen on THIS device first.
   * - For shared cloud profiles: honor THIS device's preferred browser -> THIS device's OS default
   *   Chromium browser -> cloud browserId (tie-breaker) -> any other installed browser (fallback).
   */
  const pickBest = (matches, cloudBrowserId) => {
    if (!matches.length) return null;

    if (isLocalOverride && cloudBrowserId) {
      const exactLocal = matches.find((m) => m.browserId === cloudBrowserId);
      if (exactLocal) return exactLocal;
    }

    if (devicePreferredId) {
      const byDevicePref = matches.find((m) => m.browserId === devicePreferredId);
      if (byDevicePref) return byDevicePref;
    }

    const byOsDefault = matches.find((m) => m.isDefaultBrowser);
    if (byOsDefault) return byOsDefault;

    if (cloudBrowserId) {
      const byCloudBrowser = matches.find((m) => m.browserId === cloudBrowserId);
      if (byCloudBrowser) return byCloudBrowser;
    }

    return matches[0];
  };

  let matchedProfile = null;

  if (!profileRef || profileRef.mode === "auto") {
    // Auto-match mode: match space email across detected browsers (device browser prioritized)
    const targetEmail = normalize(spaceEmail);
    if (targetEmail) {
      const emailMatches = profiles.filter((p) => normalize(p.email) === targetEmail);
      matchedProfile = pickBest(emailMatches, null);
    }
  } else {
    const refBrowserId = String(profileRef.browserId || "").trim() || null;
    const refEmail = normalize(profileRef.email);
    const refName = normalize(profileRef.name);
    const refDir = String(profileRef.directory || "").trim();

    // 0. For explicit device-local overrides, exact browserId + directory on THIS machine wins first
    if (isLocalOverride && refBrowserId && refDir) {
      const exactLocal = profiles.find(
        (p) => p.browserId === refBrowserId && p.directory === refDir
      );
      if (exactLocal) {
        matchedProfile = exactLocal;
      }
    }

    // 1. Cross-device exact email match (highest accuracy across Ubuntu, macOS, Windows)
    if (!matchedProfile && refEmail) {
      const byEmail = profiles.filter((p) => normalize(p.email) === refEmail);
      matchedProfile = pickBest(byEmail, refBrowserId);
    }

    // 2. Display / Gaia name match (e.g. profiles without signed-in Google email across devices)
    if (!matchedProfile && refName) {
      const byName = profiles.filter(
        (p) => normalize(p.name) === refName || normalize(p.gaiaName) === refName
      );
      matchedProfile = pickBest(byName, refBrowserId);
    }

    // 3. Exact directory match ONLY when it does not conflict with a different email/name
    //    (prevents Ubuntu's "Profile 5" from opening an unrelated "Profile 5" on macOS)
    if (!matchedProfile && refDir) {
      const byDir = profiles.filter((p) => {
        if (p.directory !== refDir) return false;
        if (refEmail && p.email && normalize(p.email) !== refEmail) return false;
        if (refName && p.name && normalize(p.name) !== refName && normalize(p.gaiaName) !== refName) {
          return false;
        }
        return true;
      });
      matchedProfile = pickBest(byDir, refBrowserId);
    }
  }

  if (!matchedProfile) return null;

  const browser = _installedMap.find((b) => b.id === matchedProfile.browserId);
  if (!browser) return null;

  return {
    browser,
    profile: matchedProfile,
  };
}

async function openUrlInChromeProfile(rawUrl, options = {}) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
  } catch {
    return false;
  }

  const target = resolveBrowserProfileTarget(
    options?.chromeProfile,
    options?.spaceEmail,
    {
      preferredBrowserId: options?.preferredBrowserId || null,
      isLocalOverride: Boolean(options?.isLocalOverride),
    }
  );
  if (!target) return false;

  const { browser, profile } = target;

  // On macOS, launch via LaunchServices (`open -na <App.app>` or `open -nb <bundleId>`)
  // so macOS finds the browser anywhere on disk, forwards --profile-directory to a running
  // browser, AND brings the target profile window to foreground.
  if (process.platform === "darwin") {
    if (browser.appBundle) {
      const res = await spawnDetached("/usr/bin/open", [
        "-na",
        browser.appBundle,
        "--args",
        `--profile-directory=${profile.directory}`,
        rawUrl,
      ]);
      if (res && res.ok) return true;
    }
    if (browser.bundleId) {
      const res = await spawnDetached("/usr/bin/open", [
        "-nb",
        browser.bundleId,
        "--args",
        `--profile-directory=${profile.directory}`,
        rawUrl,
      ]);
      if (res && res.ok) return true;
    }
  }

  if (!browser.binary) return false;

  const res = await spawnDetached(browser.binary, [
    `--profile-directory=${profile.directory}`,
    rawUrl,
  ]);
  return Boolean(res && res.ok);
}

function getInstalledAppsCachePath() {
  try {
    return path.join(app.getPath("userData"), "installed-apps-cache.json");
  } catch {
    return null;
  }
}

function readDiskInstalledAppsCache() {
  const cachePath = getInstalledAppsCachePath();
  if (!cachePath) return null;
  try {
    if (!fs.existsSync(cachePath)) return null;
    const raw = fs.readFileSync(cachePath, "utf8");
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      parsed.platform === process.platform &&
      Array.isArray(parsed.apps) &&
      parsed.apps.length > 0
    ) {
      return {
        apps: parsed.apps,
        timestamp: typeof parsed.timestamp === "number" ? parsed.timestamp : 0,
      };
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

function writeDiskInstalledAppsCache(apps, timestamp) {
  const cachePath = getInstalledAppsCachePath();
  if (!cachePath || !Array.isArray(apps)) return;
  try {
    const tmpPath = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmpPath,
      JSON.stringify({ platform: process.platform, timestamp, apps }),
      "utf8"
    );
    fs.renameSync(tmpPath, cachePath);
  } catch {
    // non-fatal
  }
}

function initLauncher({ getMainWindow, onBeforeNativeDialog, onAfterNativeDialog }) {
  let cachedApps = null;
  let cacheTimestamp = 0;
  let inFlightScan = null;
  const CACHE_TTL_MS = 15 * 60 * 1000; // 15 min stale-while-revalidate

  let cachedBrowserEnv = null;
  let browserEnvTimestamp = 0;
  const BROWSER_ENV_TTL_MS = 30 * 1000;

  // Hydrate installed apps list from disk cache at startup (0ms picker open after restart/idle)
  const diskSeed = readDiskInstalledAppsCache();
  if (diskSeed) {
    cachedApps = diskSeed.apps;
    cacheTimestamp = diskSeed.timestamp;
  }

  const refreshInstalledAppsInBackground = () => {
    if (inFlightScan) return inFlightScan;
    inFlightScan = listInstalledApps()
      .then((fresh) => {
        cachedApps = fresh;
        cacheTimestamp = Date.now();
        writeDiskInstalledAppsCache(fresh, cacheTimestamp);
        return fresh;
      })
      .catch((err) => {
        console.error("Failed listing installed apps:", err);
        return cachedApps || [];
      })
      .finally(() => {
        inFlightScan = null;
      });
    return inFlightScan;
  };

  ipcMain.handle("desktop:launcher:launch", async (_event, target, args) => {
    return launchApplication(target, args);
  });

  ipcMain.handle("desktop:launcher:pick-app", async () => {
    onBeforeNativeDialog?.();
    try {
      return await pickLocalApp(getMainWindow());
    } finally {
      onAfterNativeDialog?.();
    }
  });

  ipcMain.handle("desktop:launcher:list-installed", async (_event, forceRefresh = false) => {
    const now = Date.now();
    if (!forceRefresh && cachedApps) {
      if (now - cacheTimestamp >= CACHE_TTL_MS) {
        // Stale-while-revalidate: return cached apps instantaneously and refresh silently
        void refreshInstalledAppsInBackground();
      }
      return cachedApps;
    }
    return refreshInstalledAppsInBackground();
  });

  const getCachedBrowserEnv = (forceRefresh = false) => {
    const now = Date.now();
    if (!forceRefresh && cachedBrowserEnv && now - browserEnvTimestamp < BROWSER_ENV_TTL_MS) {
      return cachedBrowserEnv;
    }
    cachedBrowserEnv = getBrowserEnvironment();
    browserEnvTimestamp = now;
    return cachedBrowserEnv;
  };

  ipcMain.handle("desktop:launcher:list-chrome-profiles", async (_event, forceRefresh = false) => {
    return getCachedBrowserEnv(Boolean(forceRefresh)).profiles;
  });

  ipcMain.handle("desktop:launcher:get-browser-env", async (_event, forceRefresh = false) => {
    const env = getCachedBrowserEnv(Boolean(forceRefresh));
    return {
      defaultBrowserId: env.defaultBrowserId,
      defaultBrowserName: env.defaultBrowserName,
      browsers: env.browsers,
      profiles: env.profiles,
    };
  });
}

module.exports = {
  initLauncher,
  launchApplication,
  listInstalledApps,
  listChromeProfiles,
  getBrowserEnvironment,
  resolveBrowserProfileTarget,
  openUrlInChromeProfile,
};

