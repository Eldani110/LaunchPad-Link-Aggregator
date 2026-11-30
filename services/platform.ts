import { ChromeProfileRef, LinkItem, TargetOS } from "../types";

export type DesktopUpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "not-available"
  | "downloading"
  | "downloaded"
  | "installing"
  | "error";

export interface DesktopUpdateState {
  status: DesktopUpdateStatus;
  currentVersion: string;
  latestVersion: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
  releaseUrl: string;
  downloadUrl: string | null;
  progress: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
  canAutoInstall: boolean;
  packageType?: string;
  hasToken?: boolean;
  needsAuth?: boolean;
  checkedAt: number | null;
  error: string | null;
}

export interface DesktopReleaseItem {
  id: number;
  tagName: string;
  version: string;
  name: string;
  body: string | null;
  publishedAt: string | null;
  htmlUrl: string;
  prerelease: boolean;
  isCurrent: boolean;
  isLatest: boolean;
}

export interface DesktopReleasesListResult {
  ok: boolean;
  needsAuth: boolean;
  releases: DesktopReleaseItem[];
  error?: string;
}

export interface DesktopUpdaterBridge {
  getState: () => Promise<DesktopUpdateState>;
  checkForUpdates: () => Promise<DesktopUpdateState>;
  downloadUpdate: () => Promise<DesktopUpdateState>;
  installUpdate: () => Promise<boolean>;
  setToken?: (token: string | null) => Promise<DesktopUpdateState>;
  listReleases?: () => Promise<DesktopReleasesListResult>;
  openReleasePage: (url?: string) => Promise<boolean>;
  onStatusChange: (callback: (state: DesktopUpdateState) => void) => () => void;
}

export interface InstalledAppInfo {
  name: string;
  target: string;
  iconUrl?: string;
  source?: string;
}

export interface LaunchAppResult {
  ok: boolean;
  error?: string;
}

export interface PickLocalAppResult {
  canceled: boolean;
  app?: InstalledAppInfo;
}

export interface ChromeProfileInfo {
  directory: string;
  name: string;
  email: string;
  gaiaName?: string;
  browserId?: string;
  browserName?: string;
  isDefaultBrowser?: boolean;
}

export interface BrowserEnvironmentInfo {
  defaultBrowserId: string | null;
  defaultBrowserName: string | null;
  browsers: { id: string; name: string; isDefaultBrowser: boolean }[];
  profiles: ChromeProfileInfo[];
}

export interface OpenExternalOptions {
  chromeProfile?: ChromeProfileRef | null;
  linkChromeProfile?: ChromeProfileRef | null;
  spaceChromeProfile?: ChromeProfileRef | null;
  spaceEmail?: string | null;
  linkId?: string | null;
  spaceKey?: string | null;
}

export interface DesktopLauncherBridge {
  launch: (target: string, args?: string) => Promise<LaunchAppResult>;
  pickApp: () => Promise<PickLocalAppResult>;
  listInstalled: (forceRefresh?: boolean) => Promise<InstalledAppInfo[]>;
  listChromeProfiles?: (forceRefresh?: boolean) => Promise<ChromeProfileInfo[]>;
  getBrowserEnv?: (forceRefresh?: boolean) => Promise<BrowserEnvironmentInfo>;
}

export type DesktopWindowMode = "launcher" | "window";

export interface DesktopWindowPrefs {
  windowMode: DesktopWindowMode;
  shortcut: string;
  autoHideOnBlur: boolean;
  autoHideOnLaunch: boolean;
  openAtLogin: boolean;
  glassOpacity?: number;
  hasNativeBlur?: boolean;
  preferredBrowserId?: string | null;
  localSpaceProfiles?: Record<string, ChromeProfileRef>;
  localLinkProfiles?: Record<string, ChromeProfileRef>;
  registeredShortcut: string | null;
  shortcutError: string | null;
}

export interface DesktopWindowPrefsPatch extends Partial<DesktopWindowPrefs> {
  setLocalSpaceProfile?: { key: string; profile: ChromeProfileRef | null };
  setLocalLinkProfile?: { linkId: string; profile: ChromeProfileRef | null };
  clearAllLocalOverrides?: boolean;
}

export interface DesktopWindowBridge {
  getPrefs: () => Promise<DesktopWindowPrefs>;
  updatePrefs: (patch: DesktopWindowPrefsPatch) => Promise<DesktopWindowPrefs>;
  hide: (options?: { restorePreviousApp?: boolean }) => Promise<boolean>;
  show: () => Promise<boolean>;
  toggle: () => Promise<boolean>;
  setAutoHidePaused: (paused: boolean) => Promise<number>;
  quit: () => Promise<boolean>;
  onPrefsChange: (callback: (prefs: DesktopWindowPrefs) => void) => () => void;
  onShown: (callback: () => void) => () => void;
  onResumed?: (callback: () => void) => () => void;
  onOpenSettings?: (callback: (tab?: "categories" | "general" | "desktop") => void) => () => void;
}

export interface LaunchpadDesktopBridge {
  isDesktop: true;
  platform: "win32" | "darwin" | "linux" | string;
  openExternal: (url: string, options?: OpenExternalOptions) => Promise<boolean>;
  getAppVersion: () => Promise<string>;
  window?: DesktopWindowBridge;
  launcher?: DesktopLauncherBridge;
  updater?: DesktopUpdaterBridge;
}

declare global {
  interface Window {
    launchpadDesktop?: LaunchpadDesktopBridge;
  }
}

export const isDesktopApp = (): boolean => {
  return typeof window !== "undefined" && Boolean(window.launchpadDesktop?.isDesktop);
};

export const getDesktopPlatform = (): string | null => {
  if (!isDesktopApp()) return null;
  return window.launchpadDesktop?.platform ?? null;
};

export const getCurrentDesktopOS = (): "win32" | "linux" | "darwin" | null => {
  const p = getDesktopPlatform();
  if (p === "win32" || p === "linux" || p === "darwin") return p;
  return null;
};

export const getOSLabel = (os: TargetOS): string => {
  switch (os) {
    case "win32":
      return "Windows";
    case "darwin":
      return "macOS";
    case "linux":
      return "Ubuntu / Linux";
    case "all":
      return "Todos los SO";
  }
};

export const getDesktopPlatformLabel = (): string => {
  const platform = getCurrentDesktopOS();
  if (platform) return getOSLabel(platform);
  return "Escritorio";
};

/**
 * Infers the target OS for legacy app items that don't have `targetOs` set explicitly.
 */
export const inferTargetOSFromPath = (rawTarget: string): TargetOS => {
  const target = (rawTarget || "").trim();
  const lower = target.toLowerCase();

  if (
    lower.endsWith(".exe") ||
    lower.endsWith(".lnk") ||
    lower.endsWith(".bat") ||
    lower.endsWith(".cmd") ||
    lower.endsWith(".msi") ||
    /^[a-z]:\\/i.test(target)
  ) {
    return "win32";
  }

  if (
    lower.endsWith(".app") ||
    target.startsWith("/Applications/") ||
    target.startsWith("/System/Applications/")
  ) {
    return "darwin";
  }

  if (
    lower.endsWith(".desktop") ||
    lower.endsWith(".appimage") ||
    target.startsWith("/usr/") ||
    target.startsWith("/snap/") ||
    target.startsWith("/var/lib/flatpak/") ||
    target.includes("/.local/share/applications/")
  ) {
    return "linux";
  }

  return "all";
};

/**
 * Determines whether a LinkItem should be visible on the current runtime:
 * - Web links ('web') are always visible everywhere.
 * - PC software ('app') is hidden on Web, and on Desktop is only shown if
 *   its targetOs matches the current OS (or is 'all').
 */
export const isLinkVisibleOnCurrentPlatform = (link: LinkItem): boolean => {
  if (link.itemType !== "app") return true;

  const currentOs = getCurrentDesktopOS();
  if (!currentOs) return false;

  const effectiveOs = link.targetOs || inferTargetOSFromPath(link.url);
  return effectiveOs === "all" || effectiveOs === currentOs;
};

export const getDesktopUpdater = (): DesktopUpdaterBridge | null => {
  if (!isDesktopApp()) return null;
  return window.launchpadDesktop?.updater ?? null;
};

export const getDesktopLauncher = (): DesktopLauncherBridge | null => {
  if (!isDesktopApp()) return null;
  return window.launchpadDesktop?.launcher ?? null;
};

export const getDesktopWindow = (): DesktopWindowBridge | null => {
  if (!isDesktopApp()) return null;
  return window.launchpadDesktop?.window ?? null;
};

export const isMacPlatform = (): boolean => {
  const desktopPlatform = getDesktopPlatform();
  if (desktopPlatform) return desktopPlatform === "darwin";
  if (typeof navigator !== "undefined") {
    return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  }
  return false;
};

export const formatShortcutLabel = (accelerator: string | null | undefined): string => {
  if (!accelerator) return "";
  const isMac = isMacPlatform();
  if (isMac) {
    return accelerator
      .replace(/CommandOrControl/gi, "⌘")
      .replace(/Command|Cmd|Super|Meta/gi, "⌘")
      .replace(/Control|Ctrl/gi, "⌃")
      .replace(/Shift/gi, "⇧")
      .replace(/Option|Alt/gi, "⌥")
      .replace(/\bSpace\b/gi, "Space")
      .replace(/\bEscape\b/gi, "⎋")
      .replace(/\bReturn|Enter\b/gi, "↩")
      .replace(/\+/g, "");
  }
  return accelerator
    .replace(/CommandOrControl/gi, "Ctrl")
    .replace(/Control/gi, "Ctrl")
    .replace(/Option/gi, "Alt");
};

/**
 * Converts a browser KeyboardEvent into a valid Electron globalShortcut accelerator.
 * Uses `e.code` for letters/digits/Space so macOS Option dead-keys (e.g. Option+L -> "¬")
 * produce clean Electron accelerators like "Option+L" or "Option+Space".
 */
export const keyEventToElectronAccelerator = (e: KeyboardEvent): string | null => {
  const modifierOnlyCodes = new Set([
    "MetaLeft",
    "MetaRight",
    "ControlLeft",
    "ControlRight",
    "AltLeft",
    "AltRight",
    "ShiftLeft",
    "ShiftRight",
  ]);
  if (modifierOnlyCodes.has(e.code)) return null;

  const isMac = isMacPlatform();
  const parts: string[] = [];
  if (e.metaKey) parts.push(isMac ? "Command" : "Super");
  if (e.ctrlKey) parts.push("Control");
  if (e.altKey) parts.push(isMac ? "Option" : "Alt");
  if (e.shiftKey) parts.push("Shift");

  // Require at least one modifier for a global shortcut (unless Function key F1-F12)
  let mainKey = "";
  if (e.code === "Space") {
    mainKey = "Space";
  } else if (/^Key([A-Z])$/.test(e.code)) {
    mainKey = e.code.slice(3);
  } else if (/^Digit([0-9])$/.test(e.code)) {
    mainKey = e.code.slice(5);
  } else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.code)) {
    mainKey = e.code;
  } else if (e.code === "Backquote") {
    mainKey = "`";
  } else if (e.code === "Minus") {
    mainKey = "-";
  } else if (e.code === "Equal") {
    mainKey = "=";
  } else if (e.code === "BracketLeft") {
    mainKey = "[";
  } else if (e.code === "BracketRight") {
    mainKey = "]";
  } else if (e.code === "Comma") {
    mainKey = ",";
  } else if (e.code === "Period") {
    mainKey = ".";
  } else if (e.code === "Slash") {
    mainKey = "/";
  } else if (e.code === "Tab") {
    mainKey = "Tab";
  } else if (e.key && e.key.length === 1 && /[a-zA-Z0-9]/.test(e.key)) {
    mainKey = e.key.toUpperCase();
  }

  if (!mainKey) return null;
  if (parts.length === 0 && !/^F\d+$/.test(mainKey)) return null;

  parts.push(mainKey);
  return parts.join("+");
};

export const launchDesktopApp = async (
  target: string,
  args?: string
): Promise<LaunchAppResult> => {
  const launcher = getDesktopLauncher();
  if (!launcher) {
    return {
      ok: false,
      error: "Para abrir programas del PC usa la versión de escritorio de LaunchPad.",
    };
  }
  return launcher.launch(target, args);
};

const DESKTOP_PREFS_CACHE_KEY = "launchpad_desktop_prefs_cache";

export const readCachedDesktopPrefs = (): DesktopWindowPrefs | null => {
  if (!isDesktopApp() || typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(DESKTOP_PREFS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && (parsed.windowMode === "launcher" || parsed.windowMode === "window")) {
      return parsed as DesktopWindowPrefs;
    }
    return null;
  } catch {
    return null;
  }
};

export const writeCachedDesktopPrefs = (prefs: DesktopWindowPrefs): void => {
  if (!isDesktopApp() || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(DESKTOP_PREFS_CACHE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore
  }
};

/**
 * Extracts a normalized hostname from a URL string so multiple links on the same
 * domain share one cached favicon instead of re-fetching separate URLs.
 */
export const extractFaviconDomain = (rawUrl: string): string => {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    const normalized = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const parsed = new URL(normalized);
    return parsed.hostname.toLowerCase();
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").split(/[/?#]/)[0].toLowerCase();
  }
};

/**
 * Returns the optimal favicon URL:
 * - On Desktop (`app://launchpad`), routes through the persistent local disk cache
 *   so icons render in <1ms even after hours idle, sleep, or offline.
 * - On Web (and dev server), uses Google's favicon service with a normalized hostname
 *   for maximum browser HTTP cache reuse.
 */
export const getFaviconUrl = (rawUrl: string, size: number = 128): string => {
  const domain = extractFaviconDomain(rawUrl);
  if (!domain) return "";
  const clampedSize = size <= 64 ? 64 : 128;
  if (
    typeof window !== "undefined" &&
    window.location?.origin === "app://launchpad"
  ) {
    return `app://launchpad/__favicon?domain=${encodeURIComponent(domain)}&sz=${clampedSize}`;
  }
  return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=${clampedSize}`;
};

/**
 * Generates a crisp local SVG icon data URL for PC software items without a custom icon.
 */
export const getLocalAppFallbackIcon = (title: string): string => {
  const initial = (title.trim().charAt(0) || "A")
    .toUpperCase()
    .replace(/[<>&"']/g, "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1e293b"/><stop offset="100%" stop-color="#2563eb"/></linearGradient></defs><rect width="128" height="128" rx="24" fill="url(#g)"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="56" font-weight="700">${initial}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
};

export const getLocalSpaceKey = (
  userEmail?: string | null,
  activeSlotId?: string | null
): string => {
  const email = (userEmail || "").trim().toLowerCase();
  if (email) return email;
  return (activeSlotId || "default").trim() || "default";
};

export const listChromeProfiles = async (
  forceRefresh = false
): Promise<ChromeProfileInfo[]> => {
  const launcher = getDesktopLauncher();
  if (!launcher?.listChromeProfiles) return [];
  try {
    return await launcher.listChromeProfiles(forceRefresh);
  } catch {
    return [];
  }
};

export const getBrowserEnvironment = async (
  forceRefresh = false
): Promise<BrowserEnvironmentInfo> => {
  const launcher = getDesktopLauncher();
  if (launcher?.getBrowserEnv) {
    try {
      return await launcher.getBrowserEnv(forceRefresh);
    } catch {
      // fall through
    }
  }
  const profiles = await listChromeProfiles(forceRefresh);
  return {
    defaultBrowserId: null,
    defaultBrowserName: null,
    browsers: [],
    profiles,
  };
};

export const getChromeProfileKey = (profile: ChromeProfileInfo): string => {
  return `${profile.browserId || "chrome"}::${profile.directory}`;
};

export const formatChromeProfileOptionLabel = (
  profile: ChromeProfileInfo,
  showBrowserPrefix = false
): string => {
  const prefix =
    showBrowserPrefix && profile.browserName ? `[${profile.browserName}] ` : "";
  if (profile.email) {
    return `${prefix}${profile.name} — ${profile.email} (${profile.directory})`;
  }
  return `${prefix}${profile.name} (${profile.directory})`;
};

export interface MatchChromeProfileOptions {
  preferredBrowserId?: string | null;
  isLocalOverride?: boolean;
}

export const findMatchingLocalChromeProfile = (
  profiles: ChromeProfileInfo[],
  ref: ChromeProfileRef | null | undefined,
  spaceEmail?: string | null,
  options?: MatchChromeProfileOptions
): ChromeProfileInfo | null => {
  if (!profiles.length) return null;
  if (ref?.mode === "system") return null;

  const norm = (v?: string | null) => String(v || "").trim().toLowerCase();
  const devicePreferredId = (options?.preferredBrowserId || "").trim() || null;
  const isLocalOverride = Boolean(options?.isLocalOverride);

  const pickBest = (matches: ChromeProfileInfo[], cloudBrowserId?: string) => {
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
      const byCloud = matches.find((m) => m.browserId === cloudBrowserId);
      if (byCloud) return byCloud;
    }
    return matches[0];
  };

  if (!ref || ref.mode === "auto") {
    const targetEmail = norm(spaceEmail);
    if (!targetEmail) return null;
    const matches = profiles.filter((p) => norm(p.email) === targetEmail);
    return pickBest(matches);
  }

  const refBrowserId = ref.browserId || undefined;
  const refEmail = norm(ref.email);
  const refName = norm(ref.name);

  if (isLocalOverride && refBrowserId && ref.directory) {
    const exactLocal = profiles.find(
      (p) => p.browserId === refBrowserId && p.directory === ref.directory
    );
    if (exactLocal) return exactLocal;
  }

  if (refEmail) {
    const byEmail = profiles.filter((p) => norm(p.email) === refEmail);
    const match = pickBest(byEmail, refBrowserId);
    if (match) return match;
  }

  if (refName) {
    const byName = profiles.filter(
      (p) => norm(p.name) === refName || norm(p.gaiaName) === refName
    );
    const match = pickBest(byName, refBrowserId);
    if (match) return match;
  }

  if (ref.directory) {
    const byDir = profiles.filter((p) => {
      if (p.directory !== ref.directory) return false;
      if (refEmail && p.email && norm(p.email) !== refEmail) return false;
      if (refName && p.name && norm(p.name) !== refName && norm(p.gaiaName) !== refName) {
        return false;
      }
      return true;
    });
    const match = pickBest(byDir, refBrowserId);
    if (match) return match;
  }

  return null;
};

/**
 * Opens an external URL in the resolved Chrome profile (if configured/auto-matched on Desktop),
 * in the system default browser on Desktop (Electron), or in a new browser tab on Web.
 */
export const openExternalLink = (rawUrl: string, options?: OpenExternalOptions): void => {
  const trimmed = rawUrl.trim();
  if (!trimmed) return;

  const normalizedUrl = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  if (window.launchpadDesktop?.openExternal) {
    void window.launchpadDesktop.openExternal(normalizedUrl, options);
    return;
  }

  window.open(normalizedUrl, "_blank", "noopener,noreferrer");
};
