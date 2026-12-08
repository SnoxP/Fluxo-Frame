import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeFrameRgba,
  computeThumbnailDimensions,
  getHistoryGridConfig,
  normalizeHistoryGridMode,
  pickDriveThumbnailCandidates,
} from './videoThumbnails';

test('computeThumbnailDimensions preserves aspect ratio with even pixel dimensions', () => {
  assert.deepEqual(computeThumbnailDimensions(1920, 1080, 320), { width: 320, height: 180 });
  assert.deepEqual(computeThumbnailDimensions(1080, 1920, 320), { width: 320, height: 568 });
  assert.deepEqual(computeThumbnailDimensions(200, 100, 320), { width: 200, height: 100 });
  assert.deepEqual(computeThumbnailDimensions(0, 0, 320), { width: 320, height: 180 });
});

test('getHistoryGridConfig and normalizeHistoryGridMode configure 1x1, 2x2, and 3x3 layouts cleanly', () => {
  assert.equal(normalizeHistoryGridMode('1x1'), '1x1');
  assert.equal(normalizeHistoryGridMode('2x2'), '2x2');
  assert.equal(normalizeHistoryGridMode('3x3'), '3x3');
  assert.equal(normalizeHistoryGridMode('other'), '1x1');
  assert.equal(normalizeHistoryGridMode(null), '1x1');

  assert.equal(getHistoryGridConfig('1x1').columns, 1);
  assert.equal(getHistoryGridConfig('2x2').columns, 2);
  assert.equal(getHistoryGridConfig('3x3').columns, 3);
  assert.ok(getHistoryGridConfig('2x2').gridClass.includes('grid-cols-2'));
  assert.ok(getHistoryGridConfig('3x3').gridClass.includes('grid-cols-3'));
});

test('analyzeFrameRgba detects unpainted, near-black, and valid visible frames', () => {
  const unpainted = new Uint8ClampedArray(64 * 4);
  assert.deepEqual(analyzeFrameRgba(unpainted), { unpainted: true, nearBlack: true });

  const black = new Uint8ClampedArray(64 * 4);
  for (let i = 0; i < 64; i++) {
    black[i * 4 + 3] = 255;
  }
  assert.deepEqual(analyzeFrameRgba(black), { unpainted: false, nearBlack: true });

  const visible = new Uint8ClampedArray(64 * 4);
  visible[0] = 90;
  visible[1] = 140;
  visible[2] = 220;
  visible[3] = 255;
  assert.deepEqual(analyzeFrameRgba(visible), { unpainted: false, nearBlack: false });
});

test('pickDriveThumbnailCandidates orders result first and deduplicates identical IDs', () => {
  assert.deepEqual(pickDriveThumbnailCandidates('res1', 'src1'), ['res1', 'src1']);
  assert.deepEqual(pickDriveThumbnailCandidates('same1', 'same1'), ['same1']);
  assert.deepEqual(pickDriveThumbnailCandidates(undefined, 'src1'), ['src1']);
  assert.deepEqual(pickDriveThumbnailCandidates('', undefined), []);
});
