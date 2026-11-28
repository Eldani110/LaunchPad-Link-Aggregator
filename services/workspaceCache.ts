import {
  Category,
  ChromeProfileRef,
  IconSize,
  LayoutMode,
  LinkItem,
} from "../types";

export interface CachedWorkspaceRecord {
  slotId: string;
  links: LinkItem[];
  categories: Category[];
  appTitle: string;
  backgroundImage: string;
  logoImage: string;
  iconSize: IconSize;
  layoutMode: LayoutMode;
  chromeProfile: ChromeProfileRef | null;
  lastUpdated: number;
  lastSyncTime: number | null;
  cachedAt: number;
}

const DB_NAME = "launchpad_workspace_cache_v1";
const DB_VERSION = 1;
const STORE_NAME = "workspaces";
const HOT_STORAGE_PREFIX = "launchpad_hot_ws_";
const HOT_STORAGE_MAX_CHARS = 450_000;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "slotId" });
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        dbPromise = null;
        resolve(null);
      };
      request.onblocked = () => {
        resolve(null);
      };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });

  return dbPromise;
}

function isValidRecord(value: any): value is CachedWorkspaceRecord {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof value.slotId === "string" &&
      Array.isArray(value.links) &&
      Array.isArray(value.categories)
  );
}

/**
 * Synchronous read from the compact localStorage hot mirror for instant frame-0 boot.
 */
export function readHotWorkspaceSync(slotId: string): CachedWorkspaceRecord | null {
  if (typeof localStorage === "undefined" || !slotId) return null;
  try {
    const raw = localStorage.getItem(`${HOT_STORAGE_PREFIX}${slotId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return isValidRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeHotWorkspaceSync(record: CachedWorkspaceRecord): void {
  if (typeof localStorage === "undefined") return;
  const key = `${HOT_STORAGE_PREFIX}${record.slotId}`;
  try {
    const serialized = JSON.stringify(record);
    if (serialized.length > HOT_STORAGE_MAX_CHARS) {
      // Too large for localStorage (e.g. many large custom icons); IndexedDB holds the full copy
      localStorage.removeItem(key);
      return;
    }
    localStorage.setItem(key, serialized);
  } catch {
    // Quota exceeded — clear older hot mirrors except current and retry once
    try {
      const keysToPrune: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(HOT_STORAGE_PREFIX) && k !== key) {
          keysToPrune.push(k);
        }
      }
      keysToPrune.forEach((k) => localStorage.removeItem(k));
      const serialized = JSON.stringify(record);
      if (serialized.length <= HOT_STORAGE_MAX_CHARS) {
        localStorage.setItem(key, serialized);
      }
    } catch {
      // ignore; IndexedDB still persists the record
    }
  }
}

export async function saveCachedWorkspace(
  record: CachedWorkspaceRecord,
  { mirrorToHotStorage = true }: { mirrorToHotStorage?: boolean } = {}
): Promise<void> {
  if (!record?.slotId) return;

  if (mirrorToHotStorage) {
    writeHotWorkspaceSync(record);
  }

  const db = await openCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function readCachedWorkspace(
  slotId: string
): Promise<CachedWorkspaceRecord | null> {
  if (!slotId) return null;
  const db = await openCacheDb();
  if (!db) {
    return readHotWorkspaceSync(slotId);
  }

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(slotId);
      req.onsuccess = () => {
        const result = req.result;
        resolve(isValidRecord(result) ? result : readHotWorkspaceSync(slotId));
      };
      req.onerror = () => resolve(readHotWorkspaceSync(slotId));
    } catch {
      resolve(readHotWorkspaceSync(slotId));
    }
  });
}

export async function readAllCachedWorkspaces(): Promise<Map<string, CachedWorkspaceRecord>> {
  const map = new Map<string, CachedWorkspaceRecord>();

  // Seed from localStorage hot mirrors first
  if (typeof localStorage !== "undefined") {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(HOT_STORAGE_PREFIX)) continue;
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (isValidRecord(parsed)) {
          map.set(parsed.slotId, parsed);
        }
      }
    } catch {
      // ignore
    }
  }

  const db = await openCacheDb();
  if (!db) return map;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        for (const row of rows) {
          if (isValidRecord(row)) {
            const existing = map.get(row.slotId);
            if (!existing || (row.cachedAt || 0) >= (existing.cachedAt || 0)) {
              map.set(row.slotId, row);
            }
          }
        }
        resolve(map);
      };
      req.onerror = () => resolve(map);
    } catch {
      resolve(map);
    }
  });
}

export async function deleteCachedWorkspace(slotId: string): Promise<void> {
  if (!slotId) return;

  if (typeof localStorage !== "undefined") {
    try {
      localStorage.removeItem(`${HOT_STORAGE_PREFIX}${slotId}`);
    } catch {
      // ignore
    }
  }

  const db = await openCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(slotId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
