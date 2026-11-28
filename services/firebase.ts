import { deleteApp, FirebaseApp, getApps, initializeApp } from "firebase/app";
import { Auth, getAuth, signOut } from "firebase/auth";
import {
  Firestore,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  terminate,
} from "firebase/firestore";

// Firebase Web Config identifiers (public by design; access is enforced by Firestore Security Rules)
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "AIzaSyDMWvwn0KX_XN_OuywIfkRx_HHyV8dGaLs",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "launchpad-baf1e.firebaseapp.com",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "launchpad-baf1e",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "launchpad-baf1e.firebasestorage.app",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "1059815404420",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:1059815404420:web:41dd88dd6002d9948a63d1",
};

export const DEFAULT_SLOT_ID = "default";

export interface FirebaseSlotContext {
  slotId: string;
  app: FirebaseApp;
  auth: Auth;
  db: Firestore;
}

/**
 * Initializes Firestore with persistent IndexedDB local cache so workspaces stay
 * instantly available across long idle periods, sleep/wake cycles, restarts, and offline moments.
 */
function initPersistentFirestore(firebaseApp: FirebaseApp): Firestore {
  try {
    return initializeFirestore(firebaseApp, {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    });
  } catch {
    // Fallback if Firestore was already initialized on this app instance or IndexedDB is unavailable
    return getFirestore(firebaseApp);
  }
}

// Default app instance (keeps compatibility with existing sessions)
export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = initPersistentFirestore(app);

const slotRegistry = new Map<string, FirebaseSlotContext>([
  [DEFAULT_SLOT_ID, { slotId: DEFAULT_SLOT_ID, app, auth, db }],
]);

/**
 * Lazily gets or initializes an isolated Firebase App + Auth + Firestore instance
 * for a given account slot. Inactive tabs are never initialized until needed.
 */
export const getSlotFirebase = (slotId: string = DEFAULT_SLOT_ID): FirebaseSlotContext => {
  const existing = slotRegistry.get(slotId);
  if (existing) return existing;

  const existingApp = getApps().find((a) => a.name === slotId);
  const slotApp = existingApp ?? initializeApp(firebaseConfig, slotId);
  const slotAuth = getAuth(slotApp);
  const slotDb = initPersistentFirestore(slotApp);

  const ctx: FirebaseSlotContext = {
    slotId,
    app: slotApp,
    auth: slotAuth,
    db: slotDb,
  };
  slotRegistry.set(slotId, ctx);
  return ctx;
};

/**
 * Signs out and tears down a slot's Firebase resources to prevent memory/socket leaks.
 * For the default app we only sign out so it remains reusable.
 */
export const destroySlotFirebase = async (slotId: string): Promise<void> => {
  const ctx = slotRegistry.get(slotId) ?? (slotId === DEFAULT_SLOT_ID ? getSlotFirebase(DEFAULT_SLOT_ID) : null);

  // If the slot wasn't initialized yet in this page load, initialize briefly to clear its persisted IndexedDB auth session
  const resolved = ctx ?? getSlotFirebase(slotId);

  try {
    await signOut(resolved.auth);
  } catch (err) {
    console.warn(`Error signing out slot ${slotId}:`, err);
  }

  if (slotId === DEFAULT_SLOT_ID) return;

  slotRegistry.delete(slotId);

  try {
    await terminate(resolved.db);
  } catch (err) {
    console.warn(`Error terminating Firestore for slot ${slotId}:`, err);
  }

  try {
    await deleteApp(resolved.app);
  } catch (err) {
    console.warn(`Error deleting Firebase app for slot ${slotId}:`, err);
  }
};
