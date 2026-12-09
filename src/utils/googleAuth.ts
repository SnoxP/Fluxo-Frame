import { getApp, getApps, initializeApp, type FirebaseOptions } from 'firebase/app';
import {
  GoogleAuthProvider,
  browserLocalPersistence,
  getAuth,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  type Auth,
  type User,
} from 'firebase/auth';
import type { GoogleUserInfo } from '../types/interpolation';
import { OAUTH_SESSION_TTL_MS, isGoogleSessionActive } from './googleAuthHelpers';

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
  const auth = getAuth(app);
  void setPersistence(auth, browserLocalPersistence).catch(() => {});
  cachedAuth = auth;
  return cachedAuth;
}

export function getSharedFirebaseAuth(): Auth | null {
  return getFirebaseAuthInstance();
}

function buildColabProvider(loginHintEmail?: string): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  for (const scope of COLAB_SCOPES) {
    provider.addScope(scope);
  }
  if (loginHintEmail && loginHintEmail.trim()) {
    provider.setCustomParameters({
      login_hint: loginHintEmail.trim(),
    });
  } else {
    provider.setCustomParameters({
      prompt: 'select_account',
    });
  }
  return provider;
}

let isSigningIn = false;
// Access token is kept strictly in memory (never in localStorage or sessionStorage)
let cachedGoogleAccessToken: string | null = null;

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
  expiresAt: number;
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
      let expiresAt: number;
      let restoredAccessToken: string | null = cachedGoogleAccessToken;

      if (existingMeta && existingMeta.uid === fbUser.uid) {
        expiresAt = existingMeta.expiresAt;
        if (
          !restoredAccessToken &&
          typeof existingMeta.accessToken === 'string' &&
          existingMeta.accessToken.trim().length > 20
        ) {
          restoredAccessToken = existingMeta.accessToken;
        }
      } else {
        const lastSignInMs = fbUser.metadata.lastSignInTime
          ? Date.parse(fbUser.metadata.lastSignInTime)
          : NaN;
        const baseTs = Number.isFinite(lastSignInMs) ? lastSignInMs : now;
        expiresAt = baseTs + OAUTH_SESSION_TTL_MS;
        await writeLoginMeta({
          uid: fbUser.uid,
          email: fbUser.email || '',
          loginAt: baseTs,
          expiresAt,
          accessToken: restoredAccessToken,
        });
      }

      if (!isGoogleSessionActive(expiresAt, now)) {
        cachedGoogleAccessToken = null;
        await clearLoginMeta();
        try {
          await auth.signOut();
        } catch {
          // Ignore signOut error during auto-expiry
        }
        if (!cancelled) onAuthCleared();
        return;
      }

      if (restoredAccessToken) {
        cachedGoogleAccessToken = restoredAccessToken;
      }

      try {
        const idToken = await fbUser.getIdToken();
        if (!cancelled) {
          onAuthRestored({
            user: mapFirebaseUser(fbUser),
            idToken,
            accessToken: restoredAccessToken,
            expiresAt,
          });
        }
      } catch {
        if (!cancelled && !isSigningIn) {
          cachedGoogleAccessToken = null;
          onAuthCleared();
        }
      }
    })();
  });
  return () => {
    cancelled = true;
    unsub();
  };
}

export async function googleColabSignIn(loginHintEmail?: string): Promise<{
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
  try {
    isSigningIn = true;
    await setPersistence(auth, browserLocalPersistence).catch(() => {});
    const provider = buildColabProvider(loginHintEmail);
    const result = await signInWithPopup(auth, provider);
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
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      throw new Error('Login com o Google cancelado.');
    }
    if (code === 'auth/popup-blocked') {
      throw new Error(
        'O navegador bloqueou o popup do Google. Permita popups para este site e tente novamente.'
      );
    }
    if (code === 'auth/unauthorized-domain') {
      throw new Error(
        'Este domínio ainda não está autorizado nas configurações de autenticação do projeto.'
      );
    }
    throw err instanceof Error ? err : new Error('Falha ao conectar com a conta Google.');
  } finally {
    isSigningIn = false;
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

export async function googleColabSignOut(): Promise<void> {
  cachedGoogleAccessToken = null;
  await clearLoginMeta();
  const auth = getFirebaseAuthInstance();
  if (auth) {
    await auth.signOut();
  }
}
