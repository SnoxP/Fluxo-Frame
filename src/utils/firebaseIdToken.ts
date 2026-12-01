import crypto from 'crypto';

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

export interface VerifiedFirebaseClaims {
  uid: string;
  email?: string;
  name?: string;
  picture?: string;
  exp: number;
  iat: number;
  authTime?: number;
}

interface CertCache {
  certs: Record<string, string>;
  expiresAtMs: number;
}

let cachedCerts: CertCache | null = null;

function parseMaxAgeMs(cacheControlHeader: string | null): number {
  if (!cacheControlHeader) return 3600 * 1000;
  const match = cacheControlHeader.match(/max-age=(\d+)/i);
  if (!match) return 3600 * 1000;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 3600 * 1000;
}

async function defaultFetchCerts(): Promise<{ certs: Record<string, string>; ttlMs: number }> {
  const res = await fetch(FIREBASE_CERTS_URL, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`Falha ao consultar certificados públicos do Firebase (${res.status}).`);
  }
  const certs = (await res.json()) as Record<string, string>;
  const ttlMs = parseMaxAgeMs(res.headers.get('cache-control'));
  return { certs, ttlMs };
}

function decodeBase64UrlJson<T>(segment: string): T {
  const raw = Buffer.from(segment, 'base64url').toString('utf8');
  return JSON.parse(raw) as T;
}

export async function verifyFirebaseIdToken(
  idToken: string,
  expectedProjectId: string,
  options?: {
    fetchCerts?: () => Promise<{ certs: Record<string, string>; ttlMs: number }>;
    nowMs?: number;
  }
): Promise<VerifiedFirebaseClaims> {
  const token = idToken.trim();
  const projectId = expectedProjectId.trim();
  if (!token || !projectId) {
    throw new Error('Token ou projeto Firebase ausente.');
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Formato de token Firebase inválido.');
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  if (!headerB64 || !payloadB64 || !signatureB64) {
    throw new Error('Token Firebase incompleto.');
  }

  let header: { alg?: string; kid?: string };
  let payload: {
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    auth_time?: number;
    email?: string;
    name?: string;
    picture?: string;
  };
  try {
    header = decodeBase64UrlJson(headerB64);
    payload = decodeBase64UrlJson(payloadB64);
  } catch {
    throw new Error('Não foi possível decodificar o token Firebase.');
  }

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Algoritmo ou chave do token Firebase inválida.');
  }

  const nowMs = options?.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  if (payload.aud !== projectId) {
    throw new Error('Projeto do token Firebase não corresponde a este aplicativo.');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Emissor do token Firebase inválido.');
  }
  if (typeof payload.sub !== 'string' || !payload.sub.trim() || payload.sub.length > 128) {
    throw new Error('Identificador de usuário inválido no token Firebase.');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Token Firebase expirado.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Timestamp iat inválido no token Firebase.');
  }
  if (typeof payload.auth_time === 'number' && payload.auth_time > nowSec + 300) {
    throw new Error('Timestamp auth_time inválido no token Firebase.');
  }

  let certsMap: Record<string, string> | undefined;
  const fetchFn = options?.fetchCerts ?? defaultFetchCerts;

  if (!options?.fetchCerts && cachedCerts && cachedCerts.expiresAtMs > nowMs && cachedCerts.certs[header.kid]) {
    certsMap = cachedCerts.certs;
  } else {
    const loaded = await fetchFn();
    certsMap = loaded.certs;
    if (!options?.fetchCerts) {
      cachedCerts = {
        certs: loaded.certs,
        expiresAtMs: nowMs + Math.max(60_000, loaded.ttlMs),
      };
    }
  }

  const certPem = certsMap?.[header.kid];
  if (!certPem) {
    throw new Error('Chave pública do token Firebase não encontrada.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const signatureBuf = Buffer.from(signatureB64, 'base64url');
  const isValid = verifier.verify(certPem, signatureBuf);
  if (!isValid) {
    throw new Error('Assinatura do token Firebase inválida.');
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    name: typeof payload.name === 'string' ? payload.name : undefined,
    picture: typeof payload.picture === 'string' ? payload.picture : undefined,
    exp: payload.exp,
    iat: payload.iat,
    authTime: typeof payload.auth_time === 'number' ? payload.auth_time : undefined,
  };
}

export function deriveGoogleOwnerId(firebaseUid: string): string {
  const hash = crypto.createHash('sha256').update(firebaseUid).digest('hex').slice(0, 16);
  return `google_${hash}`;
}
