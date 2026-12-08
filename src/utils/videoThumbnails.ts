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

export function onThumbnailCacheUpdated(
  cb: (jobId: string) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (ev: Event) => {
    const detail = (ev as CustomEvent<{ jobId?: string }>).detail;
    if (detail?.jobId) cb(detail.jobId);
  };
  window.addEventListener(THUMB_UPDATED_EVENT, handler);
  return () => window.removeEventListener(THUMB_UPDATED_EVENT, handler);
}

function canvasElementToJpegBlob(
  source: HTMLVideoElement | HTMLImageElement,
  srcW: number,
  srcH: number
): Promise<Blob | null> {
  if (typeof document === 'undefined' || srcW <= 0 || srcH <= 0) {
    return Promise.resolve(null);
  }
  const { width, height } = computeThumbnailDimensions(srcW, srcH);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);
  try {
    ctx.drawImage(source, 0, 0, width, height);
    return new Promise((resolve) => {
      try {
        canvas.toBlob((blob) => resolve(blob), 'image/jpeg', 0.72);
      } catch {
        resolve(null);
      }
    });
  } catch {
    return Promise.resolve(null);
  }
}

export async function captureFirstFrameFromVideoElement(
  video: HTMLVideoElement
): Promise<Blob | null> {
  if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
    return null;
  }
  return canvasElementToJpegBlob(video, video.videoWidth, video.videoHeight);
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
        const blob = await canvasElementToJpegBlob(img, img.naturalWidth, img.naturalHeight);
        img.src = '';
        resolve(blob);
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
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    if (!url.startsWith('blob:') && !url.startsWith('data:')) {
      video.crossOrigin = 'anonymous';
    }

    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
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

    const timer = setTimeout(() => finish(null), 8000);

    const grab = async () => {
      const blob = await captureFirstFrameFromVideoElement(video);
      finish(blob);
    };

    video.onloadeddata = () => {
      if (video.currentTime > 0.05) {
        video.onseeked = () => void grab();
        try {
          video.currentTime = 0;
          return;
        } catch {
          // Fall through to grab current frame
        }
      }
      void grab();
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

export async function fetchDriveThumbnailUrl(
  fileId: string,
  accessToken: string
): Promise<string | null> {
  if (!fileId || !accessToken) return null;
  try {
    const res = await fetch(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=thumbnailLink,hasThumbnail`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { thumbnailLink?: string; hasThumbnail?: boolean };
    if (data.thumbnailLink && typeof data.thumbnailLink === 'string') {
      return data.thumbnailLink;
    }
    return null;
  } catch {
    return null;
  }
}
