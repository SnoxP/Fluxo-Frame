import { isGifFileName } from './interpolation';

export type HistoryGridMode = '1x1' | '2x2' | '3x3';

export interface HistoryGridLayoutConfig {
  mode: HistoryGridMode;
  label: string;
  columns: 1 | 2 | 3;
  gridClass: string;
  sidebarWidthClass: string;
}

export const HISTORY_GRID_MODES: readonly HistoryGridMode[] = ['1x1', '2x2', '3x3'];

export function getHistoryGridConfig(mode: HistoryGridMode): HistoryGridLayoutConfig {
  switch (mode) {
    case '2x2':
      return {
        mode: '2x2',
        label: '2×2',
        columns: 2,
        gridClass: 'grid grid-cols-2 gap-2',
        sidebarWidthClass: 'lg:w-[356px]',
      };
    case '3x3':
      return {
        mode: '3x3',
        label: '3×3',
        columns: 3,
        gridClass: 'grid grid-cols-3 gap-1.5',
        sidebarWidthClass: 'lg:w-[420px]',
      };
    case '1x1':
    default:
      return {
        mode: '1x1',
        label: '1×1',
        columns: 1,
        gridClass: 'grid grid-cols-1 gap-2.5',
        sidebarWidthClass: 'lg:w-[296px]',
      };
  }
}

export function normalizeHistoryGridMode(raw: string | null | undefined): HistoryGridMode {
  if (raw === '2x2' || raw === '3x3') return raw;
  return '1x1';
}

export const THUMBNAIL_MAX_WIDTH = 320;

export function computeThumbnailDimensions(
  srcWidth: number,
  srcHeight: number,
  maxWidth = THUMBNAIL_MAX_WIDTH
): { width: number; height: number } {
  if (
    !Number.isFinite(srcWidth) ||
    !Number.isFinite(srcHeight) ||
    srcWidth <= 0 ||
    srcHeight <= 0
  ) {
    const fallbackW = Math.max(2, Math.round(maxWidth / 2) * 2);
    const fallbackH = Math.max(2, Math.round((fallbackW * 9) / 16 / 2) * 2);
    return { width: fallbackW, height: fallbackH };
  }
  const targetW = Math.min(maxWidth, srcWidth);
  const scale = targetW / srcWidth;
  const width = Math.max(2, Math.round(targetW / 2) * 2);
  const height = Math.max(2, Math.round((srcHeight * scale) / 2) * 2);
  return { width, height };
}

export interface FramePixelAnalysis {
  unpainted: boolean;
  nearBlack: boolean;
}

export function analyzeFrameRgba(rgba: ArrayLike<number>): FramePixelAnalysis {
  const totalPixels = Math.floor(rgba.length / 4);
  if (totalPixels <= 0) {
    return { unpainted: true, nearBlack: true };
  }
  const step = Math.max(1, Math.floor(totalPixels / 64));
  let hasAlpha = false;
  let hasVisibleColor = false;

  for (let p = 0; p < totalPixels; p += step) {
    const idx = p * 4;
    const r = rgba[idx] ?? 0;
    const g = rgba[idx + 1] ?? 0;
    const b = rgba[idx + 2] ?? 0;
    const a = rgba[idx + 3] ?? 0;
    if (a > 0) {
      hasAlpha = true;
      if (r > 8 || g > 8 || b > 8) {
        hasVisibleColor = true;
        break;
      }
    }
  }

  return {
    unpainted: !hasAlpha,
    nearBlack: !hasVisibleColor,
  };
}

export function pickDriveThumbnailCandidates(
  resultDriveFileId?: string,
  sourceDriveFileId?: string
): string[] {
  const out: string[] = [];
  if (resultDriveFileId && resultDriveFileId.trim()) {
    out.push(resultDriveFileId.trim());
  }
  if (
    sourceDriveFileId &&
    sourceDriveFileId.trim() &&
    !out.includes(sourceDriveFileId.trim())
  ) {
    out.push(sourceDriveFileId.trim());
  }
  return out;
}

const THUMB_DB_NAME = 'fluxoframe_thumbs_v1';
const THUMB_STORE_NAME = 'thumbnails';
const THUMB_UPDATED_EVENT = 'fluxoframe:thumbnail-updated';

let thumbDbPromise: Promise<IDBDatabase | null> | null = null;

function openThumbDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (thumbDbPromise) return thumbDbPromise;
  thumbDbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(THUMB_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(THUMB_STORE_NAME)) {
          db.createObjectStore(THUMB_STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return thumbDbPromise;
}

export async function getCachedJobThumbnailBlob(jobId: string): Promise<Blob | null> {
  const db = await openThumbDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(THUMB_STORE_NAME, 'readonly');
      const req = tx.objectStore(THUMB_STORE_NAME).get(jobId);
      req.onsuccess = () => {
        const val = req.result;
        resolve(val instanceof Blob && val.size > 0 ? val : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function saveJobThumbnailBlob(jobId: string, blob: Blob): Promise<void> {
  if (!jobId || !(blob instanceof Blob) || blob.size <= 0) return;
  const db = await openThumbDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(THUMB_STORE_NAME, 'readwrite');
      tx.objectStore(THUMB_STORE_NAME).put(blob, jobId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(THUMB_UPDATED_EVENT, { detail: { jobId } }));
  }
}

export async function deleteCachedJobThumbnail(jobId: string): Promise<void> {
  if (!jobId) return;
  const db = await openThumbDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(THUMB_STORE_NAME, 'readwrite');
      tx.objectStore(THUMB_STORE_NAME).delete(jobId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function onThumbnailCacheUpdated(cb: (jobId: string) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (ev: Event) => {
    const detail = (ev as CustomEvent<{ jobId?: string }>).detail;
    if (detail?.jobId) cb(detail.jobId);
  };
  window.addEventListener(THUMB_UPDATED_EVENT, handler);
  return () => window.removeEventListener(THUMB_UPDATED_EVENT, handler);
}

interface CanvasCaptureResult {
  blob: Blob | null;
  unpainted: boolean;
  nearBlack: boolean;
}

function canvasElementToJpeg(
  source: HTMLVideoElement | HTMLImageElement,
  srcW: number,
  srcH: number
): Promise<CanvasCaptureResult> {
  if (typeof document === 'undefined' || srcW <= 0 || srcH <= 0) {
    return Promise.resolve({ blob: null, unpainted: true, nearBlack: true });
  }
  const { width, height } = computeThumbnailDimensions(srcW, srcH);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return Promise.resolve({ blob: null, unpainted: true, nearBlack: true });
  }
  try {
    ctx.drawImage(source, 0, 0, width, height);
    const imgData = ctx.getImageData(0, 0, width, height).data;
    const analysis = analyzeFrameRgba(imgData);
    if (analysis.unpainted) {
      return Promise.resolve({ blob: null, unpainted: true, nearBlack: true });
    }
    return new Promise((resolve) => {
      try {
        canvas.toBlob(
          (blob) =>
            resolve({
              blob,
              unpainted: false,
              nearBlack: analysis.nearBlack,
            }),
          'image/jpeg',
          0.76
        );
      } catch {
        resolve({ blob: null, unpainted: true, nearBlack: true });
      }
    });
  } catch {
    return Promise.resolve({ blob: null, unpainted: true, nearBlack: true });
  }
}

export async function captureFirstFrameFromVideoElement(
  video: HTMLVideoElement,
  options?: { allowNearBlack?: boolean }
): Promise<Blob | null> {
  if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return null;
  }
  const result = await canvasElementToJpeg(video, video.videoWidth, video.videoHeight);
  if (result.unpainted) return null;
  if (result.nearBlack && !options?.allowNearBlack) return null;
  return result.blob;
}

export async function extractFirstFrameFromUrl(
  url: string,
  isGif = false
): Promise<Blob | null> {
  if (typeof document === 'undefined' || !url) return null;

  if (isGif) {
    return new Promise((resolve) => {
      const img = new Image();
      if (!url.startsWith('blob:') && !url.startsWith('data:')) {
        img.crossOrigin = 'anonymous';
      }
      const timer = setTimeout(() => {
        img.src = '';
        resolve(null);
      }, 6000);
      img.onload = async () => {
        clearTimeout(timer);
        const res = await canvasElementToJpeg(img, img.naturalWidth, img.naturalHeight);
        img.src = '';
        resolve(res.unpainted ? null : res.blob);
      };
      img.onerror = () => {
        clearTimeout(timer);
        img.src = '';
        resolve(null);
      };
      img.src = url;
    });
  }

  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    if (!url.startsWith('blob:') && !url.startsWith('data:')) {
      video.crossOrigin = 'anonymous';
    }

    let settled = false;
    let triedMidSeek = false;
    const cleanup = () => {
      clearTimeout(timer);
      video.oncanplay = null;
      video.onloadeddata = null;
      video.onseeked = null;
      video.onerror = null;
      video.removeAttribute('src');
      try {
        video.load();
      } catch {
        // Ignore cleanup errors
      }
    };
    const finish = (blob: Blob | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(blob);
    };

    const timer = setTimeout(() => finish(null), 10000);

    const grab = async (allowNearBlackFallback: boolean) => {
      if (settled || video.readyState < 2 || video.videoWidth <= 0) return;
      const res = await canvasElementToJpeg(video, video.videoWidth, video.videoHeight);
      if (!res.unpainted && !res.nearBlack && res.blob) {
        finish(res.blob);
        return;
      }
      // If frame 0 is unpainted or black fade-in, seek briefly into the clip to get a real frame
      if (
        !triedMidSeek &&
        Number.isFinite(video.duration) &&
        video.duration > 0.2
      ) {
        triedMidSeek = true;
        const targetSec = Math.min(0.4, Math.max(0.08, video.duration * 0.05));
        video.onseeked = () => {
          requestAnimationFrame(() => void grab(true));
        };
        try {
          video.currentTime = targetSec;
          return;
        } catch {
          // Fall through
        }
      }
      if (allowNearBlackFallback && !res.unpainted && res.blob) {
        finish(res.blob);
        return;
      }
      if (!res.unpainted && res.blob) {
        finish(res.blob);
        return;
      }
      finish(null);
    };

    const onFrameReady = () => {
      if (settled) return;
      requestAnimationFrame(() => void grab(false));
    };

    video.oncanplay = onFrameReady;
    video.onloadeddata = () => {
      // Wait briefly for canplay/paint, or capture if canplay doesn't fire quickly
      setTimeout(() => {
        if (!settled && video.readyState >= 2) {
          onFrameReady();
        }
      }, 120);
    };
    video.onerror = () => finish(null);
    video.src = url;
  });
}

export async function captureAndCacheFirstFrameFromFile(
  jobId: string,
  file: File
): Promise<void> {
  if (typeof URL === 'undefined' || !jobId || !file) return;
  const objUrl = URL.createObjectURL(file);
  try {
    const blob = await extractFirstFrameFromUrl(objUrl, isGifFileName(file.name));
    if (blob) {
      await saveJobThumbnailBlob(jobId, blob);
    }
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

export async function captureAndCacheFirstFrameFromVideoUrl(
  jobId: string,
  mediaUrl: string,
  isGif = false
): Promise<boolean> {
  if (!jobId || !mediaUrl) return false;
  const existing = await getCachedJobThumbnailBlob(jobId);
  if (existing) return true;
  const blob = await extractFirstFrameFromUrl(mediaUrl, isGif);
  if (blob) {
    await saveJobThumbnailBlob(jobId, blob);
    return true;
  }
  return false;
}

export interface DriveFileThumbMeta {
  thumbnailLink: string | null;
  sizeBytes: number | null;
  mimeType: string | null;
}

export async function fetchDriveFileThumbMeta(
  fileId: string,
  accessToken: string
): Promise<DriveFileThumbMeta | null> {
  if (!fileId || !accessToken) return null;
  try {
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=thumbnailLink,hasThumbnail,size,mimeType`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      thumbnailLink?: string;
      hasThumbnail?: boolean;
      size?: string;
      mimeType?: string;
    };
    const parsedSize = data.size ? Number(data.size) : NaN;
    return {
      thumbnailLink:
        data.thumbnailLink && typeof data.thumbnailLink === 'string'
          ? data.thumbnailLink
          : null,
      sizeBytes: Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : null,
      mimeType: typeof data.mimeType === 'string' ? data.mimeType : null,
    };
  } catch {
    return null;
  }
}

export async function fetchDriveThumbnailUrl(
  fileId: string,
  accessToken: string
): Promise<string | null> {
  const meta = await fetchDriveFileThumbMeta(fileId, accessToken);
  return meta?.thumbnailLink ?? null;
}

const MAX_FULL_DRIVE_THUMB_DOWNLOAD_BYTES = 30 * 1024 * 1024;
const PARTIAL_DRIVE_THUMB_BYTES = 8 * 1024 * 1024;

export async function extractFirstFrameFromDriveFile(
  fileId: string,
  accessToken: string,
  opts?: { sizeBytes?: number | null; mimeType?: string | null; isGif?: boolean }
): Promise<Blob | null> {
  if (typeof URL === 'undefined' || !fileId || !accessToken) return null;
  const usePartial =
    typeof opts?.sizeBytes === 'number' &&
    opts.sizeBytes > MAX_FULL_DRIVE_THUMB_DOWNLOAD_BYTES &&
    !opts?.isGif;

  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
    };
    if (usePartial) {
      headers.Range = `bytes=0-${PARTIAL_DRIVE_THUMB_BYTES - 1}`;
    }

    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      { headers }
    );
    if (!res.ok) return null;

    const rawBlob = await res.blob();
    if (!rawBlob || rawBlob.size <= 0) return null;

    const typedBlob =
      opts?.mimeType && rawBlob.type !== opts.mimeType
        ? new Blob([rawBlob], { type: opts.mimeType })
        : rawBlob;

    const objUrl = URL.createObjectURL(typedBlob);
    try {
      return await extractFirstFrameFromUrl(objUrl, Boolean(opts?.isGif));
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  } catch {
    return null;
  }
}
