import {
  buildDriveStreamUrl,
  type BuildDriveStreamUrlOptions,
} from './driveStreamHelpers';

export { buildDriveStreamUrl, type BuildDriveStreamUrlOptions };

export class DriveStreamError extends Error {
  status: number;
  authExpired: boolean;

  constructor(message: string, status = 0, authExpired = false) {
    super(message);
    this.name = 'DriveStreamError';
    this.status = status;
    this.authExpired = authExpired;
  }
}

interface CachedTicketEntry {
  ticket: string;
  expiresAt: number;
  googleToken: string;
  sessionToken: string;
}

const TICKET_REFRESH_MARGIN_MS = 60_000;

let currentAppSessionToken: string | null = null;
let currentGoogleAccessToken: string | null = null;
let cachedTicket: CachedTicketEntry | null = null;
let inFlightTicketPromise: Promise<CachedTicketEntry> | null = null;

export interface DriveStreamAuthContext {
  googleAccessToken?: string | null;
  appSessionToken?: string | null;
  initialTicket?: string | null;
  initialTicketExpiresAt?: number | null;
}

export function setDriveStreamAuthContext(ctx: DriveStreamAuthContext): void {
  if ('appSessionToken' in ctx) {
    const nextSession = ctx.appSessionToken?.trim() || null;
    if (nextSession !== currentAppSessionToken) {
      currentAppSessionToken = nextSession;
      cachedTicket = null;
      inFlightTicketPromise = null;
    }
  }

  if ('googleAccessToken' in ctx) {
    const nextGoogle = ctx.googleAccessToken?.trim() || null;
    if (nextGoogle !== currentGoogleAccessToken) {
      currentGoogleAccessToken = nextGoogle;
      if (!nextGoogle) {
        cachedTicket = null;
        inFlightTicketPromise = null;
      }
    }
  }

  if (
    ctx.initialTicket &&
    typeof ctx.initialTicketExpiresAt === 'number' &&
    ctx.initialTicketExpiresAt > Date.now() + TICKET_REFRESH_MARGIN_MS
  ) {
    cachedTicket = {
      ticket: ctx.initialTicket,
      expiresAt: ctx.initialTicketExpiresAt,
      googleToken: currentGoogleAccessToken || '',
      sessionToken: currentAppSessionToken || '',
    };
  }
}

export function clearDriveStreamAuthContext(): void {
  currentAppSessionToken = null;
  currentGoogleAccessToken = null;
  cachedTicket = null;
  inFlightTicketPromise = null;
}

export function invalidateDriveStreamTicket(): void {
  cachedTicket = null;
  inFlightTicketPromise = null;
}

export interface EnsureDriveStreamTicketOptions {
  forceRefresh?: boolean;
  appSessionToken?: string | null;
  fetchImpl?: typeof fetch;
}

/**
 * Ensures a valid short-lived HMAC streaming ticket exists for `<video src>`
 * and native `<a download>` requests. Never places the Google OAuth access
 * token in any URL.
 */
export async function ensureDriveStreamTicket(
  googleAccessToken?: string | null,
  options: EnsureDriveStreamTicketOptions = {},
): Promise<string> {
  const effectiveGoogleToken = (googleAccessToken ?? currentGoogleAccessToken ?? '').trim();
  const effectiveSessionToken = (options.appSessionToken ?? currentAppSessionToken ?? '').trim();
  const now = Date.now();

  if (
    !options.forceRefresh &&
    cachedTicket &&
    cachedTicket.expiresAt - now > TICKET_REFRESH_MARGIN_MS &&
    cachedTicket.googleToken === effectiveGoogleToken &&
    cachedTicket.sessionToken === effectiveSessionToken
  ) {
    return cachedTicket.ticket;
  }

  if (!options.forceRefresh && inFlightTicketPromise) {
    const entry = await inFlightTicketPromise;
    if (
      entry.googleToken === effectiveGoogleToken &&
      entry.sessionToken === effectiveSessionToken &&
      entry.expiresAt - Date.now() > TICKET_REFRESH_MARGIN_MS
    ) {
      return entry.ticket;
    }
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    'X-Requested-With': 'FluxoFrame',
  };
  if (effectiveSessionToken) {
    headers['X-App-Session'] = effectiveSessionToken;
  }
  if (effectiveGoogleToken) {
    headers.Authorization = `Bearer ${effectiveGoogleToken}`;
  }

  const requestPromise: Promise<CachedTicketEntry> = (async () => {
    const res = await fetchFn('/api/drive/stream-ticket', {
      method: 'POST',
      credentials: 'same-origin',
      headers,
    });

    if (!res.ok) {
      let errMsg = 'Não foi possível preparar o streaming do vídeo no Google Drive.';
      try {
        const body = (await res.json()) as { error?: string };
        if (body?.error) errMsg = body.error;
      } catch {
        // Ignore JSON parse failure
      }
      throw new DriveStreamError(errMsg, res.status, res.status === 401);
    }

    const data = (await res.json()) as { ticket?: string; expiresAt?: number };
    if (!data?.ticket) {
      throw new DriveStreamError('Ticket de streaming não retornado pelo servidor.', 500, false);
    }

    const entry: CachedTicketEntry = {
      ticket: data.ticket,
      expiresAt:
        typeof data.expiresAt === 'number' && data.expiresAt > Date.now()
          ? data.expiresAt
          : Date.now() + 45 * 60 * 1000,
      googleToken: effectiveGoogleToken,
      sessionToken: effectiveSessionToken,
    };
    cachedTicket = entry;
    return entry;
  })();

  inFlightTicketPromise = requestPromise;
  try {
    const resolved = await requestPromise;
    return resolved.ticket;
  } finally {
    if (inFlightTicketPromise === requestPromise) {
      inFlightTicketPromise = null;
    }
  }
}

export interface ResolveDriveStreamUrlOptions
  extends Omit<BuildDriveStreamUrlOptions, 'ticket'> {
  forceRefresh?: boolean;
  appSessionToken?: string | null;
  fetchImpl?: typeof fetch;
}

/**
 * Resolves a ready-to-play same-origin HTTP Range streaming URL
 * (`/api/drive/stream/:fileId?ticket=...`) for a Google Drive video.
 */
export async function resolveDriveStreamUrl(
  fileId: string,
  googleAccessToken?: string | null,
  options: ResolveDriveStreamUrlOptions = {},
): Promise<string> {
  const ticket = await ensureDriveStreamTicket(googleAccessToken, {
    forceRefresh: options.forceRefresh,
    appSessionToken: options.appSessionToken,
    fetchImpl: options.fetchImpl,
  });

  return buildDriveStreamUrl(fileId, {
    ticket,
    mimeType: options.mimeType,
    download: options.download,
    fileName: options.fileName,
    reloadTick: options.reloadTick,
  });
}

export interface DriveStreamProbeResult {
  ok: boolean;
  status: number;
  authExpired: boolean;
  message: string;
}

/**
 * Performs a lightweight `HEAD` request (0 video bytes transferred) when a
 * `<video>` element reports a playback error, so the UI can distinguish
 * expired Google OAuth sessions from missing files or network hiccups.
 */
export async function probeDriveStreamError(
  streamUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DriveStreamProbeResult> {
  try {
    const res = await fetchImpl(streamUrl, {
      method: 'HEAD',
      credentials: 'same-origin',
    });
    if (res.ok || res.status === 206) {
      return {
        ok: true,
        status: res.status,
        authExpired: false,
        message: 'O navegador não conseguiu decodificar o formato deste vídeo.',
      };
    }
    if (res.status === 401) {
      return {
        ok: false,
        status: 401,
        authExpired: true,
        message:
          'Sessão do Google Drive expirada. Reconecte sua conta Google para reproduzir este vídeo.',
      };
    }
    if (res.status === 403) {
      return {
        ok: false,
        status: 403,
        authExpired: false,
        message: 'Sem permissão para acessar este vídeo no Google Drive.',
      };
    }
    if (res.status === 404) {
      return {
        ok: false,
        status: 404,
        authExpired: false,
        message:
          'Arquivo não encontrado no Google Drive (pode ter sido movido para a lixeira ou excluído).',
      };
    }
    return {
      ok: false,
      status: res.status,
      authExpired: false,
      message: `Não foi possível transmitir este vídeo do Google Drive (HTTP ${res.status}).`,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      authExpired: false,
      message: 'Erro de rede ao transmitir o vídeo do Google Drive. Tente novamente.',
    };
  }
}
