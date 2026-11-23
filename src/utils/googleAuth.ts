import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  onAuthStateChanged,
  signInWithPopup,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import type { GoogleUserInfo } from '../types/interpolation';

export const COLAB_SCOPES = ['https://www.googleapis.com/auth/colaboratory'];

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);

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
      throw new Error('O navegador bloqueou o popup do Google. Permita popups para este site e tente novamente.');
    }
    if (code === 'auth/unauthorized-domain') {
      throw new Error('Este domínio ainda não está autorizado nas configurações de autenticação do projeto.');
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
  await auth.signOut();
}
