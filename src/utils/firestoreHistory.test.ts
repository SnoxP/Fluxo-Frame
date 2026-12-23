import test from 'node:test';
import assert from 'node:assert/strict';
import type { VideoJob } from '../types/interpolation';
import {
  buildFirestoreUpdatePatch,
  formatErrorForColabLog,
  fromFirestoreJobDoc,
  hasMeaningfulFirestorePatchChange,
  isFirestoreOfflineError,
  isFirestoreQuotaError,
  isHistoryVisibleJob,
  isValidFirestoreJobId,
  sanitizeJobForFirestore,
  shouldSkipCompletedDowngrade,
  sortJobsNewestFirst,
} from './firestoreDocHelpers';

const baseJob: VideoJob = {
  id: 'job_test_fs_1',
  token: 'tok_secret_fs_1',
  ownerId: 'google_1234',
  title: '  Cena Teste  ',
  fileName: 'clip.mp4',
  fileSizeBytes: 123456,
  hasUploadedSource: true,
  hasUploadedResult: false,
  storageMode: 'google_drive',
  driveFolderId: 'folder_abc12345',
  sourceDriveFileId: 'drive_src_12345',
  width: 1920,
  height: 1080,
  durationSec: 12,
  sourceFps: 30,
  multiplier: 2,
  targetFps: 60,
  engine: 'rife-v4.25',
  uhdMode: false,
  sceneDetection: true,
  sceneThreshold: 0.3,
  codec: 'h264',
  crf: 16,
  audioMode: 'copy',
  chunkDurationSec: 0,
  status: 'waiting_colab',
  stage: 'idle',
  progressPercent: 0,
  currentFrame: 0,
  totalTargetFrames: 720,
  processingFps: 0,
  etaSeconds: null,
  gpuName: null,
  vramUsedMb: null,
  vramTotalMb: null,
  logs: Array.from({ length: 85 }, (_, idx) => ({
    id: `log_${idx}`,
    timestamp: '2026-12-01T10:00:00.000Z',
    level: 'info' as const,
    message: `Mensagem ${idx}`,
  })),
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
};

test('sanitizeJobForFirestore enforces ownerUid, bounded logs (<=60), and strips undefined fields', () => {
  const sanitized = sanitizeJobForFirestore('uid_firebase_1', baseJob, {
    createdAt: 'SERVER_TS',
    updatedAt: 'SERVER_TS',
  });

  assert.equal(sanitized.ownerUid, 'uid_firebase_1');
  assert.equal(sanitized.title, 'Cena Teste');
  assert.equal(sanitized.chunkDurationSec, 0);
  assert.equal((sanitized.logs as unknown[]).length, 60);
  assert.equal('resultDriveFileId' in sanitized, false);
  assert.equal('errorMessage' in sanitized, false);
});

test('buildFirestoreUpdatePatch omits immutable fields and marks cleared optionals with delete sentinel', () => {
  const sentinel = { __deleteField: true };
  const patch = buildFirestoreUpdatePatch('uid_firebase_1', baseJob, 'SERVER_TS_2', sentinel);

  assert.equal('id' in patch, false);
  assert.equal('ownerUid' in patch, false);
  assert.equal('token' in patch, false);
  assert.equal('createdAt' in patch, false);
  assert.equal(patch.updatedAt, 'SERVER_TS_2');
  assert.deepEqual(patch.resultDriveFileId, sentinel);
  assert.deepEqual(patch.errorMessage, sentinel);
});

test('fromFirestoreJobDoc converts Firestore Timestamp-like objects to ISO strings and defaults chunkDurationSec to 0', () => {
  const doc = fromFirestoreJobDoc(
    {
      id: 'job_abc',
      ownerUid: 'uid_firebase_1',
      title: 'Video 1',
      fileName: 'v1.mp4',
      createdAt: { toDate: () => new Date('2026-12-01T12:00:00.000Z') },
      updatedAt: { toDate: () => new Date('2026-12-01T12:05:00.000Z') },
    },
    'job_abc'
  );

  assert.equal(doc.id, 'job_abc');
  assert.equal(doc.chunkDurationSec, 0);
  assert.equal(doc.createdAt, '2026-12-01T12:00:00.000Z');
  assert.equal(doc.updatedAt, '2026-12-01T12:05:00.000Z');
});

test('sortJobsNewestFirst orders descending by createdAt', () => {
  const older: VideoJob = { ...baseJob, id: 'job_old', createdAt: '2026-12-01T08:00:00.000Z' };
  const newer: VideoJob = { ...baseJob, id: 'job_new', createdAt: '2026-12-01T12:00:00.000Z' };
  const sorted = sortJobsNewestFirst([older, newer]);
  assert.deepEqual(
    sorted.map((j) => j.id),
    ['job_new', 'job_old']
  );
});

test('isHistoryVisibleJob excludes un-interpolated waiting_colab jobs unless importedToHistory/queued/result', () => {
  assert.equal(isHistoryVisibleJob({ ...baseJob, status: 'waiting_colab', queuedForWorker: false, hasUploadedResult: false }), false);
  assert.equal(isHistoryVisibleJob({ ...baseJob, status: 'waiting_colab', queuedForWorker: false, hasUploadedResult: false, importedToHistory: true }), true);
  assert.equal(isHistoryVisibleJob({ ...baseJob, status: 'waiting_colab', queuedForWorker: true, hasUploadedResult: false }), true);
  assert.equal(isHistoryVisibleJob({ ...baseJob, status: 'waiting_colab', queuedForWorker: false, hasUploadedResult: true }), true);
  assert.equal(isHistoryVisibleJob({ ...baseJob, status: 'running' }), true);
  assert.equal(isHistoryVisibleJob({ ...baseJob, status: 'completed' }), true);
  assert.equal(isHistoryVisibleJob({ ...baseJob, status: 'error' }), true);
  assert.equal(isHistoryVisibleJob({ ...baseJob, status: 'completed', isDemo: true, importedToHistory: true }), false);
});

test('formatErrorForColabLog extracts readable Firestore JSON errors and clamps long messages', () => {
  const fsErr = new Error(
    JSON.stringify({
      error: 'Missing or insufficient permissions.',
      operationType: 'update',
      path: 'jobs/job_18fec471',
    })
  );
  assert.equal(
    formatErrorForColabLog(fsErr, 'Sincronização Firestore'),
    'Sincronização Firestore: Missing or insufficient permissions. (update)'
  );
  const longMsg = formatErrorForColabLog('x'.repeat(700));
  assert.equal(longMsg.length <= 580, true);
  assert.equal(longMsg.endsWith('...'), true);
});

test('sanitizeJobForFirestore and buildFirestoreUpdatePatch persist valid trimStartSec/trimEndSec and clear them when unset', () => {
  const trimmed: VideoJob = {
    ...baseJob,
    trimStartSec: 2.256,
    trimEndSec: 8.5,
  };
  const sanitized = sanitizeJobForFirestore('uid_firebase_1', trimmed, {
    createdAt: 'TS1',
    updatedAt: 'TS2',
  });
  assert.equal(sanitized.trimStartSec, 2.26);
  assert.equal(sanitized.trimEndSec, 8.5);

  const restored = fromFirestoreJobDoc(sanitized, trimmed.id);
  assert.equal(restored.trimStartSec, 2.26);
  assert.equal(restored.trimEndSec, 8.5);

  const sentinel = { __deleteField: true };
  const patchCleared = buildFirestoreUpdatePatch('uid_firebase_1', baseJob, 'TS3', sentinel);
  assert.deepEqual(patchCleared.trimStartSec, sentinel);
  assert.deepEqual(patchCleared.trimEndSec, sentinel);
});

test('sanitizeJobForFirestore and buildFirestoreUpdatePatch persist importedToHistory and clear it when unset', () => {
  const importedJob: VideoJob = {
    ...baseJob,
    importedToHistory: true,
  };
  const sanitized = sanitizeJobForFirestore('uid_firebase_1', importedJob, {
    createdAt: 'TS1',
    updatedAt: 'TS2',
  });
  assert.equal(sanitized.importedToHistory, true);

  const restored = fromFirestoreJobDoc(sanitized, importedJob.id);
  assert.equal(restored.importedToHistory, true);

  const sentinel = { __deleteField: true };
  const patchCleared = buildFirestoreUpdatePatch('uid_firebase_1', baseJob, 'TS3', sentinel);
  assert.deepEqual(patchCleared.importedToHistory, sentinel);
});

test('fromFirestoreJobDoc and sanitizeJobForFirestore normalize stale 2% running docs that already have uploaded results', () => {
  const restored = fromFirestoreJobDoc(
    {
      id: 'job_stale_2pct',
      ownerUid: 'uid_firebase_1',
      title: '1001172807 60fps',
      fileName: '1001172807.mp4',
      hasUploadedSource: true,
      hasUploadedResult: false,
      resultDriveFileId: 'drive_res_60',
      status: 'running',
      stage: 'connecting_gpu',
      progressPercent: 2,
      totalTargetFrames: 600,
    },
    'job_stale_2pct'
  );

  assert.equal(restored.status, 'completed');
  assert.equal(restored.stage, 'completed');
  assert.equal(restored.hasUploadedResult, true);
  assert.equal(restored.progressPercent, 100);
  assert.equal(restored.currentFrame, 600);
  assert.equal(restored.etaSeconds, 0);

  const sanitized = sanitizeJobForFirestore(
    'uid_firebase_1',
    {
      ...baseJob,
      status: 'running',
      stage: 'connecting_gpu',
      progressPercent: 2,
      hasUploadedResult: true,
      resultDriveFileId: 'drive_res_60',
    },
    { createdAt: 'TS1', updatedAt: 'TS2' }
  );
  assert.equal(sanitized.status, 'completed');
  assert.equal(sanitized.stage, 'completed');
  assert.equal(sanitized.progressPercent, 100);
});

test('sanitizeJobForFirestore and buildFirestoreUpdatePatch persist custom decimal multiplier and targetMode', () => {
  const customRateJob: VideoJob = {
    ...baseJob,
    sourceFps: 24,
    multiplier: 2.5,
    targetFps: 60,
    targetMode: 'fps',
  };
  const sanitized = sanitizeJobForFirestore('uid_firebase_1', customRateJob, {
    createdAt: 'TS1',
    updatedAt: 'TS2',
  });
  assert.equal(sanitized.multiplier, 2.5);
  assert.equal(sanitized.targetFps, 60);
  assert.equal(sanitized.targetMode, 'fps');

  const restored = fromFirestoreJobDoc(sanitized, customRateJob.id);
  assert.equal(restored.multiplier, 2.5);
  assert.equal(restored.targetFps, 60);
  assert.equal(restored.targetMode, 'fps');

  const sentinel = { __deleteField: true };
  const patchCleared = buildFirestoreUpdatePatch('uid_firebase_1', baseJob, 'TS3', sentinel);
  assert.deepEqual(patchCleared.targetMode, sentinel);
});

test('Firestore doc helpers infer hasUploadedSource when sourceDriveFileId or sourceUrl is present', () => {
  const fromCloud = fromFirestoreJobDoc(
    {
      id: 'job_src_infer',
      ownerUid: 'uid_1',
      title: 'GIF Original',
      fileName: 'clip.gif',
      hasUploadedSource: false,
      sourceDriveFileId: 'drv_gif_123456',
      status: 'waiting_colab',
      stage: 'idle',
    },
    'job_src_infer'
  );
  assert.equal(fromCloud.hasUploadedSource, true);
  assert.equal(fromCloud.sourceDriveFileId, 'drv_gif_123456');

  const sanitized = sanitizeJobForFirestore(
    'uid_1',
    {
      ...fromCloud,
      hasUploadedSource: false,
      sourceDriveFileId: 'drv_gif_123456',
    },
    { createdAt: 'ts', updatedAt: 'ts' }
  );
  assert.equal(sanitized.hasUploadedSource, true);
  assert.equal(sanitized.sourceDriveFileId, 'drv_gif_123456');
});

test('isValidFirestoreJobId rejects draft and malformed IDs while accepting job_* IDs', () => {
  assert.equal(isValidFirestoreJobId('job_1a2b3c4d'), true);
  assert.equal(isValidFirestoreJobId('job_a-b_c'), true);
  assert.equal(isValidFirestoreJobId('__draft__'), false);
  assert.equal(isValidFirestoreJobId('job_'), false);
  assert.equal(isValidFirestoreJobId('other_1234'), false);
  assert.equal(isValidFirestoreJobId(''), false);
  assert.equal(isValidFirestoreJobId(null), false);
});

test('shouldSkipCompletedDowngrade blocks stale completed->false result overwrites only', () => {
  assert.equal(
    shouldSkipCompletedDowngrade(
      { status: 'completed', hasUploadedResult: true },
      { status: 'completed', hasUploadedResult: false }
    ),
    true
  );
  assert.equal(
    shouldSkipCompletedDowngrade(
      { status: 'completed', hasUploadedResult: true },
      { status: 'completed', hasUploadedResult: true }
    ),
    false
  );
  assert.equal(
    shouldSkipCompletedDowngrade(
      { status: 'completed', hasUploadedResult: true },
      { status: 'waiting_colab', hasUploadedResult: false }
    ),
    false
  );
  assert.equal(
    shouldSkipCompletedDowngrade(
      { status: 'completed', hasUploadedResult: false },
      { status: 'completed', hasUploadedResult: true }
    ),
    false
  );
});

test('hasMeaningfulFirestorePatchChange skips identical patches and detects real changes or deletes', () => {
  const sentinel = { __del: true };
  const isDel = (v: unknown) => v === sentinel;
  const existing = {
    title: 'Video 1',
    progressPercent: 100,
    logs: [{ id: 'log_1', timestamp: '2026-12-01T10:00:00Z', level: 'info', message: 'ok' }],
    trimStartSec: 2,
    updatedAt: { seconds: 100 },
  };
  assert.equal(
    hasMeaningfulFirestorePatchChange(
      existing,
      {
        title: 'Video 1',
        progressPercent: 100,
        logs: [{ id: 'log_1', timestamp: '2026-12-01T10:00:00Z', level: 'info', message: 'ok' }],
        trimStartSec: 2,
        errorMessage: sentinel,
        updatedAt: { seconds: 999 },
      },
      isDel
    ),
    false
  );
  assert.equal(
    hasMeaningfulFirestorePatchChange(
      existing,
      {
        title: 'Video 1',
        trimStartSec: sentinel,
        updatedAt: { seconds: 999 },
      },
      isDel
    ),
    true
  );
  assert.equal(
    hasMeaningfulFirestorePatchChange(
      existing,
      {
        title: 'Video 2',
        updatedAt: { seconds: 999 },
      },
      isDel
    ),
    true
  );
});

test('isFirestoreQuotaError and isFirestoreOfflineError classify transient Firestore errors accurately', () => {
  assert.equal(isFirestoreQuotaError(new Error('Quota exceeded.')), true);
  assert.equal(isFirestoreQuotaError(new Error("Quota exceeded for quota metric 'Free daily write units per project'")), true);
  assert.equal(isFirestoreQuotaError(new Error('7 RESOURCE_EXHAUSTED')), true);
  assert.equal(isFirestoreQuotaError(new Error('Missing or insufficient permissions.')), false);

  assert.equal(isFirestoreOfflineError(new Error('Failed to get document because the client is offline.')), true);
  assert.equal(isFirestoreOfflineError(new Error('UNAVAILABLE')), true);
  assert.equal(isFirestoreOfflineError(new Error('Missing or insufficient permissions.')), false);
});



