import type { VideoJob } from '../types/interpolation';
import { isJobEffectivelyCompleted } from './firestoreDocHelpers';
import {
  pickBestDriveDuplicateMatch,
  pickBestInterpolatedDriveMatch,
  type DriveExistingFileMatch,
  type DriveInterpolatedFileMatch,
  type DriveLibraryFileEntry,
  type DriveRawFileEntry,
} from './googleDrive';

export const STALLED_RUNNING_RECONCILE_MS = 12_000;
export const PREVIEW_RUNNING_RECONCILE_MS = 15_000;

export function shouldAutoReconcileJobFromDrive(params: {
  job: VideoJob | null | undefined;
  nowMs?: number;
  workerConnected?: boolean;
  runningLocallyInSession?: boolean;
  isPreviewHost?: boolean;
}): boolean {
  const {
    job,
    nowMs = Date.now(),
    workerConnected = false,
    runningLocallyInSession = false,
    isPreviewHost = false,
  } = params;

  if (!job || job.isDemo) return false;
  if (isJobEffectivelyCompleted(job)) return false;
  if (!job.fileName || !job.fileName.trim()) return false;

  if (job.status === 'waiting_colab') {
    if (job.queuedForWorker) {
      if (!runningLocallyInSession) {
        return true;
      }
      const updatedMs = Date.parse(job.updatedAt);
      const elapsedMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : 0;
      return elapsedMs >= PREVIEW_RUNNING_RECONCILE_MS;
    }
    return Boolean(job.hasUploadedSource);
  }

  if (job.status === 'error') {
    return Boolean(job.hasUploadedSource || job.sourceDriveFileId);
  }

  if (job.status === 'running') {
    // Jobs loaded as "running" (e.g. from Firestore at 2%) that were not started
    // in the current browser session should immediately check Drive for finished outputs.
    if (!runningLocallyInSession) {
      return true;
    }
    const updatedMs = Date.parse(job.updatedAt);
    const elapsedMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : 0;
    if (isPreviewHost) {
      return elapsedMs >= PREVIEW_RUNNING_RECONCILE_MS;
    }
    if (!workerConnected) {
      return elapsedMs >= STALLED_RUNNING_RECONCILE_MS;
    }
  }

  return false;
}

export function buildAutoDriveReconcileKey(job: VideoJob): string {
  return [
    job.id,
    job.status,
    job.hasUploadedSource ? 'src1' : 'src0',
    job.hasUploadedResult ? 'res1' : 'res0',
    job.fileName.trim(),
    String(job.targetFps),
    job.codec,
    String(job.multiplier),
    String(Boolean(job.seamlessLoop)),
    String(job.trimStartSec ?? ''),
    String(job.trimEndSec ?? ''),
  ].join('|');
}

export function shouldKeepLocalJobOverCloudSnapshot(
  local: VideoJob | undefined | null,
  cloudJob: VideoJob
): boolean {
  if (!local) return false;
  const localTs = Date.parse(local.updatedAt);
  const cloudTs = Date.parse(cloudJob.updatedAt);
  if (!Number.isFinite(localTs) || !Number.isFinite(cloudTs)) {
    return false;
  }

  const localDone = isJobEffectivelyCompleted(local);
  const cloudDone = isJobEffectivelyCompleted(cloudJob);

  if (localDone && !cloudDone && localTs >= cloudTs) {
    return true;
  }

  if (
    local.status === 'running' &&
    cloudJob.status === 'running' &&
    !cloudDone &&
    localTs >= cloudTs &&
    local.progressPercent > cloudJob.progressPercent
  ) {
    return true;
  }

  if (
    localTs > cloudTs &&
    ((local.status === 'running' && !cloudDone) ||
      ((local.status === 'error' || local.status === 'waiting_colab') && cloudJob.status === 'running') ||
      (local.hasUploadedSource && !cloudJob.hasUploadedSource))
  ) {
    return true;
  }

  return false;
}

export function inferMultiplierForTargetFps(params: {
  parsedFps: number;
  sourceFps?: number;
  fallbackMultiplier?: number;
}): number | undefined {
  const { parsedFps, sourceFps, fallbackMultiplier } = params;
  if (!Number.isFinite(parsedFps) || parsedFps <= 0) {
    return fallbackMultiplier;
  }

  const validMults = [2, 4, 8];
  if (typeof sourceFps === 'number' && Number.isFinite(sourceFps) && sourceFps > 0) {
    let bestMult: number | undefined;
    let bestErr = Infinity;
    for (const m of validMults) {
      const expected = sourceFps * m;
      const err = Math.abs(parsedFps - expected);
      if (err <= Math.max(1.5, expected * 0.15) && err < bestErr) {
        bestErr = err;
        bestMult = m;
      }
    }
    if (bestMult) return bestMult;
    const ratio = Math.round((parsedFps / sourceFps) * 100) / 100;
    if (ratio >= 0.25 && ratio <= 16) {
      return ratio;
    }
  }

  return fallbackMultiplier;
}

export function isTimestampCompatibleAlternateMatch(
  job: Pick<VideoJob, 'createdAt' | 'updatedAt' | 'status'>,
  match: Pick<DriveInterpolatedFileMatch, 'sizeBytes' | 'createdTime' | 'modifiedTime'>
): boolean {
  if (!match || match.sizeBytes <= 0) return false;
  const driveTs = Date.parse(match.createdTime || match.modifiedTime || '');
  if (!Number.isFinite(driveTs) || driveTs <= 0) return false;
  const createdTs = Date.parse(job.createdAt);
  const updatedTs = Date.parse(job.updatedAt);
  const runStartTs = Math.max(
    Number.isFinite(createdTs) ? createdTs : 0,
    Number.isFinite(updatedTs) ? updatedTs : 0
  );
  if (runStartTs <= 0) return false;
  return driveTs >= runStartTs - 5_000;
}

export function isDriveMatchFreshForActiveRun(params: {
  match: Pick<DriveInterpolatedFileMatch, 'id' | 'createdTime' | 'modifiedTime'>;
  runStartedAtMs?: number;
  excludedDriveIds?: ReadonlySet<string>;
}): boolean {
  const { match, runStartedAtMs, excludedDriveIds } = params;
  if (!match || !match.id) return false;
  if (excludedDriveIds && excludedDriveIds.has(match.id)) return false;
  if (typeof runStartedAtMs === 'number' && Number.isFinite(runStartedAtMs) && runStartedAtMs > 0) {
    const driveTs = Date.parse(match.createdTime || match.modifiedTime || '');
    if (Number.isFinite(driveTs) && driveTs > 0) {
      return driveTs >= runStartedAtMs - 5_000;
    }
  }
  return true;
}

export interface CachedDriveJobMatch {
  sourceMatch: DriveExistingFileMatch | null;
  interpolatedMatch: DriveInterpolatedFileMatch;
  inferredMultiplier: number;
  folderId?: string;
}

export function findInterpolatedMatchFromDriveCache(params: {
  job: VideoJob;
  driveFiles: DriveLibraryFileEntry[];
  allowTimestampFallback?: boolean;
  runStartedAtMs?: number;
  excludedDriveIds?: ReadonlySet<string>;
}): CachedDriveJobMatch | null {
  const {
    job,
    driveFiles,
    allowTimestampFallback = false,
    runStartedAtMs,
    excludedDriveIds,
  } = params;
  if (!job || job.isDemo || isJobEffectivelyCompleted(job) || !job.fileName.trim()) {
    return null;
  }
  if (!Array.isArray(driveFiles) || driveFiles.length === 0) {
    return null;
  }

  const rawEntries: DriveRawFileEntry[] = driveFiles
    .filter((f) => !excludedDriveIds?.has(f.id))
    .map((f) => ({
      id: f.id,
      name: f.name,
      size: f.sizeBytes,
      mimeType: f.mimeType,
      parents: f.folderId ? [f.folderId] : undefined,
      createdTime: f.createdTime,
      modifiedTime: f.modifiedTime,
    }));

  const sourceMatch = pickBestDriveDuplicateMatch(rawEntries, job.fileName);
  const interp = pickBestInterpolatedDriveMatch({
    files: rawEntries,
    sourceFileName: job.fileName,
    targetFps: job.targetFps,
    codec: job.codec,
    multiplier: job.multiplier,
    seamlessLoop: Boolean(job.seamlessLoop),
    durationSec: job.durationSec,
    trimStartSec: job.trimStartSec,
    trimEndSec: job.trimEndSec,
    sourceFps: job.sourceFps,
    sourceFpsKnown: true,
    allowInferBestMultiplier: false,
  });

  const requireNonEmpty = job.status === 'running';
  if (
    interp.bestMatch &&
    (!requireNonEmpty || interp.bestMatch.sizeBytes > 0) &&
    isDriveMatchFreshForActiveRun({
      match: interp.bestMatch,
      runStartedAtMs,
      excludedDriveIds,
    })
  ) {
    return {
      sourceMatch,
      interpolatedMatch: interp.bestMatch,
      inferredMultiplier: interp.inferredMultiplier ?? job.multiplier,
      folderId: interp.bestMatch.folderId ?? sourceMatch?.folderId ?? job.driveFolderId,
    };
  }

  if (allowTimestampFallback) {
    const alternateCandidates =
      interp.alternateMatches ?? (interp.alternateMatch ? [interp.alternateMatch] : []);
    const alt = alternateCandidates.find(
      (candidate) =>
        isTimestampCompatibleAlternateMatch(job, candidate) &&
        isDriveMatchFreshForActiveRun({
          match: candidate,
          runStartedAtMs,
          excludedDriveIds,
        })
    );
    if (alt) {
      return {
        sourceMatch,
        interpolatedMatch: alt,
        inferredMultiplier:
          inferMultiplierForTargetFps({
            parsedFps: alt.parsedFps,
            sourceFps: job.sourceFps,
            fallbackMultiplier: job.multiplier,
          }) ?? job.multiplier,
        folderId: alt.folderId ?? sourceMatch?.folderId ?? job.driveFolderId,
      };
    }
  }

  return null;
}

/**
 * Matches an existing original (non-interpolated) file in the cached Google Drive
 * FluxoFrame folder for jobs whose `sourceDriveFileId` or `hasUploadedSource` is missing.
 */
export function findMissingDriveSourceMatch(params: {
  job: Pick<
    VideoJob,
    'id' | 'isDemo' | 'fileName' | 'hasUploadedSource' | 'sourceDriveFileId' | 'sourceUrl' | 'resultDriveFileId'
  > | null | undefined;
  driveFiles: DriveLibraryFileEntry[];
}): DriveExistingFileMatch | null {
  const { job, driveFiles } = params;
  if (!job || job.isDemo) return null;
  if (!job.fileName || !job.fileName.trim()) return null;
  if (job.sourceUrl && job.sourceUrl.trim()) return null;
  if (job.hasUploadedSource && job.sourceDriveFileId && job.sourceDriveFileId.trim()) {
    return null;
  }
  if (!Array.isArray(driveFiles) || driveFiles.length === 0) return null;

  const rawEntries: DriveRawFileEntry[] = driveFiles
    .filter((f) => Boolean(f.id) && f.id !== job.resultDriveFileId)
    .map((f) => ({
      id: f.id,
      name: f.name,
      size: f.sizeBytes,
      mimeType: f.mimeType,
      parents: f.folderId ? [f.folderId] : undefined,
      createdTime: f.createdTime,
      modifiedTime: f.modifiedTime,
    }));

  return pickBestDriveDuplicateMatch(rawEntries, job.fileName);
}

