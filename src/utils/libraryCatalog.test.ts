import test from 'node:test';
import assert from 'node:assert/strict';
import type { VideoJob } from '../types/interpolation';
import type { DriveLibraryFileEntry } from './googleDrive';
import {
  buildLibraryCatalog,
  computeLibrarySummary,
  filterAndSortLibraryItems,
  isSupportedLibraryMediaFile,
} from './libraryCatalog';

function makeJob(overrides: Partial<VideoJob> = {}): VideoJob {
  const now = '2026-10-01T12:00:00.000Z';
  return {
    id: 'job_1',
    token: 'tok_1',
    title: 'Minha Cena',
    fileName: 'cena_acao.mp4',
    fileSizeBytes: 5_000_000,
    hasUploadedSource: true,
    hasUploadedResult: false,
    width: 1920,
    height: 1080,
    durationSec: 10,
    sourceFps: 29.97,
    multiplier: 2,
    targetFps: 59.94,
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
    totalTargetFrames: 600,
    processingFps: 0,
    etaSeconds: null,
    gpuName: null,
    vramUsedMb: null,
    vramTotalMb: null,
    logs: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

test('isSupportedLibraryMediaFile accepts videos and GIFs while ignoring non-video files', () => {
  assert.equal(isSupportedLibraryMediaFile('clip.mp4', 'video/mp4'), true);
  assert.equal(isSupportedLibraryMediaFile('anim.gif', 'image/gif'), true);
  assert.equal(isSupportedLibraryMediaFile('raw.mov'), true);
  assert.equal(isSupportedLibraryMediaFile('notes.txt', 'text/plain'), false);
  assert.equal(isSupportedLibraryMediaFile('config.json', 'application/json'), false);
});

test('buildLibraryCatalog emits both uploaded originals and interpolated results, including waiting_colab sources', () => {
  const waitingUploadJob = makeJob({
    id: 'job_upload_only',
    title: 'Clipe Pendente',
    fileName: 'clipe_pendente.mp4',
    sourceDriveFileId: 'drv_pending_src',
    hasUploadedSource: true,
    hasUploadedResult: false,
    status: 'waiting_colab',
    createdAt: '2026-10-02T10:00:00.000Z',
    updatedAt: '2026-10-02T10:00:00.000Z',
  });

  const completedJob = makeJob({
    id: 'job_done',
    title: 'Corrida 59.94fps',
    fileName: 'corrida.mp4',
    sourceDriveFileId: 'drv_corrida_src',
    resultDriveFileId: 'drv_corrida_60',
    resultFileName: 'corrida_59.94fps.mp4',
    resultSizeBytes: 12_000_000,
    hasUploadedSource: true,
    hasUploadedResult: true,
    status: 'completed',
    createdAt: '2026-10-03T10:00:00.000Z',
    completedAt: '2026-10-03T10:05:00.000Z',
    updatedAt: '2026-10-03T10:05:00.000Z',
  });

  const catalog = buildLibraryCatalog({ jobs: [waitingUploadJob, completedJob] });
  assert.equal(catalog.length, 3);
  const summary = computeLibrarySummary(catalog);
  assert.equal(summary.totalCount, 3);
  assert.equal(summary.uploadedCount, 2);
  assert.equal(summary.interpolatedCount, 1);

  const interp = catalog.find((i) => i.kind === 'interpolated');
  assert.ok(interp);
  assert.equal(interp.driveFileId, 'drv_corrida_60');
  assert.equal(interp.fps, 59.94);
  assert.equal(interp.linkedSourceDriveFileId, 'drv_corrida_src');
});

test('buildLibraryCatalog deduplicates shared sourceDriveFileId across multiple FPS jobs and merges Drive-only files', () => {
  const job2x = makeJob({
    id: 'job_2x',
    title: 'Anime 47.96fps',
    fileName: 'anime.mp4',
    sourceFps: 23.98,
    multiplier: 2,
    targetFps: 47.96,
    sourceDriveFileId: 'drv_anime_src',
    resultDriveFileId: 'drv_anime_48',
    resultFileName: 'anime_47.96fps.mp4',
    hasUploadedSource: true,
    hasUploadedResult: true,
    status: 'completed',
    completedAt: '2026-10-04T09:00:00.000Z',
  });

  const job4x = makeJob({
    id: 'job_4x',
    title: 'Anime 95.92fps',
    fileName: 'anime.mp4',
    sourceFps: 23.98,
    multiplier: 4,
    targetFps: 95.92,
    sourceDriveFileId: 'drv_anime_src',
    resultDriveFileId: 'drv_anime_96',
    resultFileName: 'anime_95.92fps.mp4',
    hasUploadedSource: true,
    hasUploadedResult: true,
    status: 'completed',
    completedAt: '2026-10-04T11:00:00.000Z',
  });

  const driveFiles: DriveLibraryFileEntry[] = [
    {
      id: 'drv_anime_src',
      name: 'anime.mp4',
      sizeBytes: 5_000_000,
      mimeType: 'video/mp4',
      modifiedTime: '2026-10-04T08:00:00.000Z',
      thumbnailLink: 'https://thumb.example/src',
    },
    {
      id: 'drv_anime_191',
      name: 'anime_191.84fps.mp4',
      sizeBytes: 24_000_000,
      mimeType: 'video/mp4',
      folderId: 'folder_1',
      modifiedTime: '2026-10-05T12:00:00.000Z',
    },
    {
      id: 'drv_extra_upload',
      name: 'gameplay_bruto.mov',
      sizeBytes: 9_000_000,
      mimeType: 'video/quicktime',
      folderId: 'folder_1',
      modifiedTime: '2026-10-05T13:00:00.000Z',
    },
  ];

  const catalog = buildLibraryCatalog({ jobs: [job2x, job4x], driveFiles });

  // Expect: 1 deduped uploaded source (drv_anime_src) + 2 job results + 2 drive-only items = 5
  assert.equal(catalog.length, 5);
  assert.equal(catalog.filter((i) => i.driveFileId === 'drv_anime_src').length, 1);

  const driveOnlyInterp = catalog.find((i) => i.driveFileId === 'drv_anime_191');
  assert.ok(driveOnlyInterp);
  assert.equal(driveOnlyInterp.kind, 'interpolated');
  assert.equal(driveOnlyInterp.origin, 'drive_only');
  assert.equal(driveOnlyInterp.fps, 191.84);
  assert.equal(driveOnlyInterp.linkedSourceDriveFileId, 'drv_anime_src');

  const driveOnlyRaw = catalog.find((i) => i.driveFileId === 'drv_extra_upload');
  assert.ok(driveOnlyRaw);
  assert.equal(driveOnlyRaw.kind, 'uploaded');
  assert.equal(driveOnlyRaw.origin, 'drive_only');
  assert.equal(driveOnlyRaw.codecLabel, 'MOV');
});

test('filterAndSortLibraryItems supports filtering by kind, search query, and sorting', () => {
  const items = buildLibraryCatalog({
    jobs: [
      makeJob({
        id: 'j1',
        title: 'Zebra 60fps',
        fileName: 'zebra.mp4',
        sourceFps: 30,
        targetFps: 60,
        hasUploadedSource: true,
        hasUploadedResult: true,
        sourceUrl: '/api/jobs/j1/source',
        resultUrl: '/api/jobs/j1/result',
        status: 'completed',
        createdAt: '2026-10-01T10:00:00.000Z',
        completedAt: '2026-10-01T10:05:00.000Z',
      }),
      makeJob({
        id: 'j2',
        title: 'Alpha 120fps',
        fileName: 'alpha.mp4',
        sourceFps: 30,
        targetFps: 120,
        multiplier: 4,
        hasUploadedSource: true,
        hasUploadedResult: true,
        sourceUrl: '/api/jobs/j2/source',
        resultUrl: '/api/jobs/j2/result',
        status: 'completed',
        createdAt: '2026-10-02T10:00:00.000Z',
        completedAt: '2026-10-02T10:05:00.000Z',
      }),
    ],
  });

  const onlyInterp = filterAndSortLibraryItems(items, {
    filter: 'interpolated',
    query: '',
    sort: 'fps_desc',
  });
  assert.equal(onlyInterp.length, 2);
  assert.equal(onlyInterp[0].fps, 120);
  assert.equal(onlyInterp[1].fps, 60);

  const onlyUploadedAlpha = filterAndSortLibraryItems(items, {
    filter: 'uploaded',
    query: 'alpha',
    sort: 'name_asc',
  });
  assert.equal(onlyUploadedAlpha.length, 1);
  assert.equal(onlyUploadedAlpha[0].kind, 'uploaded');
  assert.equal(onlyUploadedAlpha[0].fileName, 'alpha.mp4');
});
