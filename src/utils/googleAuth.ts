import { getApp, getApps, initializeApp, type FirebaseOptions } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  onAuthStateChanged,
  signInWithPopup,
  type Auth,
  type User,
} from 'firebase/auth';
import type { GoogleUserInfo } from '../types/interpolation';

export const COLAB_SCOPES = [
  'https://www.googleapis.com/auth/colaboratory',
  'https://www.googleapis.com/auth/drive.file',
];

type FirebaseAppletConfig = FirebaseOptions & { oAuthClientId?: string };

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

let cachedAuth: Auth | null = null;

function getFirebaseAuthInstance(): Auth | null {
  if (cachedAuth) return cachedAuth;
  const config = resolveFirebaseConfig();
  if (!config) return null;
  const app = getApps().length > 0 ? getApp() : initializeApp(config);
  cachedAuth = getAuth(app);
  return cachedAuth;
}

const colabProvider = new GoogleAuthProvider();
for (const scope of COLAB_SCOPES) {
  colabProvider.addScope(scope);
}
colabProvider.setCustomParameters({
  prompt: 'select_account',
});

let isSigningIn = false;
// Strictly held in memory (never stored in localStorage or sessionStorage)
let cachedGoogleAccessToken: string | null = null;

function mapFirebaseUser(user: User): GoogleUserInfo {
  return {
    uid: user.uid,
    name: user.displayName || user.email?.split('@')[0] || 'Usuário Google',
    email: user.email || '',
    photoUrl: user.photoURL,
  };
}

export function initGoogleAuth(
  onAuthReady: (user: GoogleUserInfo, accessToken: string) => void,
  onAuthCleared: () => void
): () => void {
  const auth = getFirebaseAuthInstance();
  if (!auth) {
    onAuthCleared();
    return () => {};
  }
  return onAuthStateChanged(auth, (fbUser) => {
    if (fbUser && cachedGoogleAccessToken) {
      onAuthReady(mapFirebaseUser(fbUser), cachedGoogleAccessToken);
      return;
    }
    if (!isSigningIn) {
      cachedGoogleAccessToken = null;
      onAuthCleared();
    }
  });
}

export async function googleColabSignIn(): Promise<{
  user: GoogleUserInfo;
  accessToken: string;
}> {
  const auth = getFirebaseAuthInstance();
  if (!auth) {
    throw new Error(
      'Autenticação Google não configurada neste servidor. Defina as variáveis VITE_FIREBASE_* no ambiente de hospedagem.'
    );
  }
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, colabProvider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Não foi possível obter o token de acesso do Google Colab.');
    }
    cachedGoogleAccessToken = credential.accessToken;
    return {
      user: mapFirebaseUser(result.user),
      accessToken: cachedGoogleAccessToken,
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

export async function googleColabSignOut(): Promise<void> {
  cachedGoogleAccessToken = null;
  const auth = getFirebaseAuthInstance();
  if (auth) {
    await auth.signOut();
  }
}
