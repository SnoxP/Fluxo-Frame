/**
 * Legacy IndexedDB video cache cleanup & MIME normalization helper.
 *
 * Full-video IndexedDB/RAM caching was replaced by on-demand HTTP Range
 * streaming (`206 Partial Content`) via `/api/drive/stream/:fileId`, so videos
 * open immediately without storing hundreds of MB or GB in the browser.
 */

export const LEGACY_DRIVE_VIDEO_CACHE_DB_NAME = 'fluxoframe_video_cache_v1';

const GENERIC_MIME_TYPES = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/force-download',
]);

let legacyPurgePromise: Promise<boolean> | null = null;

export function normalizeBlobWithFallbackMime(
  blob: Blob,
  fallbackMimeType?: string,
): Blob {
  const currentType = (blob.type || '').trim().toLowerCase();
  if (!GENERIC_MIME_TYPES.has(currentType)) {
    return blob;
  }
  const candidate = (fallbackMimeType || 'video/mp4').trim();
  if (!candidate || GENERIC_MIME_TYPES.has(candidate.toLowerCase())) {
    return blob;
  }
  return blob.slice(0, blob.size, candidate);
}

/**
 * Deletes the legacy `fluxoframe_video_cache_v1` IndexedDB database (if present)
 * to reclaim browser disk space previously used by cached video blobs.
 * Safe to call repeatedly; executes once per page load.
 */
export function purgeLegacyDriveVideoCache(): Promise<boolean> {
  if (legacyPurgePromise) return legacyPurgePromise;

  if (typeof indexedDB === 'undefined' || typeof indexedDB.deleteDatabase !== 'function') {
    legacyPurgePromise = Promise.resolve(false);
    return legacyPurgePromise;
  }

  legacyPurgePromise = new Promise<boolean>((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(LEGACY_DRIVE_VIDEO_CACHE_DB_NAME);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
      req.onblocked = () => resolve(false);
    } catch {
      resolve(false);
    }
  });

  return legacyPurgePromise;
}

export function __resetLegacyDriveVideoCachePurgeForTests(): void {
  legacyPurgePromise = null;
}
