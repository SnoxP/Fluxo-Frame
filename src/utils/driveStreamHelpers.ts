export const ALLOWED_STREAM_MIME_TYPES = new Set<string>([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
  'video/x-msvideo',
  'image/gif',
]);

const DRIVE_FILE_ID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;
const HTTP_RANGE_HEADER_REGEX = /^bytes=(?:\d+-\d*|\d*-\d+)(?:,\s*(?:\d+-\d*|\d*-\d+))*$/;

export function isValidDriveFileId(id: unknown): id is string {
  return typeof id === 'string' && DRIVE_FILE_ID_REGEX.test(id);
}

/**
 * Validates and sanitizes an incoming HTTP `Range` request header.
 * Returns null if missing, empty, or malformed (e.g. non-bytes unit,
 * unbounded `-`, injection characters, or excessive length).
 */
export function sanitizeHttpRangeHeader(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (!HTTP_RANGE_HEADER_REGEX.test(trimmed)) return null;
  return trimmed;
}

function normalizeMimeCandidate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const base = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!base || !ALLOWED_STREAM_MIME_TYPES.has(base)) return null;
  return base;
}

/**
 * Resolves a safe, allowlisted media Content-Type so untrusted upstream
 * MIME types (such as text/html or image/svg+xml) can never be served.
 */
export function resolveSafeMediaContentType(
  upstreamType?: string | null,
  fallbackHint?: string | null,
): string {
  return (
    normalizeMimeCandidate(upstreamType) ||
    normalizeMimeCandidate(fallbackHint) ||
    'video/mp4'
  );
}

/**
 * Sanitizes a download filename to prevent header injection, path traversal,
 * or broken quotes in `Content-Disposition`.
 */
export function sanitizeDownloadFilename(
  raw: unknown,
  fallback = 'video.mp4',
): string {
  const safeFallback =
    typeof fallback === 'string' && fallback.trim() ? fallback.trim() : 'video.mp4';
  if (typeof raw !== 'string') return safeFallback;

  const cleaned = raw
    // Remove ASCII control characters including CR/LF and DEL
    .replace(/[\x00-\x1f\x7f]/g, '')
    // Replace path separators, traversal dot-runs, and quote/semicolon header delimiters
    .replace(/[\\/:"*?<>|;]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/_+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return safeFallback;
  }

  // Strip leading dots/underscores left by stripped path prefixes
  const withoutLeadingJunk = cleaned.replace(/^[._]+/, '').trim();
  if (!withoutLeadingJunk) {
    return safeFallback;
  }

  return withoutLeadingJunk.slice(0, 180);
}

/**
 * Builds an RFC 5987 safe `Content-Disposition: attachment` header value.
 */
export function buildContentDispositionAttachment(fileName: string): string {
  const safeName = sanitizeDownloadFilename(fileName);
  // ASCII fallback for legacy clients
  const asciiName = safeName
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\;]/g, '_');
  const encodedUtf8 = encodeURIComponent(safeName).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiName || 'video.mp4'}"; filename*=UTF-8''${encodedUtf8}`;
}

export interface BuildDriveStreamUrlOptions {
  ticket?: string | null;
  mimeType?: string | null;
  download?: boolean;
  fileName?: string | null;
  reloadTick?: number;
}

/**
 * Constructs the same-origin HTTP Range streaming URL for a Google Drive file.
 * Never accepts or embeds a Google OAuth access token.
 */
export function buildDriveStreamUrl(
  fileId: string,
  options: BuildDriveStreamUrlOptions = {},
): string {
  const params = new URLSearchParams();

  if (options.ticket && typeof options.ticket === 'string') {
    params.set('ticket', options.ticket);
  }

  const safeMime = normalizeMimeCandidate(options.mimeType);
  if (safeMime) {
    params.set('mime', safeMime);
  }

  if (options.download) {
    params.set('download', '1');
    if (options.fileName) {
      params.set('filename', sanitizeDownloadFilename(options.fileName));
    }
  }

  if (typeof options.reloadTick === 'number' && options.reloadTick > 0) {
    params.set('r', String(Math.floor(options.reloadTick)));
  }

  const qs = params.toString();
  const basePath = `/api/drive/stream/${encodeURIComponent(fileId)}`;
  return qs ? `${basePath}?${qs}` : basePath;
}
