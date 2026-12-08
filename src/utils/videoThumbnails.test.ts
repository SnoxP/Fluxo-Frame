import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeThumbnailDimensions,
  getHistoryGridConfig,
  normalizeHistoryGridMode,
} from './videoThumbnails';

test('computeThumbnailDimensions preserves aspect ratio with even pixel dimensions', () => {
  assert.deepEqual(computeThumbnailDimensions(1920, 1080), { width: 320, height: 180 });
  assert.deepEqual(computeThumbnailDimensions(1080, 1920), { width: 320, height: 568 });
  assert.deepEqual(computeThumbnailDimensions(160, 90), { width: 160, height: 90 });
  assert.deepEqual(computeThumbnailDimensions(0, 0), { width: 320, height: 180 });
  assert.deepEqual(computeThumbnailDimensions(Number.NaN, 1080), { width: 320, height: 180 });
});

test('getHistoryGridConfig and normalizeHistoryGridMode configure 1x1, 2x2, and 3x3 layouts cleanly', () => {
  assert.equal(normalizeHistoryGridMode(undefined), '1x1');
  assert.equal(normalizeHistoryGridMode('invalid'), '1x1');
  assert.equal(normalizeHistoryGridMode('2x2'), '2x2');
  assert.equal(normalizeHistoryGridMode('3x3'), '3x3');

  const g1 = getHistoryGridConfig('1x1');
  assert.equal(g1.columns, 1);
  assert.match(g1.gridClass, /grid-cols-1/);

  const g2 = getHistoryGridConfig('2x2');
  assert.equal(g2.columns, 2);
  assert.match(g2.gridClass, /grid-cols-2/);

  const g3 = getHistoryGridConfig('3x3');
  assert.equal(g3.columns, 3);
  assert.match(g3.gridClass, /grid-cols-3/);
});
