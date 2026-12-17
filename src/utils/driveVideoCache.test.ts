import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LEGACY_DRIVE_VIDEO_CACHE_DB_NAME,
  __resetLegacyDriveVideoCachePurgeForTests,
  normalizeBlobWithFallbackMime,
  purgeLegacyDriveVideoCache,
} from './driveVideoCache';

test('normalizeBlobWithFallbackMime replaces generic octet-stream with fallback video MIME', () => {
  const generic = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'application/octet-stream' });
  const normalized = normalizeBlobWithFallbackMime(generic, 'video/mp4');
  assert.equal(normalized.type, 'video/mp4');
  assert.equal(normalized.size, 4);

  const emptyType = new Blob([new Uint8Array([9, 8])]);
  const normalizedEmpty = normalizeBlobWithFallbackMime(emptyType, 'video/quicktime');
  assert.equal(normalizedEmpty.type, 'video/quicktime');

  const alreadyValid = new Blob([new Uint8Array([5, 6])], { type: 'video/webm' });
  const kept = normalizeBlobWithFallbackMime(alreadyValid, 'video/mp4');
  assert.equal(kept, alreadyValid);
  assert.equal(kept.type, 'video/webm');
});

test('purgeLegacyDriveVideoCache safely deletes legacy IndexedDB database when available', async () => {
  __resetLegacyDriveVideoCachePurgeForTests();
  const originalIndexedDb = (globalThis as { indexedDB?: unknown }).indexedDB;

  try {
    let deletedDbName: string | null = null;
    (globalThis as { indexedDB?: unknown }).indexedDB = {
      deleteDatabase(name: string) {
        deletedDbName = name;
        const req: { onsuccess?: () => void; onerror?: () => void; onblocked?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };

    const purged = await purgeLegacyDriveVideoCache();
    assert.equal(purged, true);
    assert.equal(deletedDbName, LEGACY_DRIVE_VIDEO_CACHE_DB_NAME);

    // Calling again reuses the settled once-per-page-load promise
    deletedDbName = null;
    const purgedAgain = await purgeLegacyDriveVideoCache();
    assert.equal(purgedAgain, true);
    assert.equal(deletedDbName, null);
  } finally {
    (globalThis as { indexedDB?: unknown }).indexedDB = originalIndexedDb;
    __resetLegacyDriveVideoCachePurgeForTests();
  }
});

test('purgeLegacyDriveVideoCache gracefully returns false when indexedDB is unavailable', async () => {
  __resetLegacyDriveVideoCachePurgeForTests();
  const originalIndexedDb = (globalThis as { indexedDB?: unknown }).indexedDB;
  try {
    (globalThis as { indexedDB?: unknown }).indexedDB = undefined;
    const purged = await purgeLegacyDriveVideoCache();
    assert.equal(purged, false);
  } finally {
    (globalThis as { indexedDB?: unknown }).indexedDB = originalIndexedDb;
    __resetLegacyDriveVideoCachePurgeForTests();
  }
});
