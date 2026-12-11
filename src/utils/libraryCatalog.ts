import type { OutputCodec, VideoJob } from '../types/interpolation';
import type { DriveLibraryFileEntry } from './googleDrive';
import { extractStemAndFpsFromFileName } from './googleDrive';
import {
  buildVideoTitleWithFps,
  cleanVideoTitleBase,
  getFileExtension,
  getOutputExtensionForCodec,
  inferVideoMimeType,
  isGenericOrAutoVideoTitle,
  isGifFileName,
} from './interpolation';

export type LibraryVideoKind = 'uploaded' | 'interpolated';
export type LibraryFilterMode = 'all' | 'interpolated' | 'uploaded';
export type LibrarySortMode = 'newest' | 'fps_desc' | 'name_asc';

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
  multiplier?: 2 | 4 | 8;
  width?: number;
  height?: number;
  durationSec?: number;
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
}

export interface LibrarySummary {
  totalCount: number;
  interpolatedCount: number;
  uploadedCount: number;
  totalBytes: number;
}

function parseIsoMs(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function normalizeLibraryStemKey(fileName: string): string {
  const parsed = extractStemAndFpsFromFileName(fileName || '');
  const base = parsed.stem || fileName.replace(/\.[^.]+$/, '');
  return base.trim().normalize('NFC').toLowerCase();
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
      });
    }

    const hasResult = Boolean(job.hasUploadedResult || job.resultDriveFileId || job.resultUrl);
    if (hasResult) {
      const driveId = job.resultDriveFileId?.trim();
      if (driveId) knownResultDriveIds.add(driveId);
      const df = driveId ? driveById.get(driveId) : undefined;
      const fallbackResultName =
        job.resultFileName ||
        `${cleanVideoTitleBase(job.fileName) || 'video'}_${job.targetFps}fps.${getOutputExtensionForCodec(job.codec)}`;
      const fileName = df?.name || fallbackResultName;
      const parsedOut = extractStemAndFpsFromFileName(fileName);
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
        durationSec: job.durationSec > 0 ? job.durationSec : undefined,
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

    const parsed = extractStemAndFpsFromFileName(df.name);
    const isExplicitSource = knownSourceDriveIds.has(driveId);
    const isExplicitResult = knownResultDriveIds.has(driveId);
    const isInterpolated = isExplicitResult || (!isExplicitSource && parsed.fps !== null && parsed.fps > 0);
    const kind: LibraryVideoKind = isInterpolated ? 'interpolated' : 'uploaded';
    const ts = parseIsoMs(df.modifiedTime || df.createdTime);
    const stemKey = normalizeLibraryStemKey(df.name);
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
      createdAt: df.createdTime || df.modifiedTime || new Date(ts || Date.now()).toISOString(),
      updatedAt: df.modifiedTime || df.createdTime || new Date(ts || Date.now()).toISOString(),
      timestampMs: ts,
      driveFileId: driveId,
      driveFolderId: df.folderId,
      thumbnailLink: df.thumbnailLink ?? null,
      stemKey,
    });
  }

  const allItems = Array.from(byKey.values());
  // Link Drive-only interpolated items to matching uploaded source in the catalog by stemKey
  const uploadedByStem = new Map<string, LibraryVideoItem>();
  for (const item of allItems) {
    if (item.kind === 'uploaded' && item.stemKey) {
      const prev = uploadedByStem.get(item.stemKey);
      if (!prev || (!prev.driveFileId && item.driveFileId)) {
        uploadedByStem.set(item.stemKey, item);
      }
    }
  }

  for (const item of allItems) {
    if (item.kind === 'interpolated' && !item.linkedSourceDriveFileId && item.stemKey) {
      const matchedSource = uploadedByStem.get(item.stemKey);
      if (matchedSource?.driveFileId) {
        item.linkedSourceDriveFileId = matchedSource.driveFileId;
        item.linkedSourceFileName = matchedSource.fileName;
        item.linkedSourceSizeBytes = matchedSource.sizeBytes;
        if (!item.sourceFps && matchedSource.fps) {
          item.sourceFps = matchedSource.fps;
        }
      }
    }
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
  }
): LibraryVideoItem[] {
  const q = opts.query.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (opts.filter === 'interpolated' && item.kind !== 'interpolated') return false;
    if (opts.filter === 'uploaded' && item.kind !== 'uploaded') return false;
    if (!q) return true;
    return (
      item.title.toLowerCase().includes(q) ||
      item.fileName.toLowerCase().includes(q) ||
      item.codecLabel.toLowerCase().includes(q) ||
      (item.fps ? `${item.fps}fps`.includes(q) : false)
    );
  });

  const sorted = [...filtered];
  if (opts.sort === 'fps_desc') {
    sorted.sort((a, b) => {
      const af = a.fps ?? -1;
      const bf = b.fps ?? -1;
      if (bf !== af) return bf - af;
      return b.timestampMs - a.timestampMs;
    });
  } else if (opts.sort === 'name_asc') {
    sorted.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR', { sensitivity: 'base' }));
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
  let totalBytes = 0;
  for (const item of items) {
    if (item.kind === 'interpolated') {
      interpolatedCount += 1;
    } else {
      uploadedCount += 1;
    }
    if (item.sizeBytes > 0) {
      totalBytes += item.sizeBytes;
    }
  }
  return {
    totalCount: items.length,
    interpolatedCount,
    uploadedCount,
    totalBytes,
  };
}
