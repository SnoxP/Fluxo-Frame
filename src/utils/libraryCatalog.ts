import type { OutputCodec, VideoJob } from '../types/interpolation';
import { isHistoryVisibleJob } from './firestoreDocHelpers';
import type { DriveLibraryFileEntry } from './googleDrive';
import { parseInterpolatedOutputFileName } from './googleDrive';
import {
  buildOutputFileNameWithFps,
  buildVideoTitleWithFps,
  cleanVideoTitleBase,
  formatMultiplierLabel,
  getFileExtension,
  inferVideoMimeType,
  isGenericOrAutoVideoTitle,
  isGifFileName,
  normalizeTrimRange,
  roundRateValue,
} from './interpolation';

export type LibraryVideoKind = 'uploaded' | 'interpolated';
export type LibraryFilterMode = 'all' | 'interpolated' | 'uploaded' | 'duplicates';
export type LibrarySortMode = 'newest' | 'fps_desc' | 'name_asc' | 'custom';

export interface LibraryVideoItem {
  id: string;
  kind: LibraryVideoKind;
  origin: 'job_and_drive' | 'job_only' | 'drive_only';
  title: string;
  fileName: string;
  sizeBytes: number;
  mimeType: string;
  codecLabel: string;
  isGif: boolean;
  fps: number | null;
  sourceFps?: number;
  multiplier?: number;
  interpolationCount?: number;
  isDuplicate?: boolean;
  duplicateGroupCount?: number;
  width?: number;
  height?: number;
  durationSec?: number;
  seamlessLoop?: boolean;
  createdAt: string;
  updatedAt: string;
  timestampMs: number;
  jobId?: string;
  jobToken?: string;
  jobStatus?: VideoJob['status'];
  driveFileId?: string;
  driveFolderId?: string;
  thumbnailLink?: string | null;
  serverUrl?: string;
  linkedSourceDriveFileId?: string;
  linkedSourceFileName?: string;
  linkedSourceSizeBytes?: number;
  stemKey: string;
  canonicalStemKey?: string;
}

export interface LibrarySummary {
  totalCount: number;
  interpolatedCount: number;
  uploadedCount: number;
  duplicateCount: number;
  totalBytes: number;
}

function parseIsoMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function normalizeLibraryStemKey(fileName: string): string {
  const parsed = parseInterpolatedOutputFileName(fileName || '');
  const base = parsed.stem || fileName.replace(/\.[^.]+$/, '');
  return base.trim().normalize('NFC').toLowerCase();
}

export function normalizeCanonicalLibraryStemKey(fileName: string): string {
  const cleanName = (fileName || '').trim();
  const dotIdx = cleanName.lastIndexOf('.');
  const hasExt = dotIdx > 0;
  const rawBase = hasExt ? cleanName.slice(0, dotIdx) : cleanName;
  const rawExt = hasExt ? cleanName.slice(dotIdx) : '';

  const stripCopySuffixes = (input: string): string => {
    let val = input.trim();
    for (let i = 0; i < 3; i += 1) {
      const next = val
        .replace(/\s*\(\s*\d+\s*\)\s*$/i, '')
        .replace(/(?:[_\-\s]+(?:copy|copia|cópia))(?:\s*\d+)?\s*$/i, '')
        .trim();
      if (next === val) break;
      val = next;
    }
    return val;
  };

  const withoutCopy = stripCopySuffixes(rawBase);
  const withoutFps = normalizeLibraryStemKey(`${withoutCopy}${rawExt}`);
  return stripCopySuffixes(withoutFps);
}

function inferMultiplierFromFps(
  targetFps: number | null | undefined,
  sourceFps: number | null | undefined
): number | undefined {
  if (!targetFps || !sourceFps || targetFps <= 0 || sourceFps <= 0) return undefined;
  const ratio = targetFps / sourceFps;
  for (const candidate of [2, 4, 8]) {
    if (Math.abs(ratio - candidate) <= candidate * 0.08) {
      return candidate;
    }
  }
  const rounded = roundRateValue(ratio);
  if (rounded >= 0.25 && rounded <= 16) {
    return rounded;
  }
  return undefined;
}

export function formatInterpolatedStatusLabel(
  item: Pick<LibraryVideoItem, 'kind' | 'multiplier' | 'interpolationCount'>
): string {
  if (item.kind !== 'interpolated') {
    return 'Original enviado';
  }
  const times = Math.max(1, item.interpolationCount ?? 1);
  const timesLabel = `${times} ${times === 1 ? 'vez' : 'vezes'}`;
  if (item.multiplier) {
    return `Interpolado ${formatMultiplierLabel(item.multiplier)} · ${timesLabel}`;
  }
  return `Interpolado · ${timesLabel}`;
}

function formatCodecBadgeLabel(codec: OutputCodec | undefined, fileName: string, mimeType?: string): string {
  if (codec === 'hevc') return 'HEVC';
  if (codec === 'prores') return 'ProRes';
  if (codec === 'mov') return 'MOV';
  if (codec === 'gif' || isGifFileName(fileName) || mimeType === 'image/gif') return 'GIF';
  if (codec === 'h264') return 'H.264';
  const ext = getFileExtension(fileName).toUpperCase();
  return ext || 'MP4';
}

export function isSupportedLibraryMediaFile(fileName: string, mimeType?: string): boolean {
  const cleanMime = (mimeType || '').trim().toLowerCase();
  if (cleanMime.startsWith('video/') || cleanMime === 'image/gif') {
    return true;
  }
  const ext = getFileExtension(fileName);
  return ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'gif'].includes(ext);
}

export function inferOutputCodecFromFileName(fileName: string, fallback: OutputCodec = 'h264'): OutputCodec {
  const ext = getFileExtension(fileName);
  if (ext === 'gif') return 'gif';
  if (ext === 'mov') return fallback === 'prores' ? 'prores' : 'mov';
  if (ext === 'mp4' || ext === 'm4v' || ext === 'webm' || ext === 'mkv') {
    return fallback === 'hevc' ? 'hevc' : 'h264';
  }
  return fallback;
}

function resolveUploadedDisplayTitle(job: VideoJob): string {
  const cleanBase = cleanVideoTitleBase(job.fileName);
  if (!job.title || isGenericOrAutoVideoTitle(job.title, job.fileName, job.targetFps)) {
    return cleanBase || job.fileName || 'Vídeo original';
  }
  return job.title.trim();
}

function resolveInterpolatedDisplayTitle(job: VideoJob, fileName: string, fps: number | null): string {
  if (job.title && !isGenericOrAutoVideoTitle(job.title, job.fileName, job.targetFps)) {
    return job.title.trim();
  }
  const effectiveFps = fps ?? job.targetFps;
  return buildVideoTitleWithFps(job.fileName || fileName, effectiveFps, 'Vídeo interpolado');
}

export function buildLibraryCatalog(params: {
  jobs: VideoJob[];
  driveFiles?: DriveLibraryFileEntry[];
}): LibraryVideoItem[] {
  const { jobs, driveFiles = [] } = params;
  const driveById = new Map<string, DriveLibraryFileEntry>();
  for (const df of driveFiles) {
    if (df.id && df.id.trim()) {
      driveById.set(df.id.trim(), df);
    }
  }

  const byKey = new Map<string, LibraryVideoItem>();
  const knownSourceDriveIds = new Set<string>();
  const knownResultDriveIds = new Set<string>();

  const upsertItem = (key: string, candidate: LibraryVideoItem) => {
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, candidate);
      return;
    }

    const preferInterp = existing.kind === 'interpolated' || candidate.kind === 'interpolated';
    const nextKind: LibraryVideoKind = preferInterp ? 'interpolated' : 'uploaded';
    const candidatePreferred =
      (candidate.kind === nextKind && existing.kind !== nextKind) ||
      (candidate.origin !== 'drive_only' && existing.origin === 'drive_only') ||
      candidate.timestampMs > existing.timestampMs;

    const primary = candidatePreferred ? candidate : existing;
    const secondary = candidatePreferred ? existing : candidate;

    byKey.set(key, {
      ...secondary,
      ...primary,
      kind: nextKind,
      origin:
        primary.origin === 'job_and_drive' || secondary.origin === 'job_and_drive'
          ? 'job_and_drive'
          : primary.driveFileId && (primary.jobId || secondary.jobId)
            ? 'job_and_drive'
            : primary.origin,
      sizeBytes: primary.sizeBytes > 0 ? primary.sizeBytes : secondary.sizeBytes,
      fps: primary.fps ?? secondary.fps,
      sourceFps: primary.sourceFps ?? secondary.sourceFps,
      multiplier: primary.multiplier ?? secondary.multiplier,
      width: primary.width ?? secondary.width,
      height: primary.height ?? secondary.height,
      durationSec: primary.durationSec ?? secondary.durationSec,
      seamlessLoop: Boolean(primary.seamlessLoop || secondary.seamlessLoop),
      jobId: primary.jobId ?? secondary.jobId,
      jobToken: primary.jobToken ?? secondary.jobToken,
      jobStatus: primary.jobStatus ?? secondary.jobStatus,
      driveFileId: primary.driveFileId ?? secondary.driveFileId,
      driveFolderId: primary.driveFolderId ?? secondary.driveFolderId,
      thumbnailLink: primary.thumbnailLink ?? secondary.thumbnailLink,
      serverUrl: primary.serverUrl ?? secondary.serverUrl,
      linkedSourceDriveFileId: primary.linkedSourceDriveFileId ?? secondary.linkedSourceDriveFileId,
      linkedSourceFileName: primary.linkedSourceFileName ?? secondary.linkedSourceFileName,
      linkedSourceSizeBytes: primary.linkedSourceSizeBytes ?? secondary.linkedSourceSizeBytes,
      timestampMs: Math.max(primary.timestampMs, secondary.timestampMs),
    });
  };

  for (const job of jobs) {
    if (job.isDemo) continue;
    const jobCreatedMs = parseIsoMs(job.createdAt);
    const jobUpdatedMs = parseIsoMs(job.updatedAt);
    const jobCompletedMs = parseIsoMs(job.completedAt);

    const hasSource = Boolean(job.hasUploadedSource || job.sourceDriveFileId || job.sourceUrl);
    if (hasSource) {
      const driveId = job.sourceDriveFileId?.trim();
      if (driveId) knownSourceDriveIds.add(driveId);
      const df = driveId ? driveById.get(driveId) : undefined;
      const fileName = df?.name || job.fileName || 'video_entrada.mp4';
      const sizeBytes = df && df.sizeBytes > 0 ? df.sizeBytes : job.fileSizeBytes || 0;
      const mimeType = df?.mimeType || inferVideoMimeType(fileName);
      const dfTimeMs = parseIsoMs(df?.modifiedTime || df?.createdTime);
      const ts = Math.max(jobCreatedMs, jobUpdatedMs, dfTimeMs);
      const dedupeKey = driveId
        ? `drive:${driveId}`
        : job.sourceUrl
          ? `url:${job.sourceUrl}`
          : `job:${job.id}:uploaded`;

      upsertItem(dedupeKey, {
        id: dedupeKey,
        kind: 'uploaded',
        origin: driveId ? 'job_and_drive' : 'job_only',
        title: resolveUploadedDisplayTitle(job),
        fileName,
        sizeBytes,
        mimeType,
        codecLabel: getFileExtension(fileName).toUpperCase() || 'MP4',
        isGif: isGifFileName(fileName),
        fps: job.sourceFps > 0 ? Math.round(job.sourceFps * 100) / 100 : null,
        sourceFps: job.sourceFps > 0 ? job.sourceFps : undefined,
        width: job.width > 0 ? job.width : undefined,
        height: job.height > 0 ? job.height : undefined,
        durationSec: job.durationSec > 0 ? job.durationSec : undefined,
        createdAt: job.createdAt || df?.createdTime || new Date(ts || Date.now()).toISOString(),
        updatedAt: df?.modifiedTime || job.updatedAt || job.createdAt,
        timestampMs: ts,
        jobId: job.id,
        jobToken: job.token,
        jobStatus: job.status,
        driveFileId: driveId,
        driveFolderId: df?.folderId || job.driveFolderId,
        thumbnailLink: df?.thumbnailLink ?? null,
        serverUrl: job.sourceUrl,
        stemKey: normalizeLibraryStemKey(fileName),
        canonicalStemKey: normalizeCanonicalLibraryStemKey(fileName),
      });
    }

    const hasResult = Boolean(job.hasUploadedResult || job.resultDriveFileId || job.resultUrl);
    if (hasResult) {
      const driveId = job.resultDriveFileId?.trim();
      if (driveId) knownResultDriveIds.add(driveId);
      const df = driveId ? driveById.get(driveId) : undefined;
      const trimInfo = normalizeTrimRange(job.durationSec, job.trimStartSec, job.trimEndSec);
      const fallbackResultName =
        job.resultFileName ||
        buildOutputFileNameWithFps(job.fileName, job.targetFps, job.codec, Boolean(job.seamlessLoop), {
          durationSec: job.durationSec,
          trimStartSec: job.trimStartSec,
          trimEndSec: job.trimEndSec,
        });
      const fileName = df?.name || fallbackResultName;
      const parsedOut = parseInterpolatedOutputFileName(fileName);
      const effectiveFps = parsedOut.fps ?? (job.targetFps > 0 ? job.targetFps : null);
      const sizeBytes = df && df.sizeBytes > 0 ? df.sizeBytes : job.resultSizeBytes || 0;
      const mimeType = df?.mimeType || inferVideoMimeType(fileName);
      const dfTimeMs = parseIsoMs(df?.modifiedTime || df?.createdTime);
      const ts = Math.max(jobCompletedMs, jobUpdatedMs, jobCreatedMs, dfTimeMs);
      const dedupeKey = driveId
        ? `drive:${driveId}`
        : job.resultUrl
          ? `url:${job.resultUrl}`
          : `job:${job.id}:interpolated`;

      upsertItem(dedupeKey, {
        id: dedupeKey,
        kind: 'interpolated',
        origin: driveId ? 'job_and_drive' : 'job_only',
        title: resolveInterpolatedDisplayTitle(job, fileName, effectiveFps),
        fileName,
        sizeBytes,
        mimeType,
        codecLabel: formatCodecBadgeLabel(job.codec, fileName, mimeType),
        isGif: job.codec === 'gif' || isGifFileName(fileName),
        fps: effectiveFps,
        sourceFps: job.sourceFps > 0 ? job.sourceFps : undefined,
        multiplier: job.multiplier,
        width: job.width > 0 ? job.width : undefined,
        height: job.height > 0 ? job.height : undefined,
        durationSec: trimInfo.enabled
          ? trimInfo.effectiveDurationSec
          : job.durationSec > 0
            ? job.durationSec
            : undefined,
        seamlessLoop: Boolean(job.seamlessLoop || parsedOut.seamlessLoop),
        createdAt: job.completedAt || df?.createdTime || job.createdAt,
        updatedAt: df?.modifiedTime || job.completedAt || job.updatedAt,
        timestampMs: ts,
        jobId: job.id,
        jobToken: job.token,
        jobStatus: job.status,
        driveFileId: driveId,
        driveFolderId: df?.folderId || job.driveFolderId,
        thumbnailLink: df?.thumbnailLink ?? null,
        serverUrl: job.resultUrl,
        linkedSourceDriveFileId: job.sourceDriveFileId,
        linkedSourceFileName: job.fileName,
        linkedSourceSizeBytes: job.fileSizeBytes,
        stemKey: normalizeLibraryStemKey(job.fileName || fileName),
        canonicalStemKey: normalizeCanonicalLibraryStemKey(job.fileName || fileName),
      });
    }
  }

  // Merge any extra Drive files not covered by job IDs
  for (const df of driveFiles) {
    const driveId = df.id?.trim();
    if (!driveId || !df.name) continue;
    if (!isSupportedLibraryMediaFile(df.name, df.mimeType)) continue;
    const dedupeKey = `drive:${driveId}`;
    if (byKey.has(dedupeKey)) continue;

    const parsed = parseInterpolatedOutputFileName(df.name);
    const isExplicitSource = knownSourceDriveIds.has(driveId);
    const isExplicitResult = knownResultDriveIds.has(driveId);
    const isInterpolated = isExplicitResult || (!isExplicitSource && parsed.fps !== null && parsed.fps > 0);
    const kind: LibraryVideoKind = isInterpolated ? 'interpolated' : 'uploaded';
    const ts = parseIsoMs(df.modifiedTime || df.createdTime);
    const stemKey = normalizeLibraryStemKey(df.name);
    const canonicalStemKey = normalizeCanonicalLibraryStemKey(df.name);
    const cleanBase = cleanVideoTitleBase(df.name) || df.name;
    const title =
      kind === 'interpolated' && parsed.fps
        ? buildVideoTitleWithFps(df.name, parsed.fps, cleanBase)
        : cleanBase;

    upsertItem(dedupeKey, {
      id: dedupeKey,
      kind,
      origin: 'drive_only',
      title,
      fileName: df.name,
      sizeBytes: df.sizeBytes || 0,
      mimeType: df.mimeType || inferVideoMimeType(df.name),
      codecLabel: formatCodecBadgeLabel(undefined, df.name, df.mimeType),
      isGif: isGifFileName(df.name) || df.mimeType === 'image/gif',
      fps: parsed.fps,
      seamlessLoop: Boolean(parsed.seamlessLoop),
      createdAt: df.createdTime || df.modifiedTime || new Date(ts || Date.now()).toISOString(),
      updatedAt: df.modifiedTime || df.createdTime || new Date(ts || Date.now()).toISOString(),
      timestampMs: ts,
      driveFileId: driveId,
      driveFolderId: df.folderId,
      thumbnailLink: df.thumbnailLink ?? null,
      stemKey,
      canonicalStemKey,
    });
  }

  const allItems = Array.from(byKey.values());
  // Link Drive-only interpolated items to matching uploaded source in the catalog by stemKey / canonicalStemKey
  const uploadedByStem = new Map<string, LibraryVideoItem>();
  for (const item of allItems) {
    if (item.kind === 'uploaded') {
      const lookupKeys = [item.stemKey, item.canonicalStemKey].filter(
        (k): k is string => Boolean(k)
      );
      for (const k of lookupKeys) {
        const prev = uploadedByStem.get(k);
        if (!prev || (!prev.driveFileId && item.driveFileId)) {
          uploadedByStem.set(k, item);
        }
      }
    }
  }

  for (const item of allItems) {
    if (item.kind === 'interpolated') {
      const matchedSource =
        uploadedByStem.get(item.stemKey) ??
        (item.canonicalStemKey ? uploadedByStem.get(item.canonicalStemKey) : undefined);
      if (matchedSource) {
        if (!item.linkedSourceDriveFileId && matchedSource.driveFileId) {
          item.linkedSourceDriveFileId = matchedSource.driveFileId;
          item.linkedSourceFileName = matchedSource.fileName;
          item.linkedSourceSizeBytes = matchedSource.sizeBytes;
        }
        if (!item.sourceFps && matchedSource.fps) {
          item.sourceFps = matchedSource.fps;
        }
      }
      if (!item.multiplier && item.fps && item.sourceFps) {
        item.multiplier = inferMultiplierFromFps(item.fps, item.sourceFps);
      }
    }
  }

  // Compute interpolation counts per canonical stem & duplicate groups per (kind, canonicalStem)
  const interpolatedCountByStem = new Map<string, number>();
  const duplicateGroupCounts = new Map<string, number>();

  for (const item of allItems) {
    const canon = item.canonicalStemKey || item.stemKey || item.id;
    item.canonicalStemKey = canon;
    const groupKey = `${item.kind}:${canon}`;
    duplicateGroupCounts.set(groupKey, (duplicateGroupCounts.get(groupKey) ?? 0) + 1);
    if (item.kind === 'interpolated') {
      interpolatedCountByStem.set(canon, (interpolatedCountByStem.get(canon) ?? 0) + 1);
    }
  }

  for (const item of allItems) {
    const canon = item.canonicalStemKey || item.stemKey || item.id;
    const groupKey = `${item.kind}:${canon}`;
    const groupCount = duplicateGroupCounts.get(groupKey) ?? 1;
    item.duplicateGroupCount = groupCount;
    item.isDuplicate = groupCount > 1;
    item.interpolationCount = interpolatedCountByStem.get(canon) ?? (item.kind === 'interpolated' ? 1 : 0);
  }

  return allItems.sort((a, b) => {
    if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
    return a.title.localeCompare(b.title, 'pt-BR');
  });
}

export function filterAndSortLibraryItems(
  items: LibraryVideoItem[],
  opts: {
    filter: LibraryFilterMode;
    query: string;
    sort: LibrarySortMode;
    customOrderIds?: string[];
  }
): LibraryVideoItem[] {
  const q = opts.query.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (opts.filter === 'interpolated' && item.kind !== 'interpolated') return false;
    if (opts.filter === 'uploaded' && item.kind !== 'uploaded') return false;
    if (opts.filter === 'duplicates' && !item.isDuplicate) return false;
    if (!q) return true;
    return (
      item.title.toLowerCase().includes(q) ||
      item.fileName.toLowerCase().includes(q) ||
      item.codecLabel.toLowerCase().includes(q) ||
      (item.fps ? `${item.fps}fps`.includes(q) : false)
    );
  });

  const sorted = [...filtered];
  if (opts.sort === 'custom' && opts.customOrderIds && opts.customOrderIds.length > 0) {
    const orderRank = new Map<string, number>();
    opts.customOrderIds.forEach((id, idx) => {
      if (!orderRank.has(id)) orderRank.set(id, idx);
    });
    sorted.sort((a, b) => {
      const ra = orderRank.get(a.id);
      const rb = orderRank.get(b.id);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra === undefined && rb !== undefined) return -1;
      if (ra !== undefined && rb === undefined) return 1;
      if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
      return a.title.localeCompare(b.title, 'pt-BR');
    });
  } else if (opts.sort === 'fps_desc') {
    sorted.sort((a, b) => {
      const af = a.fps ?? -1;
      const bf = b.fps ?? -1;
      if (bf !== af) return bf - af;
      return b.timestampMs - a.timestampMs;
    });
  } else if (opts.sort === 'name_asc') {
    sorted.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR', { sensitivity: 'base' }));
  } else if (opts.filter === 'duplicates') {
    // Group duplicates sharing the same canonicalStemKey side-by-side (newest group first)
    const groupNewestTs = new Map<string, number>();
    for (const item of sorted) {
      const gKey = `${item.kind}:${item.canonicalStemKey || item.stemKey}`;
      const prev = groupNewestTs.get(gKey) ?? 0;
      if (item.timestampMs > prev) {
        groupNewestTs.set(gKey, item.timestampMs);
      }
    }
    sorted.sort((a, b) => {
      const ga = `${a.kind}:${a.canonicalStemKey || a.stemKey}`;
      const gb = `${b.kind}:${b.canonicalStemKey || b.stemKey}`;
      if (ga !== gb) {
        const ta = groupNewestTs.get(ga) ?? 0;
        const tb = groupNewestTs.get(gb) ?? 0;
        if (tb !== ta) return tb - ta;
        return ga.localeCompare(gb, 'pt-BR');
      }
      if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
      return a.fileName.localeCompare(b.fileName, 'pt-BR');
    });
  } else {
    sorted.sort((a, b) => {
      if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
      return a.title.localeCompare(b.title, 'pt-BR');
    });
  }
  return sorted;
}

export function computeLibrarySummary(items: LibraryVideoItem[]): LibrarySummary {
  let interpolatedCount = 0;
  let uploadedCount = 0;
  let duplicateCount = 0;
  let totalBytes = 0;
  for (const item of items) {
    if (item.kind === 'interpolated') {
      interpolatedCount += 1;
    } else {
      uploadedCount += 1;
    }
    if (item.isDuplicate) {
      duplicateCount += 1;
    }
    if (item.sizeBytes > 0) {
      totalBytes += item.sizeBytes;
    }
  }
  return {
    totalCount: items.length,
    interpolatedCount,
    uploadedCount,
    duplicateCount,
    totalBytes,
  };
}

export function findHistoryJobForLibraryItem(
  item: Pick<LibraryVideoItem, 'kind' | 'jobId' | 'driveFileId' | 'serverUrl'>,
  jobs: VideoJob[]
): VideoJob | undefined {
  const historyJobs = jobs.filter(isHistoryVisibleJob);
  if (item.jobId) {
    const exact = historyJobs.find((j) => j.id === item.jobId);
    if (exact) return exact;
  }
  if (item.kind === 'interpolated') {
    return historyJobs.find(
      (j) =>
        (Boolean(item.driveFileId) && j.resultDriveFileId === item.driveFileId) ||
        (Boolean(item.serverUrl) && j.resultUrl === item.serverUrl)
    );
  }
  return historyJobs.find(
    (j) =>
      (Boolean(item.driveFileId) && j.sourceDriveFileId === item.driveFileId) ||
      (Boolean(item.serverUrl) && j.sourceUrl === item.serverUrl)
  );
}

export function getLibraryItemsMissingFromHistory(
  items: LibraryVideoItem[],
  jobs: VideoJob[]
): LibraryVideoItem[] {
  const missing = items.filter((item) => !findHistoryJobForLibraryItem(item, jobs));
  return missing.sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'interpolated' ? -1 : 1;
    }
    return b.timestampMs - a.timestampMs;
  });
}

