import test from 'node:test';
import assert from 'node:assert/strict';
import type { VideoJob } from '../types/interpolation';
import {
  buildAutoDriveReconcileKey,
  inferMultiplierForTargetFps,
  shouldAutoReconcileJobFromDrive,
  shouldKeepLocalJobOverCloudSnapshot,
} from './driveReconcile';
import { GoogleDriveError, findExistingDriveAssetsForVideo } from './googleDrive';

const makeJob = (overrides: Partial<VideoJob> = {}): VideoJob => ({
  id: 'job_drive_reconcile_1',
  token: 'tok_test_1',
  ownerId: 'google_u1',
  title: '50ec98b1ecd4624d487cc0e263532bb6 (119.88 fps)',
  fileName: '50ec98b1ecd4624d487cc0e263532bb6.mp4',
  fileSizeBytes: 12_000_000,
  hasUploadedSource: true,
  hasUploadedResult: false,
  storageMode: 'google_drive',
  driveFolderId: 'folder_1',
  sourceDriveFileId: 'src_drive_1',
  width: 1920,
  height: 1080,
  durationSec: 15,
  sourceFps: 29.97,
  multiplier: 4,
  targetFps: 119.88,
  engine: 'rife-v4.25',
  uhdMode: false,
  sceneDetection: true,
  sceneThreshold: 0.3,
  codec: 'h264',
  crf: 16,
  audioMode: 'copy',
  chunkDurationSec: 0,
  status: 'running',
  stage: 'connecting_gpu',
  progressPercent: 2,
  currentFrame: 0,
  totalTargetFrames: 1798,
  processingFps: 0,
  etaSeconds: null,
  gpuName: null,
  vramUsedMb: null,
  vramTotalMb: null,
  logs: [],
  createdAt: '2026-12-10T10:00:00.000Z',
  updatedAt: '2026-12-10T10:00:00.000Z',
  ...overrides,
});

test('shouldAutoReconcileJobFromDrive reconciles stuck 2% running jobs restored from Firestore', () => {
  const stuckJob = makeJob({ status: 'running', progressPercent: 2 });
  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: stuckJob,
      runningLocallyInSession: false,
      workerConnected: false,
      isAiStudioHost: false,
    }),
    true
  );
});

test('shouldAutoReconcileJobFromDrive waits before checking locally started running jobs unless AI Studio / stalled elapsed', () => {
  const baseTime = Date.parse('2026-12-10T10:00:00.000Z');
  const localJob = makeJob({ status: 'running', progressPercent: 2, updatedAt: '2026-12-10T10:00:00.000Z' });

  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: localJob,
      nowMs: baseTime + 5_000,
      runningLocallyInSession: true,
      workerConnected: false,
      isAiStudioHost: true,
    }),
    false
  );

  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: localJob,
      nowMs: baseTime + 16_000,
      runningLocallyInSession: true,
      workerConnected: false,
      isAiStudioHost: true,
    }),
    true
  );
});

test('shouldAutoReconcileJobFromDrive skips already completed jobs, demos, and blank waiting jobs without source', () => {
  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: makeJob({ status: 'completed', hasUploadedResult: true, progressPercent: 100 }),
    }),
    false
  );
  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: makeJob({ isDemo: true, status: 'waiting_colab' }),
    }),
    false
  );
  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: makeJob({ status: 'waiting_colab', hasUploadedSource: false, queuedForWorker: false }),
    }),
    false
  );
  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: makeJob({ status: 'waiting_colab', hasUploadedSource: true }),
    }),
    true
  );
});

test('shouldKeepLocalJobOverCloudSnapshot prevents stale 2% Firestore snapshot from downgrading locally completed result', () => {
  const localCompleted = makeJob({
    status: 'completed',
    hasUploadedResult: true,
    progressPercent: 100,
    resultDriveFileId: 'drive_out_11988',
    updatedAt: '2026-12-10T10:05:00.000Z',
  });
  const staleCloudRunning = makeJob({
    status: 'running',
    hasUploadedResult: false,
    progressPercent: 2,
    updatedAt: '2026-12-10T10:04:00.000Z',
  });
  assert.equal(shouldKeepLocalJobOverCloudSnapshot(localCompleted, staleCloudRunning), true);

  const newerCloudCompleted = makeJob({
    status: 'completed',
    hasUploadedResult: true,
    progressPercent: 100,
    updatedAt: '2026-12-10T10:06:00.000Z',
  });
  assert.equal(shouldKeepLocalJobOverCloudSnapshot(localCompleted, newerCloudCompleted), false);
});

test('inferMultiplierForTargetFps maps 119.88 fps back to 4x when source is 29.97 fps', () => {
  assert.equal(
    inferMultiplierForTargetFps({ parsedFps: 119.88, sourceFps: 29.97, fallbackMultiplier: 2 }),
    4
  );
  assert.equal(
    inferMultiplierForTargetFps({ parsedFps: 59.94, sourceFps: 29.97, fallbackMultiplier: 4 }),
    2
  );
});

test('buildAutoDriveReconcileKey changes when target configuration or status changes', () => {
  const k1 = buildAutoDriveReconcileKey(makeJob({ targetFps: 60, multiplier: 2 }));
  const k2 = buildAutoDriveReconcileKey(makeJob({ targetFps: 119.88, multiplier: 4 }));
  assert.notEqual(k1, k2);
});

test('findExistingDriveAssetsForVideo propagates 403 Drive permission errors instead of returning empty', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { code: 403, message: 'Insufficient Permission' } }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        findExistingDriveAssetsForVideo('tok_403_test', {
          fileName: '50ec98b1ecd4624d487cc0e263532bb6.mp4',
          targetFps: 119.88,
          codec: 'h264',
          multiplier: 4,
          sourceFps: 29.97,
          sourceFpsKnown: true,
          allowInferBestMultiplier: true,
        }),
      (err: unknown) => err instanceof GoogleDriveError && err.status === 403
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('findExistingDriveAssetsForVideo detects interpolated hash_119.88fps.mp4 alongside original video in Drive', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        files: [
          {
            id: 'drive_interp_119',
            name: '50ec98b1ecd4624d487cc0e263532bb6_119.88fps.mp4',
            size: '48123456',
            mimeType: 'video/mp4',
            parents: ['folder_fluxo'],
          },
          {
            id: 'drive_src_orig',
            name: '50ec98b1ecd4624d487cc0e263532bb6.mp4',
            size: '12000000',
            mimeType: 'video/mp4',
            parents: ['folder_fluxo'],
          },
        ],
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }
    )) as typeof fetch;

  try {
    const assets = await findExistingDriveAssetsForVideo('tok_ok_test', {
      fileName: '50ec98b1ecd4624d487cc0e263532bb6.mp4',
      targetFps: 119.88,
      codec: 'h264',
      multiplier: 4,
      sourceFps: 29.97,
      sourceFpsKnown: true,
      allowInferBestMultiplier: true,
      folderId: 'folder_fluxo',
    });

    assert.equal(assets.sourceMatch?.id, 'drive_src_orig');
    assert.equal(assets.interpolatedMatch?.id, 'drive_interp_119');
    assert.equal(assets.interpolatedMatch?.parsedFps, 119.88);
    assert.equal(assets.inferredMultiplier, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('shouldAutoReconcileJobFromDrive waits before reconciling locally queued worker jobs', () => {
  const baseTime = Date.parse('2026-12-10T10:00:00.000Z');
  const queuedJob = makeJob({
    status: 'waiting_colab',
    queuedForWorker: true,
    updatedAt: '2026-12-10T10:00:00.000Z',
  });

  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: queuedJob,
      nowMs: baseTime + 2_000,
      runningLocallyInSession: true,
      isAiStudioHost: true,
    }),
    false
  );

  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: queuedJob,
      nowMs: baseTime + 16_000,
      runningLocallyInSession: true,
      isAiStudioHost: true,
    }),
    true
  );
});

test('findExistingDriveAssetsForVideo with allowInferBestMultiplier=false does not overwrite 95.92fps (4x) with existing 47.96fps (2x)', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        files: [
          {
            id: 'drive_interp_4796',
            name: '635e7756a75cbfcb12db6eb05a57b3f9_47.96fps.mp4',
            size: '40764229',
            mimeType: 'video/mp4',
            parents: ['folder_fluxo'],
          },
          {
            id: 'drive_src_2398',
            name: '635e7756a75cbfcb12db6eb05a57b3f9.mp4',
            size: '4686686',
            mimeType: 'video/mp4',
            parents: ['folder_fluxo'],
          },
        ],
      }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }
    )) as typeof fetch;

  try {
    const assets = await findExistingDriveAssetsForVideo('tok_4x_test', {
      fileName: '635e7756a75cbfcb12db6eb05a57b3f9.mp4',
      targetFps: 95.92,
      codec: 'h264',
      multiplier: 4,
      sourceFps: 23.98,
      sourceFpsKnown: true,
      allowInferBestMultiplier: false,
      folderId: 'folder_fluxo',
    });

    assert.equal(assets.sourceMatch?.id, 'drive_src_2398');
    assert.equal(assets.interpolatedMatch, null);
    assert.equal(assets.alternateInterpolatedMatch?.id, 'drive_interp_4796');
    assert.equal(assets.alternateInterpolatedMatch?.parsedFps, 47.96);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


