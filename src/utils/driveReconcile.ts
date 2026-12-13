import type { VideoJob } from '../types/interpolation';

export const STALLED_RUNNING_RECONCILE_MS = 12_000;
export const AI_STUDIO_RUNNING_RECONCILE_MS = 15_000;

export function shouldAutoReconcileJobFromDrive(params: {
  job: VideoJob | null | undefined;
  nowMs?: number;
  workerConnected?: boolean;
  runningLocallyInSession?: boolean;
  isAiStudioHost?: boolean;
}): boolean {
  const {
    job,
    nowMs = Date.now(),
    workerConnected = false,
    runningLocallyInSession = false,
    isAiStudioHost = false,
  } = params;

  if (!job || job.isDemo) return false;
  if (job.hasUploadedResult || job.status === 'completed') return false;
  if (!job.fileName || !job.fileName.trim()) return false;

  if (job.status === 'waiting_colab') {
    if (job.queuedForWorker) {
      if (!runningLocallyInSession) {
        return true;
      }
      const updatedMs = Date.parse(job.updatedAt);
      const elapsedMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : 0;
      return elapsedMs >= AI_STUDIO_RUNNING_RECONCILE_MS;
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
    if (isAiStudioHost) {
      return elapsedMs >= AI_STUDIO_RUNNING_RECONCILE_MS;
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

  if (
    local.status === 'completed' &&
    local.hasUploadedResult &&
    !cloudJob.hasUploadedResult &&
    localTs >= cloudTs
  ) {
    return true;
  }

  if (
    localTs > cloudTs &&
    ((local.status === 'running' && cloudJob.status !== 'completed') ||
      (local.hasUploadedSource && !cloudJob.hasUploadedSource))
  ) {
    return true;
  }

  return false;
}

export function inferMultiplierForTargetFps(params: {
  parsedFps: number;
  sourceFps?: number;
  fallbackMultiplier?: 2 | 4 | 8;
}): 2 | 4 | 8 | undefined {
  const { parsedFps, sourceFps, fallbackMultiplier } = params;
  if (!Number.isFinite(parsedFps) || parsedFps <= 0) {
    return fallbackMultiplier;
  }

  const validMults: Array<2 | 4 | 8> = [2, 4, 8];
  if (typeof sourceFps === 'number' && Number.isFinite(sourceFps) && sourceFps > 0) {
    let bestMult: 2 | 4 | 8 | undefined;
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
  }

  return fallbackMultiplier;
}
