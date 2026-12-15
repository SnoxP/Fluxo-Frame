import { getApp, getApps, initializeApp, type FirebaseOptions } from 'firebase/app';
import {
  GoogleAuthProvider,
  browserLocalPersistence,
  browserPopupRedirectResolver,
  getAuth,
  indexedDBLocalPersistence,
  inMemoryPersistence,
  initializeAuth,
  onAuthStateChanged,
  signInWithPopup,
  type Auth,
  type User,
} from 'firebase/auth';
import type { GoogleUserInfo } from '../types/interpolation';
import {
  OAUTH_SESSION_TTL_MS,
  buildGoogleOAuthCustomParameters,
  formatGoogleAuthErrorMessage,
  isGoogleAuthCancellationError,
  isGoogleSessionActive,
} from './googleAuthHelpers';

export const COLAB_SCOPES = [
  'https://www.googleapis.com/auth/colaboratory',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.readonly',
];

const AUTH_META_DB = 'fluxoframe_auth_meta';
const AUTH_META_STORE = 'session';
const AUTH_META_KEY = 'google_login_window';

interface SavedGoogleLoginMeta {
  uid: string;
  email: string;
  loginAt: number;
  expiresAt: number;
  accessToken?: string | null;
}

function openAuthMetaDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(AUTH_META_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(AUTH_META_STORE)) {
          db.createObjectStore(AUTH_META_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readLoginMeta(): Promise<SavedGoogleLoginMeta | null> {
  const db = await openAuthMetaDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(AUTH_META_STORE, 'readonly');
      const store = tx.objectStore(AUTH_META_STORE);
      const req = store.get(AUTH_META_KEY);
      req.onsuccess = () => resolve((req.result as SavedGoogleLoginMeta | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeLoginMeta(meta: SavedGoogleLoginMeta): Promise<void> {
  const db = await openAuthMetaDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(AUTH_META_STORE, 'readwrite');
      const store = tx.objectStore(AUTH_META_STORE);
      store.put(meta, AUTH_META_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function clearLoginMeta(): Promise<void> {
  const db = await openAuthMetaDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(AUTH_META_STORE, 'readwrite');
      const store = tx.objectStore(AUTH_META_STORE);
      store.delete(AUTH_META_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

type FirebaseAppletConfig = FirebaseOptions & {
  oAuthClientId?: string;
  firestoreDatabaseId?: string;
};

const localConfigModules = import.meta.glob<
  FirebaseAppletConfig | { default?: FirebaseAppletConfig }
>('/firebase-applet-config.json', { eager: true });

function resolveFirebaseConfig(): FirebaseOptions | null {
  const localMod = localConfigModules['/firebase-applet-config.json'];
  const rawLocal =
    localMod && 'default' in localMod && localMod.default
      ? localMod.default
      : (localMod as FirebaseAppletConfig | undefined);

  const apiKey = import.meta.env.VITE_FIREBASE_API_KEY || rawLocal?.apiKey || '';
  const authDomain = import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || rawLocal?.authDomain || '';
  const projectId = import.meta.env.VITE_FIREBASE_PROJECT_ID || rawLocal?.projectId || '';
  const storageBucket =
    import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || rawLocal?.storageBucket || '';
  const messagingSenderId =
    import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || rawLocal?.messagingSenderId || '';
  const appId = import.meta.env.VITE_FIREBASE_APP_ID || rawLocal?.appId || '';

  if (!apiKey || !authDomain || !projectId || !appId) {
    return null;
  }

  return {
    apiKey,
    authDomain,
    projectId,
    ...(storageBucket ? { storageBucket } : {}),
    ...(messagingSenderId ? { messagingSenderId } : {}),
    appId,
  };
}

function resolveFirestoreDatabaseId(): string {
  const localMod = localConfigModules['/firebase-applet-config.json'];
  const rawLocal =
    localMod && 'default' in localMod && localMod.default
      ? localMod.default
      : (localMod as FirebaseAppletConfig | undefined);

  return (
    import.meta.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID ||
    rawLocal?.firestoreDatabaseId ||
    ''
  );
}

let cachedApp: ReturnType<typeof initializeApp> | null = null;
let cachedAuth: Auth | null = null;

export function getResolvedFirestoreDatabaseId(): string {
  return resolveFirestoreDatabaseId();
}

export function getSharedFirebaseApp(): ReturnType<typeof initializeApp> | null {
  if (cachedApp) return cachedApp;
  const config = resolveFirebaseConfig();
  if (!config) return null;
  const app = getApps().length > 0 ? getApp() : initializeApp(config);
  cachedApp = app;
  return cachedApp;
}

function getFirebaseAuthInstance(): Auth | null {
  if (cachedAuth) return cachedAuth;
  const app = getSharedFirebaseApp();
  if (!app) return null;
  try {
    cachedAuth = initializeAuth(app, {
      persistence: [indexedDBLocalPersistence, browserLocalPersistence, inMemoryPersistence],
      popupRedirectResolver: browserPopupRedirectResolver,
    });
  } catch {
    cachedAuth = getAuth(app);
  }
  return cachedAuth;
}

export function getSharedFirebaseAuth(): Auth | null {
  return getFirebaseAuthInstance();
}

export interface GoogleSignInOptions {
  loginHintEmail?: string;
  forceConsent?: boolean;
}

function normalizeSignInOptions(
  opts?: string | GoogleSignInOptions
): GoogleSignInOptions | undefined {
  if (typeof opts === 'string') {
    return { loginHintEmail: opts };
  }
  return opts;
}

function buildColabProvider(opts?: string | GoogleSignInOptions): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  for (const scope of COLAB_SCOPES) {
    provider.addScope(scope);
  }
  provider.setCustomParameters(buildGoogleOAuthCustomParameters(normalizeSignInOptions(opts)));
  return provider;
}

let isSigningIn = false;
let currentAttemptId = 0;
let activeAbortReject: ((err: Error) => void) | null = null;
// Access token is kept strictly in memory (never in localStorage or sessionStorage)
let cachedGoogleAccessToken: string | null = null;

export class GoogleSignInCancelledError extends Error {
  readonly isCancelled = true;

  constructor(message = 'Login com o Google cancelado.') {
    super(message);
    this.name = 'GoogleSignInCancelledError';
  }
}

export function cancelGoogleColabSignIn(): void {
  currentAttemptId += 1;
  isSigningIn = false;
  const rejectFn = activeAbortReject;
  activeAbortReject = null;
  rejectFn?.(new GoogleSignInCancelledError());
}

function mapFirebaseUser(user: User): GoogleUserInfo {
  return {
    uid: user.uid,
    name: user.displayName || user.email?.split('@')[0] || 'Usuário Google',
    email: user.email || '',
    photoUrl: user.photoURL,
  };
}

export interface RestoredGoogleAuth {
  user: GoogleUserInfo;
  idToken: string;
  accessToken: string | null;
  expiresAt: number | null;
}

export function initGoogleAuth(
  onAuthRestored: (restored: RestoredGoogleAuth) => void,
  onAuthCleared: () => void
): () => void {
  const auth = getFirebaseAuthInstance();
  if (!auth) {
    onAuthCleared();
    return () => {};
  }
  let cancelled = false;
  const unsub = onAuthStateChanged(auth, (fbUser) => {
    void (async () => {
      if (cancelled) return;
      if (!fbUser) {
        if (!isSigningIn) {
          cachedGoogleAccessToken = null;
          await clearLoginMeta();
          if (!cancelled) onAuthCleared();
        }
        return;
      }

      const now = Date.now();
      const existingMeta = await readLoginMeta();
      let expiresAt: number | null = null;
      let restoredAccessToken: string | null = null;

      if (existingMeta && existingMeta.uid === fbUser.uid && isGoogleSessionActive(existingMeta.expiresAt, now)) {
        expiresAt = existingMeta.expiresAt;
        if (cachedGoogleAccessToken) {
          restoredAccessToken = cachedGoogleAccessToken;
        } else if (
          typeof existingMeta.accessToken === 'string' &&
          existingMeta.accessToken.trim().length > 20
        ) {
          restoredAccessToken = existingMeta.accessToken;
        }
      } else if (existingMeta && existingMeta.uid === fbUser.uid && existingMeta.accessToken) {
        // Clear stale OAuth token metadata while keeping Firebase Auth signed in
        await clearLoginMeta();
      }

      if (restoredAccessToken) {
        cachedGoogleAccessToken = restoredAccessToken;
      } else {
        cachedGoogleAccessToken = null;
        expiresAt = null;
      }

      let idToken = '';
      try {
        idToken = await fbUser.getIdToken();
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && 'code' in err
            ? String((err as { code?: unknown }).code)
            : '';
        if (code === 'auth/user-token-expired' || code === 'auth/user-disabled') {
          if (!cancelled && !isSigningIn) {
            cachedGoogleAccessToken = null;
            await clearLoginMeta();
            onAuthCleared();
          }
          return;
        }
      }

      if (!cancelled) {
        onAuthRestored({
          user: mapFirebaseUser(fbUser),
          idToken,
          accessToken: restoredAccessToken,
          expiresAt,
        });
      }
    })();
  });
  return () => {
    cancelled = true;
    unsub();
  };
}

export async function googleColabSignIn(
  options?: string | GoogleSignInOptions
): Promise<{
  user: GoogleUserInfo;
  accessToken: string;
  idToken: string;
  expiresAt: number;
}> {
  const auth = getFirebaseAuthInstance();
  if (!auth) {
    throw new Error(
      'Autenticação Google não configurada neste servidor. Defina as variáveis VITE_FIREBASE_* no ambiente de hospedagem.'
    );
  }

  if (isSigningIn) {
    cancelGoogleColabSignIn();
  }

  const attemptId = ++currentAttemptId;
  isSigningIn = true;

  const canWrapWindowOpen = typeof window !== 'undefined' && typeof window.open === 'function';
  const origWindowOpen = canWrapWindowOpen ? window.open.bind(window) : null;
  let popupRef: Window | null = null;
  let popupOpenedAt = 0;
  let coopProbeTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let hadCoopFalsePositive = false;
  let restoredWindowOpen = false;

  const restoreWindowOpen = () => {
    if (canWrapWindowOpen && origWindowOpen && !restoredWindowOpen) {
      window.open = origWindowOpen;
      restoredWindowOpen = true;
    }
  };

  const scheduleCancelledGrace = () => {
    if (graceTimer || attemptId !== currentAttemptId) return;
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (attemptId === currentAttemptId) {
        cancelGoogleColabSignIn();
      }
    }, 1400);
  };

  const handleWindowFocus = () => {
    if (
      attemptId === currentAttemptId &&
      popupRef &&
      !hadCoopFalsePositive &&
      popupOpenedAt > 0 &&
      Date.now() - popupOpenedAt >= 1200 &&
      popupRef.closed
    ) {
      scheduleCancelledGrace();
    }
  };

  try {
    if (attemptId !== currentAttemptId) {
      throw new GoogleSignInCancelledError();
    }

    if (canWrapWindowOpen && origWindowOpen) {
      window.open = ((...args: Parameters<typeof window.open>) => {
        const opened = origWindowOpen(...args);
        if (opened) {
          popupRef = opened;
          popupOpenedAt = Date.now();
        }
        restoreWindowOpen();
        return opened;
      }) as typeof window.open;
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleWindowFocus);
    }

    const abortPromise = new Promise<never>((_, reject) => {
      activeAbortReject = reject;
    });

    coopProbeTimer = setTimeout(() => {
      coopProbeTimer = null;
      if (attemptId !== currentAttemptId || !popupRef) return;
      try {
        if (popupRef.closed) {
          hadCoopFalsePositive = true;
          return;
        }
      } catch {
        hadCoopFalsePositive = true;
        return;
      }

      pollTimer = setInterval(() => {
        if (attemptId !== currentAttemptId) {
          if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
          return;
        }
        try {
          if (popupRef?.closed) {
            if (pollTimer) {
              clearInterval(pollTimer);
              pollTimer = null;
            }
            scheduleCancelledGrace();
          }
        } catch {
          if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
        }
      }, 300);
    }, 400);

    const provider = buildColabProvider(options);
    const result = await Promise.race([signInWithPopup(auth, provider), abortPromise]);
    restoreWindowOpen();

    if (attemptId !== currentAttemptId) {
      throw new GoogleSignInCancelledError();
    }

    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Não foi possível obter o token de acesso do Google Colab.');
    }
    cachedGoogleAccessToken = credential.accessToken;
    const now = Date.now();
    const expiresAt = now + OAUTH_SESSION_TTL_MS;
    await writeLoginMeta({
      uid: result.user.uid,
      email: result.user.email || '',
      loginAt: now,
      expiresAt,
      accessToken: cachedGoogleAccessToken,
    });
    const idToken = await result.user.getIdToken();
    return {
      user: mapFirebaseUser(result.user),
      accessToken: cachedGoogleAccessToken,
      idToken,
      expiresAt,
    };
  } catch (err: unknown) {
    if (attemptId !== currentAttemptId || isGoogleAuthCancellationError(err)) {
      throw new GoogleSignInCancelledError();
    }
    throw new Error(formatGoogleAuthErrorMessage(err));
  } finally {
    restoreWindowOpen();
    if (coopProbeTimer) clearTimeout(coopProbeTimer);
    if (pollTimer) clearInterval(pollTimer);
    if (graceTimer) clearTimeout(graceTimer);
    if (typeof window !== 'undefined') {
      window.removeEventListener('focus', handleWindowFocus);
    }
    if (attemptId === currentAttemptId) {
      activeAbortReject = null;
      isSigningIn = false;
    }
  }
}

export async function getGoogleAccessToken(): Promise<string | null> {
  return cachedGoogleAccessToken;
}

export function setInMemoryGoogleAccessToken(token: string | null): void {
  cachedGoogleAccessToken = token;
}

export async function saveGoogleOAuthSessionMeta(opts: {
  uid: string;
  email: string;
  accessToken: string;
  expiresAt: number;
}): Promise<void> {
  cachedGoogleAccessToken = opts.accessToken;
  await writeLoginMeta({
    uid: opts.uid,
    email: opts.email,
    loginAt: Date.now(),
    expiresAt: opts.expiresAt,
    accessToken: opts.accessToken,
  });
}

export async function clearGoogleOAuthTokenOnly(): Promise<void> {
  cachedGoogleAccessToken = null;
  await clearLoginMeta();
}

export async function getFreshFirebaseIdToken(forceRefresh = false): Promise<string | null> {
  const auth = getFirebaseAuthInstance();
  if (!auth?.currentUser) return null;
  try {
    return await auth.currentUser.getIdToken(forceRefresh);
  } catch {
    return null;
  }
}

export async function googleColabSignOut(): Promise<void> {
  cachedGoogleAccessToken = null;
  await clearLoginMeta();
  const auth = getFirebaseAuthInstance();
  if (auth) {
    await auth.signOut();
  }
}
