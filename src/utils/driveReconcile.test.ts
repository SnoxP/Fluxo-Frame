import test from 'node:test';
import assert from 'node:assert/strict';
import type { VideoJob } from '../types/interpolation';
import {
  buildAutoDriveReconcileKey,
  findInterpolatedMatchFromDriveCache,
  findMissingDriveSourceMatch,
  inferMultiplierForTargetFps,
  isDriveMatchFreshForActiveRun,
  shouldAutoReconcileJobFromDrive,
  shouldKeepLocalJobOverCloudSnapshot,
} from './driveReconcile';
import {
  type DriveLibraryFileEntry,
  GoogleDriveError,
  extractStemAndFpsFromFileName,
  findExistingDriveAssetsForVideo,
  pickBestInterpolatedDriveMatch,
} from './googleDrive';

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
      isPreviewHost: false,
    }),
    true
  );
});

test('shouldAutoReconcileJobFromDrive waits before checking locally started running jobs unless preview / stalled elapsed', () => {
  const baseTime = Date.parse('2026-12-10T10:00:00.000Z');
  const localJob = makeJob({ status: 'running', progressPercent: 2, updatedAt: '2026-12-10T10:00:00.000Z' });

  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: localJob,
      nowMs: baseTime + 5_000,
      runningLocallyInSession: true,
      workerConnected: false,
      isPreviewHost: true,
    }),
    false
  );

  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: localJob,
      nowMs: baseTime + 16_000,
      runningLocallyInSession: true,
      workerConnected: false,
      isPreviewHost: true,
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
      isPreviewHost: true,
    }),
    false
  );

  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: queuedJob,
      nowMs: baseTime + 16_000,
      runningLocallyInSession: true,
      isPreviewHost: true,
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

test('shouldAutoReconcileJobFromDrive skips stuck 2% jobs that already carry resultDriveFileId or completed stage', () => {
  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: makeJob({
        status: 'running',
        progressPercent: 2,
        hasUploadedResult: false,
        resultDriveFileId: 'drive_out_ready',
      }),
    }),
    false
  );
  assert.equal(
    shouldAutoReconcileJobFromDrive({
      job: makeJob({
        status: 'running',
        stage: 'completed',
        progressPercent: 2,
      }),
    }),
    false
  );
});

test('shouldKeepLocalJobOverCloudSnapshot protects higher running progress and newer error/waiting states against stale 2% snapshots', () => {
  const localProgress45 = makeJob({
    status: 'running',
    progressPercent: 45,
    updatedAt: '2026-12-10T10:02:00.000Z',
  });
  const staleServerTwoPct = makeJob({
    status: 'running',
    progressPercent: 2,
    updatedAt: '2026-12-10T10:01:00.000Z',
  });
  assert.equal(shouldKeepLocalJobOverCloudSnapshot(localProgress45, staleServerTwoPct), true);

  const localError = makeJob({
    status: 'error',
    progressPercent: 2,
    updatedAt: '2026-12-10T10:03:00.000Z',
  });
  assert.equal(shouldKeepLocalJobOverCloudSnapshot(localError, staleServerTwoPct), true);
});

test('findInterpolatedMatchFromDriveCache reconciles stuck 2% jobs from loaded Drive library entries', () => {
  const stuckJob = makeJob({
    id: 'job_stuck_1',
    fileName: '1001172807.mp4',
    sourceFps: 30,
    multiplier: 2,
    targetFps: 60,
    codec: 'h264',
    status: 'running',
    progressPercent: 2,
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:10.000Z',
  });

  const driveFiles: DriveLibraryFileEntry[] = [
    {
      id: 'drv_src_1',
      name: '1001172807.mp4',
      sizeBytes: 5_000_000,
      mimeType: 'video/mp4',
      folderId: 'folder_1',
      createdTime: '2026-12-10T10:00:05.000Z',
    },
    {
      id: 'drv_out_60',
      name: '1001172807_60fps.mp4',
      sizeBytes: 12_000_000,
      mimeType: 'video/mp4',
      folderId: 'folder_1',
      createdTime: '2026-12-10T10:01:00.000Z',
    },
  ];

  const match = findInterpolatedMatchFromDriveCache({
    job: stuckJob,
    driveFiles,
    allowTimestampFallback: true,
  });

  assert.ok(match);
  assert.equal(match.interpolatedMatch.id, 'drv_out_60');
  assert.equal(match.sourceMatch?.id, 'drv_src_1');
  assert.equal(match.inferredMultiplier, 2);
});

test('findInterpolatedMatchFromDriveCache uses timestamp-validated alternate fallback only for files created during or after the stalled run', () => {
  const new4xRun = makeJob({
    id: 'job_4x_newer',
    fileName: '1001172790.mp4',
    sourceFps: 30,
    multiplier: 4,
    targetFps: 120,
    codec: 'h264',
    status: 'running',
    progressPercent: 2,
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:10:00.000Z',
  });

  const older2xFile: DriveLibraryFileEntry = {
    id: 'drv_old_60',
    name: '1001172790_60fps.mp4',
    sizeBytes: 9_000_000,
    mimeType: 'video/mp4',
    folderId: 'folder_1',
    createdTime: '2026-12-10T10:02:00.000Z',
    modifiedTime: '2026-12-10T10:02:00.000Z',
  };

  assert.equal(
    findInterpolatedMatchFromDriveCache({
      job: new4xRun,
      driveFiles: [older2xFile],
      allowTimestampFallback: true,
    }),
    null
  );

  const gifFfprobeCorrectedFile: DriveLibraryFileEntry = {
    id: 'drv_new_50',
    name: '1001172790_50fps.mp4',
    sizeBytes: 11_000_000,
    mimeType: 'video/mp4',
    folderId: 'folder_1',
    createdTime: '2026-12-10T10:11:30.000Z',
    modifiedTime: '2026-12-10T10:11:30.000Z',
  };

  const recovered = findInterpolatedMatchFromDriveCache({
    job: new4xRun,
    driveFiles: [older2xFile, gifFfprobeCorrectedFile],
    allowTimestampFallback: true,
  });

  assert.ok(recovered);
  assert.equal(recovered.interpolatedMatch.id, 'drv_new_50');
  assert.equal(recovered.interpolatedMatch.parsedFps, 50);
});

test('extractStemAndFpsFromFileName and pickBestInterpolatedDriveMatch handle Drive (1) duplicate suffixes and looped stems', () => {
  const parsed = extractStemAndFpsFromFileName('clip_demo_60fps (1).mp4');
  assert.equal(parsed.stem, 'clip_demo');
  assert.equal(parsed.fps, 60);

  const matched = pickBestInterpolatedDriveMatch({
    files: [
      {
        id: 'drv_out_loop',
        name: 'clip_demo_loop_120fps.mp4',
        size: '25000000',
        mimeType: 'video/mp4',
      },
    ],
    sourceFileName: 'clip_demo_loop_60fps.mp4',
    targetFps: 120,
    codec: 'h264',
    multiplier: 2,
    seamlessLoop: true,
    sourceFps: 60,
    sourceFpsKnown: true,
  });

  assert.equal(matched.bestMatch?.id, 'drv_out_loop');
});

test('pickBestInterpolatedDriveMatch prefers newest output on duplicate names and re-run freshness blocks old Drive results', () => {
  const runStartedAtMs = Date.parse('2026-12-15T12:20:00.000Z');
  const oldOutput: DriveLibraryFileEntry = {
    id: 'drv_old_60',
    name: 'clip_demo_60fps.mp4',
    sizeBytes: 12_000_000,
    mimeType: 'video/mp4',
    folderId: 'folder_1',
    createdTime: '2026-12-10T10:00:00.000Z',
    modifiedTime: '2026-12-10T10:00:00.000Z',
  };
  const newOutput: DriveLibraryFileEntry = {
    id: 'drv_new_60',
    name: 'clip_demo_60fps.mp4',
    sizeBytes: 12_500_000,
    mimeType: 'video/mp4',
    folderId: 'folder_1',
    createdTime: '2026-12-15T12:21:10.000Z',
    modifiedTime: '2026-12-15T12:21:10.000Z',
  };

  // Newest match wins when both exist
  const picked = pickBestInterpolatedDriveMatch({
    files: [
      {
        id: oldOutput.id,
        name: oldOutput.name,
        size: oldOutput.sizeBytes,
        mimeType: oldOutput.mimeType,
        createdTime: oldOutput.createdTime,
        modifiedTime: oldOutput.modifiedTime,
      },
      {
        id: newOutput.id,
        name: newOutput.name,
        size: newOutput.sizeBytes,
        mimeType: newOutput.mimeType,
        createdTime: newOutput.createdTime,
        modifiedTime: newOutput.modifiedTime,
      },
    ],
    sourceFileName: 'clip_demo.mp4',
    targetFps: 60,
    codec: 'h264',
    multiplier: 2,
    sourceFps: 30,
    sourceFpsKnown: true,
  });
  assert.equal(picked.bestMatch?.id, 'drv_new_60');

  const rerunJob = makeJob({
    id: 'job_rerun_1',
    fileName: 'clip_demo.mp4',
    sourceFps: 30,
    multiplier: 2,
    targetFps: 60,
    codec: 'h264',
    status: 'running',
    progressPercent: 2,
    queuedForWorker: true,
    hasUploadedResult: false,
    resultDriveFileId: undefined,
  });

  // While re-running, excluded or pre-run Drive file must NOT snap back prematurely
  const excluded = new Set(['drv_old_60']);
  assert.equal(
    isDriveMatchFreshForActiveRun({
      match: oldOutput,
      runStartedAtMs,
    }),
    false
  );
  assert.equal(
    findInterpolatedMatchFromDriveCache({
      job: rerunJob,
      driveFiles: [oldOutput],
      runStartedAtMs,
      excludedDriveIds: excluded,
    }),
    null
  );

  // Once Colab uploads the new output after runStartedAtMs, cache reconcile picks it up
  const finished = findInterpolatedMatchFromDriveCache({
    job: rerunJob,
    driveFiles: [oldOutput, newOutput],
    runStartedAtMs,
    excludedDriveIds: excluded,
  });
  assert.equal(finished?.interpolatedMatch.id, 'drv_new_60');
});

test('findMissingDriveSourceMatch recovers missing original Drive source while ignoring interpolated outputs', () => {
  const driveFiles: DriveLibraryFileEntry[] = [
    {
      id: 'drv_gif_orig',
      name: '2de8ed701fe6e45287bf411afda40814.gif',
      sizeBytes: 18_350_080,
      mimeType: 'image/gif',
      folderId: 'folder_ff',
      createdTime: '2026-12-17T10:00:00.000Z',
    },
    {
      id: 'drv_gif_60fps',
      name: '2de8ed701fe6e45287bf411afda40814_60fps.gif',
      sizeBytes: 24_000_000,
      mimeType: 'image/gif',
      folderId: 'folder_ff',
      createdTime: '2026-12-17T10:05:00.000Z',
    },
  ];

  const brokenJob = makeJob({
    id: 'job_gif_unlinked',
    fileName: '2de8ed701fe6e45287bf411afda40814.gif',
    codec: 'gif',
    hasUploadedSource: false,
    sourceDriveFileId: undefined,
    sourceUrl: undefined,
    resultDriveFileId: undefined,
  });

  const recovered = findMissingDriveSourceMatch({ job: brokenJob, driveFiles });
  assert.ok(recovered);
  assert.equal(recovered.id, 'drv_gif_orig');

  // Already-linked jobs return null (no redundant relink)
  const linkedJob = makeJob({
    ...brokenJob,
    hasUploadedSource: true,
    sourceDriveFileId: 'drv_gif_orig',
  });
  assert.equal(findMissingDriveSourceMatch({ job: linkedJob, driveFiles }), null);

  // Completed job missing only sourceDriveFileId still finds original (never matches its own resultDriveFileId)
  const completedNoSource = makeJob({
    ...brokenJob,
    status: 'completed',
    hasUploadedResult: true,
    resultDriveFileId: 'drv_gif_60fps',
  });
  const recoveredForCompleted = findMissingDriveSourceMatch({ job: completedNoSource, driveFiles });
  assert.equal(recoveredForCompleted?.id, 'drv_gif_orig');
});




