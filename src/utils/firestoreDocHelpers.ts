import type { LogEntry, VideoJob } from '../types/interpolation';
import { normalizeInterpolationMultiplier } from './interpolation';

const VALID_ENGINES = new Set(['rife-v4.25', 'rife-v4.6', 'film-net']);
const VALID_CODECS = new Set(['h264', 'hevc', 'mov', 'prores', 'gif']);
const VALID_STATUSES = new Set(['waiting_colab', 'running', 'completed', 'error']);
const VALID_STAGES = new Set([
  'idle',
  'connecting_gpu',
  'downloading_source',
  'installing_rife',
  'extracting_frames',
  'interpolating',
  'encoding_video',
  'uploading_result',
  'completed',
  'error',
]);
const VALID_LOG_LEVELS = new Set(['info', 'warn', 'error', 'success']);

const OPTIONAL_JOB_KEYS = [
  'storageMode',
  'driveFolderId',
  'sourceDriveFileId',
  'resultDriveFileId',
  'resultFileName',
  'resultSizeBytes',
  'sourceUrl',
  'resultUrl',
  'chunkDurationSec',
  'trimStartSec',
  'trimEndSec',
  'targetMode',
  'importedToHistory',
  'queuedForWorker',
  'currentPart',
  'totalParts',
  'etaSeconds',
  'gpuName',
  'vramUsedMb',
  'vramTotalMb',
  'errorMessage',
  'completedAt',
] as const;

function clampStr(val: unknown, fallback: string, maxLen: number): string {
  const s = typeof val === 'string' ? val.trim() : '';
  const nonEmpty = s || fallback;
  return nonEmpty.length > maxLen ? nonEmpty.slice(0, maxLen) : nonEmpty;
}

function clampOptionalStr(val: unknown, maxLen: number): string | undefined {
  if (typeof val !== 'string') return undefined;
  const s = val.trim();
  if (!s) return undefined;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function sanitizeLogsForFirestore(logs: LogEntry[] | undefined): LogEntry[] {
  if (!Array.isArray(logs)) return [];
  const tail = logs.slice(-60);
  const out: LogEntry[] = [];
  for (let i = 0; i < tail.length; i++) {
    const entry = tail[i];
    if (!entry || typeof entry !== 'object') continue;
    const rawId = typeof entry.id === 'string' ? entry.id.replace(/[^a-zA-Z0-9_-]/g, '') : '';
    const safeId = (rawId.length >= 3 ? rawId : `log_${i + 1}`).slice(0, 64);
    const level = VALID_LOG_LEVELS.has(entry.level) ? entry.level : 'info';
    const timestamp = clampStr(entry.timestamp, new Date().toISOString(), 64);
    const message = clampStr(entry.message, '-', 600);
    out.push({ id: safeId, timestamp, level, message });
  }
  return out;
}

export function isValidFirestoreJobId(id: string | null | undefined): id is string {
  return (
    typeof id === 'string' &&
    id.length >= 5 &&
    id.length <= 64 &&
    /^job_[a-zA-Z0-9_-]+$/.test(id)
  );
}

export function shouldSkipCompletedDowngrade(
  existingCloud: Record<string, unknown> | null | undefined,
  incomingPatch: Record<string, unknown>
): boolean {
  if (!existingCloud) return false;
  return (
    existingCloud.status === 'completed' &&
    existingCloud.hasUploadedResult === true &&
    incomingPatch.status === 'completed' &&
    incomingPatch.hasUploadedResult === false
  );
}

export function isFirestoreQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /quota exceeded|resource-exhausted|resource_exhausted|free daily/i.test(msg);
}

export function isFirestoreOfflineError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /client is offline|unavailable|network-request-failed/i.test(msg);
}

function valuesEqualForFirestore(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqualForFirestore(a[i], b[i])) return false;
    }
    return true;
  }
  // Treat Firestore Timestamps / FieldValues conservatively as changed
  if (
    Object.getPrototypeOf(a) !== Object.prototype ||
    Object.getPrototypeOf(b) !== Object.prototype
  ) {
    return false;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!valuesEqualForFirestore(objA[key], objB[key])) return false;
  }
  return true;
}

export function hasMeaningfulFirestorePatchChange(
  existingCloud: Record<string, unknown> | null | undefined,
  patch: Record<string, unknown>,
  isDeleteSentinel: (value: unknown) => boolean
): boolean {
  if (!existingCloud) return true;
  for (const key of Object.keys(patch)) {
    if (key === 'updatedAt') continue;
    const nextVal = patch[key];
    if (isDeleteSentinel(nextVal)) {
      if (key in existingCloud && existingCloud[key] !== undefined) {
        return true;
      }
      continue;
    }
    if (!valuesEqualForFirestore(existingCloud[key], nextVal)) {
      return true;
    }
  }
  return false;
}

export function isJobEffectivelyCompleted(
  job:
    | Pick<VideoJob, 'status' | 'stage' | 'hasUploadedResult' | 'resultDriveFileId' | 'resultUrl'>
    | null
    | undefined
): boolean {
  if (!job) return false;
  return (
    job.status === 'completed' ||
    job.stage === 'completed' ||
    Boolean(job.hasUploadedResult) ||
    Boolean(typeof job.resultDriveFileId === 'string' && job.resultDriveFileId.trim()) ||
    Boolean(typeof job.resultUrl === 'string' && job.resultUrl.trim())
  );
}

export function normalizeJobCompletionState(job: VideoJob): VideoJob {
  const hasSourceAsset =
    Boolean(job.hasUploadedSource) ||
    Boolean(typeof job.sourceDriveFileId === 'string' && job.sourceDriveFileId.trim()) ||
    Boolean(typeof job.sourceUrl === 'string' && job.sourceUrl.trim());
  const needsSourceFlag = hasSourceAsset && !job.hasUploadedSource;

  if (!isJobEffectivelyCompleted(job)) {
    return needsSourceFlag ? { ...job, hasUploadedSource: true } : job;
  }
  const totalFrames = Math.max(1, job.totalTargetFrames || 1);
  const needsUpdate =
    needsSourceFlag ||
    job.status !== 'completed' ||
    job.stage !== 'completed' ||
    !job.hasUploadedResult ||
    job.progressPercent < 100 ||
    Boolean(job.queuedForWorker) ||
    job.etaSeconds !== 0 ||
    job.currentFrame < totalFrames;
  if (!needsUpdate) {
    return job;
  }
  return {
    ...job,
    hasUploadedSource: hasSourceAsset,
    hasUploadedResult: true,
    status: 'completed',
    stage: 'completed',
    queuedForWorker: false,
    progressPercent: 100,
    etaSeconds: 0,
    currentFrame: Math.max(job.currentFrame || 0, totalFrames),
    errorMessage: undefined,
    completedAt: job.completedAt || job.updatedAt || new Date().toISOString(),
  };
}

export function sanitizeJobForFirestore(
  uid: string,
  job: VideoJob,
  timestamps: { createdAt: unknown; updatedAt: unknown }
): Record<string, unknown> {
  const mult = normalizeInterpolationMultiplier(job.multiplier, 2);
  const engine = VALID_ENGINES.has(job.engine) ? job.engine : 'rife-v4.25';
  const codec = VALID_CODECS.has(job.codec) ? job.codec : 'h264';
  const rawStatus = VALID_STATUSES.has(job.status) ? job.status : 'waiting_colab';
  const rawStage = VALID_STAGES.has(job.stage) ? job.stage : 'idle';
  const audioMode = job.audioMode === 'mute' ? 'mute' : 'copy';

  const sourceDriveFileId = clampOptionalStr(job.sourceDriveFileId, 200);
  const sourceUrl = clampOptionalStr(job.sourceUrl, 500);
  const resultDriveFileId = clampOptionalStr(job.resultDriveFileId, 200);
  const resultUrl = clampOptionalStr(job.resultUrl, 500);
  const effectiveCompleted =
    rawStatus === 'completed' ||
    rawStage === 'completed' ||
    Boolean(job.hasUploadedResult) ||
    Boolean(resultDriveFileId) ||
    Boolean(resultUrl);

  const status = effectiveCompleted ? 'completed' : rawStatus;
  const stage = effectiveCompleted ? 'completed' : rawStage;
  const hasUploadedSource =
    Boolean(job.hasUploadedSource) || Boolean(sourceDriveFileId) || Boolean(sourceUrl);
  const hasUploadedResult =
    Boolean(job.hasUploadedResult) || Boolean(resultDriveFileId) || Boolean(resultUrl);
  const totalTargetFrames =
    typeof job.totalTargetFrames === 'number' && Number.isFinite(job.totalTargetFrames)
      ? Math.max(1, Math.round(job.totalTargetFrames))
      : 1;
  const currentFrame = effectiveCompleted
    ? totalTargetFrames
    : typeof job.currentFrame === 'number' && Number.isFinite(job.currentFrame)
      ? Math.max(0, Math.round(job.currentFrame))
      : 0;
  const progressPercent = effectiveCompleted
    ? 100
    : typeof job.progressPercent === 'number' && Number.isFinite(job.progressPercent)
      ? Math.max(0, Math.min(100, Number(job.progressPercent.toFixed(1))))
      : 0;

  const docData: Record<string, unknown> = {
    id: clampStr(job.id, 'job_unknown', 64),
    ownerUid: clampStr(uid, '', 128),
    token: clampStr(job.token, 'tok_restored', 128),
    title: clampStr(job.title, 'Sem título', 200),
    fileName: clampStr(job.fileName, 'video.mp4', 300),
    fileSizeBytes:
      typeof job.fileSizeBytes === 'number' && Number.isFinite(job.fileSizeBytes)
        ? Math.max(0, Math.min(1099511627776, Math.round(job.fileSizeBytes)))
        : 0,
    hasUploadedSource,
    hasUploadedResult,
    width:
      typeof job.width === 'number' && Number.isFinite(job.width)
        ? Math.max(1, Math.min(16384, Math.round(job.width)))
        : 1920,
    height:
      typeof job.height === 'number' && Number.isFinite(job.height)
        ? Math.max(1, Math.min(16384, Math.round(job.height)))
        : 1080,
    durationSec:
      typeof job.durationSec === 'number' && Number.isFinite(job.durationSec)
        ? Math.max(0, Math.min(86400, job.durationSec))
        : 10,
    sourceFps:
      typeof job.sourceFps === 'number' && Number.isFinite(job.sourceFps)
        ? Math.max(1, Math.min(480, job.sourceFps))
        : 30,
    multiplier: mult,
    targetFps:
      typeof job.targetFps === 'number' && Number.isFinite(job.targetFps)
        ? Math.max(1, Math.min(3840, job.targetFps))
        : 60,
    engine,
    uhdMode: Boolean(job.uhdMode),
    sceneDetection: job.sceneDetection !== false,
    sceneThreshold:
      typeof job.sceneThreshold === 'number' && Number.isFinite(job.sceneThreshold)
        ? Math.max(0, Math.min(1, job.sceneThreshold))
        : 0.3,
    codec,
    crf:
      typeof job.crf === 'number' && Number.isFinite(job.crf)
        ? Math.max(0, Math.min(51, Math.round(job.crf)))
        : 16,
    audioMode,
    chunkDurationSec:
      typeof job.chunkDurationSec === 'number' && Number.isFinite(job.chunkDurationSec)
        ? Math.max(0, Math.min(3600, job.chunkDurationSec))
        : 0,
    seamlessLoop: Boolean(job.seamlessLoop),
    status,
    stage,
    progressPercent,
    currentFrame,
    totalTargetFrames,
    processingFps:
      effectiveCompleted
        ? 0
        : typeof job.processingFps === 'number' && Number.isFinite(job.processingFps)
          ? Math.max(0, Number(job.processingFps.toFixed(1)))
          : 0,
    logs: sanitizeLogsForFirestore(job.logs),
    createdAt: timestamps.createdAt,
    updatedAt: timestamps.updatedAt,
  };

  if (job.storageMode === 'server' || job.storageMode === 'google_drive') {
    docData.storageMode = job.storageMode;
  }
  const driveFolderId = clampOptionalStr(job.driveFolderId, 200);
  if (driveFolderId) docData.driveFolderId = driveFolderId;
  if (sourceDriveFileId) docData.sourceDriveFileId = sourceDriveFileId;
  if (resultDriveFileId) docData.resultDriveFileId = resultDriveFileId;
  const resultFileName = clampOptionalStr(job.resultFileName, 300);
  if (resultFileName) docData.resultFileName = resultFileName;
  if (typeof job.resultSizeBytes === 'number' && Number.isFinite(job.resultSizeBytes)) {
    docData.resultSizeBytes = Math.max(0, Math.min(1099511627776, Math.round(job.resultSizeBytes)));
  }
  if (sourceUrl) docData.sourceUrl = sourceUrl;
  if (resultUrl) docData.resultUrl = resultUrl;
  if (job.targetMode === 'fps' || job.targetMode === 'multiplier') {
    docData.targetMode = job.targetMode;
  }
  if (job.importedToHistory === true) {
    docData.importedToHistory = true;
  }
  if (typeof job.queuedForWorker === 'boolean' && !effectiveCompleted) {
    docData.queuedForWorker = job.queuedForWorker;
  }
  const rawTrimStart =
    typeof job.trimStartSec === 'number' && Number.isFinite(job.trimStartSec)
      ? Math.max(0, Math.min(86400, Number(job.trimStartSec.toFixed(2))))
      : undefined;
  const rawTrimEnd =
    typeof job.trimEndSec === 'number' && Number.isFinite(job.trimEndSec)
      ? Math.max(0, Math.min(86400, Number(job.trimEndSec.toFixed(2))))
      : undefined;
  if (rawTrimStart !== undefined && rawTrimEnd !== undefined) {
    if (rawTrimEnd > rawTrimStart + 0.05) {
      docData.trimStartSec = rawTrimStart;
      docData.trimEndSec = rawTrimEnd;
    }
  } else {
    if (rawTrimStart !== undefined && rawTrimStart > 0) {
      docData.trimStartSec = rawTrimStart;
    }
    if (rawTrimEnd !== undefined && rawTrimEnd > 0.05) {
      docData.trimEndSec = rawTrimEnd;
    }
  }
  if (typeof job.currentPart === 'number' && Number.isFinite(job.currentPart)) {
    docData.currentPart = Math.max(1, Math.round(job.currentPart));
  }
  if (typeof job.totalParts === 'number' && Number.isFinite(job.totalParts)) {
    docData.totalParts = Math.max(1, Math.round(job.totalParts));
  }
  if (effectiveCompleted) {
    docData.etaSeconds = 0;
  } else if (job.etaSeconds === null) {
    docData.etaSeconds = null;
  } else if (typeof job.etaSeconds === 'number' && Number.isFinite(job.etaSeconds)) {
    docData.etaSeconds = Math.max(0, Math.round(job.etaSeconds));
  }
  if (job.gpuName === null) {
    docData.gpuName = null;
  } else {
    const gpu = clampOptionalStr(job.gpuName, 160);
    if (gpu) docData.gpuName = gpu;
  }
  if (job.vramUsedMb === null) {
    docData.vramUsedMb = null;
  } else if (typeof job.vramUsedMb === 'number' && Number.isFinite(job.vramUsedMb)) {
    docData.vramUsedMb = Math.max(0, job.vramUsedMb);
  }
  if (job.vramTotalMb === null) {
    docData.vramTotalMb = null;
  } else if (typeof job.vramTotalMb === 'number' && Number.isFinite(job.vramTotalMb)) {
    docData.vramTotalMb = Math.max(0, job.vramTotalMb);
  }
  const errorMessage = effectiveCompleted ? undefined : clampOptionalStr(job.errorMessage, 1000);
  if (errorMessage) docData.errorMessage = errorMessage;
  const completedAt = clampOptionalStr(job.completedAt, 64);
  if (completedAt) docData.completedAt = completedAt;

  return docData;
}

export function buildFirestoreUpdatePatch(
  uid: string,
  job: VideoJob,
  updatedAtToken: unknown,
  deleteFieldSentinel: unknown
): Record<string, unknown> {
  const full = sanitizeJobForFirestore(uid, job, {
    createdAt: null,
    updatedAt: updatedAtToken,
  });
  delete full.id;
  delete full.ownerUid;
  delete full.token;
  delete full.createdAt;

  for (const key of OPTIONAL_JOB_KEYS) {
    if (!(key in full)) {
      full[key] = deleteFieldSentinel;
    }
  }
  return full;
}

function toIsoString(raw: unknown): string {
  if (typeof raw === 'string' && raw) return raw;
  if (
    raw &&
    typeof raw === 'object' &&
    'toDate' in raw &&
    typeof (raw as { toDate?: () => Date }).toDate === 'function'
  ) {
    return (raw as { toDate: () => Date }).toDate().toISOString();
  }
  return new Date().toISOString();
}

export function fromFirestoreJobDoc(raw: Record<string, unknown>, docId: string): VideoJob {
  const mult = normalizeInterpolationMultiplier(raw.multiplier, 2);
  const engine =
    typeof raw.engine === 'string' && VALID_ENGINES.has(raw.engine)
      ? (raw.engine as VideoJob['engine'])
      : 'rife-v4.25';
  const codec =
    typeof raw.codec === 'string' && VALID_CODECS.has(raw.codec)
      ? (raw.codec as VideoJob['codec'])
      : 'h264';
  const status =
    typeof raw.status === 'string' && VALID_STATUSES.has(raw.status)
      ? (raw.status as VideoJob['status'])
      : 'waiting_colab';
  const stage =
    typeof raw.stage === 'string' && VALID_STAGES.has(raw.stage)
      ? (raw.stage as VideoJob['stage'])
      : 'idle';

  const sourceDriveFileId =
    typeof raw.sourceDriveFileId === 'string' && raw.sourceDriveFileId.trim()
      ? raw.sourceDriveFileId.trim()
      : undefined;
  const sourceUrl =
    typeof raw.sourceUrl === 'string' && raw.sourceUrl.trim() ? raw.sourceUrl.trim() : undefined;
  const resultDriveFileId =
    typeof raw.resultDriveFileId === 'string' && raw.resultDriveFileId.trim()
      ? raw.resultDriveFileId.trim()
      : undefined;
  const resultUrl =
    typeof raw.resultUrl === 'string' && raw.resultUrl.trim() ? raw.resultUrl.trim() : undefined;

  const job: VideoJob = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : docId,
    token: typeof raw.token === 'string' ? raw.token : '',
    ownerId: typeof raw.ownerUid === 'string' ? raw.ownerUid : undefined,
    title: typeof raw.title === 'string' ? raw.title : 'Sem título',
    fileName: typeof raw.fileName === 'string' ? raw.fileName : 'video.mp4',
    fileSizeBytes: typeof raw.fileSizeBytes === 'number' ? raw.fileSizeBytes : 0,
    hasUploadedSource: Boolean(raw.hasUploadedSource) || Boolean(sourceDriveFileId) || Boolean(sourceUrl),
    hasUploadedResult: Boolean(raw.hasUploadedResult) || Boolean(resultDriveFileId) || Boolean(resultUrl),
    storageMode:
      raw.storageMode === 'google_drive' || raw.storageMode === 'server'
        ? raw.storageMode
        : undefined,
    driveFolderId: typeof raw.driveFolderId === 'string' ? raw.driveFolderId : undefined,
    sourceDriveFileId,
    resultDriveFileId,
    resultFileName: typeof raw.resultFileName === 'string' ? raw.resultFileName : undefined,
    resultSizeBytes: typeof raw.resultSizeBytes === 'number' ? raw.resultSizeBytes : undefined,
    sourceUrl,
    resultUrl,
    isDemo: false,
    width: typeof raw.width === 'number' ? raw.width : 1920,
    height: typeof raw.height === 'number' ? raw.height : 1080,
    durationSec: typeof raw.durationSec === 'number' ? raw.durationSec : 10,
    sourceFps: typeof raw.sourceFps === 'number' ? raw.sourceFps : 30,
    multiplier: mult,
    targetFps: typeof raw.targetFps === 'number' ? raw.targetFps : 60,
    targetMode:
      raw.targetMode === 'fps' || raw.targetMode === 'multiplier' ? raw.targetMode : undefined,
    engine,
    uhdMode: Boolean(raw.uhdMode),
    sceneDetection: raw.sceneDetection !== false,
    sceneThreshold: typeof raw.sceneThreshold === 'number' ? raw.sceneThreshold : 0.3,
    codec,
    crf: typeof raw.crf === 'number' ? raw.crf : 16,
    audioMode: raw.audioMode === 'mute' ? 'mute' : 'copy',
    chunkDurationSec: typeof raw.chunkDurationSec === 'number' ? raw.chunkDurationSec : 0,
    trimStartSec: typeof raw.trimStartSec === 'number' ? raw.trimStartSec : undefined,
    trimEndSec: typeof raw.trimEndSec === 'number' ? raw.trimEndSec : undefined,
    seamlessLoop: Boolean(raw.seamlessLoop),
    importedToHistory: typeof raw.importedToHistory === 'boolean' ? raw.importedToHistory : undefined,
    queuedForWorker: typeof raw.queuedForWorker === 'boolean' ? raw.queuedForWorker : undefined,
    status,
    stage,
    progressPercent: typeof raw.progressPercent === 'number' ? raw.progressPercent : 0,
    currentFrame: typeof raw.currentFrame === 'number' ? raw.currentFrame : 0,
    totalTargetFrames: typeof raw.totalTargetFrames === 'number' ? raw.totalTargetFrames : 1,
    currentPart: typeof raw.currentPart === 'number' ? raw.currentPart : undefined,
    totalParts: typeof raw.totalParts === 'number' ? raw.totalParts : undefined,
    processingFps: typeof raw.processingFps === 'number' ? raw.processingFps : 0,
    etaSeconds: typeof raw.etaSeconds === 'number' ? raw.etaSeconds : null,
    gpuName: typeof raw.gpuName === 'string' ? raw.gpuName : null,
    vramUsedMb: typeof raw.vramUsedMb === 'number' ? raw.vramUsedMb : null,
    vramTotalMb: typeof raw.vramTotalMb === 'number' ? raw.vramTotalMb : null,
    logs: Array.isArray(raw.logs) ? (raw.logs as LogEntry[]) : [],
    errorMessage: typeof raw.errorMessage === 'string' ? raw.errorMessage : undefined,
    createdAt: toIsoString(raw.createdAt),
    updatedAt: toIsoString(raw.updatedAt),
    completedAt: typeof raw.completedAt === 'string' ? raw.completedAt : undefined,
  };

  return normalizeJobCompletionState(job);
}

export function sortJobsNewestFirst(list: VideoJob[]): VideoJob[] {
  return [...list].sort((a, b) => {
    const ta = Date.parse(a.createdAt) || 0;
    const tb = Date.parse(b.createdAt) || 0;
    return tb - ta;
  });
}

export function isHistoryVisibleJob(
  job: Pick<
    VideoJob,
    'isDemo' | 'status' | 'queuedForWorker' | 'hasUploadedResult' | 'importedToHistory'
  >
): boolean {
  if (job.isDemo) return false;
  return (
    job.status === 'running' ||
    job.status === 'completed' ||
    job.status === 'error' ||
    Boolean(job.queuedForWorker) ||
    Boolean(job.hasUploadedResult) ||
    Boolean(job.importedToHistory)
  );
}

export function formatErrorForColabLog(err: unknown, context?: string): string {
  let raw =
    err instanceof Error
      ? err.message
      : typeof err === 'string'
        ? err
        : 'Erro inesperado durante a operação.';
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: string;
        operationType?: string;
        path?: string | null;
      };
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        const op = parsed.operationType ? ` (${parsed.operationType})` : '';
        raw = `${parsed.error.trim()}${op}`;
      }
    } catch {
      // Keep original string if not valid JSON
    }
  }
  const clean = raw.replace(/\s+/g, ' ').trim() || 'Erro inesperado durante a operação.';
  const combined = context ? `${context}: ${clean}` : clean;
  return combined.length > 580 ? `${combined.slice(0, 577)}...` : combined;
}

