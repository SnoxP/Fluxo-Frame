import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_SINGLE_CACHED_VIDEO_BYTES,
  clearMemoryVideoCacheForTests,
  deleteCachedDriveVideo,
  getCachedDriveVideoBlob,
  getCachedDriveVideoBlobSync,
  hasCachedDriveVideo,
  isCacheableVideoBlob,
  normalizeBlobWithFallbackMime,
  saveDriveVideoBlobToCache,
  selectLruEvictionIds,
} from './driveVideoCache';
import { fetchDriveFileBlob } from './googleDrive';

test('isCacheableVideoBlob filters empty, oversized, and non-media error blobs', () => {
  assert.equal(isCacheableVideoBlob(null), false);
  assert.equal(isCacheableVideoBlob(new Blob([], { type: 'video/mp4' })), false);
  assert.equal(isCacheableVideoBlob(new Blob(['<html>err</html>'], { type: 'text/html' })), false);
  assert.equal(
    isCacheableVideoBlob(new Blob(['{"error":"x"}'], { type: 'application/json' })),
    false
  );
  assert.equal(
    isCacheableVideoBlob(new Blob(['fakevideo'], { type: 'video/mp4' }), 4),
    false
  );
  assert.equal(
    isCacheableVideoBlob(new Blob(['fakevideo'], { type: 'video/mp4' }), MAX_SINGLE_CACHED_VIDEO_BYTES),
    true
  );
  assert.equal(
    isCacheableVideoBlob(new Blob(['GIF89a'], { type: 'image/gif' })),
    true
  );
  assert.equal(
    isCacheableVideoBlob(new Blob(['bytes'], { type: 'application/octet-stream' })),
    true
  );
});

test('normalizeBlobWithFallbackMime preserves real MIME and upgrades generic octet-stream', () => {
  const realMp4 = new Blob(['mp4data'], { type: 'video/mp4' });
  assert.equal(normalizeBlobWithFallbackMime(realMp4, 'video/quicktime').type, 'video/mp4');

  const generic = new Blob(['raw'], { type: 'application/octet-stream' });
  assert.equal(normalizeBlobWithFallbackMime(generic, 'video/mp4').type, 'video/mp4');

  const untyped = new Blob(['raw']);
  assert.equal(normalizeBlobWithFallbackMime(untyped, 'image/gif').type, 'image/gif');
});

test('selectLruEvictionIds removes oldest entries until budget is respected', () => {
  const entries = [
    { id: 'drive:a', sizeBytes: 400, lastAccessedAt: 100 },
    { id: 'drive:b', sizeBytes: 500, lastAccessedAt: 300 },
    { id: 'drive:c', sizeBytes: 300, lastAccessedAt: 200 },
  ];

  // Total existing = 1200; incoming = 400 -> 1600 > 1000 -> must evict >= 600 -> drive:a (100, 400B) then drive:c (200, 300B)
  assert.deepEqual(selectLruEvictionIds(entries, 400, 1000), ['drive:a', 'drive:c']);

  // Updating an existing entry excludes itself from remaining calculation
  assert.deepEqual(selectLruEvictionIds(entries, 300, 1000, 'drive:b'), []);
});

test('saveDriveVideoBlobToCache + getCachedDriveVideoBlobSync + deleteCachedDriveVideo work cleanly', async () => {
  clearMemoryVideoCacheForTests();
  const sample = new Blob(['video-bytes-123'], { type: '' });
  await saveDriveVideoBlobToCache('drv_file_1', sample, 'video/mp4');

  assert.equal(await hasCachedDriveVideo('drv_file_1'), true);
  const syncHit = getCachedDriveVideoBlobSync('drv_file_1', 'video/mp4');
  assert.ok(syncHit);
  assert.equal(syncHit.type, 'video/mp4');
  assert.equal(await syncHit.text(), 'video-bytes-123');

  const asyncHit = await getCachedDriveVideoBlob('drv_file_1', 'video/mp4');
  assert.ok(asyncHit);
  assert.equal(await asyncHit.text(), 'video-bytes-123');

  await deleteCachedDriveVideo('drv_file_1');
  assert.equal(getCachedDriveVideoBlobSync('drv_file_1'), null);
  assert.equal(await hasCachedDriveVideo('drv_file_1'), false);
});

test('fetchDriveFileBlob caches Drive downloads, deduplicates concurrent fetches, works offline on hit, and supports bypassCache', async () => {
  clearMemoryVideoCacheForTests();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;

  globalThis.fetch = (async () => {
    fetchCalls += 1;
    const body = `drive-payload-v${fetchCalls}`;
    return new Response(new Blob([body], { type: 'application/octet-stream' }), {
      status: 200,
    });
  }) as typeof fetch;

  try {
    // Concurrent first fetches share a single Google Drive request
    const [b1, b2] = await Promise.all([
      fetchDriveFileBlob('drv_shared_99', 'tok_abc', 'video/mp4'),
      fetchDriveFileBlob('drv_shared_99', 'tok_abc', 'video/mp4'),
    ]);
    assert.equal(fetchCalls, 1);
    assert.equal(b1.type, 'video/mp4');
    assert.equal(await b1.text(), 'drive-payload-v1');
    assert.equal(await b2.text(), 'drive-payload-v1');

    // Subsequent fetch hits local cache without calling fetch, even with empty accessToken (offline)
    const cachedHit = await fetchDriveFileBlob('drv_shared_99', '', 'video/mp4');
    assert.equal(fetchCalls, 1);
    assert.equal(await cachedHit.text(), 'drive-payload-v1');

    // bypassCache clears cache and downloads fresh copy
    const refreshed = await fetchDriveFileBlob('drv_shared_99', 'tok_abc', 'video/mp4', {
      bypassCache: true,
    });
    assert.equal(fetchCalls, 2);
    assert.equal(await refreshed.text(), 'drive-payload-v2');
  } finally {
    globalThis.fetch = originalFetch;
    clearMemoryVideoCacheForTests();
  }
});
