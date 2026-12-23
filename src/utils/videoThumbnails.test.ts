import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeFrameRgba,
  clearSettledThumbnailStatus,
  computeThumbnailDimensions,
  getHistoryGridConfig,
  getLibraryThumbStorageKey,
  getSettledThumbnailStatus,
  isGifResultMedia,
  matchesLibraryThumbUpdateKey,
  normalizeHistoryGridMode,
  pickDriveThumbnailCandidates,
  shouldAttemptPlayerThumbCapture,
  shouldUseJobIdThumbFallback,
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

test('analyzeFrameRgba detects unpainted, near-black, studio-black noise, and valid visible frames', () => {
  const unpainted = new Uint8ClampedArray(64 * 4);
  assert.deepEqual(analyzeFrameRgba(unpainted), { unpainted: true, nearBlack: true });

  const black = new Uint8ClampedArray(64 * 4);
  for (let i = 0; i < 64; i++) {
    black[i * 4 + 3] = 255;
  }
  assert.deepEqual(analyzeFrameRgba(black), { unpainted: false, nearBlack: true });

  // Typical FFmpeg H.264 TV-range black frame (RGB 16,16,16) + 1 stray artifact pixel must still be nearBlack
  const studioBlackNoise = new Uint8ClampedArray(64 * 4);
  for (let i = 0; i < 64; i++) {
    studioBlackNoise[i * 4] = 16;
    studioBlackNoise[i * 4 + 1] = 16;
    studioBlackNoise[i * 4 + 2] = 16;
    studioBlackNoise[i * 4 + 3] = 255;
  }
  studioBlackNoise[0] = 35;
  studioBlackNoise[1] = 35;
  studioBlackNoise[2] = 35;
  assert.deepEqual(analyzeFrameRgba(studioBlackNoise), { unpainted: false, nearBlack: true });

  // Visible scene with >= 4% bright pixels must pass
  const visible = new Uint8ClampedArray(64 * 4);
  for (let i = 0; i < 64; i++) {
    visible[i * 4 + 3] = 255;
  }
  for (let i = 0; i < 4; i++) {
    visible[i * 4] = 90;
    visible[i * 4 + 1] = 140;
    visible[i * 4 + 2] = 220;
  }
  assert.deepEqual(analyzeFrameRgba(visible), { unpainted: false, nearBlack: false });
});

test('pickDriveThumbnailCandidates orders result first and deduplicates identical IDs', () => {
  assert.deepEqual(pickDriveThumbnailCandidates('res1', 'src1'), ['res1', 'src1']);
  assert.deepEqual(pickDriveThumbnailCandidates('same1', 'same1'), ['same1']);
  assert.deepEqual(pickDriveThumbnailCandidates(undefined, 'src1'), ['src1']);
  assert.deepEqual(pickDriveThumbnailCandidates('', undefined), []);
});

test('isGifResultMedia only treats result media as GIF when codec or resultFileName is GIF', () => {
  assert.equal(isGifResultMedia('gif', 'clip_60fps.mp4'), true);
  assert.equal(isGifResultMedia('h264', 'clip_60fps.gif'), true);
  // GIF -> MP4 conversion must NOT be treated as GIF on the output side
  assert.equal(isGifResultMedia('h264', 'clip_60fps.mp4'), false);
  assert.equal(isGifResultMedia('hevc', undefined), false);
});

test('Library thumbnail keys isolate original and interpolated items sharing the same jobId', () => {
  const original = {
    id: 'drive:src_abc',
    kind: 'uploaded' as const,
    driveFileId: 'src_abc',
    jobId: 'job_shared',
  };
  const interpolated = {
    id: 'drive:res_xyz',
    kind: 'interpolated' as const,
    driveFileId: 'res_xyz',
    jobId: 'job_shared',
  };
  const localOnly = {
    id: 'job:job_local:uploaded',
    kind: 'uploaded' as const,
    jobId: 'job_local',
  };

  assert.equal(getLibraryThumbStorageKey(original), 'drive_src_abc');
  assert.equal(getLibraryThumbStorageKey(interpolated), 'drive_res_xyz');
  assert.equal(getLibraryThumbStorageKey(localOnly), 'job:job_local:uploaded');

  assert.equal(shouldUseJobIdThumbFallback(original), false);
  assert.equal(shouldUseJobIdThumbFallback(interpolated), true);
  assert.equal(shouldUseJobIdThumbFallback(localOnly), true);

  // Updating job_shared must NOT overwrite the original Drive card
  assert.equal(matchesLibraryThumbUpdateKey(original, 'job_shared'), false);
  assert.equal(matchesLibraryThumbUpdateKey(interpolated, 'job_shared'), true);
  assert.equal(matchesLibraryThumbUpdateKey(original, 'drive_src_abc'), true);
  assert.equal(matchesLibraryThumbUpdateKey(interpolated, 'drive_src_abc'), false);
  assert.equal(matchesLibraryThumbUpdateKey(localOnly, 'job_local'), true);
});

test('shouldAttemptPlayerThumbCapture skips capture during active playback or settled thumbnails', () => {
  const base = {
    jobId: 'job_123',
    captureKey: 'job_123:interpolated:/api/jobs/job_123/result',
    capturedKey: null,
    capturing: false,
    readyState: 2,
    videoWidth: 1920,
    videoHeight: 1080,
    isPlaying: false,
  };

  assert.equal(shouldAttemptPlayerThumbCapture(base), true);
  assert.equal(shouldAttemptPlayerThumbCapture({ ...base, settledStatus: 'near_black' }), true);
  assert.equal(shouldAttemptPlayerThumbCapture({ ...base, isPlaying: true }), false);
  assert.equal(shouldAttemptPlayerThumbCapture({ ...base, capturing: true }), false);
  assert.equal(shouldAttemptPlayerThumbCapture({ ...base, capturedKey: base.captureKey }), false);
  assert.equal(shouldAttemptPlayerThumbCapture({ ...base, settledStatus: 'non_black' }), false);
  assert.equal(shouldAttemptPlayerThumbCapture({ ...base, readyState: 1 }), false);
  assert.equal(shouldAttemptPlayerThumbCapture({ ...base, videoWidth: 0 }), false);
  assert.equal(shouldAttemptPlayerThumbCapture({ ...base, jobId: '__draft__' }), false);

  clearSettledThumbnailStatus('job_123');
  assert.equal(getSettledThumbnailStatus('job_123'), undefined);
});

