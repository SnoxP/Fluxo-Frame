import test from 'node:test';
import assert from 'node:assert/strict';
import type { VideoJob } from '../types/interpolation';
import {
  buildFirestoreUpdatePatch,
  fromFirestoreJobDoc,
  sanitizeJobForFirestore,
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
