const VIDEO_CACHE_DB_NAME = 'fluxoframe_video_cache_v1';
const VIDEO_CACHE_DB_VERSION = 1;
const VIDEO_BLOB_STORE = 'videos';
const VIDEO_META_STORE = 'meta';

export const MAX_SINGLE_CACHED_VIDEO_BYTES = 350 * 1024 * 1024; // 350 MB
export const MAX_TOTAL_CACHED_VIDEO_BYTES = 1200 * 1024 * 1024; // 1.2 GB
const MAX_MEMORY_ENTRIES = 6;
const MAX_MEMORY_BYTES = 256 * 1024 * 1024; // 256 MB

export interface CachedVideoMetaRecord {
  id: string;
  sizeBytes: number;
  mimeType: string;
  savedAt: number;
  lastAccessedAt: number;
}

interface MemoryCacheEntry {
  blob: Blob;
  sizeBytes: number;
}

const memoryBlobCache = new Map<string, MemoryCacheEntry>();
let memoryTotalBytes = 0;
let videoCacheDbPromise: Promise<IDBDatabase | null> | null = null;

function normalizeDriveCacheKey(fileId: string): string {
  const clean = fileId.trim();
  return clean ? `drive:${clean}` : '';
}

export function normalizeBlobWithFallbackMime(blob: Blob, fallbackMimeType?: string): Blob {
  if (!fallbackMimeType) return blob;
  const rawType = (blob.type || '').trim().toLowerCase();
  if (!rawType || rawType === 'application/octet-stream') {
    return new Blob([blob], { type: fallbackMimeType });
  }
  return blob;
}

export function isCacheableVideoBlob(
  blob: Blob | null | undefined,
  maxSingleBytes = MAX_SINGLE_CACHED_VIDEO_BYTES
): blob is Blob {
  if (!(blob instanceof Blob) || blob.size <= 0 || blob.size > maxSingleBytes) {
    return false;
  }
  const mime = (blob.type || '').trim().toLowerCase();
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/xhtml+xml'
  ) {
    return false;
  }
  return true;
}

export function selectLruEvictionIds(
  entries: ReadonlyArray<Pick<CachedVideoMetaRecord, 'id' | 'sizeBytes' | 'lastAccessedAt'>>,
  incomingSizeBytes: number,
  maxTotalBytes = MAX_TOTAL_CACHED_VIDEO_BYTES,
  excludeId?: string
): string[] {
  const filtered = entries.filter((entry) => entry.id && entry.id !== excludeId);
  const currentOtherBytes = filtered.reduce(
    (sum, entry) => sum + (Number.isFinite(entry.sizeBytes) && entry.sizeBytes > 0 ? entry.sizeBytes : 0),
    0
  );
  let remainingTotal = currentOtherBytes + Math.max(0, incomingSizeBytes);
  if (remainingTotal <= maxTotalBytes) {
    return [];
  }
  const sortedOldestFirst = [...filtered].sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
  const toDelete: string[] = [];
  for (const entry of sortedOldestFirst) {
    if (remainingTotal <= maxTotalBytes) break;
    toDelete.push(entry.id);
    remainingTotal -= Math.max(0, entry.sizeBytes);
  }
  return toDelete;
}

function setMemoryCachedBlob(key: string, blob: Blob): void {
  if (!key || !isCacheableVideoBlob(blob) || blob.size > MAX_MEMORY_BYTES) {
    return;
  }
  const existing = memoryBlobCache.get(key);
  if (existing) {
    memoryTotalBytes = Math.max(0, memoryTotalBytes - existing.sizeBytes);
    memoryBlobCache.delete(key);
  }

  while (
    memoryBlobCache.size >= MAX_MEMORY_ENTRIES ||
    memoryTotalBytes + blob.size > MAX_MEMORY_BYTES
  ) {
    const oldestKey = memoryBlobCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = memoryBlobCache.get(oldestKey);
    memoryBlobCache.delete(oldestKey);
    if (oldest) {
      memoryTotalBytes = Math.max(0, memoryTotalBytes - oldest.sizeBytes);
    }
  }

  memoryBlobCache.set(key, { blob, sizeBytes: blob.size });
  memoryTotalBytes += blob.size;
}

function deleteMemoryCachedBlob(key: string): void {
  if (!key) return;
  const existing = memoryBlobCache.get(key);
  if (existing) {
    memoryTotalBytes = Math.max(0, memoryTotalBytes - existing.sizeBytes);
    memoryBlobCache.delete(key);
  }
}

export function getCachedDriveVideoBlobSync(
  fileId: string,
  fallbackMimeType?: string
): Blob | null {
  const key = normalizeDriveCacheKey(fileId);
  if (!key) return null;
  const entry = memoryBlobCache.get(key);
  if (!entry) return null;
  // Refresh LRU position in Map
  memoryBlobCache.delete(key);
  memoryBlobCache.set(key, entry);
  return normalizeBlobWithFallbackMime(entry.blob, fallbackMimeType);
}

function openVideoCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (videoCacheDbPromise) return videoCacheDbPromise;
  videoCacheDbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(VIDEO_CACHE_DB_NAME, VIDEO_CACHE_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(VIDEO_BLOB_STORE)) {
          db.createObjectStore(VIDEO_BLOB_STORE);
        }
        if (!db.objectStoreNames.contains(VIDEO_META_STORE)) {
          const metaStore = db.createObjectStore(VIDEO_META_STORE, { keyPath: 'id' });
          metaStore.createIndex('lastAccessedAt', 'lastAccessedAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return videoCacheDbPromise;
}

function readAllMetaRecords(db: IDBDatabase): Promise<CachedVideoMetaRecord[]> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(VIDEO_META_STORE, 'readonly');
      const req = tx.objectStore(VIDEO_META_STORE).getAll();
      req.onsuccess = () => {
        const list = Array.isArray(req.result) ? (req.result as CachedVideoMetaRecord[]) : [];
        resolve(list);
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

function deleteIdsFromDb(db: IDBDatabase, ids: string[]): Promise<void> {
  if (ids.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([VIDEO_BLOB_STORE, VIDEO_META_STORE], 'readwrite');
      const blobStore = tx.objectStore(VIDEO_BLOB_STORE);
      const metaStore = tx.objectStore(VIDEO_META_STORE);
      for (const id of ids) {
        blobStore.delete(id);
        metaStore.delete(id);
        deleteMemoryCachedBlob(id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function writeVideoRecordToDb(
  db: IDBDatabase,
  key: string,
  blob: Blob,
  meta: CachedVideoMetaRecord
): Promise<{ ok: boolean; quotaExceeded: boolean }> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([VIDEO_BLOB_STORE, VIDEO_META_STORE], 'readwrite');
      let quotaExceeded = false;
      tx.objectStore(VIDEO_BLOB_STORE).put(blob, key);
      tx.objectStore(VIDEO_META_STORE).put(meta);
      tx.oncomplete = () => resolve({ ok: true, quotaExceeded: false });
      tx.onerror = () => {
        const errName = tx.error?.name || '';
        quotaExceeded = errName === 'QuotaExceededError';
        resolve({ ok: false, quotaExceeded });
      };
      tx.onabort = () => {
        const errName = tx.error?.name || '';
        quotaExceeded = errName === 'QuotaExceededError';
        resolve({ ok: false, quotaExceeded });
      };
    } catch (err) {
      const errName = err instanceof Error ? err.name : '';
      resolve({ ok: false, quotaExceeded: errName === 'QuotaExceededError' });
    }
  });
}

export async function getCachedDriveVideoBlob(
  fileId: string,
  fallbackMimeType?: string
): Promise<Blob | null> {
  const key = normalizeDriveCacheKey(fileId);
  if (!key) return null;

  const memHit = getCachedDriveVideoBlobSync(fileId, fallbackMimeType);
  if (memHit) {
    return memHit;
  }

  const db = await openVideoCacheDb();
  if (!db) return null;

  const rawBlob = await new Promise<Blob | null>((resolve) => {
    try {
      const tx = db.transaction(VIDEO_BLOB_STORE, 'readonly');
      const req = tx.objectStore(VIDEO_BLOB_STORE).get(key);
      req.onsuccess = () => {
        const val = req.result;
        resolve(val instanceof Blob && val.size > 0 ? val : null);
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

  if (!rawBlob || !isCacheableVideoBlob(rawBlob)) {
    return null;
  }

  const normalized = normalizeBlobWithFallbackMime(rawBlob, fallbackMimeType);
  setMemoryCachedBlob(key, normalized);

  // Touch lastAccessedAt asynchronously without blocking playback
  void (async () => {
    try {
      const tx = db.transaction(VIDEO_META_STORE, 'readwrite');
      const store = tx.objectStore(VIDEO_META_STORE);
      const getReq = store.get(key);
      getReq.onsuccess = () => {
        const existing = getReq.result as CachedVideoMetaRecord | undefined;
        const now = Date.now();
        store.put({
          id: key,
          sizeBytes: existing?.sizeBytes ?? normalized.size,
          mimeType: normalized.type || existing?.mimeType || 'video/mp4',
          savedAt: existing?.savedAt ?? now,
          lastAccessedAt: now,
        } satisfies CachedVideoMetaRecord);
      };
    } catch {
      // Ignore metadata touch errors
    }
  })();

  return normalized;
}

export async function hasCachedDriveVideo(fileId: string): Promise<boolean> {
  const key = normalizeDriveCacheKey(fileId);
  if (!key) return false;
  if (memoryBlobCache.has(key)) return true;

  const db = await openVideoCacheDb();
  if (!db) return false;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(VIDEO_META_STORE, 'readonly');
      const req = tx.objectStore(VIDEO_META_STORE).get(key);
      req.onsuccess = () => {
        const val = req.result as CachedVideoMetaRecord | undefined;
        resolve(Boolean(val && val.sizeBytes > 0));
      };
      req.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

export async function saveDriveVideoBlobToCache(
  fileId: string,
  blob: Blob,
  fallbackMimeType?: string
): Promise<void> {
  const key = normalizeDriveCacheKey(fileId);
  if (!key) return;
  const normalized = normalizeBlobWithFallbackMime(blob, fallbackMimeType);
  if (!isCacheableVideoBlob(normalized)) return;

  setMemoryCachedBlob(key, normalized);

  const db = await openVideoCacheDb();
  if (!db) return;

  const now = Date.now();
  const meta: CachedVideoMetaRecord = {
    id: key,
    sizeBytes: normalized.size,
    mimeType: normalized.type || fallbackMimeType || 'video/mp4',
    savedAt: now,
    lastAccessedAt: now,
  };

  const allMeta = await readAllMetaRecords(db);
  const toEvict = selectLruEvictionIds(allMeta, normalized.size, MAX_TOTAL_CACHED_VIDEO_BYTES, key);
  if (toEvict.length > 0) {
    await deleteIdsFromDb(db, toEvict);
  }

  const firstAttempt = await writeVideoRecordToDb(db, key, normalized, meta);
  if (firstAttempt.ok || !firstAttempt.quotaExceeded) {
    return;
  }

  // If QuotaExceededError, evict older cached entries down to half the budget and retry once
  const remainingMeta = await readAllMetaRecords(db);
  const aggressiveEvict = selectLruEvictionIds(
    remainingMeta,
    normalized.size,
    Math.floor(MAX_TOTAL_CACHED_VIDEO_BYTES * 0.45),
    key
  );
  if (aggressiveEvict.length > 0) {
    await deleteIdsFromDb(db, aggressiveEvict);
    await writeVideoRecordToDb(db, key, normalized, meta);
  }
}

export async function deleteCachedDriveVideo(fileId: string): Promise<void> {
  const key = normalizeDriveCacheKey(fileId);
  if (!key) return;
  deleteMemoryCachedBlob(key);
  const db = await openVideoCacheDb();
  if (!db) return;
  await deleteIdsFromDb(db, [key]);
}

export function clearMemoryVideoCacheForTests(): void {
  memoryBlobCache.clear();
  memoryTotalBytes = 0;
}
