import test from 'node:test';
import assert from 'node:assert/strict';
import type { VideoJob } from '../types/interpolation';
import type { DriveLibraryFileEntry } from './googleDrive';
import {
  buildLibraryCatalog,
  computeLibrarySummary,
  filterAndSortLibraryItems,
  findHistoryJobForLibraryItem,
  formatInterpolatedStatusLabel,
  getLibraryItemsMissingFromHistory,
  isSupportedLibraryMediaFile,
  normalizeCanonicalLibraryStemKey,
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

  const customOrder = [onlyInterp[1].id, onlyInterp[0].id];
  const customSorted = filterAndSortLibraryItems(items, {
    filter: 'interpolated',
    query: '',
    sort: 'custom',
    customOrderIds: customOrder,
  });
  assert.deepEqual(
    customSorted.map((i) => i.id),
    customOrder
  );
});

test('normalizeCanonicalLibraryStemKey strips FPS and copy suffixes and formats interpolation counts cleanly', () => {
  assert.equal(normalizeCanonicalLibraryStemKey('cena_luta_59.94fps (1).mp4'), 'cena_luta');
  assert.equal(normalizeCanonicalLibraryStemKey('cena_luta - Copy.mp4'), 'cena_luta');
  assert.equal(normalizeCanonicalLibraryStemKey('cena_luta_copia 2.mp4'), 'cena_luta');

  assert.equal(
    formatInterpolatedStatusLabel({ kind: 'uploaded', multiplier: undefined, interpolationCount: 3 }),
    'Original enviado'
  );
  assert.equal(
    formatInterpolatedStatusLabel({ kind: 'interpolated', multiplier: 4, interpolationCount: 1 }),
    'Interpolado 4x · 1 vez'
  );
  assert.equal(
    formatInterpolatedStatusLabel({ kind: 'interpolated', multiplier: 2, interpolationCount: 3 }),
    'Interpolado 2x · 3 vezes'
  );
  assert.equal(
    formatInterpolatedStatusLabel({ kind: 'interpolated', multiplier: undefined, interpolationCount: 2 }),
    'Interpolado · 2 vezes'
  );
});

test('buildLibraryCatalog tracks interpolationCount, distinguishes clean pairs from duplicates, and groups duplicates', () => {
  const cleanPairJob = makeJob({
    id: 'job_clean',
    title: 'Cena Limpa 60fps',
    fileName: 'limpa.mp4',
    sourceFps: 30,
    multiplier: 2,
    targetFps: 60,
    sourceDriveFileId: 'drv_limpa_src',
    resultDriveFileId: 'drv_limpa_60',
    resultFileName: 'limpa_60fps.mp4',
    hasUploadedSource: true,
    hasUploadedResult: true,
    status: 'completed',
    createdAt: '2026-10-01T10:00:00.000Z',
    completedAt: '2026-10-01T10:05:00.000Z',
  });

  const repeatedJob2x = makeJob({
    id: 'job_rep_2x',
    title: 'Batalha 47.96fps',
    fileName: 'batalha.mp4',
    sourceFps: 23.98,
    multiplier: 2,
    targetFps: 47.96,
    sourceDriveFileId: 'drv_bat_src',
    resultDriveFileId: 'drv_bat_48',
    resultFileName: 'batalha_47.96fps.mp4',
    hasUploadedSource: true,
    hasUploadedResult: true,
    status: 'completed',
    createdAt: '2026-10-02T10:00:00.000Z',
    completedAt: '2026-10-02T10:05:00.000Z',
  });

  const repeatedJob4x = makeJob({
    id: 'job_rep_4x',
    title: 'Batalha 95.92fps',
    fileName: 'batalha.mp4',
    sourceFps: 23.98,
    multiplier: 4,
    targetFps: 95.92,
    sourceDriveFileId: 'drv_bat_src',
    resultDriveFileId: 'drv_bat_96',
    resultFileName: 'batalha_95.92fps.mp4',
    hasUploadedSource: true,
    hasUploadedResult: true,
    status: 'completed',
    createdAt: '2026-10-02T12:00:00.000Z',
    completedAt: '2026-10-02T12:05:00.000Z',
  });

  const driveFiles: DriveLibraryFileEntry[] = [
    {
      id: 'drv_bat_src_copy',
      name: 'batalha (1).mp4',
      sizeBytes: 5_000_000,
      mimeType: 'video/mp4',
      modifiedTime: '2026-10-03T08:00:00.000Z',
    },
    {
      id: 'drv_bat_191_drive_only',
      name: 'batalha_191.84fps.mp4',
      sizeBytes: 20_000_000,
      mimeType: 'video/mp4',
      modifiedTime: '2026-10-03T09:00:00.000Z',
    },
  ];

  const catalog = buildLibraryCatalog({
    jobs: [cleanPairJob, repeatedJob2x, repeatedJob4x],
    driveFiles,
  });

  // Clean 1:1 pair must NOT be marked as duplicate
  const cleanSrc = catalog.find((i) => i.driveFileId === 'drv_limpa_src');
  const cleanOut = catalog.find((i) => i.driveFileId === 'drv_limpa_60');
  assert.ok(cleanSrc && cleanOut);
  assert.equal(cleanSrc.isDuplicate, false);
  assert.equal(cleanOut.isDuplicate, false);
  assert.equal(cleanOut.interpolationCount, 1);

  // Repeated outputs (2x job + 4x job + 8x drive_only) => interpolationCount === 3
  const batOut4x = catalog.find((i) => i.driveFileId === 'drv_bat_96');
  const batOut8x = catalog.find((i) => i.driveFileId === 'drv_bat_191_drive_only');
  assert.ok(batOut4x && batOut8x);
  assert.equal(batOut4x.interpolationCount, 3);
  assert.equal(batOut8x.interpolationCount, 3);
  assert.equal(batOut8x.multiplier, 8);
  assert.equal(batOut4x.isDuplicate, true);
  assert.equal(batOut4x.duplicateGroupCount, 3);

  // Uploaded copies ("batalha.mp4" + "batalha (1).mp4") => 2 duplicates
  const batSrc = catalog.find((i) => i.driveFileId === 'drv_bat_src');
  const batSrcCopy = catalog.find((i) => i.driveFileId === 'drv_bat_src_copy');
  assert.ok(batSrc && batSrcCopy);
  assert.equal(batSrc.isDuplicate, true);
  assert.equal(batSrcCopy.isDuplicate, true);
  assert.equal(batSrc.duplicateGroupCount, 2);

  const summary = computeLibrarySummary(catalog);
  assert.equal(summary.duplicateCount, 5);

  const dupFiltered = filterAndSortLibraryItems(catalog, {
    filter: 'duplicates',
    query: '',
    sort: 'newest',
  });
  assert.equal(dupFiltered.length, 5);
  assert.ok(dupFiltered.every((i) => i.isDuplicate));
  // Side-by-side grouping keeps all 3 interpolated batalha items contiguous and all 2 uploaded batalha items contiguous
  assert.equal(dupFiltered[0].kind, dupFiltered[1].kind);
  assert.equal(dupFiltered[1].kind, dupFiltered[2].kind);
  assert.equal(dupFiltered[3].kind, dupFiltered[4].kind);
});

test('findHistoryJobForLibraryItem and getLibraryItemsMissingFromHistory detect history coverage for drive_only and waiting_colab items', () => {
  const hiddenDraftJob = makeJob({
    id: 'job_hidden_draft',
    title: 'Rascunho Local',
    fileName: 'rascunho.mp4',
    hasUploadedSource: true,
    hasUploadedResult: false,
    sourceUrl: '/api/jobs/job_hidden_draft/source',
    status: 'waiting_colab',
    importedToHistory: undefined,
  });

  const importedUploadJob = makeJob({
    id: 'job_imported_upload',
    title: 'Original Importado',
    fileName: 'original_drive.mp4',
    sourceDriveFileId: 'drv_orig_imported',
    hasUploadedSource: true,
    hasUploadedResult: false,
    status: 'waiting_colab',
    importedToHistory: true,
  });

  const completedJob = makeJob({
    id: 'job_done_pair',
    title: 'Par Concluído',
    fileName: 'par.mp4',
    sourceDriveFileId: 'drv_par_src',
    resultDriveFileId: 'drv_par_out',
    resultFileName: 'par_60fps.mp4',
    hasUploadedSource: true,
    hasUploadedResult: true,
    status: 'completed',
  });

  const driveFiles: DriveLibraryFileEntry[] = [
    {
      id: 'drv_only_raw',
      name: 'somente_drive_bruto.mp4',
      sizeBytes: 2_000_000,
      mimeType: 'video/mp4',
      modifiedTime: '2026-10-06T09:00:00.000Z',
    },
    {
      id: 'drv_only_interp',
      name: 'somente_drive_60fps.mp4',
      sizeBytes: 4_000_000,
      mimeType: 'video/mp4',
      modifiedTime: '2026-10-06T08:00:00.000Z',
    },
  ];

  const jobs = [hiddenDraftJob, importedUploadJob, completedJob];
  const catalog = buildLibraryCatalog({ jobs, driveFiles });

  const hiddenItem = catalog.find((i) => i.jobId === 'job_hidden_draft');
  const importedItem = catalog.find((i) => i.jobId === 'job_imported_upload');
  const pairOutItem = catalog.find((i) => i.driveFileId === 'drv_par_out');
  const pairSrcItem = catalog.find((i) => i.driveFileId === 'drv_par_src');
  const driveOnlyRaw = catalog.find((i) => i.driveFileId === 'drv_only_raw');
  const driveOnlyInterp = catalog.find((i) => i.driveFileId === 'drv_only_interp');

  assert.ok(hiddenItem && importedItem && pairOutItem && pairSrcItem && driveOnlyRaw && driveOnlyInterp);
  assert.equal(findHistoryJobForLibraryItem(hiddenItem, jobs), undefined);
  assert.equal(findHistoryJobForLibraryItem(importedItem, jobs)?.id, 'job_imported_upload');
  assert.equal(findHistoryJobForLibraryItem(pairOutItem, jobs)?.id, 'job_done_pair');
  assert.equal(findHistoryJobForLibraryItem(pairSrcItem, jobs)?.id, 'job_done_pair');
  assert.equal(findHistoryJobForLibraryItem(driveOnlyRaw, jobs), undefined);
  assert.equal(findHistoryJobForLibraryItem(driveOnlyInterp, jobs), undefined);

  const missing = getLibraryItemsMissingFromHistory(catalog, jobs);
  assert.equal(missing.length, 3);
  // Interpolated drive_only item comes first so source links resolve before standalone originals
  assert.equal(missing[0].driveFileId, 'drv_only_interp');

  // Once the hidden draft is marked importedToHistory, it leaves the missing list immediately
  const updatedJobs = jobs.map((j) =>
    j.id === 'job_hidden_draft' ? { ...j, importedToHistory: true } : j
  );
  assert.equal(findHistoryJobForLibraryItem(hiddenItem, updatedJobs)?.id, 'job_hidden_draft');
  assert.equal(getLibraryItemsMissingFromHistory(catalog, updatedJobs).length, 2);
});


