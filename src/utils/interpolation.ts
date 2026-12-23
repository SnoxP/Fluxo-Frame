import type {
  InterpolationEngine,
  InterpolationStepProgress,
  InterpolationTargetMode,
  JobStatus,
  OutputCodec,
  PipelineStage,
  VideoJob,
} from '../types/interpolation';

export const MIN_INTERPOLATION_MULTIPLIER = 0.25;
export const MAX_INTERPOLATION_MULTIPLIER = 16;
export const MIN_EXACT_TARGET_FPS = 1;
export const MAX_EXACT_TARGET_FPS = 3840;

export interface TargetSpecs {
  targetFps: number;
  resolvedMultiplier: number;
  resolvedMode: InterpolationTargetMode;
  inputFrames: number;
  outputFrames: number;
  estimatedT4Seconds: number;
  estimatedOutputBytes: number;
}

export function roundRateValue(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 100) / 100;
}

export function formatMultiplierLabel(multiplier: number): string {
  const safe = roundRateValue(Math.max(0.01, Number.isFinite(multiplier) ? multiplier : 2));
  const txt = Number.isInteger(safe) ? String(safe) : String(Number(safe.toFixed(2)));
  return `${txt}x`;
}

export function formatFpsLabel(fps: number): string {
  const safe = roundRateValue(Math.max(0.01, Number.isFinite(fps) ? fps : 30));
  return Number.isInteger(safe) ? String(safe) : String(Number(safe.toFixed(2)));
}

export function normalizeInterpolationMultiplier(raw: unknown, fallback = 2): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return fallback;
  }
  const clamped = Math.max(MIN_INTERPOLATION_MULTIPLIER, Math.min(MAX_INTERPOLATION_MULTIPLIER, raw));
  return roundRateValue(clamped);
}

export function computeRifeExpForMultiplier(multiplier: number): number {
  if (!Number.isFinite(multiplier) || multiplier <= 1.001) {
    return 0;
  }
  return Math.max(1, Math.min(4, Math.ceil(Math.log2(multiplier))));
}

export type ParsedInterpolationTarget =
  | {
      valid: true;
      mode: InterpolationTargetMode;
      multiplier: number;
      targetFps: number;
    }
  | {
      valid: false;
      error: string;
    };

export function parseInterpolationTargetInput(
  raw: string,
  sourceFps: number
): ParsedInterpolationTarget {
  const safeSourceFps = Math.max(1, Math.min(480, Number.isFinite(sourceFps) ? sourceFps : 30));
  const cleaned = raw.trim().replace(',', '.');
  if (!cleaned) {
    return {
      valid: false,
      error: 'Digite um valor, ex.: x3 (multiplicador) ou 60 (FPS exato).',
    };
  }

  const prefixMultMatch = cleaned.match(/^[x×]\s*([0-9]+(?:\.[0-9]+)?)$/i);
  const suffixMultMatch = cleaned.match(/^([0-9]+(?:\.[0-9]+)?)\s*[x×]$/i);
  const multStr = prefixMultMatch?.[1] ?? suffixMultMatch?.[1];
  if (multStr !== undefined) {
    const multVal = Number(multStr);
    if (!Number.isFinite(multVal) || multVal < MIN_INTERPOLATION_MULTIPLIER || multVal > MAX_INTERPOLATION_MULTIPLIER) {
      return {
        valid: false,
        error: `Use um multiplicador entre x${MIN_INTERPOLATION_MULTIPLIER} e x${MAX_INTERPOLATION_MULTIPLIER} (ex.: x2,5 ou x4).`,
      };
    }
    const multiplier = roundRateValue(multVal);
    const targetFps = roundRateValue(
      Math.max(MIN_EXACT_TARGET_FPS, Math.min(MAX_EXACT_TARGET_FPS, safeSourceFps * multiplier))
    );
    return {
      valid: true,
      mode: 'multiplier',
      multiplier,
      targetFps,
    };
  }

  if (/[x×]/i.test(cleaned)) {
    return {
      valid: false,
      error: 'Formato inválido. Para multiplicador use "x" e um número (ex.: x3 ou x2.5).',
    };
  }

  const fpsMatch = cleaned.match(/^([0-9]+(?:\.[0-9]+)?)\s*(?:fps)?$/i);
  if (!fpsMatch) {
    return {
      valid: false,
      error: 'Use número puro para FPS exato (ex.: 60) ou com "x" na frente para multiplicar (ex.: x3).',
    };
  }

  const fpsVal = Number(fpsMatch[1]);
  if (!Number.isFinite(fpsVal) || fpsVal < MIN_EXACT_TARGET_FPS || fpsVal > MAX_EXACT_TARGET_FPS) {
    return {
      valid: false,
      error: `Informe um FPS exato entre ${MIN_EXACT_TARGET_FPS} e ${MAX_EXACT_TARGET_FPS}.`,
    };
  }

  const maxAllowedFps = roundRateValue(
    Math.min(MAX_EXACT_TARGET_FPS, safeSourceFps * MAX_INTERPOLATION_MULTIPLIER)
  );
  if (fpsVal > maxAllowedFps + 0.01) {
    return {
      valid: false,
      error: `Para este vídeo (${formatFpsLabel(safeSourceFps)} fps), o máximo suportado é ${formatFpsLabel(maxAllowedFps)} fps (${MAX_INTERPOLATION_MULTIPLIER}x).`,
    };
  }

  const minAllowedFps = roundRateValue(
    Math.max(MIN_EXACT_TARGET_FPS, safeSourceFps * MIN_INTERPOLATION_MULTIPLIER)
  );
  if (fpsVal < minAllowedFps - 0.01) {
    return {
      valid: false,
      error: `Para este vídeo (${formatFpsLabel(safeSourceFps)} fps), o mínimo suportado é ${formatFpsLabel(minAllowedFps)} fps (${MIN_INTERPOLATION_MULTIPLIER}x).`,
    };
  }

  const targetFps = roundRateValue(fpsVal);
  const multiplier = normalizeInterpolationMultiplier(targetFps / safeSourceFps, 2);
  return {
    valid: true,
    mode: 'fps',
    multiplier,
    targetFps,
  };
}

export interface TrimRangeInfo {
  enabled: boolean;
  startSec: number;
  endSec: number;
  effectiveDurationSec: number;
  totalDurationSec: number;
}

export function normalizeTrimRange(
  durationSec: number,
  trimStartSec?: number | null,
  trimEndSec?: number | null
): TrimRangeInfo {
  const total =
    typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
      ? Math.round(durationSec * 100) / 100
      : 0;

  if (total <= 0.15) {
    return {
      enabled: false,
      startSec: 0,
      endSec: total,
      effectiveDurationSec: Math.max(0.5, total),
      totalDurationSec: total,
    };
  }

  const rawStart =
    typeof trimStartSec === 'number' && Number.isFinite(trimStartSec)
      ? Math.round(trimStartSec * 100) / 100
      : 0;
  const rawEnd =
    typeof trimEndSec === 'number' && Number.isFinite(trimEndSec)
      ? Math.round(trimEndSec * 100) / 100
      : total;

  const startSec = Math.max(0, Math.min(Math.round((total - 0.1) * 100) / 100, rawStart));
  const endSec = Math.max(
    Math.round((startSec + 0.1) * 100) / 100,
    Math.min(total, rawEnd)
  );
  const enabled = startSec > 0.02 || endSec < total - 0.05;

  if (!enabled) {
    return {
      enabled: false,
      startSec: 0,
      endSec: total,
      effectiveDurationSec: total,
      totalDurationSec: total,
    };
  }

  return {
    enabled: true,
    startSec,
    endSec,
    effectiveDurationSec: Math.max(0.1, Math.round((endSec - startSec) * 100) / 100),
    totalDurationSec: total,
  };
}

export function formatTrimTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.0';
  const totalTenths = Math.round(seconds * 10);
  const tenths = totalTenths % 10;
  const wholeSec = Math.floor(totalTenths / 10);
  const hrs = Math.floor(wholeSec / 3600);
  const mins = Math.floor((wholeSec % 3600) / 60);
  const secs = wholeSec % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}.${tenths}`;
  }
  return `${mins}:${secs.toString().padStart(2, '0')}.${tenths}`;
}

function formatTrimTagNumber(sec: number): string {
  const rounded = Math.round(sec * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : String(Number(rounded.toFixed(2)));
}

export function formatTrimTag(trim: Pick<TrimRangeInfo, 'enabled' | 'startSec' | 'endSec'>): string {
  if (!trim.enabled) return '';
  return `${formatTrimTagNumber(trim.startSec)}s-${formatTrimTagNumber(trim.endSec)}s`;
}

export function calculateTargetSpecs(params: {
  sourceFps: number;
  multiplier: number;
  targetFps?: number | null;
  targetMode?: InterpolationTargetMode;
  durationSec: number;
  width: number;
  height: number;
  engine: InterpolationEngine;
  codec: OutputCodec;
  crf: number;
  trimStartSec?: number | null;
  trimEndSec?: number | null;
}): TargetSpecs {
  const safeFps = Math.max(1, Math.min(480, Number.isFinite(params.sourceFps) ? params.sourceFps : 30));
  const trim = normalizeTrimRange(params.durationSec, params.trimStartSec, params.trimEndSec);
  const safeDuration = trim.enabled
    ? Math.max(0.1, trim.effectiveDurationSec)
    : Math.max(0.5, params.durationSec);

  const hasExplicitFps =
    params.targetMode === 'fps' &&
    typeof params.targetFps === 'number' &&
    Number.isFinite(params.targetFps) &&
    params.targetFps >= MIN_EXACT_TARGET_FPS;

  const targetFps = hasExplicitFps
    ? roundRateValue(Math.max(MIN_EXACT_TARGET_FPS, Math.min(MAX_EXACT_TARGET_FPS, params.targetFps!)))
    : roundRateValue(
        Math.max(
          MIN_EXACT_TARGET_FPS,
          Math.min(MAX_EXACT_TARGET_FPS, safeFps * normalizeInterpolationMultiplier(params.multiplier, 2))
        )
      );
  const resolvedMultiplier = hasExplicitFps
    ? normalizeInterpolationMultiplier(targetFps / safeFps, 2)
    : normalizeInterpolationMultiplier(params.multiplier, 2);
  const resolvedMode: InterpolationTargetMode = hasExplicitFps ? 'fps' : 'multiplier';

  const inputFrames = Math.max(1, Math.round(safeFps * safeDuration));
  const outputFrames = Math.max(1, Math.round(targetFps * safeDuration));

  // Pixel factor normalized to 1080p (1920x1080 = 2,073,600)
  const pixels = Math.max(1, params.width * params.height);
  const resFactor = pixels / (1920 * 1080);

  // Typical Tesla T4 throughput in interpolated output frames per second at 1080p
  const baseT4Fps: Record<InterpolationEngine, number> = {
    'rife-v4.25': 36,
    'rife-v4.6': 29,
    'film-net': 11,
  };

  const throughput = Math.max(2, baseT4Fps[params.engine] / Math.max(0.35, resFactor));
  // Add ~14s overhead for ffmpeg extract/encode/upload
  const estimatedT4Seconds = Math.max(5, Math.round(outputFrames / throughput + 14));

  // Bitrate estimation in bytes/sec
  const crfFactor = Math.pow(2, (18 - params.crf) / 6);
  const codecFactor: Record<OutputCodec, number> = {
    h264: 1.0,
    hevc: 0.72,
    mov: 1.0,
    prores: 6.5,
    gif: 1.4,
  };
  const baseBytesPerSec = 1_650_000 * resFactor * (targetFps / 60);
  const estimatedOutputBytes = Math.round(
    safeDuration * baseBytesPerSec * crfFactor * codecFactor[params.codec]
  );

  return {
    targetFps,
    resolvedMultiplier,
    resolvedMode,
    inputFrames,
    outputFrames,
    estimatedT4Seconds,
    estimatedOutputBytes,
  };
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) {
    return `${mins}m ${secs.toString().padStart(2, '0')}s`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return '—';
  }
  if (seconds === 0) return '0s';
  return formatDuration(seconds);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1).replace('.', ',')} ${units[idx]}`;
}

export function getStageLabel(stage: PipelineStage): string {
  const labels: Record<PipelineStage, string> = {
    idle: 'Aguardando Google Colab',
    connecting_gpu: 'Verificando GPU NVIDIA no Colab',
    downloading_source: 'Baixando vídeo de entrada',
    installing_rife: 'Preparando modelo de IA',
    extracting_frames: 'Extraindo quadros originais',
    interpolating: 'Interpolando quadros na GPU',
    encoding_video: 'Codificando vídeo final (FFmpeg)',
    uploading_result: 'Enviando vídeo processado ao site',
    completed: 'Concluído e pronto para download',
    error: 'Erro durante o processamento',
  };
  return labels[stage];
}

export function getStatusLabel(status: JobStatus): string {
  const labels: Record<JobStatus, string> = {
    waiting_colab: 'Aguardando Colab',
    running: 'Processando',
    completed: 'Concluído',
    error: 'Falha',
  };
  return labels[status];
}

export function isInterpolationInProgress(
  status: JobStatus,
  queuedForWorker?: boolean
): boolean {
  return status === 'running' || Boolean(queuedForWorker);
}

function clampPercent(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(100, Math.round(val)));
}

export function calculateInterpolationSteps(input: {
  hasUploadedSource: boolean;
  hasUploadedResult?: boolean;
  uploading?: boolean;
  uploadPercent?: number;
  queuedForWorker?: boolean;
  status: JobStatus;
  stage: PipelineStage;
  progressPercent: number;
}): InterpolationStepProgress[] {
  const pct = Math.max(0, Math.min(100, Number.isFinite(input.progressPercent) ? input.progressPercent : 0));
  const isCompleted =
    input.status === 'completed' ||
    input.stage === 'completed' ||
    Boolean(input.hasUploadedResult);

  // Step 1: Upload do vídeo
  const step1Percent = isCompleted
    ? 100
    : input.uploading
      ? clampPercent(input.uploadPercent ?? 0)
      : input.hasUploadedSource
        ? 100
        : 0;
  const step1State: InterpolationStepProgress['state'] =
    step1Percent >= 100 ? 'completed' : input.uploading ? 'active' : 'pending';

  if (isCompleted) {
    return [
      { stepNumber: 1, label: 'Upload do vídeo', percent: 100, state: 'completed' },
      { stepNumber: 2, label: 'Preparo no Colab', percent: 100, state: 'completed' },
      { stepNumber: 3, label: 'Interpolação GPU', percent: 100, state: 'completed' },
      { stepNumber: 4, label: 'Saída final', percent: 100, state: 'completed' },
    ];
  }

  let step2Percent = 0;
  let step3Percent = 0;
  let step4Percent = 0;

  const isPrepStage =
    input.stage === 'connecting_gpu' ||
    input.stage === 'downloading_source' ||
    input.stage === 'installing_rife' ||
    input.stage === 'extracting_frames';

  if (input.stage === 'encoding_video' || input.stage === 'uploading_result') {
    step2Percent = 100;
    step3Percent = 100;
    step4Percent = clampPercent(((pct - 86) / 14) * 100);
  } else if (input.stage === 'interpolating') {
    step2Percent = 100;
    step3Percent = clampPercent(((pct - 28) / 58) * 100);
    step4Percent = 0;
  } else if (isPrepStage || (input.status === 'running' && pct < 28)) {
    step2Percent = clampPercent((pct / 28) * 100);
  } else if (pct >= 86) {
    step2Percent = 100;
    step3Percent = 100;
    step4Percent = clampPercent(((pct - 86) / 14) * 100);
  } else if (pct >= 28) {
    step2Percent = 100;
    step3Percent = clampPercent(((pct - 28) / 58) * 100);
  } else if (pct > 0) {
    step2Percent = clampPercent((pct / 28) * 100);
  }

  let step2State: InterpolationStepProgress['state'] = 'pending';
  let step3State: InterpolationStepProgress['state'] = 'pending';
  let step4State: InterpolationStepProgress['state'] = 'pending';

  if (input.status === 'error') {
    if (pct >= 86) {
      step2State = 'completed';
      step3State = 'completed';
      step4State = 'error';
    } else if (pct >= 28) {
      step2State = 'completed';
      step3State = 'error';
    } else {
      step2State = 'error';
    }
  } else if (input.status === 'running') {
    if (input.stage === 'encoding_video' || input.stage === 'uploading_result' || pct >= 86) {
      step2State = 'completed';
      step3State = 'completed';
      step4State = 'active';
    } else if (input.stage === 'interpolating' || pct >= 28) {
      step2State = 'completed';
      step3State = 'active';
    } else {
      step2State = 'active';
    }
  } else if (input.queuedForWorker && input.hasUploadedSource) {
    step2State = 'active';
  }

  return [
    { stepNumber: 1, label: 'Upload do vídeo', percent: step1Percent, state: step1State },
    { stepNumber: 2, label: 'Preparo no Colab', percent: step2Percent, state: step2State },
    { stepNumber: 3, label: 'Interpolação GPU', percent: step3Percent, state: step3State },
    { stepNumber: 4, label: 'Saída final', percent: step4Percent, state: step4State },
  ];
}

export function getEngineLabel(engine: InterpolationEngine): string {
  const labels: Record<InterpolationEngine, string> = {
    'rife-v4.25': 'RIFE v4.25 (Rápido e Nítido)',
    'rife-v4.6': 'RIFE v4.6 (Equilibrado)',
    'film-net': 'FILM Net (Grandes Movimentos)',
  };
  return labels[engine];
}

export function getCodecLabel(codec: OutputCodec): string {
  const labels: Record<OutputCodec, string> = {
    h264: 'H.264 / MP4 (Universal)',
    hevc: 'H.265 / HEVC (Compacto)',
    mov: 'H.264 / MOV (QuickTime)',
    prores: 'Apple ProRes 422 (Edição)',
    gif: 'GIF Animado (.GIF)',
  };
  return labels[codec];
}

export function cleanVideoTitleBase(fileName: string): string {
  const rawNoExt = fileName
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!rawNoExt) return '';
  const stripped = rawNoExt.replace(/\s+\d+(?:[.,]\d+)?\s*fps$/i, '').trim();
  return stripped || rawNoExt;
}

export function formatFpsLabelValue(targetFps: number): string {
  const safe = Number.isFinite(targetFps) && targetFps > 0 ? Math.round(targetFps * 100) / 100 : 60;
  return Number.isInteger(safe) ? String(safe) : String(Number(safe.toFixed(2)));
}

export function buildVideoTitleWithFps(
  fileName: string,
  targetFps: number,
  fallbackBase = 'Vídeo'
): string {
  const base = cleanVideoTitleBase(fileName) || fallbackBase;
  return `${base} ${formatFpsLabelValue(targetFps)}fps`;
}

export function buildOutputFileNameWithFps(
  fileName: string,
  targetFps: number,
  codec: OutputCodec,
  seamlessLoop = false,
  trim?: { durationSec?: number; trimStartSec?: number | null; trimEndSec?: number | null }
): string {
  const rawBase = fileName.replace(/\.[^.]+$/, '').replace(/["\r\n]/g, '').trim() || 'video';
  const stripped = rawBase.replace(/[_-\s]+\d+(?:[.,]\d+)?\s*fps$/i, '').trim();
  const baseNoFps = stripped || rawBase;
  const baseNoLoop = baseNoFps.replace(/[_\-\s]+loop$/i, '').trim() || baseNoFps;
  const safeBase =
    baseNoLoop.replace(/[_\-\s]+cut_\d+(?:\.\d+)?s-\d+(?:\.\d+)?s$/i, '').trim() || baseNoLoop;
  const ext = codec === 'gif' ? 'gif' : codec === 'mov' || codec === 'prores' ? 'mov' : 'mp4';
  const trimInfo =
    trim && typeof trim.durationSec === 'number' && trim.durationSec > 0
      ? normalizeTrimRange(trim.durationSec, trim.trimStartSec, trim.trimEndSec)
      : trim &&
          (typeof trim.trimStartSec === 'number' || typeof trim.trimEndSec === 'number')
        ? normalizeTrimRange(86400, trim.trimStartSec, trim.trimEndSec)
        : null;
  const trimTag = trimInfo && trimInfo.enabled ? formatTrimTag(trimInfo) : '';
  const trimSuffix = trimTag ? `_cut_${trimTag}` : '';
  const loopSuffix = seamlessLoop ? '_loop' : '';
  return `${safeBase}${trimSuffix}${loopSuffix}_${formatFpsLabelValue(targetFps)}fps.${ext}`;
}

export function isGenericPlaceholderTitle(title: string): boolean {
  const t = title.trim().toLowerCase();
  return (
    !t ||
    t === 'meu video' ||
    t === 'meu vídeo' ||
    t === 'meu_video' ||
    t === 'novo vídeo' ||
    t === 'novo video' ||
    t === 'nova interpolação' ||
    t === 'nova interpolacao' ||
    t === 'video_entrada' ||
    t === 'sem título' ||
    t === 'vídeo salvo' ||
    t === 'video salvo'
  );
}

export function isAutoVideoTitleForFile(
  title: string,
  currentFileName: string,
  currentTargetFps?: number
): boolean {
  const t = title.trim().toLowerCase();
  if (!t || !currentFileName.trim()) return false;
  const rawBase = currentFileName
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  const cleanBase = cleanVideoTitleBase(currentFileName).toLowerCase();
  if ((rawBase && t === rawBase) || (cleanBase && t === cleanBase)) {
    return true;
  }
  if (
    typeof currentTargetFps === 'number' &&
    Number.isFinite(currentTargetFps) &&
    currentTargetFps > 0 &&
    t === buildVideoTitleWithFps(currentFileName, currentTargetFps).toLowerCase()
  ) {
    return true;
  }
  if (cleanBase && t.startsWith(`${cleanBase} `)) {
    const rest = t.slice(cleanBase.length).trim();
    if (/^\d+(?:[.,]\d+)?\s*fps$/i.test(rest)) {
      return true;
    }
  }
  return false;
}

export function isGenericOrAutoVideoTitle(
  title: string,
  currentFileName: string,
  currentTargetFps?: number
): boolean {
  return (
    isGenericPlaceholderTitle(title) ||
    isAutoVideoTitleForFile(title, currentFileName, currentTargetFps)
  );
}

export const ENGINE_DESCRIPTIONS: Record<InterpolationEngine, string> = {
  'rife-v4.25':
    'Mais rápido e nítido. Recomendado para gameplays, câmeras e vídeos no geral.',
  'rife-v4.6':
    'Mais estável em desenhos, anime e 3D, evitando distorções em traços finos.',
  'film-net':
    'Focado em câmera lenta extrema e movimentos amplos (processamento mais lento).',
};

export const CODEC_DESCRIPTIONS: Record<OutputCodec, string> = {
  h264: 'MP4 universal: funciona em celulares, WhatsApp, YouTube e navegadores.',
  hevc: 'MP4 HEVC até ~30% menor mantendo nitidez, ideal para economizar espaço.',
  mov: 'Container .MOV (QuickTime) leve em H.264, mantendo o formato original do iPhone/Mac.',
  prores: 'Arquivo grande (.MOV) sem perda visual para edição no Premiere ou DaVinci.',
  gif: 'Loop animado (.GIF) compatível com navegadores e redes sociais (sem áudio).',
};

export interface QualityAssuranceRecommendation {
  label: string;
  statusLabel: string;
  recommendedCodec: string;
  idealBitrateRange: string;
  crfGuidance: string;
  downloadAdvice: string;
  sharingNote: string;
}

export function getQualityAssuranceRecommendation(params: {
  width: number;
  height: number;
  targetFps: number;
  codec: OutputCodec;
  crf: number;
  hasUploadedResult: boolean;
}): QualityAssuranceRecommendation {
  const width = Math.max(2, Math.round(params.width || 1920));
  const height = Math.max(2, Math.round(params.height || 1080));
  const targetFps = Math.max(1, Math.round((params.targetFps || 60) * 100) / 100);
  const pixels = width * height;
  const resFactor = pixels / (1920 * 1080);
  const fpsFactor = Math.max(0.45, targetFps / 60);

  let minMbps: number;
  let maxMbps: number;
  let recommendedCodec: string;
  let crfGuidance: string;

  if (params.codec === 'hevc') {
    minMbps = Math.max(4, Math.round(10 * resFactor * fpsFactor));
    maxMbps = Math.max(minMbps + 3, Math.round(16 * resFactor * fpsFactor));
    recommendedCodec = 'H.265 / HEVC (MP4 hvc1 · yuv420p)';
    crfGuidance = `CRF ${Math.max(14, Math.min(22, params.crf || 16))}–${Math.max(18, Math.min(24, (params.crf || 16) + 2))}`;
  } else if (params.codec === 'prores') {
    minMbps = Math.max(45, Math.round(120 * resFactor * fpsFactor));
    maxMbps = Math.max(minMbps + 25, Math.round(165 * resFactor * fpsFactor));
    recommendedCodec = 'Apple ProRes 422 (.MOV · Profile 2)';
    crfGuidance = 'Profile 2 (Standard)';
  } else if (params.codec === 'mov') {
    minMbps = Math.max(6, Math.round(14 * resFactor * fpsFactor));
    maxMbps = Math.max(minMbps + 4, Math.round(22 * resFactor * fpsFactor));
    recommendedCodec = 'H.264 / MOV (QuickTime · yuv420p)';
    crfGuidance = `CRF ${Math.max(14, Math.min(20, params.crf || 16))}–${Math.max(17, Math.min(22, (params.crf || 16) + 2))}`;
  } else if (params.codec === 'gif') {
    minMbps = Math.max(4, Math.round(18 * resFactor * Math.min(1, fpsFactor)));
    maxMbps = Math.max(minMbps + 4, Math.round(30 * resFactor * Math.min(1, fpsFactor)));
    recommendedCodec = 'GIF Animado (.GIF · Paleta 256 cores)';
    crfGuidance = targetFps > 50 ? 'Cap 50 fps (padrão GIF)' : 'PaletteGen + Dither';
  } else {
    minMbps = Math.max(6, Math.round(14 * resFactor * fpsFactor));
    maxMbps = Math.max(minMbps + 4, Math.round(22 * resFactor * fpsFactor));
    recommendedCodec = 'H.264 / MP4 (High Profile · yuv420p)';
    crfGuidance = `CRF ${Math.max(14, Math.min(20, params.crf || 16))}–${Math.max(17, Math.min(22, (params.crf || 16) + 2))}`;
  }

  const idealBitrateRange = `${minMbps}–${maxMbps} Mbps`;
  const resText = `${width}×${height}`;

  const downloadAdvice =
    params.codec === 'gif'
      ? `Para ${resText} @ ${Math.min(50, targetFps)} fps em GIF, recomenda-se paleta adaptativa de 256 cores (${idealBitrateRange} equivalentes); para 60+ fps com máxima nitidez, prefira H.264 / MP4.`
      : params.hasUploadedResult
        ? `Ao baixar (${resText} @ ${targetFps} fps), utilize ${recommendedCodec} com bitrate ideal de ${idealBitrateRange} (${crfGuidance}) para preservar fluidez de movimento e nitidez sem artefatos.`
        : `Padrão recomendado para ${resText} @ ${targetFps} fps: ${recommendedCodec} com bitrate ideal de ${idealBitrateRange} (${crfGuidance}) ao baixar o vídeo final.`;

  return {
    label: 'Quality Assurance',
    statusLabel: params.hasUploadedResult
      ? 'Pronto para download verificado'
      : 'Alvo de integridade visual',
    recommendedCodec,
    idealBitrateRange,
    crfGuidance,
    downloadAdvice,
    sharingNote:
      'Ao compartilhar no WhatsApp ou mensageiros, marque a opção HD ou envie como Documento para evitar recompressão que reduz FPS e nitidez.',
  };
}

export const UPLOAD_CHUNK_BYTES = 15 * 1024 * 1024; // 15 MB per HTTP chunk

export interface ChunkPlan {
  totalParts: number;
  chunkDurationSec: number;
  uploadChunks: number;
}

export function calculateChunkPlan(
  durationSec: number,
  chunkDurationSec: number,
  fileSizeBytes = 0
): ChunkPlan {
  const safeDuration = Math.max(1, durationSec);
  const safeChunk = chunkDurationSec > 0 ? Math.max(5, chunkDurationSec) : 0;
  const totalParts = safeChunk > 0 ? Math.max(1, Math.ceil(safeDuration / safeChunk)) : 1;
  const uploadChunks =
    fileSizeBytes > 0 ? Math.max(1, Math.ceil(fileSizeBytes / UPLOAD_CHUNK_BYTES)) : 1;

  return {
    totalParts,
    chunkDurationSec: safeChunk,
    uploadChunks,
  };
}

export interface VideoSyncAction {
  action: 'none' | 'seek' | 'nudge';
  targetTime?: number;
  playbackRate: number;
}

export function computeVideoSyncAction(masterTime: number, slaveTime: number): VideoSyncAction {
  if (!Number.isFinite(masterTime) || !Number.isFinite(slaveTime)) {
    return { action: 'none', playbackRate: 1 };
  }
  const diff = slaveTime - masterTime;
  const absDiff = Math.abs(diff);
  if (absDiff > 0.12) {
    return { action: 'seek', targetTime: masterTime, playbackRate: 1 };
  }
  if (absDiff > 0.025) {
    return { action: 'nudge', playbackRate: diff > 0 ? 0.95 : 1.05 };
  }
  return { action: 'none', playbackRate: 1 };
}

export const PLAYBACK_SPEED_OPTIONS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;

export function clampPlaybackSpeed(speed: number): number {
  if (!Number.isFinite(speed) || speed <= 0) {
    return 1;
  }
  return Math.max(0.25, Math.min(4, Math.round(speed * 100) / 100));
}

export function formatPlaybackSpeedLabel(speed: number): string {
  const clamped = clampPlaybackSpeed(speed);
  const rounded = Number(clamped.toFixed(2));
  return `${rounded}x`;
}

export interface ComparePlaybackSyncInput {
  masterTime: number;
  slaveTime: number;
  masterSeeking?: boolean;
  slaveSeeking?: boolean;
  masterReadyState?: number;
  slaveReadyState?: number;
  nowMs: number;
  lastSeekAtMs: number;
  seekCooldownMs?: number;
  hardDriftSec?: number;
  nudgeDriftSec?: number;
  basePlaybackRate?: number;
}

/**
 * Tight dual-video compare sync guard: prevents overlapping seeks while
 * either decoder is seeking, enforces a short seek cooldown, and uses smooth
 * proportional speed nudges (on muted comparison videos) so drift closes rapidly
 * without stutter.
 */
export function evaluateComparePlaybackSync({
  masterTime,
  slaveTime,
  masterSeeking = false,
  slaveSeeking = false,
  masterReadyState = 4,
  slaveReadyState = 4,
  nowMs,
  lastSeekAtMs,
  seekCooldownMs = 450,
  hardDriftSec = 0.16,
  nudgeDriftSec = 0.025,
  basePlaybackRate = 1,
}: ComparePlaybackSyncInput): VideoSyncAction {
  const baseRate = clampPlaybackSpeed(basePlaybackRate);
  if (!Number.isFinite(masterTime) || !Number.isFinite(slaveTime)) {
    return { action: 'none', playbackRate: baseRate };
  }
  if (masterSeeking || slaveSeeking || masterReadyState < 2 || slaveReadyState < 2) {
    return { action: 'none', playbackRate: baseRate };
  }
  const diff = slaveTime - masterTime;
  const absDiff = Math.abs(diff);
  const effectiveHardDrift = hardDriftSec * Math.max(1, baseRate * 0.5);
  const effectiveNudgeDrift =
    nudgeDriftSec * (baseRate > 1 ? Math.min(2, 1 + (baseRate - 1) * 0.25) : 1);

  if (absDiff > effectiveHardDrift && nowMs - lastSeekAtMs >= seekCooldownMs) {
    return { action: 'seek', targetTime: masterTime, playbackRate: baseRate };
  }
  if (absDiff > effectiveNudgeDrift) {
    const proportionalDelta = Math.min(0.25, Math.max(0.05, absDiff * 1.6));
    const nudgeFactor = diff > 0 ? 1 - proportionalDelta : 1 + proportionalDelta;
    return { action: 'nudge', playbackRate: Number((baseRate * nudgeFactor).toFixed(4)) };
  }
  return { action: 'none', playbackRate: baseRate };
}

export function resolveCompareEndAction(params: {
  loopEnabled: boolean;
  masterTime: number;
  masterDuration: number;
  masterEnded: boolean;
  slaveEnded: boolean;
}): 'restart' | 'stop' | 'continue' {
  const { loopEnabled, masterTime, masterDuration, masterEnded, slaveEnded } = params;
  if (masterEnded) {
    return loopEnabled ? 'restart' : 'stop';
  }
  if (
    loopEnabled &&
    slaveEnded &&
    Number.isFinite(masterDuration) &&
    masterDuration > 0 &&
    Number.isFinite(masterTime) &&
    masterTime >= Math.max(0, masterDuration - 0.15)
  ) {
    return 'restart';
  }
  return 'continue';
}

export type CompareLayoutMode = 'split' | 'side_by_side';

export function canCompareJobMedia(params: {
  hasRealResult: boolean;
  hasUploadedSource: boolean;
  hasAvailableSource: boolean;
}): boolean {
  return Boolean(
    params.hasRealResult && params.hasUploadedSource && params.hasAvailableSource
  );
}

export function resolveCompareLayoutMode(
  sourceIsGif: boolean,
  resultIsGif: boolean
): CompareLayoutMode {
  return sourceIsGif || resultIsGif ? 'side_by_side' : 'split';
}

function readAscii(view: DataView, offset: number, len: number): string {
  let out = '';
  for (let i = 0; i < len && offset + i < view.byteLength; i++) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}

/**
 * Lê os boxes ISO BMFF (moov -> trak -> mdia -> hdlr/mdhd/minf/stbl/stts)
 * para identificar FPS real e total de quadros diretamente de arquivos MP4/MOV.
 */
export function detectMp4FpsFromBuffer(buffer: ArrayBuffer): {
  fps: number | null;
  totalFrames: number | null;
} {
  const view = new DataView(buffer);
  const len = view.byteLength;
  if (len < 16) return { fps: null, totalFrames: null };

  interface TrackState {
    isVideoTrack: boolean;
    timescale: number;
    totalSamples: number;
    totalDuration: number;
  }

  const computeResult = (track: TrackState): { fps: number | null; totalFrames: number | null } => {
    if (track.isVideoTrack && track.timescale > 0 && track.totalSamples > 0 && track.totalDuration > 0) {
      const rawFps = (track.totalSamples * track.timescale) / track.totalDuration;
      if (rawFps >= 1 && rawFps <= 240) {
        return {
          fps: Math.round(rawFps * 100) / 100,
          totalFrames: track.totalSamples,
        };
      }
    }
    return { fps: null, totalFrames: null };
  };

  const scanBoxes = (
    start: number,
    end: number,
    track?: TrackState
  ): { fps: number | null; totalFrames: number | null } => {
    let pos = start;

    while (pos + 8 <= end) {
      let size = view.getUint32(pos, false);
      const type = readAscii(view, pos + 4, 4);
      let headerSize = 8;

      if (size === 1 && pos + 16 <= end) {
        const hi = view.getUint32(pos + 8, false);
        const lo = view.getUint32(pos + 12, false);
        size = hi * 4294967296 + lo;
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }

      if (size < headerSize || pos + size > end + 4) {
        break;
      }

      const bodyStart = pos + headerSize;
      const bodyEnd = Math.min(end, pos + size);

      if (type === 'trak') {
        const trakState: TrackState = {
          isVideoTrack: false,
          timescale: 0,
          totalSamples: 0,
          totalDuration: 0,
        };
        const inner = scanBoxes(bodyStart, bodyEnd, trakState);
        if (inner.fps !== null) return inner;
        const trakRes = computeResult(trakState);
        if (trakRes.fps !== null) return trakRes;
      } else if (type === 'moov' || type === 'mdia' || type === 'minf' || type === 'stbl') {
        const inner = scanBoxes(bodyStart, bodyEnd, track);
        if (inner.fps !== null) return inner;
      } else if (track && type === 'hdlr' && bodyStart + 12 <= bodyEnd) {
        const handlerType = readAscii(view, bodyStart + 8, 4);
        if (handlerType === 'vide') {
          track.isVideoTrack = true;
        }
      } else if (track && type === 'mdhd' && bodyStart + 4 <= bodyEnd) {
        const version = view.getUint8(bodyStart);
        const tsOffset = version === 1 ? bodyStart + 20 : bodyStart + 12;
        if (tsOffset + 4 <= bodyEnd) {
          track.timescale = view.getUint32(tsOffset, false);
        }
      } else if (track && type === 'stts' && bodyStart + 8 <= bodyEnd) {
        const entryCount = view.getUint32(bodyStart + 4, false);
        let entryPos = bodyStart + 8;
        const maxEntries = Math.min(entryCount, Math.floor((bodyEnd - entryPos) / 8));
        for (let i = 0; i < maxEntries; i++) {
          const sampleCount = view.getUint32(entryPos, false);
          const sampleDelta = view.getUint32(entryPos + 4, false);
          track.totalSamples += sampleCount;
          track.totalDuration += sampleCount * sampleDelta;
          entryPos += 8;
        }
      }

      if (track) {
        const res = computeResult(track);
        if (res.fps !== null) return res;
      }

      pos += size;
    }

    return track ? computeResult(track) : { fps: null, totalFrames: null };
  };

  // Tenta varredura padrão de boxes MP4 do início
  const direct = scanBoxes(0, len);
  if (direct.fps !== null) return direct;

  // Caso seja uma fatia do final do arquivo contendo 'moov' deslocado (sem faststart)
  for (let i = 0; i + 8 <= len; i++) {
    if (
      view.getUint8(i + 4) === 0x6d && // m
      view.getUint8(i + 5) === 0x6f && // o
      view.getUint8(i + 6) === 0x6f && // o
      view.getUint8(i + 7) === 0x76    // v
    ) {
      const size = view.getUint32(i, false);
      if (size >= 16 && i + size <= len) {
        const found = scanBoxes(i, i + size);
        if (found.fps !== null) return found;
      }
    }
  }

  return { fps: null, totalFrames: null };
}

export function getFileExtension(fileName: string): string {
  const clean = fileName.trim().toLowerCase();
  const dot = clean.lastIndexOf('.');
  if (dot <= 0 || dot === clean.length - 1) return '';
  return clean.slice(dot + 1).replace(/[^a-z0-9]/g, '');
}

export function isGifFileName(fileName: string): boolean {
  return getFileExtension(fileName) === 'gif';
}

export function getDefaultCodecForFileName(fileName: string): OutputCodec {
  const ext = getFileExtension(fileName);
  if (ext === 'gif') return 'gif';
  if (ext === 'mov') return 'mov';
  return 'h264';
}

export function getOutputExtensionForCodec(codec: OutputCodec): 'mp4' | 'mov' | 'gif' {
  if (codec === 'gif') return 'gif';
  if (codec === 'mov' || codec === 'prores') return 'mov';
  return 'mp4';
}

export interface FormatConversionInfo {
  isSameFormat: boolean;
  inputExt: string;
  outputExt: string;
  summary: string;
}

export function describeFormatConversion(fileName: string, codec: OutputCodec): FormatConversionInfo {
  const rawExt = getFileExtension(fileName);
  const normalizedIn = rawExt === 'm4v' ? 'mp4' : rawExt;
  const outputExtLower = getOutputExtensionForCodec(codec);
  const isSameFormat = Boolean(normalizedIn) && normalizedIn === outputExtLower;
  const inputExt = (rawExt || 'mp4').toUpperCase();
  const outputExt = outputExtLower.toUpperCase();

  const summary = isSameFormat
    ? `Mesmo tipo da entrada (.${inputExt}) — sem conversão de formato.`
    : `Conversão selecionada: .${inputExt} → .${outputExt} (${getCodecLabel(codec)}).`;

  return {
    isSameFormat,
    inputExt,
    outputExt,
    summary,
  };
}

export interface GifInspectionResult {
  width: number;
  height: number;
  durationSec: number;
  fps: number | null;
  totalFrames: number;
}

/**
 * Lê cabeçalho GIF87a/GIF89a, extensões Graphic Control (0x21 0xF9) e descritores de imagem (0x2C)
 * para extrair resolução, duração real, total de quadros e FPS médio de arquivos .gif.
 */
export function inspectGifFromBuffer(buffer: ArrayBuffer): GifInspectionResult | null {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 14) return null;
  const header = String.fromCharCode(...bytes.slice(0, 6));
  if (header !== 'GIF87a' && header !== 'GIF89a') return null;

  const view = new DataView(buffer);
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  if (width <= 0 || height <= 0) return null;

  let pos = 13;
  const gctPacked = bytes[10];
  if ((gctPacked & 0x80) !== 0) {
    const gctSize = 3 * (1 << ((gctPacked & 0x07) + 1));
    pos += gctSize;
  }

  let totalFrames = 0;
  let totalDelayCs = 0;
  let pendingDelayCs = 10;

  const skipSubBlocks = (startPos: number): number => {
    let p = startPos;
    while (p < bytes.length) {
      const subLen = bytes[p++];
      if (subLen === 0) break;
      p += subLen;
    }
    return p;
  };

  while (pos < bytes.length) {
    const marker = bytes[pos++];
    if (marker === 0x3b) {
      break;
    } else if (marker === 0x21) {
      if (pos >= bytes.length) break;
      const label = bytes[pos++];
      if (label === 0xf9 && pos + 5 <= bytes.length && bytes[pos] === 4) {
        const delayCs = view.getUint16(pos + 2, true);
        pendingDelayCs = delayCs > 0 ? delayCs : 10;
        pos += 1 + 4;
        if (pos < bytes.length && bytes[pos] === 0) pos += 1;
      } else {
        pos = skipSubBlocks(pos);
      }
    } else if (marker === 0x2c) {
      if (pos + 9 > bytes.length) break;
      const imgPacked = bytes[pos + 8];
      pos += 9;
      if ((imgPacked & 0x80) !== 0) {
        pos += 3 * (1 << ((imgPacked & 0x07) + 1));
      }
      if (pos >= bytes.length) break;
      pos += 1; // LZW minimum code size
      pos = skipSubBlocks(pos);
      totalFrames += 1;
      totalDelayCs += pendingDelayCs;
      pendingDelayCs = 10;
    } else {
      break;
    }
  }

  if (totalFrames <= 0) {
    return { width, height, durationSec: 1, fps: null, totalFrames: 1 };
  }

  const durationSec = Math.max(0.1, totalDelayCs / 100);
  const rawFps = totalFrames / durationSec;
  const fps =
    Number.isFinite(rawFps) && rawFps >= 1 && rawFps <= 100
      ? Math.round(rawFps * 100) / 100
      : null;

  return { width, height, durationSec, fps, totalFrames };
}

export interface VideoInspectionResult {
  width: number;
  height: number;
  durationSec: number;
  sourceFps: number | null;
  totalFrames: number | null;
}

export function inferVideoMimeType(fileName: string, rawType?: string): string {
  const cleanRaw = (rawType || '').trim().toLowerCase();
  if (cleanRaw && cleanRaw !== 'application/octet-stream') {
    return cleanRaw;
  }
  const ext = getFileExtension(fileName);
  switch (ext) {
    case 'mov':
      return 'video/quicktime';
    case 'mp4':
    case 'm4v':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case 'mkv':
      return 'video/x-matroska';
    case 'gif':
      return 'image/gif';
    default:
      return 'video/mp4';
  }
}

export function normalizePickedVideoFileName(fileName: string, rawType?: string): string {
  const trimmed = (fileName || '').trim();
  const ext = getFileExtension(trimmed);
  if (trimmed && ext) return trimmed;
  const cleanRaw = (rawType || '').trim().toLowerCase();
  const inferredExt =
    cleanRaw === 'video/quicktime'
      ? 'mov'
      : cleanRaw === 'video/webm'
        ? 'webm'
        : cleanRaw === 'image/gif'
          ? 'gif'
          : 'mp4';
  const base = trimmed || 'video_entrada';
  return `${base.replace(/\.+$/, '')}.${inferredExt}`;
}

export async function inspectVideoFile(
  file: File,
  fallback: { width: number; height: number; durationSec: number }
): Promise<VideoInspectionResult> {
  if (isGifFileName(file.name) || file.type === 'image/gif') {
    try {
      const buf = await file.arrayBuffer();
      const gifInfo = inspectGifFromBuffer(buf);
      if (gifInfo) {
        return {
          width: gifInfo.width,
          height: gifInfo.height,
          durationSec: Math.max(1, Math.round(gifInfo.durationSec)),
          sourceFps: gifInfo.fps,
          totalFrames: gifInfo.totalFrames,
        };
      }
    } catch {
      // Fallback caso o arquivo não possa ser lido como GIF
    }
  }

  const videoMetaPromise = new Promise<{ width: number; height: number; durationSec: number }>(
    (resolve) => {
      const url = URL.createObjectURL(file);
      const v = document.createElement('video');
      v.preload = 'metadata';
      v.muted = true;
      v.playsInline = true;

      let settled = false;
      const finish = (meta: { width: number; height: number; durationSec: number }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        v.onloadedmetadata = null;
        v.onerror = null;
        v.removeAttribute('src');
        try {
          v.load();
        } catch {
          // Ignore cleanup errors
        }
        URL.revokeObjectURL(url);
        resolve(meta);
      };

      const timer = setTimeout(() => finish(fallback), 3500);

      v.onloadedmetadata = () => {
        const width = v.videoWidth > 0 ? v.videoWidth : fallback.width;
        const height = v.videoHeight > 0 ? v.videoHeight : fallback.height;
        const durationSec =
          Number.isFinite(v.duration) && v.duration > 0
            ? Math.round(v.duration)
            : fallback.durationSec;
        finish({ width, height, durationSec });
      };
      v.onerror = () => finish(fallback);
      v.src = url;
    }
  );

  const fpsReadPromise = (async () => {
    try {
      const headSlice = await file.slice(0, Math.min(file.size, 1024 * 1024)).arrayBuffer();
      const headRes = detectMp4FpsFromBuffer(headSlice);
      if (headRes.fps !== null) return headRes;

      if (file.size > 1024 * 1024) {
        const tailStart = Math.max(0, file.size - 2 * 1024 * 1024);
        const tailSlice = await file.slice(tailStart, file.size).arrayBuffer();
        return detectMp4FpsFromBuffer(tailSlice);
      }
    } catch {
      // Ignora erro de leitura
    }
    return { fps: null, totalFrames: null };
  })();

  const fpsTimeoutPromise = new Promise<{ fps: number | null; totalFrames: number | null }>((resolve) => {
    setTimeout(() => resolve({ fps: null, totalFrames: null }), 3500);
  });

  const [meta, mp4Info] = await Promise.all([
    videoMetaPromise,
    Promise.race([fpsReadPromise, fpsTimeoutPromise]),
  ]);
  return {
    width: meta.width,
    height: meta.height,
    durationSec: meta.durationSec,
    sourceFps: mp4Info.fps,
    totalFrames: mp4Info.totalFrames,
  };
}

export const DEFAULT_PRODUCTION_URL = 'https://fluxo-frame.onrender.com';

export function isEphemeralPreviewUrl(url: string): boolean {
  return /^https?:\/\/ais-(?:dev|pre)-[^/]+/i.test(url.trim());
}

export function buildColabSnippet(
  job: VideoJob,
  appBaseUrl: string,
  options?: { driveAccessToken?: string }
): string {
  const rawBase = appBaseUrl.trim().replace(/\/+$/, '');
  const cleanBase = !rawBase || isEphemeralPreviewUrl(rawBase) ? DEFAULT_PRODUCTION_URL : rawBase;
  const safeMult = normalizeInterpolationMultiplier(job.multiplier, 2);
  const exp = computeRifeExpForMultiplier(safeMult);
  const chunkSec = job.chunkDurationSec > 0 ? job.chunkDurationSec : 0;
  const outputExt = getOutputExtensionForCodec(job.codec);
  const targetCodec = job.codec;
  const targetCrf = job.crf;
  const targetMode = job.targetMode === 'fps' ? 'fps' : 'multiplier';

  const escapedTitle = job.title.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const escapedFileName = job.fileName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const escapedSourceDriveId = (job.sourceDriveFileId || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const escapedDriveFolderId = (job.driveFolderId || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const escapedDriveToken = (options?.driveAccessToken || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  const sourceStep = job.sourceDriveFileId
    ? `report("downloading_source", 12, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Baixando vídeo do Google Drive enquanto prepara a IA em paralelo...")
download_drive_file(SOURCE_DRIVE_FILE_ID, RAW_INPUT, get_drive_token())`
    : job.hasUploadedSource
      ? `SOURCE_URL = f"{API_BASE}/api/jobs/{JOB_ID}/source?token={JOB_TOKEN}"
report("downloading_source", 12, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Baixando vídeo do servidor enquanto prepara a IA em paralelo...")
head = requests.head(SOURCE_URL, timeout=30)
total_size = int(head.headers.get("Content-Length", "0"))
if total_size > 0:
    range_size = 15 * 1024 * 1024
    with open(RAW_INPUT, "wb") as f:
        for start in range(0, total_size, range_size):
            end = min(total_size - 1, start + range_size - 1)
            r = requests.get(SOURCE_URL, headers={"Range": f"bytes={start}-{end}"}, timeout=120)
            r.raise_for_status()
            f.write(r.content)
else:
    with requests.get(SOURCE_URL, stream=True, timeout=120) as r:
        r.raise_for_status()
        with open(RAW_INPUT, "wb") as f:
            for chunk in r.iter_content(chunk_size=4 * 1024 * 1024):
                if chunk:
                    f.write(chunk)`
      : `from google.colab import files
report("downloading_source", 10, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Aguardando upload do vídeo no Colab...")
uploaded = files.upload()
local_name = next(iter(uploaded.keys()))
os.replace(local_name, RAW_INPUT)`;

  return `# ==============================================================================
# FluxoFrame Worker — Google Colab GPU Runner (Processamento em Partes)
# Tarefa: ${job.title} (${job.sourceFps} fps -> ${job.targetFps} fps · ${formatMultiplierLabel(safeMult)})
# ==============================================================================
import concurrent.futures, gc, glob, importlib.util, json, math, os, queue, re, shutil, subprocess, sys, tempfile, threading, time, zipfile, requests
try:
    from IPython.display import clear_output
except Exception:
    clear_output = None

API_BASE = "${cleanBase}"
JOB_ID = "${job.id}"
JOB_TOKEN = "${job.token}"
JOB_TITLE = "${escapedTitle}"
ORIG_FILENAME = "${escapedFileName}"
SOURCE_DRIVE_FILE_ID = "${escapedSourceDriveId}"
DRIVE_FOLDER_ID = "${escapedDriveFolderId}"
DRIVE_ACCESS_TOKEN = "${escapedDriveToken}"
FALLBACK_FPS = ${job.sourceFps}
TARGET_MODE = "${targetMode}"
MULTIPLIER_VAL = ${safeMult}
TARGET_FPS = ${job.targetFps}
EXP_FACTOR = ${exp}  # 2^${exp} >= ${safeMult}x
CHUNK_SECONDS = ${chunkSec}  # 0 = vídeo inteiro; >0 = divide em partes de N segundos
UPLOAD_CHUNK_BYTES = ${UPLOAD_CHUNK_BYTES}  # 15 MB por envio para respeitar limite de RAM/proxy
UHD_ENABLED = ${job.uhdMode ? 'True' : 'False'}
UHD_FLAG = ""
SCENE_DETECTION = ${job.sceneDetection ? 'True' : 'False'}
SCENE_THRESHOLD = ${Number.isFinite(job.sceneThreshold) ? job.sceneThreshold : 0.3}
AUDIO_COPY = ${job.audioMode === 'copy' ? 'True' : 'False'}
SEAMLESS_LOOP = ${job.seamlessLoop ? 'True' : 'False'}
TRIM_START_SEC = ${typeof job.trimStartSec === 'number' && Number.isFinite(job.trimStartSec) ? Number(job.trimStartSec.toFixed(2)) : 'None'}
TRIM_END_SEC = ${typeof job.trimEndSec === 'number' && Number.isFinite(job.trimEndSec) ? Number(job.trimEndSec.toFixed(2)) : 'None'}
ORIG_EXT = os.path.splitext(ORIG_FILENAME)[1].lower()
if not ORIG_EXT.startswith(".") or len(ORIG_EXT) > 8:
    ORIG_EXT = ".mp4"
RAW_INPUT = f"raw_input{ORIG_EXT}"
OUTPUT_EXT = "${outputExt}"
OUTPUT_CODEC = "${targetCodec}"
TARGET_CRF = ${targetCrf}
OUTPUT_VIDEO = f"output_interpolated.{OUTPUT_EXT}"
_last_ui_draw = 0.0
_last_progress_log_ts = 0.0
_last_http_report_ts = 0.0
_last_sent_log_line = ""
_colab_log_history = []
_state_dir = "/content" if os.path.isdir("/content") else "."
_safe_job_slug = re.sub(r"[^a-zA-Z0-9_-]", "", JOB_ID) or "default"
STATE_FILE = os.path.join(_state_dir, f"_fluxo_state_{_safe_job_slug}.json")
_state_seq = 0
_state_logs = []
_cached_colab_drive_token = None
_report_lock = threading.Lock()
_http_session = requests.Session()
_gpu_stats_cache = {"ts": 0.0, "val": ("GPU", 0, 0)}
_nvenc_ok_cache = None
_hb_state = {"active": False, "stage": "connecting_gpu", "pct": 5.0, "cur_frame": 0, "tot_frames": ${job.totalTargetFrames}, "fps": 0.0, "eta": None, "cur_part": None, "tot_parts": None, "source_fps": None, "result_drive_id": None, "result_file_name": None, "result_size_bytes": None}
_async_http_lock = threading.Lock()
_async_http_event = threading.Event()
_async_http_pending = None
_async_http_started = False
_remote_cancel_requested = False

def _async_http_worker():
    global _async_http_pending, _remote_cancel_requested
    while _hb_state["active"] or _async_http_pending is not None:
        _async_http_event.wait(timeout=2.0)
        _async_http_event.clear()
        while True:
            with _async_http_lock:
                item = _async_http_pending
                _async_http_pending = None
            if item is None:
                break
            url, payload = item
            try:
                r = _http_session.post(url, json=payload, timeout=8)
                if r.status_code != 404:
                    r.raise_for_status()
                    try:
                        if r.json().get("canceled"):
                            _remote_cancel_requested = True
                    except ValueError:
                        pass
            except Exception:
                pass

def _enqueue_async_http(url, payload):
    global _async_http_pending, _async_http_started
    with _async_http_lock:
        _async_http_pending = (url, payload)
        if not _async_http_started:
            _async_http_started = True
            threading.Thread(target=_async_http_worker, daemon=True).start()
    _async_http_event.set()

def has_module(mod_name):
    try:
        return importlib.util.find_spec(mod_name) is not None
    except Exception:
        return False

def ensure_python_deps():
    needed = [
        ("skvideo", "scikit-video"),
        ("ffmpeg", "ffmpeg-python"),
        ("tqdm", "tqdm"),
        ("cv2", "opencv-python"),
        ("moviepy.editor", "moviepy<2.0"),
    ]
    missing = [pkg for mod, pkg in needed if not has_module(mod)]
    if missing:
        uv_bin = shutil.which("uv")
        installed = False
        if uv_bin:
            res = subprocess.run(
                [uv_bin, "pip", "install", "--system", "-q", "--no-progress"] + missing,
                capture_output=True,
                text=True,
            )
            installed = res.returncode == 0
        if not installed:
            subprocess.run(
                [sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "--no-input"] + missing,
                check=True,
            )
    try:
        sk_spec = importlib.util.find_spec("skvideo")
    except Exception:
        sk_spec = None
    if sk_spec and sk_spec.submodule_search_locations:
        sk_dir = sk_spec.submodule_search_locations[0]
        marker = os.path.join(sk_dir, ".fluxo_np_patched")
        if not os.path.exists(marker):
            for sk_root, _, sk_files in os.walk(sk_dir):
                for sk_file in sk_files:
                    if sk_file.endswith(".py"):
                        fp = os.path.join(sk_root, sk_file)
                        with open(fp, "r", encoding="utf-8", errors="ignore") as f_in:
                            src_txt = f_in.read()
                        fixed_txt = re.sub(r"\\bnp\\.float\\b", "float", src_txt)
                        fixed_txt = re.sub(r"\\bnp\\.int\\b", "int", fixed_txt)
                        fixed_txt = re.sub(r"\\bnp\\.bool\\b", "bool", fixed_txt)
                        if fixed_txt != src_txt:
                            with open(fp, "w", encoding="utf-8") as f_out:
                                f_out.write(fixed_txt)
            try:
                with open(marker, "w", encoding="utf-8") as mf:
                    mf.write("ok\\n")
            except Exception:
                pass

def ensure_rife_repo_and_weights():
    repo_ready = os.path.exists(os.path.join("Practical-RIFE", "inference_video.py"))
    train_log_dir = os.path.join("Practical-RIFE", "train_log")
    weights_ready = os.path.exists(os.path.join(train_log_dir, "flownet.pkl"))
    if repo_ready and weights_ready:
        return train_log_dir

    def _clone_repo():
        if not repo_ready:
            if os.path.exists("Practical-RIFE"):
                shutil.rmtree("Practical-RIFE", ignore_errors=True)
            subprocess.run(
                ["git", "clone", "--depth", "1", "--single-branch", "-q", "https://github.com/hzwer/Practical-RIFE.git"],
                check=True,
            )

    def _download_weights():
        if not weights_ready:
            model_url = "https://huggingface.co/Bash2X/RIFE-Models/resolve/main/RIFE_v4.25.zip"
            with requests.get(model_url, stream=True, timeout=180) as r:
                r.raise_for_status()
                with open("rife_weights.zip", "wb") as wf:
                    for ch in r.iter_content(chunk_size=1024 * 1024):
                        if ch:
                            wf.write(ch)

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as sub_pool:
        f_repo = sub_pool.submit(_clone_repo)
        f_weights = sub_pool.submit(_download_weights)
        f_repo.result()
        f_weights.result()

    if not weights_ready:
        os.makedirs(train_log_dir, exist_ok=True)
        with zipfile.ZipFile("rife_weights.zip", "r") as zf:
            for member in zf.infolist():
                norm_name = member.filename.replace("\\\\", "/")
                if member.is_dir() or norm_name.startswith("__MACOSX/") or "/__MACOSX/" in norm_name:
                    continue
                fname = os.path.basename(norm_name)
                if fname and not fname.startswith("._") and fname != ".DS_Store":
                    with zf.open(member) as src, open(os.path.join(train_log_dir, fname), "wb") as dst:
                        dst.write(src.read())
        try:
            os.remove("rife_weights.zip")
        except Exception:
            pass
    return train_log_dir

def get_drive_token():
    global _cached_colab_drive_token
    if DRIVE_ACCESS_TOKEN:
        return DRIVE_ACCESS_TOKEN
    if _cached_colab_drive_token:
        return _cached_colab_drive_token
    from google.colab import auth
    auth.authenticate_user()
    import google.auth
    import google.auth.transport.requests
    creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/drive.file"])
    creds.refresh(google.auth.transport.requests.Request())
    _cached_colab_drive_token = creds.token
    return _cached_colab_drive_token

def download_drive_file(file_id, dest_path, drive_token):
    url = f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media"
    with requests.get(url, headers={"Authorization": f"Bearer {drive_token}"}, stream=True, timeout=180) as r:
        if r.status_code in (401, 403):
            raise RuntimeError("Sessão do Google Drive expirou ou sem permissão. Reconecte sua conta Google no site.")
        r.raise_for_status()
        with open(dest_path, "wb") as f:
            for ch in r.iter_content(chunk_size=4 * 1024 * 1024):
                if ch:
                    f.write(ch)

def upload_drive_file(local_path, out_filename, folder_id, drive_token, progress_cb=None):
    total_bytes = os.path.getsize(local_path)
    mime_map = {"mp4": "video/mp4", "mov": "video/quicktime", "gif": "image/gif"}
    mime_type = mime_map.get(OUTPUT_EXT, "video/mp4")
    meta_body = {"name": out_filename}
    if folder_id:
        meta_body["parents"] = [folder_id]
    init_res = requests.post(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size",
        headers={
            "Authorization": f"Bearer {drive_token}",
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Type": mime_type,
            "X-Upload-Content-Length": str(total_bytes),
        },
        json=meta_body,
        timeout=60,
    )
    if init_res.status_code in (401, 403):
        raise RuntimeError("Sessão do Google Drive expirou antes de salvar o resultado. Reconecte sua conta Google no site.")
    init_res.raise_for_status()
    upload_url = init_res.headers.get("Location") or init_res.headers.get("location")
    if not upload_url:
        raise RuntimeError("Google Drive não retornou URL de upload resumable.")
    chunk_sz = 16 * 1024 * 1024
    sent = 0
    res_json = {}
    with open(local_path, "rb") as f:
        while sent < total_bytes:
            chunk = f.read(chunk_sz)
            if not chunk:
                break
            end = sent + len(chunk) - 1
            put_res = requests.put(
                upload_url,
                headers={
                    "Content-Length": str(len(chunk)),
                    "Content-Range": f"bytes {sent}-{end}/{total_bytes}",
                },
                data=chunk,
                timeout=180,
            )
            if put_res.status_code not in (200, 201, 308):
                put_res.raise_for_status()
            sent += len(chunk)
            if progress_cb:
                progress_cb(sent / max(1, total_bytes))
            if put_res.status_code in (200, 201):
                res_json = put_res.json()
    return res_json.get("id"), int(res_json.get("size") or total_bytes)

def has_nvidia_gpu():
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
            text=True,
            timeout=5
        ).strip()
        return bool(out)
    except Exception:
        return False

def has_nvenc_encoder():
    global _nvenc_ok_cache
    if _nvenc_ok_cache is not None:
        return _nvenc_ok_cache
    if not has_nvidia_gpu():
        _nvenc_ok_cache = False
        return False
    try:
        res = subprocess.run(
            [
                "ffmpeg", "-y", "-nostdin", "-loglevel", "error",
                "-f", "lavfi", "-i", "color=black:s=256x256:d=0.05,format=yuv420p",
                "-c:v", "h264_nvenc", "-preset", "p1", "-f", "null", "-"
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=10,
        )
        _nvenc_ok_cache = res.returncode == 0
    except Exception:
        _nvenc_ok_cache = False
    return _nvenc_ok_cache

def probe_torch_cuda():
    try:
        out = subprocess.check_output(
            [
                sys.executable, "-c",
                "import json, torch; ok = bool(torch.cuda.is_available()); print(json.dumps({'cuda': ok, 'name': torch.cuda.get_device_name(0) if ok else None, 'torch': getattr(torch, '__version__', '?'), 'cuda_ver': getattr(torch.version, 'cuda', None)}))"
            ],
            text=True,
            timeout=20,
        ).strip()
        return json.loads(out)
    except Exception as exc:
        return {"cuda": False, "name": None, "torch": "?", "cuda_ver": None, "error": str(exc)}

def detect_rife_fp16_flag():
    try:
        inf_path = os.path.join("Practical-RIFE", "inference_video.py")
        if os.path.exists(inf_path):
            with open(inf_path, "r", encoding="utf-8", errors="ignore") as fh:
                if "--fp16" in fh.read():
                    return "--fp16"
    except Exception:
        pass
    return ""

def compute_gpu_workers(cuda_ok, vram_total_mb, width, height, total_parts, cpu_cores=None):
    if not cuda_ok or total_parts < 2:
        return 1
    cores = int(cpu_cores if cpu_cores is not None else (os.cpu_count() or 2))
    pixels = max(1, int(width) * int(height))
    if pixels >= int(3840 * 2160 * 0.85):
        return 1
    if vram_total_mb >= 20000 and pixels <= 2200000:
        return min(3, total_parts) if cores >= 4 else min(2, total_parts)
    if vram_total_mb >= 11000 and cores >= 4 and pixels <= 2500000:
        return min(2, total_parts)
    return 1

def ensure_rife_turbo_runner():
    runner_path = os.path.join("Practical-RIFE", "_fluxo_rife_runner.py")
    runner_code = """import gc, os, queue, re, subprocess, sys, tempfile
import numpy as np
import torch

if torch.cuda.is_available():
    torch.backends.cudnn.enabled = True
    torch.backends.cudnn.benchmark = True
    if hasattr(torch.backends.cuda, "matmul"):
        torch.backends.cuda.matmul.allow_tf32 = True
    if hasattr(torch.backends.cudnn, "allow_tf32"):
        torch.backends.cudnn.allow_tf32 = True
    if hasattr(torch, "set_float32_matmul_precision"):
        try:
            torch.set_float32_matmul_precision("high")
        except Exception:
            pass

_ORIG_QUEUE = queue.Queue
class _BoundedMemoryQueue(_ORIG_QUEUE):
    def __init__(self, maxsize=0):
        if isinstance(maxsize, int) and maxsize >= 100:
            maxsize = 24
        super().__init__(maxsize=maxsize)
queue.Queue = _BoundedMemoryQueue

def _patch_rife_source(src):
    out = []
    idx = 0
    marker = "ssim_matlab("
    while True:
        pos = src.find(marker, idx)
        if pos == -1:
            out.append(src[idx:])
            break
        out.append(src[idx:pos])
        arg_start = pos + len(marker)
        depth_p = 1
        depth_b = 0
        comma_pos = -1
        cur = arg_start
        while cur < len(src) and depth_p > 0:
            ch = src[cur]
            if ch == "(":
                depth_p += 1
            elif ch == ")":
                depth_p -= 1
                if depth_p == 0:
                    break
            elif ch == "[":
                depth_b += 1
            elif ch == "]":
                depth_b = max(0, depth_b - 1)
            elif ch == "," and depth_p == 1 and depth_b == 0 and comma_pos == -1:
                comma_pos = cur
            cur += 1
        if depth_p == 0 and comma_pos != -1:
            a1 = src[arg_start:comma_pos].strip()
            a2 = src[comma_pos + 1:cur].strip()
            out.append(f"(0.0 if float(os.environ.get('FLUXO_SCENE_CUT_SSIM', '0')) <= 0.0 else float(ssim_matlab(({a1}).float(), ({a2}).float())))")
            idx = cur + 1
        else:
            out.append(marker)
            idx = arg_start
    patched = "".join(out)
    patched = patched.replace(
        "if ssim > 0.996:",
        "if False:",
    )
    patched = patched.replace(
        "if ssim < 0.2:",
        "if float(os.environ.get('FLUXO_SCENE_CUT_SSIM', '0')) > 0.0 and ssim < float(os.environ.get('FLUXO_SCENE_CUT_SSIM', '0')):",
    )
    patched = patched.replace(
        "if args.png == False and fpsNotAssigned == True and not args.video is None:",
        "if False and args.png == False and fpsNotAssigned == True and not args.video is None:",
    )
    return patched

if os.environ.get("FLUXO_DISABLE_PIPE_WRITER") != "1":
    import cv2
    _ORIG_WRITER = cv2.VideoWriter
    class _FastPipeVideoWriter:
        def __init__(self, filename, fourcc, fps, frame_size, *args, **kwargs):
            self.filename = filename
            env_fps_raw = os.environ.get("FLUXO_TARGET_FPS", "").strip()
            env_in_fps_raw = os.environ.get("FLUXO_PIPE_IN_FPS", "").strip()
            env_fps = 0.0
            env_in_fps = 0.0
            if env_fps_raw:
                try:
                    env_fps = float(env_fps_raw)
                except Exception:
                    env_fps = 0.0
            if env_in_fps_raw:
                try:
                    env_in_fps = float(env_in_fps_raw)
                except Exception:
                    env_in_fps = 0.0
            self.fps = env_fps if env_fps >= 1.0 else (float(fps) if fps and float(fps) > 0 else 60.0)
            self.in_fps = env_in_fps if env_in_fps >= 1.0 else self.fps
            self.w = int(frame_size[0])
            self.h = int(frame_size[1])
            self._fallback = None
            self._proc = None
            self._stderr_file = None
            self._error = None
            self._closed = False
            if not str(filename).lower().endswith((".mp4", ".mov", ".mkv")) or self.w <= 0 or self.h <= 0:
                self._fallback = _ORIG_WRITER(filename, fourcc, self.in_fps, frame_size, *args, **kwargs)
                return
            use_nvenc = os.environ.get("FLUXO_USE_NVENC", "0") == "1"
            target_codec = os.environ.get("FLUXO_TARGET_CODEC", "h264")
            target_crf_str = os.environ.get("FLUXO_TARGET_CRF", "16")
            enc_candidates = []
            gop_str = str(max(12, min(60, int(round(self.fps * 0.5)))))
            vf_args = ["-vf", f"fps={self.fps:.6f}"] if abs(self.in_fps - self.fps) > 0.01 else []
            if target_codec in ("h264", "mov"):
                if use_nvenc:
                    enc_candidates.append(vf_args + ["-c:v", "h264_nvenc", "-preset", "p2", "-rc", "vbr", "-cq", target_crf_str, "-b:v", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M"])
                enc_candidates.append(vf_args + ["-c:v", "libx264", "-preset", "veryfast", "-crf", target_crf_str, "-threads", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M"])
            else:
                if use_nvenc:
                    enc_candidates.append(vf_args + ["-c:v", "h264_nvenc", "-preset", "p1", "-bf", "0", "-rc", "constqp", "-qp", "12", "-pix_fmt", "yuv420p", "-g", gop_str])
                enc_candidates.append(vf_args + ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-crf", "10", "-threads", "0", "-pix_fmt", "yuv420p", "-g", gop_str])
            for enc_args in enc_candidates:
                err_fh = None
                proc = None
                try:
                    err_fh = tempfile.TemporaryFile(mode="w+b")
                    cmd = [
                        "ffmpeg", "-y", "-nostdin", "-loglevel", "error",
                        "-f", "rawvideo", "-vcodec", "rawvideo",
                        "-pix_fmt", "bgr24", "-s", f"{self.w}x{self.h}",
                        "-r", f"{self.in_fps:.6f}", "-i", "pipe:0",
                    ] + enc_args + [self.filename]
                    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=err_fh)
                    if proc.poll() is None:
                        self._proc = proc
                        self._stderr_file = err_fh
                        break
                    err_fh.close()
                except Exception:
                    if err_fh is not None:
                        try:
                            err_fh.close()
                        except Exception:
                            pass
                    if proc is not None:
                        try:
                            proc.kill()
                        except Exception:
                            pass
            if self._proc is None:
                self._fallback = _ORIG_WRITER(filename, fourcc, self.in_fps, frame_size, *args, **kwargs)

        def _read_stderr_tail(self):
            if self._stderr_file is None:
                return ""
            try:
                self._stderr_file.seek(0)
                return self._stderr_file.read().decode("utf-8", errors="ignore")[-300:]
            except Exception:
                return ""

        def isOpened(self):
            if self._fallback is not None:
                return self._fallback.isOpened()
            return self._proc is not None and self._proc.poll() is None and self._error is None

        def write(self, frame):
            if self._fallback is not None:
                return self._fallback.write(frame)
            if self._error is not None or self._proc is None or self._proc.stdin is None:
                return
            if self._proc.poll() is not None:
                self._error = self._read_stderr_tail() or f"exit code {self._proc.returncode}"
                return
            if not frame.flags["C_CONTIGUOUS"]:
                frame = np.ascontiguousarray(frame)
            try:
                buf = frame.data if frame.dtype == np.uint8 else frame.astype(np.uint8, copy=False).data
                self._proc.stdin.write(buf)
            except (BrokenPipeError, OSError, ValueError) as exc:
                self._error = self._read_stderr_tail() or str(exc)
                try:
                    self._proc.stdin.close()
                except Exception:
                    pass

        def release(self):
            if self._closed:
                return
            self._closed = True
            if self._fallback is not None:
                self._fallback.release()
                return
            err_txt = self._error or ""
            if self._proc is not None:
                try:
                    if self._proc.stdin and not self._proc.stdin.closed:
                        self._proc.stdin.flush()
                        self._proc.stdin.close()
                except Exception:
                    pass
                try:
                    self._proc.wait(timeout=180)
                except subprocess.TimeoutExpired:
                    try:
                        self._proc.kill()
                        self._proc.wait(timeout=10)
                    except Exception:
                        pass
                    err_txt = err_txt or "timeout ao finalizar codificação"
                tail = self._read_stderr_tail()
                if self._stderr_file is not None:
                    try:
                        self._stderr_file.close()
                    except Exception:
                        pass
                    self._stderr_file = None
                if self._proc.returncode != 0 or err_txt:
                    detail = (err_txt or tail or f"exit code {self._proc.returncode}").strip()
                    raise RuntimeError(f"FFmpeg pipe writer encerrou com erro: {detail}")
            elif self._stderr_file is not None:
                try:
                    self._stderr_file.close()
                except Exception:
                    pass
                self._stderr_file = None

    cv2.VideoWriter = _FastPipeVideoWriter

sys.argv = ["inference_video.py"] + sys.argv[1:]
try:
    with open("inference_video.py", "r", encoding="utf-8", errors="ignore") as _inf_fh:
        _inf_src = _patch_rife_source(_inf_fh.read())
    _inf_ns = {"__name__": "__main__", "__file__": os.path.abspath("inference_video.py")}
    exec(compile(_inf_src, "inference_video.py", "exec"), _inf_ns)
finally:
    gc.collect()
    if torch.cuda.is_available():
        try:
            torch.cuda.empty_cache()
        except Exception:
            pass
"""
    with open(runner_path, "w", encoding="utf-8") as rf:
        rf.write(runner_code)
    return runner_path

def detect_uhd_flag():
    try:
        inf_path = os.path.join("Practical-RIFE", "inference_video.py")
        if os.path.exists(inf_path):
            with open(inf_path, "r", encoding="utf-8", errors="ignore") as fh:
                src = fh.read()
            if "--UHD" in src:
                return "--UHD"
            if "--uhd" in src:
                return "--uhd"
            if "--scale" in src:
                return "--scale=0.5"
    except Exception:
        pass
    return "--UHD"

def get_gpu_stats():
    now = time.time()
    if _gpu_stats_cache["ts"] > 0 and (now - _gpu_stats_cache["ts"]) < 4.0:
        return _gpu_stats_cache["val"]
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.used,memory.total", "--format=csv,noheader,nounits"],
            text=True,
            timeout=5
        ).strip().splitlines()[0]
        name, used, total = [p.strip() for p in out.split(",")]
        val = (name, int(used), int(total))
    except Exception:
        val = ("CPU Fallback (Ative GPU em Ambiente de Execução)", 0, 0)
    _gpu_stats_cache["ts"] = now
    _gpu_stats_cache["val"] = val
    return val

def parse_rate(rate_str):
    if not rate_str:
        return None
    txt = str(rate_str).strip()
    if "/" not in txt:
        try:
            v = float(txt)
            return v if 1.0 <= v <= 3840.0 else None
        except Exception:
            return None
    num, den = txt.split("/", 1)
    try:
        d = float(den)
        if d <= 0:
            return None
        v = float(num) / d
        return v if 1.0 <= v <= 3840.0 else None
    except Exception:
        return None

def probe_media(path):
    raw = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path],
        text=True
    )
    info = json.loads(raw)
    streams = info.get("streams", [])
    v_stream = next((s for s in streams if s.get("codec_type") == "video"), {})
    a_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)
    v_codec = (v_stream.get("codec_name") or "").lower()
    pix_fmt = (v_stream.get("pix_fmt") or "").lower()
    w = int(v_stream.get("width") or 0)
    h = int(v_stream.get("height") or 0)
    r_fps = parse_rate(v_stream.get("r_frame_rate"))
    avg_fps = parse_rate(v_stream.get("avg_frame_rate"))
    has_rotation = False
    tags = v_stream.get("tags") or {}
    if tags.get("rotate") not in (None, "", "0", 0):
        has_rotation = True
    for sd in (v_stream.get("side_data_list") or []):
        if sd.get("rotation") not in (None, 0, "0"):
            has_rotation = True
    audio_codec = (a_stream.get("codec_name") or "").lower() if a_stream else None
    dur_raw = v_stream.get("duration") or (info.get("format") or {}).get("duration")
    try:
        duration = float(dur_raw)
        if not math.isfinite(duration) or duration <= 0:
            duration = 0.0
    except Exception:
        duration = 0.0
    return {
        "v_codec": v_codec,
        "pix_fmt": pix_fmt,
        "width": w,
        "height": h,
        "r_fps": r_fps,
        "avg_fps": avg_fps,
        "time_base": str(v_stream.get("time_base") or ""),
        "has_rotation": has_rotation,
        "audio_codec": audio_codec,
        "duration": duration,
    }

def count_video_frames(path):
    for key in ("nb_read_packets", "nb_read_frames"):
        try:
            out = subprocess.check_output([
                "ffprobe", "-v", "error", "-select_streams", "v:0",
                "-count_packets", "-show_entries", f"stream={key}",
                "-of", "csv=p=0", path
            ], text=True).strip()
            if out.isdigit() and int(out) > 0:
                return int(out)
        except Exception:
            pass
    return 0

def run_ffmpeg(cmd, label):
    safe_cmd = [cmd[0], "-nostdin"] + cmd[1:] if len(cmd) > 1 and "-nostdin" not in cmd else cmd
    res = subprocess.run(safe_cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True)
    if res.returncode != 0:
        err_lines = [ln.strip() for ln in (res.stderr or "").splitlines() if ln.strip()]
        detail = " | ".join(err_lines[-4:])[:280] if err_lines else f"exit code {res.returncode}"
        raise RuntimeError(f"FFmpeg falhou em {label}: {detail}")

def run_ffmpeg_with_progress(cmd, label, total_dur_sec=0.0, progress_cb=None):
    full_cmd = [cmd[0], "-nostdin", "-progress", "pipe:1", "-nostats"] + cmd[1:]
    proc = subprocess.Popen(
        full_cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        text=True,
        bufsize=1,
    )
    progress_keys = {
        "frame", "fps", "stream_0_0_q", "bitrate", "total_size",
        "out_time_us", "out_time_ms", "out_time", "dup_frames",
        "drop_frames", "speed", "progress"
    }
    tail_lines = []
    cur_frame = 0
    cur_out_us = 0
    cur_fps = 0.0
    last_cb = 0.0
    for raw_line in proc.stdout:
        ln = raw_line.strip()
        if not ln:
            continue
        if "=" in ln and not ln.startswith("["):
            k, v = ln.split("=", 1)
            k_clean = k.strip()
            v_clean = v.strip()
            if k_clean in progress_keys:
                if k_clean == "frame" and v_clean.isdigit():
                    cur_frame = int(v_clean)
                elif k_clean == "fps":
                    try:
                        cur_fps = float(v_clean)
                    except Exception:
                        pass
                elif k_clean in ("out_time_us", "out_time_ms") and v_clean.lstrip("-").isdigit():
                    cur_out_us = max(0, int(v_clean))
                elif k_clean == "progress":
                    now = time.time()
                    if progress_cb and (now - last_cb >= 1.2 or v_clean == "end"):
                        last_cb = now
                        frac = 0.0
                        if total_dur_sec > 0 and cur_out_us > 0:
                            frac = max(0.0, min(1.0, (cur_out_us / 1_000_000.0) / total_dur_sec))
                        progress_cb(frac, cur_frame, cur_fps)
                continue
        tail_lines.append(ln)
        if len(tail_lines) > 25:
            tail_lines.pop(0)
    proc.wait()
    if proc.returncode != 0:
        detail = " | ".join(tail_lines[-4:])[:280] if tail_lines else f"exit code {proc.returncode}"
        raise RuntimeError(f"FFmpeg falhou em {label}: {detail}")

def build_audio_args(raw_in, a_codec, out_ext, use_audio, codec="h264", trim_start=0.0, trim_dur=0.0, is_trimmed=False):
    if out_ext == "gif" or not use_audio or not a_codec:
        return ["-an"]
    if is_trimmed:
        ss_args = ["-ss", f"{max(0.0, float(trim_start)):.3f}"] if trim_start and float(trim_start) > 0 else []
        t_args = ["-t", f"{max(0.1, float(trim_dur)):.3f}"] if trim_dur and float(trim_dur) > 0 else []
        a_enc = ["-c:a", "pcm_s16le", "-ac", "2"] if (out_ext == "mov" and codec == "prores") else ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]
        return ss_args + ["-i", raw_in] + t_args + ["-map", "0:v:0", "-map", "1:a:0"] + a_enc + ["-shortest"]
    if out_ext == "mp4" or codec != "prores":
        if a_codec in ("aac", "mp3", "ac3", "eac3") or (out_ext == "mov" and a_codec in ("pcm_s16le", "pcm_s24le")):
            return ["-i", raw_in, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "copy"]
        return ["-i", raw_in, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "192k", "-ac", "2"]
    if a_codec in ("pcm_s16le", "pcm_s24le", "aac"):
        return ["-i", raw_in, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "copy"]
    return ["-i", raw_in, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "pcm_s16le", "-ac", "2"]

def build_final_video_candidates(codec, crf, target_fps=60):
    if codec == "gif":
        fps_prefix = "fps=50," if float(target_fps) > 50 else ""
        return [("GIF PaletteGen", ["-vf", f"{fps_prefix}split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3", "-loop", "0"])]
    fps_val = float(target_fps) if target_fps else 60.0
    fps_arg = f"{fps_val:.6f}".rstrip("0").rstrip(".")
    if codec == "prores":
        return [("CPU ProRes", ["-vsync", "cfr", "-r", fps_arg, "-c:v", "prores_ks", "-profile:v", "2", "-threads", "0"])]
    gop_str = str(max(12, min(60, int(round(fps_val * 0.5)))))
    candidates = []
    if codec == "hevc":
        if has_nvenc_encoder():
            candidates.append(("NVENC HEVC", ["-vsync", "cfr", "-r", fps_arg, "-c:v", "hevc_nvenc", "-preset", "p1", "-rc", "vbr", "-cq", str(crf), "-b:v", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-maxrate", "45M", "-bufsize", "90M", "-tag:v", "hvc1"]))
        candidates.append(("CPU x265", ["-vsync", "cfr", "-r", fps_arg, "-c:v", "libx265", "-crf", str(crf), "-preset", "veryfast", "-threads", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-maxrate", "45M", "-bufsize", "90M", "-tag:v", "hvc1"]))
        return candidates
    if has_nvenc_encoder():
        candidates.append(("NVENC H.264", ["-vsync", "cfr", "-r", fps_arg, "-c:v", "h264_nvenc", "-preset", "p2", "-rc", "vbr", "-cq", str(crf), "-b:v", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M"]))
    candidates.append(("CPU x264", ["-vsync", "cfr", "-r", fps_arg, "-c:v", "libx264", "-crf", str(crf), "-preset", "veryfast", "-threads", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M"]))
    return candidates

def create_seamless_loop_bridge_part(parts_list, fps_str_val, exp_val, target_fps_val, model_dir_abs, fp16_opt, uhd_opt, target_codec, target_crf, use_nvenc, out_w, out_h, log_cb=None, target_timescale=None):
    import cv2
    import numpy as np

    if not parts_list:
        return 0

    def _read_first_frame(path):
        cap = cv2.VideoCapture(path)
        try:
            ok, frame = cap.read()
            return frame if ok and frame is not None else None
        finally:
            cap.release()

    def _read_last_frame(path):
        cap = cv2.VideoCapture(path)
        last_f = None
        try:
            total_f = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
            if total_f > 12:
                cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, total_f - 12))
            while True:
                ok, frame = cap.read()
                if not ok or frame is None:
                    break
                last_f = frame
            if last_f is None and total_f > 0:
                cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                while True:
                    ok, frame = cap.read()
                    if not ok or frame is None:
                        break
                    last_f = frame
            return last_f
        finally:
            cap.release()

    first_frame = _read_first_frame(parts_list[0])
    last_frame = _read_last_frame(parts_list[-1])
    if first_frame is None or last_frame is None:
        if log_cb:
            log_cb("Aviso loop contínuo: não foi possível ler extremos do vídeo — seguindo sem quadros extras.", "warn")
        return 0
    if first_frame.shape != last_frame.shape:
        last_frame = cv2.resize(last_frame, (first_frame.shape[1], first_frame.shape[0]), interpolation=cv2.INTER_AREA)

    mean_diff = float(np.mean(np.abs(last_frame.astype(np.int16) - first_frame.astype(np.int16))))
    if mean_diff < 0.35:
        if log_cb:
            log_cb("Loop contínuo: quadro final e inicial já coincidem perfeitamente — nenhum quadro extra necessário.", "info")
        return 0

    if mean_diff <= 8.0:
        bridge_exp = max(int(exp_val), 2)
    elif mean_diff <= 28.0:
        bridge_exp = min(5, max(int(exp_val) + 1, 3))
    else:
        bridge_exp = min(5, max(int(exp_val) + 2, 4))
    expected_mid = (2 ** bridge_exp) - 1
    if log_cb:
        log_cb(f"Loop contínuo: gerando {expected_mid} quadro(s) de transição por IA (fim -> início, Δ={mean_diff:.1f})...", "info")

    bridge_in_png0 = "loop_bridge_0.png"
    bridge_in_png1 = "loop_bridge_1.png"
    bridge_in_mp4 = "loop_bridge_in.mp4"
    bridge_rife_mp4 = "loop_bridge_rife.mp4"
    bridge_part_out = "parts_out/interp_zzzz_loop.mp4"
    try:
        cv2.imwrite(bridge_in_png0, last_frame)
        cv2.imwrite(bridge_in_png1, first_frame)
        run_ffmpeg([
            "ffmpeg", "-y", "-framerate", str(fps_str_val),
            "-i", "loop_bridge_%d.png",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "4",
            "-pix_fmt", "yuv420p", bridge_in_mp4
        ], "preparar par de quadros do loop contínuo")

        abs_in = os.path.abspath(bridge_in_mp4)
        abs_out = os.path.abspath(bridge_rife_mp4)
        cur_fp16 = fp16_opt
        cur_uhd = uhd_opt
        rife_ok = False
        last_err = ""
        for _ in range(3):
            if os.path.exists(abs_out):
                os.remove(abs_out)
            cmd = [
                sys.executable, "_fluxo_rife_runner.py",
                f"--exp={bridge_exp}",
                f"--fps={max(1, int(round(target_fps_val)))}",
                f"--model={model_dir_abs}",
                f"--video={abs_in}",
                f"--output={abs_out}",
            ]
            if cur_fp16:
                cmd.append(cur_fp16)
            if cur_uhd:
                cmd.append(cur_uhd)
            sub_env = os.environ.copy()
            sub_env["FLUXO_SCENE_CUT_SSIM"] = "0"
            sub_env["FLUXO_DISABLE_PIPE_WRITER"] = "1"
            res = subprocess.run(cmd, cwd="Practical-RIFE", env=sub_env, capture_output=True, text=True)
            if res.returncode == 0 and os.path.exists(abs_out) and os.path.getsize(abs_out) > 0:
                rife_ok = True
                break
            last_err = (res.stderr or res.stdout or "")[-220:]
            if not cur_uhd and ("out of memory" in last_err.lower() or "cuda" in last_err.lower()):
                cur_uhd = detect_uhd_flag()
                continue
            if cur_fp16:
                cur_fp16 = ""
                continue
            break

        if not rife_ok:
            if log_cb:
                log_cb(f"Aviso loop contínuo: IA não concluiu ponte ({last_err.strip() or 'erro'}) — seguindo sem quadros extras.", "warn")
            return 0

        cap = cv2.VideoCapture(abs_out)
        gen_frames = []
        try:
            while True:
                ok, frm = cap.read()
                if not ok or frm is None:
                    break
                gen_frames.append(frm)
        finally:
            cap.release()

        if len(gen_frames) >= 1 + expected_mid:
            mid_frames = gen_frames[1 : 1 + expected_mid]
        elif len(gen_frames) > 2:
            mid_frames = gen_frames[1:-1]
        else:
            mid_frames = []

        if not mid_frames:
            return 0

        bh, bw = mid_frames[0].shape[:2]
        if int(out_w) > 0 and int(out_h) > 0 and (bw != int(out_w) or bh != int(out_h)):
            mid_frames = [cv2.resize(f, (int(out_w), int(out_h)), interpolation=cv2.INTER_AREA) for f in mid_frames]
            bw, bh = int(out_w), int(out_h)

        fps_arg = f"{float(target_fps_val):.6f}"
        gop_arg = str(max(12, min(60, int(round(float(target_fps_val) * 0.5)))))
        ts_args = ["-video_track_timescale", str(int(target_timescale))] if target_timescale and int(target_timescale) > 0 else []
        base_ff = [
            "ffmpeg", "-y", "-nostdin", "-loglevel", "error",
            "-f", "rawvideo", "-vcodec", "rawvideo", "-pix_fmt", "bgr24",
            "-s", f"{bw}x{bh}", "-r", fps_arg, "-i", "pipe:0", "-an",
        ]
        codecs_to_try = []
        if use_nvenc and target_codec != "hevc":
            codecs_to_try.append([
                "-c:v", "h264_nvenc", "-preset", "p2", "-rc", "vbr", "-cq", str(target_crf), "-b:v", "0",
                "-pix_fmt", "yuv420p", "-g", gop_arg, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M", "-vsync", "cfr", "-r", fps_arg
            ] + ts_args + [bridge_part_out])
        codecs_to_try.append([
            "-c:v", "libx264", "-preset", "veryfast", "-crf", str(target_crf), "-threads", "0",
            "-pix_fmt", "yuv420p", "-g", gop_arg, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M", "-vsync", "cfr", "-r", fps_arg
        ] + ts_args + [bridge_part_out])

        encoded = False
        for c_args in codecs_to_try:
            proc = subprocess.Popen(base_ff + c_args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            try:
                for frm in mid_frames:
                    proc.stdin.write(frm.tobytes())
                proc.stdin.close()
                proc.communicate(timeout=60)
                if proc.returncode == 0 and os.path.exists(bridge_part_out) and os.path.getsize(bridge_part_out) > 0:
                    encoded = True
                    break
            except Exception:
                proc.kill()
                proc.wait()
        if not encoded:
            if os.path.exists(bridge_part_out):
                os.remove(bridge_part_out)
            if log_cb:
                log_cb("Aviso loop contínuo: falha ao codificar transição — seguindo sem quadros extras.", "warn")
            return 0
        if log_cb:
            log_cb(f"Loop contínuo concluído: +{len(mid_frames)} quadro(s) conectando o fim ao início.", "info")
        return len(mid_frames)
    finally:
        for tmp_p in (bridge_in_png0, bridge_in_png1, bridge_in_mp4, bridge_rife_mp4):
            try:
                if os.path.exists(tmp_p):
                    os.remove(tmp_p)
            except Exception:
                pass

def render_colab_ui(stage_label, pct, cur_frame, tot_frames, fps_now, eta, gpu_name, vram_used, vram_total, cur_part=None, tot_parts=None, force=False):
    global _last_ui_draw
    now = time.time()
    if not force and (now - _last_ui_draw) < 0.75:
        return
    _last_ui_draw = now
    if clear_output is not None:
        clear_output(wait=True)
    filled = int(max(0, min(30, round((pct / 100.0) * 30))))
    bar = "█" * filled + "░" * (30 - filled)
    part_txt = f" | Parte {cur_part}/{tot_parts}" if (tot_parts and tot_parts > 1) else ""
    eta_txt = f"{eta}s" if eta is not None else "—"
    vram_txt = f"{vram_used}/{vram_total} MB" if vram_total > 0 else "N/A"
    print("=" * 72)
    print(f"  FluxoFrame GPU  |  Vídeo: {JOB_TITLE} ({ORIG_FILENAME})")
    print(f"  GPU: {gpu_name}  |  VRAM: {vram_txt}")
    print("-" * 72)
    print(f"  Etapa : {stage_label}{part_txt}")
    print(f"  [{bar}] {pct:5.1f}%")
    print(f"  Quadros: {cur_frame:,} / {tot_frames:,}  |  Velocidade: {fps_now:.1f} fps  |  ETA: {eta_txt}")
    if _colab_log_history:
        print("-" * 72)
        for ln in _colab_log_history[-14:]:
            print(f"  {ln}")
    print("=" * 72)
    sys.stdout.flush()

class JobCanceledError(Exception):
    pass

def report(stage, pct, current_frame=0, total_frames=${job.totalTargetFrames}, proc_fps=0.0, eta=None, log=None, level="info", status="running", cur_part=None, tot_parts=None, source_fps=None, error_message=None, force_ui=False, heartbeat_only=False, result_drive_id=None, result_file_name=None, result_size_bytes=None):
    global _last_progress_log_ts, _last_http_report_ts, _last_sent_log_line, _state_seq
    if _remote_cancel_requested and status == "running":
        raise JobCanceledError("Interpolação cancelada pelo usuário no site.")
    gpu_name, vram_used, vram_total = get_gpu_stats()
    stage_names = {
        "connecting_gpu": "Conectando GPU",
        "downloading_source": "Baixando vídeo",
        "installing_rife": "Preparando IA",
        "extracting_frames": "Normalizando e segmentando vídeo",
        "interpolating": "Interpolando quadros na GPU",
        "encoding_video": "Unindo partes e codificando",
        "uploading_result": "Enviando vídeo pronto ao site",
        "completed": "Concluído!",
        "error": "Erro no processamento",
    }
    stage_label = stage_names.get(stage, stage)
    part_txt = f" (Parte {cur_part}/{tot_parts})" if (tot_parts and tot_parts > 1) else ""
    eta_txt = f"{eta}s" if eta is not None else "—"
    vram_txt = f"{vram_used}/{vram_total} MB" if vram_total > 0 else "N/A"
    now_ts = time.time()
    effective_log = log
    should_post_http = True
    with _report_lock:
        if source_fps is not None:
            _hb_state["source_fps"] = round(float(source_fps), 2)
        if result_drive_id:
            _hb_state["result_drive_id"] = str(result_drive_id)
        if result_file_name:
            _hb_state["result_file_name"] = str(result_file_name)
        if result_size_bytes is not None:
            _hb_state["result_size_bytes"] = int(result_size_bytes)

        if not heartbeat_only and status == "running":
            _hb_state["stage"] = stage
            _hb_state["pct"] = pct
            _hb_state["cur_frame"] = current_frame
            _hb_state["tot_frames"] = total_frames
            _hb_state["fps"] = proc_fps
            _hb_state["eta"] = eta
            _hb_state["cur_part"] = cur_part
            _hb_state["tot_parts"] = tot_parts
        elif status in ("completed", "error"):
            _hb_state["active"] = False
        if not heartbeat_only and not effective_log and (now_ts - _last_progress_log_ts) >= 2.0:
            effective_log = f"[{JOB_TITLE} · {ORIG_FILENAME}] {stage_label}{part_txt}: {pct:.1f}% · {int(current_frame):,}/{int(total_frames):,} quadros · {float(proc_fps):.1f} fps · ETA {eta_txt} · {gpu_name} ({vram_txt})"
            _last_progress_log_ts = now_ts
        if effective_log and effective_log != _last_sent_log_line:
            _last_sent_log_line = effective_log
            stamp = time.strftime("%H:%M:%S")
            _colab_log_history.append(f"{stamp} {effective_log}")
            if len(_colab_log_history) > 120:
                del _colab_log_history[:-120]
        else:
            effective_log = None

        _state_seq += 1
        if effective_log:
            _state_logs.append({"seq": _state_seq, "level": level, "message": effective_log})
            if len(_state_logs) > 40:
                del _state_logs[:-40]

        state_snapshot = {
            "seq": _state_seq,
            "status": status,
            "stage": stage,
            "progressPercent": round(float(pct), 1),
            "currentFrame": int(current_frame),
            "totalTargetFrames": int(total_frames),
            "processingFps": round(float(proc_fps), 1),
            "etaSeconds": eta,
            "gpuName": gpu_name,
            "vramUsedMb": vram_used,
            "vramTotalMb": vram_total,
            "sourceFps": _hb_state.get("source_fps"),
            "currentPart": int(cur_part) if cur_part is not None else None,
            "totalParts": int(tot_parts) if tot_parts is not None else None,
            "errorMessage": str(error_message)[:400] if error_message else None,
            "resultDriveFileId": _hb_state.get("result_drive_id"),
            "resultFileName": _hb_state.get("result_file_name"),
            "resultSizeBytes": _hb_state.get("result_size_bytes"),
            "logs": list(_state_logs),
            "updatedAtMs": int(now_ts * 1000),
        }
        try:
            _tmp_state = f"{STATE_FILE}.tmp"
            with open(_tmp_state, "w", encoding="utf-8") as _sf:
                json.dump(state_snapshot, _sf, ensure_ascii=False)
            os.replace(_tmp_state, STATE_FILE)
        except Exception:
            pass

        if status == "running" and not heartbeat_only and not force_ui and not effective_log and (now_ts - _last_http_report_ts) < 1.25:
            should_post_http = False
        else:
            _last_http_report_ts = now_ts
        render_colab_ui(
            stage_label, pct, current_frame, total_frames, proc_fps, eta,
            gpu_name, vram_used, vram_total, cur_part, tot_parts, force=force_ui or bool(effective_log)
        )
    if not should_post_http:
        return
    payload = {
        "token": JOB_TOKEN,
        "status": status,
        "stage": stage,
        "progressPercent": round(float(pct), 1),
        "currentFrame": int(current_frame),
        "totalTargetFrames": int(total_frames),
        "processingFps": round(float(proc_fps), 1),
        "etaSeconds": eta,
        "gpuName": gpu_name,
        "vramUsedMb": vram_used,
        "vramTotalMb": vram_total,
    }
    if source_fps is not None:
        payload["sourceFps"] = round(float(source_fps), 2)
    if cur_part is not None:
        payload["currentPart"] = int(cur_part)
    if tot_parts is not None:
        payload["totalParts"] = int(tot_parts)
    if error_message:
        payload["errorMessage"] = str(error_message)[:400]
    if effective_log:
        payload["logMessage"] = effective_log
        payload["logLevel"] = level
    if status == "running" and not force_ui and not heartbeat_only:
        _enqueue_async_http(f"{API_BASE}/api/jobs/{JOB_ID}/progress", payload)
        return
    with _async_http_lock:
        _async_http_pending = None
    max_attempts = 3 if status in ("completed", "error") else 1
    req_timeout = 20 if status in ("completed", "error") else 10
    for attempt_idx in range(max_attempts):
        try:
            r = _http_session.post(f"{API_BASE}/api/jobs/{JOB_ID}/progress", json=payload, timeout=req_timeout)
            if r.status_code == 404:
                break
            r.raise_for_status()
            try:
                if status == "running" and r.json().get("canceled"):
                    raise JobCanceledError("Interpolação cancelada pelo usuário no site.")
            except ValueError:
                pass
            break
        except JobCanceledError:
            raise
        except Exception as exc:
            if attempt_idx + 1 >= max_attempts:
                print("Aviso ao enviar progresso:", exc)
            else:
                time.sleep(1.5)

def _heartbeat_loop():
    while _hb_state["active"]:
        time.sleep(5.0)
        if not _hb_state["active"]:
            break
        if _last_http_report_ts > 0 and (time.time() - _last_http_report_ts) >= 20.0:
            try:
                with _report_lock:
                    snap = dict(_hb_state)
                if not snap.get("active"):
                    break
                report(
                    snap["stage"], snap["pct"], snap["cur_frame"], snap["tot_frames"],
                    snap["fps"], snap["eta"], cur_part=snap["cur_part"], tot_parts=snap["tot_parts"],
                    force_ui=True, heartbeat_only=True
                )
            except JobCanceledError:
                _hb_state["active"] = False
                break
            except Exception:
                pass

try:
    _hb_state["active"] = True
    threading.Thread(target=_heartbeat_loop, daemon=True).start()
    report("connecting_gpu", 5, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Conectado ao Google Colab. Iniciando preparo rápido em paralelo...", force_ui=True)
    def _download_source_task():
        ${sourceStep.split('\n').join('\n        ')}

    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as prep_pool:
        fut_rife = prep_pool.submit(ensure_rife_repo_and_weights)
        fut_deps = prep_pool.submit(ensure_python_deps)
        if ${job.sourceDriveFileId || job.hasUploadedSource ? 'True' : 'False'}:
            fut_src = prep_pool.submit(_download_source_task)
            fut_src.result()
        else:
            _download_source_task()
        report("installing_rife", 18, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Finalizando preparo de IA e dependências (${job.engine})...", force_ui=True)
        train_log_dir = fut_rife.result()
        fut_deps.result()

    if UHD_ENABLED:
        UHD_FLAG = detect_uhd_flag()

    cuda_info = probe_torch_cuda()
    torch_cuda_ok = bool(cuda_info.get("cuda"))
    nvenc_ok = has_nvenc_encoder()
    fp16_flag = detect_rife_fp16_flag() if torch_cuda_ok else ""
    ensure_rife_turbo_runner()
    _, _, vram_total_mb = get_gpu_stats()

    if has_nvidia_gpu() and not torch_cuda_ok:
        report(
            "installing_rife", 19,
            log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Aviso: GPU detectada, mas PyTorch CUDA respondeu False ({cuda_info.get('error') or cuda_info.get('torch')}).",
            level="warn", force_ui=True
        )

    meta = probe_media(RAW_INPUT)
    r_fps_safe = None if (ORIG_EXT == ".gif" and not meta["avg_fps"] and meta["r_fps"] and meta["r_fps"] >= 99.0) else meta["r_fps"]
    base_fps = meta["avg_fps"] or r_fps_safe or float(FALLBACK_FPS)
    detected_fps = round(base_fps, 2)
    fps_str = f"{base_fps:.3f}".rstrip("0").rstrip(".")
    if TARGET_MODE == "fps" and float(TARGET_FPS) >= 1.0:
        target_fps_calc = float(TARGET_FPS)
        desired_mult = max(0.1, target_fps_calc / max(0.1, base_fps))
    else:
        desired_mult = max(0.1, float(MULTIPLIER_VAL))
        target_fps_calc = base_fps * desired_mult
    exp_calc = 0 if desired_mult <= 1.001 else max(1, min(4, int(math.ceil(math.log2(desired_mult)))))
    rife_in_fps = base_fps * (2 ** exp_calc)
    target_fps_str = f"{target_fps_calc:.6f}".rstrip("0").rstrip(".")
    scene_cut_ssim = round(max(0.05, min(0.18, 0.24 - float(SCENE_THRESHOLD) * 0.35)), 3) if SCENE_DETECTION else 0.0
    is_cfr = not (meta["r_fps"] and meta["avg_fps"] and abs(meta["r_fps"] - meta["avg_fps"]) > 0.25)
    raw_dur = meta["duration"] if meta["duration"] > 0 else float(${job.durationSec})
    eff_start = max(0.0, float(TRIM_START_SEC)) if TRIM_START_SEC is not None else 0.0
    if raw_dur > 0.2:
        eff_start = min(eff_start, max(0.0, raw_dur - 0.1))
    eff_end = float(TRIM_END_SEC) if TRIM_END_SEC is not None else raw_dur
    if raw_dur > 0 and eff_end > 0:
        eff_end = min(raw_dur, eff_end)
    if (TRIM_START_SEC is not None or TRIM_END_SEC is not None) and eff_end <= eff_start + 0.05:
        eff_end = raw_dur if raw_dur > eff_start + 0.05 else eff_start + 0.5
    is_trimmed = (eff_start > 0.02) or (raw_dur > 0 and eff_end > 0 and eff_end < raw_dur - 0.05)
    norm_dur = max(0.1, round(eff_end - eff_start, 3)) if is_trimmed else raw_dur
    est_norm_frames = max(1, int(round(norm_dur * base_fps)))
    est_out_frames = max(1, int(round(est_norm_frames * desired_mult)))

    if not UHD_FLAG and (meta["width"] * meta["height"] >= int(3840 * 2160 * 0.85)):
        UHD_FLAG = detect_uhd_flag()
        report("extracting_frames", 21, 0, est_out_frames, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Vídeo 4K detectado ({meta['width']}x{meta['height']}) — ativando {UHD_FLAG} automaticamente para proteger a VRAM.", source_fps=detected_fps, force_ui=True)

    cpu_cores_count = os.cpu_count() or 2
    can_parallel_gpu = torch_cuda_ok and (vram_total_mb >= 20000 or (vram_total_mb >= 11000 and cpu_cores_count >= 4))
    effective_chunk_sec = CHUNK_SECONDS
    if (
        effective_chunk_sec <= 0
        and (meta["width"] * meta["height"]) < int(3840 * 2160 * 0.85)
        and est_norm_frames >= 90
        and ((can_parallel_gpu and norm_dur >= 16.0) or norm_dur >= 90.0)
    ):
        effective_chunk_sec = max(12, int(math.ceil(norm_dur / 4))) if can_parallel_gpu else 45

    shutil.rmtree("parts_in", ignore_errors=True)
    shutil.rmtree("parts_out", ignore_errors=True)
    os.makedirs("parts_in", exist_ok=True)
    os.makedirs("parts_out", exist_ok=True)

    fast_copy_ok = (
        ORIG_EXT in (".mp4", ".m4v", ".mov")
        and meta["v_codec"] == "h264"
        and meta["pix_fmt"] == "yuv420p"
        and meta["width"] > 0 and meta["height"] > 0
        and meta["width"] % 2 == 0 and meta["height"] % 2 == 0
        and is_cfr
        and not meta["has_rotation"]
        and not is_trimmed
    )

    if fast_copy_ok:
        report("extracting_frames", 23, 0, est_out_frames, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Segmentando {ORIG_EXT.upper()} sem recodificar ({meta['width']}x{meta['height']} @ {detected_fps} fps)...", source_fps=detected_fps, force_ui=True)
        if effective_chunk_sec > 0:
            run_ffmpeg([
                "ffmpeg", "-y", "-i", RAW_INPUT, "-map", "0:v:0",
                "-c:v", "copy", "-an", "-avoid_negative_ts", "make_zero", "-f", "segment",
                "-segment_time", str(effective_chunk_sec), "-reset_timestamps", "1",
                "parts_in/part_%04d.mp4"
            ], "segmentar MP4")
        else:
            run_ffmpeg([
                "ffmpeg", "-y", "-i", RAW_INPUT, "-map", "0:v:0",
                "-c:v", "copy", "-an", "-avoid_negative_ts", "make_zero", "parts_in/part_0000.mp4"
            ], "preparar MP4")
    else:
        trim_msg = f" · trecho cortado {eff_start:.2f}s → {eff_end:.2f}s ({norm_dur:.2f}s)" if is_trimmed else ""
        report("extracting_frames", 22, 0, est_out_frames, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Normalizando {ORIG_EXT.upper()} ({meta['v_codec'] or '?'}/{meta['pix_fmt'] or '?'}, {meta['width']}x{meta['height']} @ {detected_fps} fps{trim_msg}) para H.264 CFR 8-bit...", source_fps=detected_fps, force_ui=True)
        gop = max(2, int(round(base_fps * 2)))
        norm_tail = ["-f", "segment", "-segment_time", str(effective_chunk_sec), "-reset_timestamps", "1", "parts_in/part_%04d.mp4"] if effective_chunk_sec > 0 else ["parts_in/part_0000.mp4"]
        ss_prefix = ["-ss", f"{eff_start:.3f}"] if (is_trimmed and eff_start > 0) else []
        t_suffix = ["-t", f"{norm_dur:.3f}"] if is_trimmed else []
        norm_base = [
            "ffmpeg", "-y", *ss_prefix, "-i", RAW_INPUT, *t_suffix, "-map", "0:v:0", "-an",
            "-vf", "setsar=1,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
            "-vsync", "cfr", "-r", fps_str,
        ]
        last_norm_log_ts = [0.0]
        def _on_norm_progress(frac, f_cur, f_fps):
            pct_now = 22.0 + frac * 5.0
            norm_pct = min(100, int(round(frac * 100)))
            now_n = time.time()
            norm_log = None
            if (now_n - last_norm_log_ts[0]) >= 3.0 or frac >= 0.99:
                last_norm_log_ts[0] = now_n
                norm_log = f"[{JOB_TITLE} · {ORIG_FILENAME}] Normalizando vídeo de entrada antes da GPU: {norm_pct}%"
            report("extracting_frames", pct_now, 0, est_out_frames, 0.0, None, log=norm_log, source_fps=detected_fps)

        norm_done = False
        if nvenc_ok:
            nvenc_cmd = norm_base + [
                "-c:v", "h264_nvenc", "-preset", "p1", "-rc", "vbr", "-cq", "14", "-b:v", "0",
                "-pix_fmt", "yuv420p", "-g", str(gop), "-keyint_min", str(gop)
            ] + norm_tail
            try:
                run_ffmpeg_with_progress(nvenc_cmd, "normalizar via GPU NVENC", norm_dur, _on_norm_progress)
                norm_done = True
            except Exception as nv_err:
                for leftover in glob.glob("parts_in/part_*.mp4"):
                    os.remove(leftover)
                report("extracting_frames", 22, 0, est_out_frames, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Aviso NVENC ({nv_err}) — alternando para CPU libx264...", level="warn", source_fps=detected_fps, force_ui=True)
        if not norm_done:
            cpu_cmd = norm_base + [
                "-c:v", "libx264", "-preset", "superfast", "-crf", "12", "-threads", "0",
                "-pix_fmt", "yuv420p", "-g", str(gop), "-keyint_min", str(gop), "-sc_threshold", "0"
            ] + norm_tail
            run_ffmpeg_with_progress(cpu_cmd, "normalizar e segmentar vídeo", norm_dur, _on_norm_progress)

    raw_parts = sorted(glob.glob("parts_in/part_*.mp4"))
    parts = []
    for p in raw_parts:
        fc = count_video_frames(p)
        if fc <= 0:
            os.remove(p)
            continue
        if fc < 4 and len(parts) > 0:
            prev_p = parts[-1]
            merged_tmp = prev_p + ".merged.mp4"
            with open("merge_pair.txt", "w") as mf:
                mf.write(f"file '{os.path.abspath(prev_p)}'\\n")
                mf.write(f"file '{os.path.abspath(p)}'\\n")
            run_ffmpeg(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", "merge_pair.txt", "-c", "copy", merged_tmp], "unir trecho curto")
            os.replace(merged_tmp, prev_p)
            os.remove(p)
        else:
            parts.append(p)
    if os.path.exists("merge_pair.txt"):
        os.remove("merge_pair.txt")
    if len(parts) >= 2 and count_video_frames(parts[0]) < 4:
        merged_head = parts[1] + ".head_merged.mp4"
        with open("merge_pair.txt", "w") as mf:
            mf.write(f"file '{os.path.abspath(parts[0])}'\\n")
            mf.write(f"file '{os.path.abspath(parts[1])}'\\n")
        run_ffmpeg(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", "merge_pair.txt", "-c", "copy", merged_head], "unir trecho inicial curto")
        os.replace(merged_head, parts[1])
        os.remove(parts[0])
        parts.pop(0)
        if os.path.exists("merge_pair.txt"):
            os.remove("merge_pair.txt")
    if not parts:
        raise RuntimeError("Nenhum quadro de vídeo válido encontrado no arquivo enviado.")

    part_frame_counts = [max(1, count_video_frames(p)) for p in parts]
    total_in_frames = sum(part_frame_counts)
    total_out_frames = max(1, int(round(total_in_frames * desired_mult)))
    total_parts = max(1, len(parts))
    gpu_workers = compute_gpu_workers(torch_cuda_ok, vram_total_mb, meta["width"], meta["height"], total_parts)
    part_done_in = [0] * total_parts
    part_progress_lock = threading.Lock()
    start_ts = time.time()
    abs_model_dir = os.path.abspath(train_log_dir)

    turbo_tags = [
        f"PyTorch CUDA ({cuda_info.get('name') or 'GPU'})" if torch_cuda_ok else "CPU",
        f"{meta['width']}x{meta['height']}",
        "FP16 Tensor Cores" if fp16_flag else "FP32",
        "NVENC Pipe" if nvenc_ok else "x264 Pipe",
        f"{gpu_workers} worker(s) em paralelo",
    ]
    report(
        "interpolating", 28, 0, total_out_frames,
        log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Modo Turbo ativado: {' · '.join(turbo_tags)} ({total_parts} parte(s) → {target_fps_calc:.2f} fps).",
        cur_part=1, tot_parts=total_parts, force_ui=True
    )

    def _run_part(idx, part_path):
        part_out = f"parts_out/interp_{idx:04d}.mp4"
        part_in_frames = part_frame_counts[idx - 1]

        if part_in_frames < 2 or exp_calc == 0:
            run_ffmpeg([
                "ffmpeg", "-y", "-i", part_path, "-an",
                "-vf", f"fps={target_fps_str}",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", str(TARGET_CRF),
                "-pix_fmt", "yuv420p", "-bf", "0", part_out
            ], f"ajustar trecho {idx} para {target_fps_str} fps")
            with part_progress_lock:
                part_done_in[idx - 1] = part_in_frames
            return

        abs_part_in = os.path.abspath(part_path)
        abs_part_out = os.path.abspath(part_out)
        local_uhd = UHD_FLAG
        local_fp16 = fp16_flag
        disable_pipe = False

        for attempt in range(3):
            cmd = [
                sys.executable, "_fluxo_rife_runner.py",
                f"--exp={exp_calc}",
                f"--fps={max(1, int(round(rife_in_fps)))}",
                f"--model={abs_model_dir}",
                f"--video={abs_part_in}",
                f"--output={abs_part_out}",
            ]
            if local_fp16:
                cmd.append(local_fp16)
            if local_uhd:
                cmd.append(local_uhd)

            sub_env = os.environ.copy()
            sub_env["FLUXO_USE_NVENC"] = "1" if nvenc_ok else "0"
            sub_env["FLUXO_TARGET_CODEC"] = OUTPUT_CODEC
            sub_env["FLUXO_TARGET_CRF"] = str(TARGET_CRF)
            sub_env["FLUXO_PIPE_IN_FPS"] = f"{rife_in_fps:.6f}"
            sub_env["FLUXO_TARGET_FPS"] = f"{target_fps_calc:.6f}"
            sub_env["FLUXO_SCENE_CUT_SSIM"] = str(scene_cut_ssim)
            if disable_pipe:
                sub_env["FLUXO_DISABLE_PIPE_WRITER"] = "1"

            proc = subprocess.Popen(cmd, cwd="Practical-RIFE", env=sub_env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
            line_q = queue.Queue(maxsize=256)
            def _drain_stdout(p_out, q_out):
                try:
                    for raw_ln in p_out:
                        q_out.put(raw_ln)
                except Exception:
                    pass
                finally:
                    q_out.put(None)
            threading.Thread(target=_drain_stdout, args=(proc.stdout, line_q), daemon=True).start()

            tail_lines = []
            last_activity_ts = time.time()
            last_hb_ts = time.time()
            stalled = False
            while True:
                try:
                    line = line_q.get(timeout=2.0)
                except queue.Empty:
                    now_loop = time.time()
                    if proc.poll() is not None:
                        break
                    if (now_loop - last_activity_ts) > 180.0:
                        stalled = True
                        tail_lines.append("pipe writer watchdog: processo sem progresso por 180s")
                        try:
                            proc.kill()
                        except Exception:
                            pass
                        break
                    if (now_loop - last_hb_ts) >= 20.0:
                        last_hb_ts = now_loop
                        with part_progress_lock:
                            total_done_in = sum(part_done_in)
                            overall_frac = sum(part_done_in[i] / max(1, part_frame_counts[i]) for i in range(total_parts)) / total_parts
                        cur_out = min(total_out_frames, int(round(total_done_in * desired_mult)))
                        elapsed = max(0.1, now_loop - start_ts)
                        fps_now = cur_out / elapsed
                        eta_sec = int(max(0, (total_out_frames - cur_out) / max(0.1, fps_now)))
                        pct = 28.0 + overall_frac * 58.0
                        report("interpolating", pct, cur_out, total_out_frames, fps_now, eta_sec, cur_part=idx, tot_parts=total_parts)
                    continue
                if line is None:
                    break
                last_activity_ts = time.time()
                tail_lines.append(line.rstrip())
                if len(tail_lines) > 25:
                    tail_lines.pop(0)
                m = re.search(r"(\\d+)/(\\d+)", line)
                if m:
                    done_in = int(m.group(1))
                    tot_in = max(1, int(m.group(2)))
                    with part_progress_lock:
                        part_done_in[idx - 1] = min(part_in_frames, int(round((done_in / tot_in) * part_in_frames)))
                        total_done_in = sum(part_done_in)
                        overall_frac = sum(part_done_in[i] / max(1, part_frame_counts[i]) for i in range(total_parts)) / total_parts
                    cur_out = min(total_out_frames, int(round(total_done_in * desired_mult)))
                    elapsed = max(0.1, time.time() - start_ts)
                    fps_now = cur_out / elapsed
                    eta_sec = int(max(0, (total_out_frames - cur_out) / max(0.1, fps_now)))
                    pct = 28.0 + overall_frac * 58.0
                    last_hb_ts = time.time()
                    report("interpolating", pct, cur_out, total_out_frames, fps_now, eta_sec, cur_part=idx, tot_parts=total_parts)
            try:
                proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                stalled = True
                tail_lines.append("pipe writer watchdog: timeout ao aguardar encerramento do subprocesso")
                try:
                    proc.kill()
                    proc.wait(timeout=5)
                except Exception:
                    pass
            gc.collect()

            out_ok = (not stalled) and proc.returncode == 0 and os.path.exists(abs_part_out) and os.path.getsize(abs_part_out) > 0
            if out_ok:
                if disable_pipe and abs(float(max(1, int(round(rife_in_fps)))) - target_fps_calc) > 0.01:
                    raw_fallback = abs_part_out + ".rife_raw.mp4"
                    os.replace(abs_part_out, raw_fallback)
                    pts_scale = float(max(1, int(round(rife_in_fps)))) / max(0.1, rife_in_fps)
                    run_ffmpeg([
                        "ffmpeg", "-y", "-i", raw_fallback, "-an",
                        "-vf", f"setpts=PTS*{pts_scale:.6f},fps={target_fps_str}",
                        "-c:v", "libx264", "-preset", "veryfast", "-crf", str(TARGET_CRF),
                        "-pix_fmt", "yuv420p", "-bf", "0", abs_part_out
                    ], f"ajustar fps da parte {idx}")
                    if os.path.exists(raw_fallback):
                        os.remove(raw_fallback)
                with part_progress_lock:
                    part_done_in[idx - 1] = part_in_frames
                return

            joined_tail = "\\n".join(tail_lines)
            lower_tail = joined_tail.lower()
            if attempt < 2:
                if not local_uhd and ("out of memory" in lower_tail or "cuda error" in lower_tail):
                    local_uhd = detect_uhd_flag()
                    report("interpolating", 28, int(round(sum(part_done_in) * desired_mult)), total_out_frames, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Memória GPU apertada na parte {idx}/{total_parts} — tentando novamente com {local_uhd}...", level="warn", cur_part=idx, tot_parts=total_parts, force_ui=True)
                    continue
                if ("pipe writer" in lower_tail or stalled) and not disable_pipe:
                    disable_pipe = True
                    report("interpolating", 28, int(round(sum(part_done_in) * desired_mult)), total_out_frames, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Parte {idx}/{total_parts}: alternando gravador para modo compatível...", level="warn", cur_part=idx, tot_parts=total_parts, force_ui=True)
                    continue
                if local_fp16:
                    local_fp16 = ""
                    report("interpolating", 28, int(round(sum(part_done_in) * desired_mult)), total_out_frames, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Parte {idx}/{total_parts}: alternando para FP32 padrão por compatibilidade...", level="warn", cur_part=idx, tot_parts=total_parts, force_ui=True)
                    continue

            print(joined_tail)
            err_detail = " | ".join([ln.strip() for ln in tail_lines if ln.strip()][-3:])[:260]
            raise RuntimeError(f"Falha ao interpolar parte {idx}/{total_parts}" + (f": {err_detail}" if err_detail else ""))

    with concurrent.futures.ThreadPoolExecutor(max_workers=gpu_workers) as gpu_pool:
        futures = [gpu_pool.submit(_run_part, idx, part_path) for idx, part_path in enumerate(parts, start=1)]
        for fut in futures:
            fut.result()

    if SEAMLESS_LOOP:
        def _loop_log(msg, lvl="info"):
            report("interpolating", 85.5, total_out_frames, total_out_frames, 0.0, 0, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] {msg}", level=lvl, cur_part=total_parts, tot_parts=total_parts, force_ui=True)
        loop_timescale = None
        try:
            _first_out = next((ip for ip in sorted(glob.glob("parts_out/interp_*.mp4")) if os.path.getsize(ip) > 0), None)
            if _first_out:
                _tb_str = probe_media(_first_out).get("time_base") or ""
                if "/" in _tb_str:
                    _tb_parts = _tb_str.split("/", 1)
                    if _tb_parts[0] == "1" and _tb_parts[1].isdigit():
                        loop_timescale = int(_tb_parts[1])
        except Exception:
            loop_timescale = None
        extra_loop_frames = create_seamless_loop_bridge_part(
            parts, fps_str, max(1, exp_calc), target_fps_calc, abs_model_dir, fp16_flag, UHD_FLAG,
            OUTPUT_CODEC, TARGET_CRF, nvenc_ok, meta["width"], meta["height"], log_cb=_loop_log, target_timescale=loop_timescale
        )
        if extra_loop_frames > 0:
            total_out_frames += extra_loop_frames

    final_interp_fps = total_out_frames / max(0.1, time.time() - start_ts)
    report("interpolating", 86, total_out_frames, total_out_frames, final_interp_fps, 0, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Interpolação GPU 100% concluída ({total_out_frames:,} quadros).", cur_part=total_parts, tot_parts=total_parts, force_ui=True)

    report("encoding_video", 86, total_out_frames, total_out_frames, 0.0, None, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Unindo partes e finalizando vídeo...", cur_part=total_parts, tot_parts=total_parts, force_ui=True)
    interp_parts = [ip for ip in sorted(glob.glob("parts_out/interp_*.mp4")) if os.path.getsize(ip) > 0]
    if not interp_parts:
        raise RuntimeError("Nenhuma parte interpolada válida foi gerada para união final.")
    with open("concat_list.txt", "w") as cf:
        for ip in interp_parts:
            cf.write(f"file '{os.path.abspath(ip)}'\\n")

    can_stream_copy = False
    if OUTPUT_CODEC in ("h264", "mov"):
        try:
            ip_metas = [probe_media(ip) for ip in interp_parts]
            first_m = ip_metas[0]
            can_stream_copy = (
                first_m["v_codec"] == "h264"
                and first_m["pix_fmt"] == "yuv420p"
                and all(
                    m["v_codec"] == "h264"
                    and m["pix_fmt"] == "yuv420p"
                    and m["width"] == first_m["width"]
                    and m["height"] == first_m["height"]
                    and m["time_base"] == first_m["time_base"]
                    and (m["avg_fps"] or 0.0) >= target_fps_calc * 0.90
                    and (m["avg_fps"] or 0.0) <= target_fps_calc * 1.10
                    for m in ip_metas
                )
            )
        except Exception:
            can_stream_copy = False
    enc_candidates = build_final_video_candidates(OUTPUT_CODEC, TARGET_CRF, target_fps_calc)
    if can_stream_copy:
        enc_candidates = [("Direct Stream Copy", ["-c:v", "copy"])] + enc_candidates

    audio_args = build_audio_args(RAW_INPUT, meta["audio_codec"], OUTPUT_EXT, AUDIO_COPY, OUTPUT_CODEC, eff_start, norm_dur, is_trimmed)
    faststart_args = ["-movflags", "+faststart"] if OUTPUT_EXT in ("mp4", "mov") else []
    def _on_enc_progress(frac, f_cur, f_fps):
        pct_now = 86.0 + frac * 5.0
        report("encoding_video", pct_now, total_out_frames, total_out_frames, 0.0, None, cur_part=total_parts, tot_parts=total_parts)
    audio_attempts = [audio_args, ["-an"]] if audio_args != ["-an"] else [audio_args]
    enc_done = False
    last_enc_err = None
    for a_idx, cur_audio in enumerate(audio_attempts):
        if a_idx > 0:
            report("encoding_video", 88, total_out_frames, total_out_frames, 0.0, None, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Aviso ao copiar/converter faixa de áudio ({last_enc_err}). Finalizando vídeo sem áudio...", level="warn", cur_part=total_parts, tot_parts=total_parts, force_ui=True)
        for enc_name, c_args in enc_candidates:
            ff_cmd = ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", "concat_list.txt"] + cur_audio + c_args + faststart_args + [OUTPUT_VIDEO]
            try:
                run_ffmpeg_with_progress(ff_cmd, f"codificar vídeo final ({enc_name})", norm_dur, _on_enc_progress)
                if OUTPUT_CODEC != "gif" and os.path.exists(OUTPUT_VIDEO):
                    out_meta = probe_media(OUTPUT_VIDEO)
                    out_fps = out_meta.get("avg_fps") or out_meta.get("r_fps") or 0.0
                    out_frames = count_video_frames(OUTPUT_VIDEO)
                    min_expected_fps = max(1.0, target_fps_calc * 0.85)
                    min_expected_frames = max(1, int(total_out_frames * 0.85)) if total_out_frames >= 4 else 1
                    if out_fps < min_expected_fps or out_frames < min_expected_frames:
                        raise RuntimeError(
                            f"saída ficou com {out_fps:.2f} fps ({out_frames} quadros), abaixo do esperado ({target_fps_calc:.2f} fps / {total_out_frames} quadros)"
                        )
                enc_done = True
                break
            except Exception as enc_err:
                last_enc_err = enc_err
                if os.path.exists(OUTPUT_VIDEO):
                    os.remove(OUTPUT_VIDEO)
        if enc_done:
            break
    if not enc_done:
        raise last_enc_err or RuntimeError("Falha ao codificar vídeo final.")

    file_size = os.path.getsize(OUTPUT_VIDEO)
    drive_res_id = None
    drive_out_name = None
    drive_res_bytes = None
    if SOURCE_DRIVE_FILE_ID:
        _stem = re.sub(r"[_\\-\\s]+\\d+(?:[.,]\\d+)?\\s*fps$", "", os.path.splitext(ORIG_FILENAME)[0], flags=re.IGNORECASE).strip() or os.path.splitext(ORIG_FILENAME)[0]
        _stem = re.sub(r"[_\\-\\s]+loop$", "", _stem, flags=re.IGNORECASE).strip() or _stem
        _stem = re.sub(r"[_\\-\\s]+cut_\\d+(?:\\.\\d+)?s-\\d+(?:\\.\\d+)?s$", "", _stem, flags=re.IGNORECASE).strip() or _stem
        _fps_val = round(target_fps_calc, 2)
        _fps_lbl = str(int(_fps_val)) if float(_fps_val).is_integer() else str(_fps_val)
        _fmt_s = lambda v: str(int(round(v, 2))) if float(round(v, 2)).is_integer() else str(round(v, 2))
        _trim_tag = f"_cut_{_fmt_s(eff_start)}s-{_fmt_s(eff_end)}s" if is_trimmed else ""
        _loop_tag = "_loop" if SEAMLESS_LOOP else ""
        drive_out_name = f"{_stem}{_trim_tag}{_loop_tag}_{_fps_lbl}fps.{OUTPUT_EXT}"
        report("uploading_result", 92, total_out_frames, total_out_frames, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Salvando vídeo interpolado direto no seu Google Drive (0 MB no servidor)...", cur_part=total_parts, tot_parts=total_parts, force_ui=True)
        def _on_drive_up(frac):
            report("uploading_result", 92 + frac * 7, total_out_frames, total_out_frames, cur_part=total_parts, tot_parts=total_parts)
        drive_res_id, drive_res_bytes = upload_drive_file(OUTPUT_VIDEO, drive_out_name, DRIVE_FOLDER_ID, get_drive_token(), _on_drive_up)
        if not drive_res_id:
            raise RuntimeError("Google Drive não retornou o ID do vídeo final salvo.")
        report("uploading_result", 99.5, total_out_frames, total_out_frames, cur_part=total_parts, tot_parts=total_parts, result_drive_id=drive_res_id, result_file_name=drive_out_name, result_size_bytes=drive_res_bytes)
        try:
            reg = requests.post(
                f"{API_BASE}/api/jobs/{JOB_ID}/result/drive",
                json={
                    "token": JOB_TOKEN,
                    "driveFileId": drive_res_id,
                    "fileName": drive_out_name,
                    "fileSizeBytes": drive_res_bytes,
                },
                timeout=30,
            )
            if reg.status_code != 404:
                reg.raise_for_status()
        except Exception as reg_err:
            print("Aviso ao registrar Drive via HTTP (estado MCP mantido):", reg_err)
    else:
        upload_chunks = max(1, math.ceil(file_size / UPLOAD_CHUNK_BYTES))
        report("uploading_result", 92, total_out_frames, total_out_frames, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Enviando vídeo pronto em {upload_chunks} parte(s)...", cur_part=total_parts, tot_parts=total_parts, force_ui=True)

        with open(OUTPUT_VIDEO, "rb") as f:
            for chunk_idx in range(upload_chunks):
                chunk_data = f.read(UPLOAD_CHUNK_BYTES)
                up = requests.post(
                    f"{API_BASE}/api/jobs/{JOB_ID}/result/chunk?token={JOB_TOKEN}&index={chunk_idx}&total={upload_chunks}",
                    data=chunk_data,
                    headers={"Content-Type": "application/octet-stream", "X-Filename": OUTPUT_VIDEO},
                    timeout=120
                )
                up.raise_for_status()
                up_pct = 92 + ((chunk_idx + 1) / upload_chunks) * 7
                report("uploading_result", up_pct, total_out_frames, total_out_frames, cur_part=chunk_idx + 1, tot_parts=upload_chunks)

    report("completed", 100, total_out_frames, total_out_frames, 0, 0, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Concluído! Disponível no site para baixar.", level="success", status="completed", cur_part=total_parts, tot_parts=total_parts, result_drive_id=drive_res_id, result_file_name=drive_out_name, result_size_bytes=drive_res_bytes, force_ui=True)
except JobCanceledError as c_err:
    print(f"\\n[{JOB_TITLE}] {c_err}")
except BaseException as e:
    report("error", 0, log=f"[{JOB_TITLE} · {ORIG_FILENAME}] Erro no Colab: {e}", level="error", status="error", error_message=str(e), force_ui=True)
    raise
finally:
    _hb_state["active"] = False
`;
}

export function buildColabNotebook(job: VideoJob, appBaseUrl: string): string {
  const script = buildColabSnippet(job, appBaseUrl);
  const lines = script.split('\n').map((line, i, arr) => (i < arr.length - 1 ? `${line}\n` : line));

  const notebook = {
    nbformat: 4,
    nbformat_minor: 0,
    metadata: {
      colab: {
        provenance: [],
        gpuType: 'T4',
      },
      kernelspec: {
        name: 'python3',
        display_name: 'Python 3',
      },
      language_info: {
        name: 'python',
      },
      accelerator: 'GPU',
    },
    cells: [
      {
        cell_type: 'markdown',
        metadata: {},
        source: [
          `# FluxoFrame — Pipeline de Interpolação (${job.title})\n`,
          '\n',
          `Este notebook conecta a GPU do seu **Google Colab** diretamente ao painel **FluxoFrame** para:\n`,
          `1. Verificar sua GPU NVIDIA (T4 / L4 / A100)\n`,
          `2. Baixar o vídeo configurado (**${job.sourceFps} fps → ${job.targetFps} fps**, **${formatMultiplierLabel(normalizeInterpolationMultiplier(job.multiplier, 2))}** via **${job.engine}**)\n`,
          `3. Enviar progresso frame a frame ao vivo para o site\n`,
          `4. Devolver o vídeo final pronto para comparação e download\n`,
          '\n',
          '> **Importante:** No menu superior do Colab, confirme em *Ambiente de execução → Alterar tipo de ambiente de execução* que **GPU T4** está selecionada.',
        ],
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: [
          '# Passo 1: Confirmar GPU alocada pelo Google Colab\n',
          '!nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader\n',
        ],
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: lines,
      },
    ],
  };

  return JSON.stringify(notebook, null, 2);
}

export function normalizeWorkerBaseUrls(primaryBaseUrl: string, extraBaseUrls: string[] = []): string[] {
  const candidates = [primaryBaseUrl, ...extraBaseUrls];
  const filtered: string[] = [];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const clean = raw.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s"']+$/i.test(clean)) continue;
    if (isEphemeralPreviewUrl(clean)) continue;
    filtered.push(clean);
  }
  const unique = Array.from(new Set(filtered));
  return unique.length > 0 ? unique : [DEFAULT_PRODUCTION_URL];
}

export function buildColabWorkerSnippet(
  appBaseUrl: string,
  workerToken = '',
  extraBaseUrls: string[] = []
): string {
  const apiBases = normalizeWorkerBaseUrls(appBaseUrl, extraBaseUrls);
  const primaryBase = apiBases[0] || DEFAULT_PRODUCTION_URL;
  const apiBasesPython = apiBases
    .map((u) => `    "${u.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}",`)
    .join('\n');
  const escapedToken = workerToken.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  return `# ==============================================================================
# FluxoFrame Worker Contínuo — Inicia 1x no Google Colab e faz o resto pelo site
# ==============================================================================
import concurrent.futures, gc, glob, importlib.util, json, math, os, queue, re, shutil, subprocess, sys, tempfile, threading, time, zipfile, requests
try:
    from IPython.display import clear_output
except Exception:
    clear_output = None

API_BASE = "${primaryBase.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"
API_BASES = [
${apiBasesPython}
]
WORKER_TOKEN = "${escapedToken}"
UPLOAD_CHUNK_BYTES = ${UPLOAD_CHUNK_BYTES}
_last_ui_draw = 0.0
_last_progress_log_ts = 0.0
_last_http_report_ts = 0.0
_last_sent_log_line = ""
_colab_log_history = []
_cached_colab_drive_token = None
_report_lock = threading.Lock()
_http_session = requests.Session()
_gpu_stats_cache = {"ts": 0.0, "val": ("GPU", 0, 0)}
_nvenc_ok_cache = None
_hb_state = {"active": False, "api_base": "", "job_id": "", "token": "", "video_title": "", "orig_name": "", "stage": "downloading_source", "pct": 10.0, "cur_frame": 0, "tot_frames": 1, "fps": 0.0, "eta": None, "cur_part": None, "tot_parts": None}
_async_http_lock_w = threading.Lock()
_async_http_event_w = threading.Event()
_async_http_pending_w = None
_async_http_started_w = False
_remote_cancel_requested_w = False

def _async_http_worker_w():
    global _async_http_pending_w, _remote_cancel_requested_w
    while True:
        _async_http_event_w.wait(timeout=2.0)
        _async_http_event_w.clear()
        while True:
            with _async_http_lock_w:
                item = _async_http_pending_w
                _async_http_pending_w = None
            if item is None:
                break
            url, payload = item
            try:
                r = _http_session.post(url, json=payload, timeout=8)
                r.raise_for_status()
                try:
                    if r.json().get("canceled"):
                        _remote_cancel_requested_w = True
                except ValueError:
                    pass
            except Exception:
                pass

def _enqueue_async_http_w(url, payload):
    global _async_http_pending_w, _async_http_started_w
    with _async_http_lock_w:
        _async_http_pending_w = (url, payload)
        if not _async_http_started_w:
            _async_http_started_w = True
            threading.Thread(target=_async_http_worker_w, daemon=True).start()
    _async_http_event_w.set()

def get_drive_token():
    global _cached_colab_drive_token
    if _cached_colab_drive_token:
        return _cached_colab_drive_token
    from google.colab import auth
    auth.authenticate_user()
    import google.auth
    import google.auth.transport.requests
    creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/drive.file"])
    creds.refresh(google.auth.transport.requests.Request())
    _cached_colab_drive_token = creds.token
    return _cached_colab_drive_token

def download_drive_file(file_id, dest_path, drive_token):
    url = f"https://www.googleapis.com/drive/v3/files/{file_id}?alt=media"
    with requests.get(url, headers={"Authorization": f"Bearer {drive_token}"}, stream=True, timeout=180) as r:
        r.raise_for_status()
        with open(dest_path, "wb") as f:
            for ch in r.iter_content(chunk_size=4 * 1024 * 1024):
                if ch:
                    f.write(ch)

def upload_drive_file(local_path, out_filename, out_ext, folder_id, drive_token, progress_cb=None):
    total_bytes = os.path.getsize(local_path)
    mime_map = {"mp4": "video/mp4", "mov": "video/quicktime", "gif": "image/gif"}
    mime_type = mime_map.get(out_ext, "video/mp4")
    meta_body = {"name": out_filename}
    if folder_id:
        meta_body["parents"] = [folder_id]
    init_res = requests.post(
        "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size",
        headers={
            "Authorization": f"Bearer {drive_token}",
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Type": mime_type,
            "X-Upload-Content-Length": str(total_bytes),
        },
        json=meta_body,
        timeout=60,
    )
    init_res.raise_for_status()
    upload_url = init_res.headers.get("Location") or init_res.headers.get("location")
    if not upload_url:
        raise RuntimeError("Google Drive não retornou URL de upload resumable.")
    chunk_sz = 16 * 1024 * 1024
    sent = 0
    res_json = {}
    with open(local_path, "rb") as f:
        while sent < total_bytes:
            chunk = f.read(chunk_sz)
            if not chunk:
                break
            end = sent + len(chunk) - 1
            put_res = requests.put(
                upload_url,
                headers={
                    "Content-Length": str(len(chunk)),
                    "Content-Range": f"bytes {sent}-{end}/{total_bytes}",
                },
                data=chunk,
                timeout=180,
            )
            if put_res.status_code not in (200, 201, 308):
                put_res.raise_for_status()
            sent += len(chunk)
            if progress_cb:
                progress_cb(sent / max(1, total_bytes))
            if put_res.status_code in (200, 201):
                res_json = put_res.json()
    return res_json.get("id"), int(res_json.get("size") or total_bytes)

def has_nvidia_gpu():
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
            text=True,
            timeout=5
        ).strip()
        return bool(out)
    except Exception:
        return False

def has_nvenc_encoder():
    global _nvenc_ok_cache
    if _nvenc_ok_cache is not None:
        return _nvenc_ok_cache
    if not has_nvidia_gpu():
        _nvenc_ok_cache = False
        return False
    try:
        res = subprocess.run(
            [
                "ffmpeg", "-y", "-nostdin", "-loglevel", "error",
                "-f", "lavfi", "-i", "color=black:s=256x256:d=0.05,format=yuv420p",
                "-c:v", "h264_nvenc", "-preset", "p1", "-f", "null", "-"
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=10,
        )
        _nvenc_ok_cache = res.returncode == 0
    except Exception:
        _nvenc_ok_cache = False
    return _nvenc_ok_cache

def probe_torch_cuda():
    try:
        out = subprocess.check_output(
            [
                sys.executable, "-c",
                "import json, torch; ok = bool(torch.cuda.is_available()); print(json.dumps({'cuda': ok, 'name': torch.cuda.get_device_name(0) if ok else None, 'torch': getattr(torch, '__version__', '?'), 'cuda_ver': getattr(torch.version, 'cuda', None)}))"
            ],
            text=True,
            timeout=20,
        ).strip()
        return json.loads(out)
    except Exception as exc:
        return {"cuda": False, "name": None, "torch": "?", "cuda_ver": None, "error": str(exc)}

def detect_rife_fp16_flag():
    try:
        inf_path = os.path.join("Practical-RIFE", "inference_video.py")
        if os.path.exists(inf_path):
            with open(inf_path, "r", encoding="utf-8", errors="ignore") as fh:
                if "--fp16" in fh.read():
                    return "--fp16"
    except Exception:
        pass
    return ""

def compute_gpu_workers(cuda_ok, vram_total_mb, width, height, total_parts, cpu_cores=None):
    if not cuda_ok or total_parts < 2:
        return 1
    cores = int(cpu_cores if cpu_cores is not None else (os.cpu_count() or 2))
    pixels = max(1, int(width) * int(height))
    if pixels >= int(3840 * 2160 * 0.85):
        return 1
    if vram_total_mb >= 20000 and pixels <= 2200000:
        return min(3, total_parts) if cores >= 4 else min(2, total_parts)
    if vram_total_mb >= 11000 and cores >= 4 and pixels <= 2500000:
        return min(2, total_parts)
    return 1

def ensure_rife_turbo_runner():
    runner_path = os.path.join("Practical-RIFE", "_fluxo_rife_runner.py")
    runner_code = """import gc, os, queue, re, subprocess, sys, tempfile
import numpy as np
import torch

if torch.cuda.is_available():
    torch.backends.cudnn.enabled = True
    torch.backends.cudnn.benchmark = True
    if hasattr(torch.backends.cuda, "matmul"):
        torch.backends.cuda.matmul.allow_tf32 = True
    if hasattr(torch.backends.cudnn, "allow_tf32"):
        torch.backends.cudnn.allow_tf32 = True
    if hasattr(torch, "set_float32_matmul_precision"):
        try:
            torch.set_float32_matmul_precision("high")
        except Exception:
            pass

_ORIG_QUEUE = queue.Queue
class _BoundedMemoryQueue(_ORIG_QUEUE):
    def __init__(self, maxsize=0):
        if isinstance(maxsize, int) and maxsize >= 100:
            maxsize = 24
        super().__init__(maxsize=maxsize)
queue.Queue = _BoundedMemoryQueue

def _patch_rife_source(src):
    out = []
    idx = 0
    marker = "ssim_matlab("
    while True:
        pos = src.find(marker, idx)
        if pos == -1:
            out.append(src[idx:])
            break
        out.append(src[idx:pos])
        arg_start = pos + len(marker)
        depth_p = 1
        depth_b = 0
        comma_pos = -1
        cur = arg_start
        while cur < len(src) and depth_p > 0:
            ch = src[cur]
            if ch == "(":
                depth_p += 1
            elif ch == ")":
                depth_p -= 1
                if depth_p == 0:
                    break
            elif ch == "[":
                depth_b += 1
            elif ch == "]":
                depth_b = max(0, depth_b - 1)
            elif ch == "," and depth_p == 1 and depth_b == 0 and comma_pos == -1:
                comma_pos = cur
            cur += 1
        if depth_p == 0 and comma_pos != -1:
            a1 = src[arg_start:comma_pos].strip()
            a2 = src[comma_pos + 1:cur].strip()
            out.append(f"(0.0 if float(os.environ.get('FLUXO_SCENE_CUT_SSIM', '0')) <= 0.0 else float(ssim_matlab(({a1}).float(), ({a2}).float())))")
            idx = cur + 1
        else:
            out.append(marker)
            idx = arg_start
    patched = "".join(out)
    patched = patched.replace(
        "if ssim > 0.996:",
        "if False:",
    )
    patched = patched.replace(
        "if ssim < 0.2:",
        "if float(os.environ.get('FLUXO_SCENE_CUT_SSIM', '0')) > 0.0 and ssim < float(os.environ.get('FLUXO_SCENE_CUT_SSIM', '0')):",
    )
    patched = patched.replace(
        "if args.png == False and fpsNotAssigned == True and not args.video is None:",
        "if False and args.png == False and fpsNotAssigned == True and not args.video is None:",
    )
    return patched

if os.environ.get("FLUXO_DISABLE_PIPE_WRITER") != "1":
    import cv2
    _ORIG_WRITER = cv2.VideoWriter
    class _FastPipeVideoWriter:
        def __init__(self, filename, fourcc, fps, frame_size, *args, **kwargs):
            self.filename = filename
            env_fps_raw = os.environ.get("FLUXO_TARGET_FPS", "").strip()
            env_in_fps_raw = os.environ.get("FLUXO_PIPE_IN_FPS", "").strip()
            env_fps = 0.0
            env_in_fps = 0.0
            if env_fps_raw:
                try:
                    env_fps = float(env_fps_raw)
                except Exception:
                    env_fps = 0.0
            if env_in_fps_raw:
                try:
                    env_in_fps = float(env_in_fps_raw)
                except Exception:
                    env_in_fps = 0.0
            self.fps = env_fps if env_fps >= 1.0 else (float(fps) if fps and float(fps) > 0 else 60.0)
            self.in_fps = env_in_fps if env_in_fps >= 1.0 else self.fps
            self.w = int(frame_size[0])
            self.h = int(frame_size[1])
            self._fallback = None
            self._proc = None
            self._stderr_file = None
            self._error = None
            self._closed = False
            if not str(filename).lower().endswith((".mp4", ".mov", ".mkv")) or self.w <= 0 or self.h <= 0:
                self._fallback = _ORIG_WRITER(filename, fourcc, self.in_fps, frame_size, *args, **kwargs)
                return
            use_nvenc = os.environ.get("FLUXO_USE_NVENC", "0") == "1"
            target_codec = os.environ.get("FLUXO_TARGET_CODEC", "h264")
            target_crf_str = os.environ.get("FLUXO_TARGET_CRF", "16")
            enc_candidates = []
            gop_str = str(max(12, min(60, int(round(self.fps * 0.5)))))
            vf_args = ["-vf", f"fps={self.fps:.6f}"] if abs(self.in_fps - self.fps) > 0.01 else []
            if target_codec in ("h264", "mov"):
                if use_nvenc:
                    enc_candidates.append(vf_args + ["-c:v", "h264_nvenc", "-preset", "p2", "-rc", "vbr", "-cq", target_crf_str, "-b:v", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M"])
                enc_candidates.append(vf_args + ["-c:v", "libx264", "-preset", "veryfast", "-crf", target_crf_str, "-threads", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M"])
            else:
                if use_nvenc:
                    enc_candidates.append(vf_args + ["-c:v", "h264_nvenc", "-preset", "p1", "-bf", "0", "-rc", "constqp", "-qp", "12", "-pix_fmt", "yuv420p", "-g", gop_str])
                enc_candidates.append(vf_args + ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-crf", "10", "-threads", "0", "-pix_fmt", "yuv420p", "-g", gop_str])
            for enc_args in enc_candidates:
                err_fh = None
                proc = None
                try:
                    err_fh = tempfile.TemporaryFile(mode="w+b")
                    cmd = [
                        "ffmpeg", "-y", "-nostdin", "-loglevel", "error",
                        "-f", "rawvideo", "-vcodec", "rawvideo",
                        "-pix_fmt", "bgr24", "-s", f"{self.w}x{self.h}",
                        "-r", f"{self.in_fps:.6f}", "-i", "pipe:0",
                    ] + enc_args + [self.filename]
                    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=err_fh)
                    if proc.poll() is None:
                        self._proc = proc
                        self._stderr_file = err_fh
                        break
                    err_fh.close()
                except Exception:
                    if err_fh is not None:
                        try:
                            err_fh.close()
                        except Exception:
                            pass
                    if proc is not None:
                        try:
                            proc.kill()
                        except Exception:
                            pass
            if self._proc is None:
                self._fallback = _ORIG_WRITER(filename, fourcc, self.in_fps, frame_size, *args, **kwargs)

        def _read_stderr_tail(self):
            if self._stderr_file is None:
                return ""
            try:
                self._stderr_file.seek(0)
                return self._stderr_file.read().decode("utf-8", errors="ignore")[-300:]
            except Exception:
                return ""

        def isOpened(self):
            if self._fallback is not None:
                return self._fallback.isOpened()
            return self._proc is not None and self._proc.poll() is None and self._error is None

        def write(self, frame):
            if self._fallback is not None:
                return self._fallback.write(frame)
            if self._error is not None or self._proc is None or self._proc.stdin is None:
                return
            if self._proc.poll() is not None:
                self._error = self._read_stderr_tail() or f"exit code {self._proc.returncode}"
                return
            if not frame.flags["C_CONTIGUOUS"]:
                frame = np.ascontiguousarray(frame)
            try:
                buf = frame.data if frame.dtype == np.uint8 else frame.astype(np.uint8, copy=False).data
                self._proc.stdin.write(buf)
            except (BrokenPipeError, OSError, ValueError) as exc:
                self._error = self._read_stderr_tail() or str(exc)
                try:
                    self._proc.stdin.close()
                except Exception:
                    pass

        def release(self):
            if self._closed:
                return
            self._closed = True
            if self._fallback is not None:
                self._fallback.release()
                return
            err_txt = self._error or ""
            if self._proc is not None:
                try:
                    if self._proc.stdin and not self._proc.stdin.closed:
                        self._proc.stdin.flush()
                        self._proc.stdin.close()
                except Exception:
                    pass
                try:
                    self._proc.wait(timeout=180)
                except subprocess.TimeoutExpired:
                    try:
                        self._proc.kill()
                        self._proc.wait(timeout=10)
                    except Exception:
                        pass
                    err_txt = err_txt or "timeout ao finalizar codificação"
                tail = self._read_stderr_tail()
                if self._stderr_file is not None:
                    try:
                        self._stderr_file.close()
                    except Exception:
                        pass
                    self._stderr_file = None
                if self._proc.returncode != 0 or err_txt:
                    detail = (err_txt or tail or f"exit code {self._proc.returncode}").strip()
                    raise RuntimeError(f"FFmpeg pipe writer encerrou com erro: {detail}")
            elif self._stderr_file is not None:
                try:
                    self._stderr_file.close()
                except Exception:
                    pass
                self._stderr_file = None

    cv2.VideoWriter = _FastPipeVideoWriter

sys.argv = ["inference_video.py"] + sys.argv[1:]
try:
    with open("inference_video.py", "r", encoding="utf-8", errors="ignore") as _inf_fh:
        _inf_src = _patch_rife_source(_inf_fh.read())
    _inf_ns = {"__name__": "__main__", "__file__": os.path.abspath("inference_video.py")}
    exec(compile(_inf_src, "inference_video.py", "exec"), _inf_ns)
finally:
    gc.collect()
    if torch.cuda.is_available():
        try:
            torch.cuda.empty_cache()
        except Exception:
            pass
"""
    with open(runner_path, "w", encoding="utf-8") as rf:
        rf.write(runner_code)
    return runner_path

def detect_uhd_flag():
    try:
        inf_path = os.path.join("Practical-RIFE", "inference_video.py")
        if os.path.exists(inf_path):
            with open(inf_path, "r", encoding="utf-8", errors="ignore") as fh:
                src = fh.read()
            if "--UHD" in src:
                return "--UHD"
            if "--uhd" in src:
                return "--uhd"
            if "--scale" in src:
                return "--scale=0.5"
    except Exception:
        pass
    return "--UHD"

def get_gpu_stats():
    now = time.time()
    if _gpu_stats_cache["ts"] > 0 and (now - _gpu_stats_cache["ts"]) < 4.0:
        return _gpu_stats_cache["val"]
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.used,memory.total", "--format=csv,noheader,nounits"],
            text=True,
            timeout=5
        ).strip().splitlines()[0]
        name, used, total = [p.strip() for p in out.split(",")]
        val = (name, int(used), int(total))
    except Exception:
        val = ("CPU Fallback (Ative T4 GPU no Colab)", 0, 0)
    _gpu_stats_cache["ts"] = now
    _gpu_stats_cache["val"] = val
    return val

def parse_rate(rate_str):
    if not rate_str:
        return None
    txt = str(rate_str).strip()
    if "/" not in txt:
        try:
            v = float(txt)
            return v if 1.0 <= v <= 3840.0 else None
        except Exception:
            return None
    num, den = txt.split("/", 1)
    try:
        d = float(den)
        if d <= 0:
            return None
        v = float(num) / d
        return v if 1.0 <= v <= 3840.0 else None
    except Exception:
        return None

def probe_media(path):
    raw = subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", path],
        text=True
    )
    info = json.loads(raw)
    streams = info.get("streams", [])
    v_stream = next((s for s in streams if s.get("codec_type") == "video"), {})
    a_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)
    v_codec = (v_stream.get("codec_name") or "").lower()
    pix_fmt = (v_stream.get("pix_fmt") or "").lower()
    w = int(v_stream.get("width") or 0)
    h = int(v_stream.get("height") or 0)
    r_fps = parse_rate(v_stream.get("r_frame_rate"))
    avg_fps = parse_rate(v_stream.get("avg_frame_rate"))
    has_rotation = False
    tags = v_stream.get("tags") or {}
    if tags.get("rotate") not in (None, "", "0", 0):
        has_rotation = True
    for sd in (v_stream.get("side_data_list") or []):
        if sd.get("rotation") not in (None, 0, "0"):
            has_rotation = True
    audio_codec = (a_stream.get("codec_name") or "").lower() if a_stream else None
    dur_raw = v_stream.get("duration") or (info.get("format") or {}).get("duration")
    try:
        duration = float(dur_raw)
        if not math.isfinite(duration) or duration <= 0:
            duration = 0.0
    except Exception:
        duration = 0.0
    return {
        "v_codec": v_codec,
        "pix_fmt": pix_fmt,
        "width": w,
        "height": h,
        "r_fps": r_fps,
        "avg_fps": avg_fps,
        "time_base": str(v_stream.get("time_base") or ""),
        "has_rotation": has_rotation,
        "audio_codec": audio_codec,
        "duration": duration,
    }

def count_video_frames(path):
    for key in ("nb_read_packets", "nb_read_frames"):
        try:
            out = subprocess.check_output([
                "ffprobe", "-v", "error", "-select_streams", "v:0",
                "-count_packets", "-show_entries", f"stream={key}",
                "-of", "csv=p=0", path
            ], text=True).strip()
            if out.isdigit() and int(out) > 0:
                return int(out)
        except Exception:
            pass
    return 0

def run_ffmpeg(cmd, label):
    safe_cmd = [cmd[0], "-nostdin"] + cmd[1:] if len(cmd) > 1 and "-nostdin" not in cmd else cmd
    res = subprocess.run(safe_cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True)
    if res.returncode != 0:
        err_lines = [ln.strip() for ln in (res.stderr or "").splitlines() if ln.strip()]
        detail = " | ".join(err_lines[-4:])[:280] if err_lines else f"exit code {res.returncode}"
        raise RuntimeError(f"FFmpeg falhou em {label}: {detail}")

def run_ffmpeg_with_progress(cmd, label, total_dur_sec=0.0, progress_cb=None):
    full_cmd = [cmd[0], "-nostdin", "-progress", "pipe:1", "-nostats"] + cmd[1:]
    proc = subprocess.Popen(
        full_cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        text=True,
        bufsize=1,
    )
    progress_keys = {
        "frame", "fps", "stream_0_0_q", "bitrate", "total_size",
        "out_time_us", "out_time_ms", "out_time", "dup_frames",
        "drop_frames", "speed", "progress"
    }
    tail_lines = []
    cur_frame = 0
    cur_out_us = 0
    cur_fps = 0.0
    last_cb = 0.0
    for raw_line in proc.stdout:
        ln = raw_line.strip()
        if not ln:
            continue
        if "=" in ln and not ln.startswith("["):
            k, v = ln.split("=", 1)
            k_clean = k.strip()
            v_clean = v.strip()
            if k_clean in progress_keys:
                if k_clean == "frame" and v_clean.isdigit():
                    cur_frame = int(v_clean)
                elif k_clean == "fps":
                    try:
                        cur_fps = float(v_clean)
                    except Exception:
                        pass
                elif k_clean in ("out_time_us", "out_time_ms") and v_clean.lstrip("-").isdigit():
                    cur_out_us = max(0, int(v_clean))
                elif k_clean == "progress":
                    now = time.time()
                    if progress_cb and (now - last_cb >= 1.2 or v_clean == "end"):
                        last_cb = now
                        frac = 0.0
                        if total_dur_sec > 0 and cur_out_us > 0:
                            frac = max(0.0, min(1.0, (cur_out_us / 1_000_000.0) / total_dur_sec))
                        progress_cb(frac, cur_frame, cur_fps)
                continue
        tail_lines.append(ln)
        if len(tail_lines) > 25:
            tail_lines.pop(0)
    proc.wait()
    if proc.returncode != 0:
        detail = " | ".join(tail_lines[-4:])[:280] if tail_lines else f"exit code {proc.returncode}"
        raise RuntimeError(f"FFmpeg falhou em {label}: {detail}")

def build_audio_args(raw_in, a_codec, out_ext, use_audio, codec="h264", trim_start=0.0, trim_dur=0.0, is_trimmed=False):
    if out_ext == "gif" or not use_audio or not a_codec:
        return ["-an"]
    if is_trimmed:
        ss_args = ["-ss", f"{max(0.0, float(trim_start)):.3f}"] if trim_start and float(trim_start) > 0 else []
        t_args = ["-t", f"{max(0.1, float(trim_dur)):.3f}"] if trim_dur and float(trim_dur) > 0 else []
        a_enc = ["-c:a", "pcm_s16le", "-ac", "2"] if (out_ext == "mov" and codec == "prores") else ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]
        return ss_args + ["-i", raw_in] + t_args + ["-map", "0:v:0", "-map", "1:a:0"] + a_enc + ["-shortest"]
    if out_ext == "mp4" or codec != "prores":
        if a_codec in ("aac", "mp3", "ac3", "eac3") or (out_ext == "mov" and a_codec in ("pcm_s16le", "pcm_s24le")):
            return ["-i", raw_in, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "copy"]
        return ["-i", raw_in, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "aac", "-b:a", "192k", "-ac", "2"]
    if a_codec in ("pcm_s16le", "pcm_s24le", "aac"):
        return ["-i", raw_in, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "copy"]
    return ["-i", raw_in, "-map", "0:v:0", "-map", "1:a:0", "-c:a", "pcm_s16le", "-ac", "2"]

def build_final_video_candidates(codec, crf, target_fps=60):
    if codec == "gif":
        fps_prefix = "fps=50," if float(target_fps) > 50 else ""
        return [("GIF PaletteGen", ["-vf", f"{fps_prefix}split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3", "-loop", "0"])]
    fps_val = float(target_fps) if target_fps else 60.0
    fps_arg = f"{fps_val:.6f}".rstrip("0").rstrip(".")
    if codec == "prores":
        return [("CPU ProRes", ["-vsync", "cfr", "-r", fps_arg, "-c:v", "prores_ks", "-profile:v", "2", "-threads", "0"])]
    gop_str = str(max(12, min(60, int(round(fps_val * 0.5)))))
    candidates = []
    if codec == "hevc":
        if has_nvenc_encoder():
            candidates.append(("NVENC HEVC", ["-vsync", "cfr", "-r", fps_arg, "-c:v", "hevc_nvenc", "-preset", "p1", "-rc", "vbr", "-cq", str(crf), "-b:v", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-maxrate", "45M", "-bufsize", "90M", "-tag:v", "hvc1"]))
        candidates.append(("CPU x265", ["-vsync", "cfr", "-r", fps_arg, "-c:v", "libx265", "-crf", str(crf), "-preset", "veryfast", "-threads", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-maxrate", "45M", "-bufsize", "90M", "-tag:v", "hvc1"]))
        return candidates
    if has_nvenc_encoder():
        candidates.append(("NVENC H.264", ["-vsync", "cfr", "-r", fps_arg, "-c:v", "h264_nvenc", "-preset", "p2", "-rc", "vbr", "-cq", str(crf), "-b:v", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M"]))
    candidates.append(("CPU x264", ["-vsync", "cfr", "-r", fps_arg, "-c:v", "libx264", "-crf", str(crf), "-preset", "veryfast", "-threads", "0", "-pix_fmt", "yuv420p", "-g", gop_str, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M"]))
    return candidates

def create_seamless_loop_bridge_part_w(parts_list, fps_str_val, exp_val, target_fps_val, model_dir_abs, fp16_opt, uhd_opt, target_codec, target_crf, use_nvenc, out_w, out_h, log_cb=None, target_timescale=None):
    import cv2
    import numpy as np

    if not parts_list:
        return 0

    def _read_first_frame(path):
        cap = cv2.VideoCapture(path)
        try:
            ok, frame = cap.read()
            return frame if ok and frame is not None else None
        finally:
            cap.release()

    def _read_last_frame(path):
        cap = cv2.VideoCapture(path)
        last_f = None
        try:
            total_f = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
            if total_f > 12:
                cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, total_f - 12))
            while True:
                ok, frame = cap.read()
                if not ok or frame is None:
                    break
                last_f = frame
            if last_f is None and total_f > 0:
                cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                while True:
                    ok, frame = cap.read()
                    if not ok or frame is None:
                        break
                    last_f = frame
            return last_f
        finally:
            cap.release()

    first_frame = _read_first_frame(parts_list[0])
    last_frame = _read_last_frame(parts_list[-1])
    if first_frame is None or last_frame is None:
        if log_cb:
            log_cb("Aviso loop contínuo: não foi possível ler extremos do vídeo — seguindo sem quadros extras.", "warn")
        return 0
    if first_frame.shape != last_frame.shape:
        last_frame = cv2.resize(last_frame, (first_frame.shape[1], first_frame.shape[0]), interpolation=cv2.INTER_AREA)

    mean_diff = float(np.mean(np.abs(last_frame.astype(np.int16) - first_frame.astype(np.int16))))
    if mean_diff < 0.35:
        if log_cb:
            log_cb("Loop contínuo: quadro final e inicial já coincidem perfeitamente — nenhum quadro extra necessário.", "info")
        return 0

    if mean_diff <= 8.0:
        bridge_exp = max(int(exp_val), 2)
    elif mean_diff <= 28.0:
        bridge_exp = min(5, max(int(exp_val) + 1, 3))
    else:
        bridge_exp = min(5, max(int(exp_val) + 2, 4))
    expected_mid = (2 ** bridge_exp) - 1
    if log_cb:
        log_cb(f"Loop contínuo: gerando {expected_mid} quadro(s) de transição por IA (fim -> início, Δ={mean_diff:.1f})...", "info")

    bridge_in_png0 = "loop_bridge_0.png"
    bridge_in_png1 = "loop_bridge_1.png"
    bridge_in_mp4 = "loop_bridge_in.mp4"
    bridge_rife_mp4 = "loop_bridge_rife.mp4"
    bridge_part_out = "parts_out/interp_zzzz_loop.mp4"
    try:
        cv2.imwrite(bridge_in_png0, last_frame)
        cv2.imwrite(bridge_in_png1, first_frame)
        run_ffmpeg([
            "ffmpeg", "-y", "-framerate", str(fps_str_val),
            "-i", "loop_bridge_%d.png",
            "-c:v", "libx264", "-preset", "ultrafast", "-crf", "4",
            "-pix_fmt", "yuv420p", bridge_in_mp4
        ], "preparar par de quadros do loop contínuo")

        abs_in = os.path.abspath(bridge_in_mp4)
        abs_out = os.path.abspath(bridge_rife_mp4)
        cur_fp16 = fp16_opt
        cur_uhd = uhd_opt
        rife_ok = False
        last_err = ""
        for _ in range(3):
            if os.path.exists(abs_out):
                os.remove(abs_out)
            cmd = [
                sys.executable, "_fluxo_rife_runner.py",
                f"--exp={bridge_exp}",
                f"--fps={max(1, int(round(target_fps_val)))}",
                f"--model={model_dir_abs}",
                f"--video={abs_in}",
                f"--output={abs_out}",
            ]
            if cur_fp16:
                cmd.append(cur_fp16)
            if cur_uhd:
                cmd.append(cur_uhd)
            sub_env = os.environ.copy()
            sub_env["FLUXO_SCENE_CUT_SSIM"] = "0"
            sub_env["FLUXO_DISABLE_PIPE_WRITER"] = "1"
            res = subprocess.run(cmd, cwd="Practical-RIFE", env=sub_env, capture_output=True, text=True)
            if res.returncode == 0 and os.path.exists(abs_out) and os.path.getsize(abs_out) > 0:
                rife_ok = True
                break
            last_err = (res.stderr or res.stdout or "")[-220:]
            if not cur_uhd and ("out of memory" in last_err.lower() or "cuda" in last_err.lower()):
                cur_uhd = detect_uhd_flag()
                continue
            if cur_fp16:
                cur_fp16 = ""
                continue
            break

        if not rife_ok:
            if log_cb:
                log_cb(f"Aviso loop contínuo: IA não concluiu ponte ({last_err.strip() or 'erro'}) — seguindo sem quadros extras.", "warn")
            return 0

        cap = cv2.VideoCapture(abs_out)
        gen_frames = []
        try:
            while True:
                ok, frm = cap.read()
                if not ok or frm is None:
                    break
                gen_frames.append(frm)
        finally:
            cap.release()

        if len(gen_frames) >= 1 + expected_mid:
            mid_frames = gen_frames[1 : 1 + expected_mid]
        elif len(gen_frames) > 2:
            mid_frames = gen_frames[1:-1]
        else:
            mid_frames = []

        if not mid_frames:
            return 0

        bh, bw = mid_frames[0].shape[:2]
        if int(out_w) > 0 and int(out_h) > 0 and (bw != int(out_w) or bh != int(out_h)):
            mid_frames = [cv2.resize(f, (int(out_w), int(out_h)), interpolation=cv2.INTER_AREA) for f in mid_frames]
            bw, bh = int(out_w), int(out_h)

        fps_arg = f"{float(target_fps_val):.6f}"
        gop_arg = str(max(12, min(60, int(round(float(target_fps_val) * 0.5)))))
        ts_args = ["-video_track_timescale", str(int(target_timescale))] if target_timescale and int(target_timescale) > 0 else []
        base_ff = [
            "ffmpeg", "-y", "-nostdin", "-loglevel", "error",
            "-f", "rawvideo", "-vcodec", "rawvideo", "-pix_fmt", "bgr24",
            "-s", f"{bw}x{bh}", "-r", fps_arg, "-i", "pipe:0", "-an",
        ]
        codecs_to_try = []
        if use_nvenc and target_codec != "hevc":
            codecs_to_try.append([
                "-c:v", "h264_nvenc", "-preset", "p2", "-rc", "vbr", "-cq", str(target_crf), "-b:v", "0",
                "-pix_fmt", "yuv420p", "-g", gop_arg, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M", "-vsync", "cfr", "-r", fps_arg
            ] + ts_args + [bridge_part_out])
        codecs_to_try.append([
            "-c:v", "libx264", "-preset", "veryfast", "-crf", str(target_crf), "-threads", "0",
            "-pix_fmt", "yuv420p", "-g", gop_arg, "-bf", "0", "-maxrate", "45M", "-bufsize", "90M", "-vsync", "cfr", "-r", fps_arg
        ] + ts_args + [bridge_part_out])

        encoded = False
        for c_args in codecs_to_try:
            proc = subprocess.Popen(base_ff + c_args, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            try:
                for frm in mid_frames:
                    proc.stdin.write(frm.tobytes())
                proc.stdin.close()
                proc.communicate(timeout=60)
                if proc.returncode == 0 and os.path.exists(bridge_part_out) and os.path.getsize(bridge_part_out) > 0:
                    encoded = True
                    break
            except Exception:
                proc.kill()
                proc.wait()
        if not encoded:
            if os.path.exists(bridge_part_out):
                os.remove(bridge_part_out)
            if log_cb:
                log_cb("Aviso loop contínuo: falha ao codificar transição — seguindo sem quadros extras.", "warn")
            return 0
        if log_cb:
            log_cb(f"Loop contínuo concluído: +{len(mid_frames)} quadro(s) conectando o fim ao início.", "info")
        return len(mid_frames)
    finally:
        for tmp_p in (bridge_in_png0, bridge_in_png1, bridge_in_mp4, bridge_rife_mp4):
            try:
                if os.path.exists(tmp_p):
                    os.remove(tmp_p)
            except Exception:
                pass

def render_colab_ui(video_title, orig_name, stage_label, pct, cur_frame, tot_frames, fps_now, eta, gpu_name, vram_used, vram_total, cur_part=None, tot_parts=None, force=False):
    global _last_ui_draw
    now = time.time()
    if not force and (now - _last_ui_draw) < 0.75:
        return
    _last_ui_draw = now
    if clear_output is not None:
        clear_output(wait=True)
    filled = int(max(0, min(30, round((pct / 100.0) * 30))))
    bar = "█" * filled + "░" * (30 - filled)
    part_txt = f" | Parte {cur_part}/{tot_parts}" if (tot_parts and tot_parts > 1) else ""
    eta_txt = f"{eta}s" if eta is not None else "—"
    vram_txt = f"{vram_used}/{vram_total} MB" if vram_total > 0 else "N/A"
    print("=" * 72)
    print(f"  FluxoFrame Worker  |  Vídeo: {video_title} ({orig_name})")
    print(f"  GPU: {gpu_name}  |  VRAM: {vram_txt}")
    print("-" * 72)
    print(f"  Etapa : {stage_label}{part_txt}")
    print(f"  [{bar}] {pct:5.1f}%")
    print(f"  Quadros: {cur_frame:,} / {tot_frames:,}  |  Velocidade: {fps_now:.1f} fps  |  ETA: {eta_txt}")
    if _colab_log_history:
        print("-" * 72)
        for ln in _colab_log_history[-14:]:
            print(f"  {ln}")
    print("=" * 72)
    sys.stdout.flush()

print("1/3 Preparando Practical-RIFE, scikit-video e pesos do modelo em paralelo...")
def _has_module_w(mod_name):
    try:
        return importlib.util.find_spec(mod_name) is not None
    except Exception:
        return False

def _ensure_deps_w():
    needed = [
        ("skvideo", "scikit-video"),
        ("ffmpeg", "ffmpeg-python"),
        ("tqdm", "tqdm"),
        ("cv2", "opencv-python"),
        ("moviepy.editor", "moviepy<2.0"),
    ]
    missing = [pkg for mod, pkg in needed if not _has_module_w(mod)]
    if missing:
        uv_bin = shutil.which("uv")
        ok_uv = False
        if uv_bin:
            res = subprocess.run([uv_bin, "pip", "install", "--system", "-q", "--no-progress"] + missing, capture_output=True, text=True)
            ok_uv = res.returncode == 0
        if not ok_uv:
            subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--disable-pip-version-check", "--no-input"] + missing, check=True)
    try:
        sk_spec = importlib.util.find_spec("skvideo")
    except Exception:
        sk_spec = None
    if sk_spec and sk_spec.submodule_search_locations:
        sk_dir = sk_spec.submodule_search_locations[0]
        marker = os.path.join(sk_dir, ".fluxo_np_patched")
        if not os.path.exists(marker):
            for sk_root, _, sk_files in os.walk(sk_dir):
                for sk_file in sk_files:
                    if sk_file.endswith(".py"):
                        fp = os.path.join(sk_root, sk_file)
                        with open(fp, "r", encoding="utf-8", errors="ignore") as f_in:
                            src_txt = f_in.read()
                        fixed_txt = re.sub(r"\\bnp\\.float\\b", "float", src_txt)
                        fixed_txt = re.sub(r"\\bnp\\.int\\b", "int", fixed_txt)
                        fixed_txt = re.sub(r"\\bnp\\.bool\\b", "bool", fixed_txt)
                        if fixed_txt != src_txt:
                            with open(fp, "w", encoding="utf-8") as f_out:
                                f_out.write(fixed_txt)
            try:
                with open(marker, "w", encoding="utf-8") as mf:
                    mf.write("ok\\n")
            except Exception:
                pass

train_log_dir = os.path.join("Practical-RIFE", "train_log")
repo_ok_w = os.path.exists(os.path.join("Practical-RIFE", "inference_video.py"))
weights_ok_w = os.path.exists(os.path.join(train_log_dir, "flownet.pkl"))

def _clone_repo_w():
    if not repo_ok_w:
        if os.path.exists("Practical-RIFE"):
            shutil.rmtree("Practical-RIFE", ignore_errors=True)
        subprocess.run(["git", "clone", "--depth", "1", "--single-branch", "-q", "https://github.com/hzwer/Practical-RIFE.git"], check=True)

def _dl_weights_w():
    if not weights_ok_w:
        with requests.get("https://huggingface.co/Bash2X/RIFE-Models/resolve/main/RIFE_v4.25.zip", stream=True, timeout=180) as r:
            r.raise_for_status()
            with open("rife_weights.zip", "wb") as wf:
                for ch in r.iter_content(chunk_size=1024 * 1024):
                    if ch:
                        wf.write(ch)

with concurrent.futures.ThreadPoolExecutor(max_workers=3) as w_pool:
    f1 = w_pool.submit(_ensure_deps_w)
    f2 = w_pool.submit(_clone_repo_w)
    f3 = w_pool.submit(_dl_weights_w)
    f1.result()
    f2.result()
    f3.result()

if not weights_ok_w:
    os.makedirs(train_log_dir, exist_ok=True)
    with zipfile.ZipFile("rife_weights.zip", "r") as zf:
        for member in zf.infolist():
            norm_name = member.filename.replace("\\\\", "/")
            if member.is_dir() or norm_name.startswith("__MACOSX/") or "/__MACOSX/" in norm_name:
                continue
            fname = os.path.basename(norm_name)
            if fname and not fname.startswith("._") and fname != ".DS_Store":
                with zf.open(member) as src, open(os.path.join(train_log_dir, fname), "wb") as dst:
                    dst.write(src.read())
    try:
        os.remove("rife_weights.zip")
    except Exception:
        pass

class JobCanceledError(Exception):
    pass

def report(api_base, job_id, token, video_title, orig_name, stage, pct, current_frame=0, total_frames=1, proc_fps=0.0, eta=None, log=None, level="info", status="running", cur_part=None, tot_parts=None, source_fps=None, error_message=None, force_ui=False, heartbeat_only=False):
    global _last_progress_log_ts, _last_http_report_ts, _last_sent_log_line
    if _remote_cancel_requested_w and status == "running":
        raise JobCanceledError("Interpolação cancelada pelo usuário no site.")
    gpu_name, vram_used, vram_total = get_gpu_stats()
    stage_names = {
        "downloading_source": "Baixando vídeo do site",
        "extracting_frames": "Normalizando e segmentando vídeo",
        "interpolating": "Interpolando quadros na GPU",
        "encoding_video": "Unindo partes e codificando",
        "uploading_result": "Enviando vídeo pronto ao site",
        "completed": "Concluído!",
        "error": "Erro no processamento",
    }
    stage_label = stage_names.get(stage, stage)
    part_txt = f" (Parte {cur_part}/{tot_parts})" if (tot_parts and tot_parts > 1) else ""
    eta_txt = f"{eta}s" if eta is not None else "—"
    vram_txt = f"{vram_used}/{vram_total} MB" if vram_total > 0 else "N/A"
    now_ts = time.time()
    effective_log = log
    should_post_http = True
    with _report_lock:
        if not heartbeat_only and status == "running":
            _hb_state["api_base"] = api_base
            _hb_state["job_id"] = job_id
            _hb_state["token"] = token
            _hb_state["video_title"] = video_title
            _hb_state["orig_name"] = orig_name
            _hb_state["stage"] = stage
            _hb_state["pct"] = pct
            _hb_state["cur_frame"] = current_frame
            _hb_state["tot_frames"] = total_frames
            _hb_state["fps"] = proc_fps
            _hb_state["eta"] = eta
            _hb_state["cur_part"] = cur_part
            _hb_state["tot_parts"] = tot_parts
        elif status in ("completed", "error"):
            _hb_state["active"] = False
        if not heartbeat_only and not effective_log and (now_ts - _last_progress_log_ts) >= 2.0:
            effective_log = f"[{video_title} · {orig_name}] {stage_label}{part_txt}: {pct:.1f}% · {int(current_frame):,}/{int(total_frames):,} quadros · {float(proc_fps):.1f} fps · ETA {eta_txt} · {gpu_name} ({vram_txt})"
            _last_progress_log_ts = now_ts
        if effective_log and effective_log != _last_sent_log_line:
            _last_sent_log_line = effective_log
            stamp = time.strftime("%H:%M:%S")
            _colab_log_history.append(f"{stamp} {effective_log}")
            if len(_colab_log_history) > 120:
                del _colab_log_history[:-120]
        else:
            effective_log = None
        if status == "running" and not heartbeat_only and not force_ui and not effective_log and (now_ts - _last_http_report_ts) < 1.25:
            should_post_http = False
        else:
            _last_http_report_ts = now_ts
        render_colab_ui(
            video_title, orig_name, stage_label, pct, current_frame, total_frames, proc_fps, eta,
            gpu_name, vram_used, vram_total, cur_part, tot_parts, force=force_ui or bool(effective_log)
        )
    if not should_post_http:
        return
    payload = {
        "token": token,
        "status": status,
        "stage": stage,
        "progressPercent": round(float(pct), 1),
        "currentFrame": int(current_frame),
        "totalTargetFrames": int(total_frames),
        "processingFps": round(float(proc_fps), 1),
        "etaSeconds": eta,
        "gpuName": gpu_name,
        "vramUsedMb": vram_used,
        "vramTotalMb": vram_total,
    }
    if source_fps is not None:
        payload["sourceFps"] = round(float(source_fps), 2)
    if cur_part is not None:
        payload["currentPart"] = int(cur_part)
    if tot_parts is not None:
        payload["totalParts"] = int(tot_parts)
    if error_message:
        payload["errorMessage"] = str(error_message)[:400]
    if effective_log:
        payload["logMessage"] = effective_log
        payload["logLevel"] = level
    if status == "running" and not force_ui and not heartbeat_only:
        _enqueue_async_http_w(f"{api_base}/api/jobs/{job_id}/progress", payload)
        return
    with _async_http_lock_w:
        _async_http_pending_w = None
    max_attempts = 3 if status in ("completed", "error") else 1
    req_timeout = 20 if status in ("completed", "error") else 10
    for attempt_idx in range(max_attempts):
        try:
            r = _http_session.post(f"{api_base}/api/jobs/{job_id}/progress", json=payload, timeout=req_timeout)
            r.raise_for_status()
            try:
                if status == "running" and r.json().get("canceled"):
                    raise JobCanceledError("Interpolação cancelada pelo usuário no site.")
            except ValueError:
                pass
            break
        except JobCanceledError:
            raise
        except Exception as exc:
            if attempt_idx + 1 >= max_attempts:
                print("Aviso ao enviar progresso:", exc)
            else:
                time.sleep(1.5)

def _heartbeat_loop_w():
    while _hb_state["active"]:
        time.sleep(5.0)
        if not _hb_state["active"]:
            break
        if _last_http_report_ts > 0 and (time.time() - _last_http_report_ts) >= 20.0:
            try:
                with _report_lock:
                    snap = dict(_hb_state)
                if not snap.get("active") or not snap.get("job_id"):
                    break
                report(
                    snap["api_base"], snap["job_id"], snap["token"], snap["video_title"], snap["orig_name"],
                    snap["stage"], snap["pct"], snap["cur_frame"], snap["tot_frames"],
                    snap["fps"], snap["eta"], cur_part=snap["cur_part"], tot_parts=snap["tot_parts"],
                    force_ui=True, heartbeat_only=True
                )
            except JobCanceledError:
                _hb_state["active"] = False
                break
            except Exception:
                pass

def process_job(job, api_base=API_BASE):
    job_id = job["id"]
    token = job["token"]
    video_title = job.get("title", "Vídeo")
    orig_name = job.get("fileName", "video.mp4")
    target_mode = job.get("targetMode") or "multiplier"
    mult_val = max(0.25, min(16.0, float(job.get("multiplier") or 2)))
    explicit_target_fps = float(job.get("targetFps") or 0)
    chunk_sec = int(job.get("chunkDurationSec", 0))
    codec = job.get("codec", "h264")
    crf = int(job.get("crf", 16))
    audio_copy = job.get("audioMode", "copy") == "copy"
    uhd_flag = detect_uhd_flag() if job.get("uhdMode") else ""
    scene_detection = job.get("sceneDetection", True) is not False
    scene_threshold = float(job.get("sceneThreshold", 0.3) or 0.3)
    seamless_loop = bool(job.get("seamlessLoop", False))
    trim_start_raw = job.get("trimStartSec")
    trim_end_raw = job.get("trimEndSec")
    fallback_fps = float(job.get("sourceFps") or 30)
    output_ext = "gif" if codec == "gif" else ("mov" if codec in ("prores", "mov") else "mp4")
    orig_ext = os.path.splitext(orig_name)[1].lower()
    if not orig_ext.startswith(".") or len(orig_ext) > 8:
        orig_ext = ".mp4"
    raw_input = f"raw_input{orig_ext}"
    output_video = f"output_interpolated.{output_ext}"

    try:
        global _remote_cancel_requested_w
        _remote_cancel_requested_w = False
        total_out_est = max(1, int(job.get("totalTargetFrames", 240)))
        with _report_lock:
            _hb_state["active"] = True
            _hb_state["api_base"] = api_base
            _hb_state["job_id"] = job_id
            _hb_state["token"] = token
            _hb_state["video_title"] = video_title
            _hb_state["orig_name"] = orig_name
            _hb_state["stage"] = "downloading_source"
            _hb_state["pct"] = 10.0
            _hb_state["cur_frame"] = 0
            _hb_state["tot_frames"] = total_out_est
            _hb_state["fps"] = 0.0
            _hb_state["eta"] = None
            _hb_state["cur_part"] = None
            _hb_state["tot_parts"] = None
        threading.Thread(target=_heartbeat_loop_w, daemon=True).start()
        source_drive_id = job.get("sourceDriveFileId") or ""
        drive_folder_id = job.get("driveFolderId") or ""
        if source_drive_id:
            report(api_base, job_id, token, video_title, orig_name, "downloading_source", 10, 0, total_out_est, log=f"[{video_title} · {orig_name}] Baixando vídeo direto do Google Drive (0 MB no servidor)...", force_ui=True)
            download_drive_file(source_drive_id, raw_input, get_drive_token())
        else:
            report(api_base, job_id, token, video_title, orig_name, "downloading_source", 10, 0, total_out_est, log=f"[{video_title} · {orig_name}] Baixando vídeo do site em blocos de até 15 MB...", force_ui=True)
            source_url = f"{api_base}/api/jobs/{job_id}/source?token={token}"
            head = requests.head(source_url, timeout=30)
            total_size = int(head.headers.get("Content-Length", "0"))
            if total_size > 0:
                with open(raw_input, "wb") as f:
                    for start in range(0, total_size, UPLOAD_CHUNK_BYTES):
                        end = min(total_size - 1, start + UPLOAD_CHUNK_BYTES - 1)
                        r = requests.get(source_url, headers={"Range": f"bytes={start}-{end}"}, timeout=120)
                        r.raise_for_status()
                        f.write(r.content)
            else:
                with requests.get(source_url, stream=True, timeout=120) as r:
                    r.raise_for_status()
                    with open(raw_input, "wb") as f:
                        for ch in r.iter_content(chunk_size=1024 * 1024):
                            if ch:
                                f.write(ch)

        cuda_info = probe_torch_cuda()
        torch_cuda_ok = bool(cuda_info.get("cuda"))
        nvenc_ok = has_nvenc_encoder()
        fp16_flag = detect_rife_fp16_flag() if torch_cuda_ok else ""
        ensure_rife_turbo_runner()
        _, _, vram_total_mb = get_gpu_stats()

        if has_nvidia_gpu() and not torch_cuda_ok:
            report(
                api_base, job_id, token, video_title, orig_name, "extracting_frames", 19, 0, total_out_est,
                log=f"[{video_title} · {orig_name}] Aviso: GPU detectada, mas PyTorch CUDA respondeu False ({cuda_info.get('error') or cuda_info.get('torch')}).",
                level="warn", force_ui=True
            )

        meta = probe_media(raw_input)
        r_fps_safe = None if (orig_ext == ".gif" and not meta["avg_fps"] and meta["r_fps"] and meta["r_fps"] >= 99.0) else meta["r_fps"]
        base_fps = meta["avg_fps"] or r_fps_safe or fallback_fps
        detected_fps = round(base_fps, 2)
        fps_str = f"{base_fps:.3f}".rstrip("0").rstrip(".")
        if target_mode == "fps" and explicit_target_fps >= 1.0:
            target_fps_calc = explicit_target_fps
            desired_mult = max(0.1, target_fps_calc / max(0.1, base_fps))
        else:
            desired_mult = max(0.1, mult_val)
            target_fps_calc = base_fps * desired_mult
        exp = 0 if desired_mult <= 1.001 else max(1, min(4, int(math.ceil(math.log2(desired_mult)))))
        rife_in_fps = base_fps * (2 ** exp)
        target_fps_str = f"{target_fps_calc:.6f}".rstrip("0").rstrip(".")
        scene_cut_ssim = round(max(0.05, min(0.18, 0.24 - scene_threshold * 0.35)), 3) if scene_detection else 0.0
        is_cfr = not (meta["r_fps"] and meta["avg_fps"] and abs(meta["r_fps"] - meta["avg_fps"]) > 0.25)
        raw_dur = meta["duration"] if meta["duration"] > 0 else float(job.get("durationSec") or 0)
        eff_start = max(0.0, float(trim_start_raw)) if isinstance(trim_start_raw, (int, float)) else 0.0
        if raw_dur > 0.2:
            eff_start = min(eff_start, max(0.0, raw_dur - 0.1))
        eff_end = float(trim_end_raw) if isinstance(trim_end_raw, (int, float)) else raw_dur
        if raw_dur > 0 and eff_end > 0:
            eff_end = min(raw_dur, eff_end)
        if (trim_start_raw is not None or trim_end_raw is not None) and eff_end <= eff_start + 0.05:
            eff_end = raw_dur if raw_dur > eff_start + 0.05 else eff_start + 0.5
        is_trimmed = (eff_start > 0.02) or (raw_dur > 0 and eff_end > 0 and eff_end < raw_dur - 0.05)
        norm_dur = max(0.1, round(eff_end - eff_start, 3)) if is_trimmed else raw_dur
        est_norm_frames = max(1, int(round(norm_dur * base_fps))) if norm_dur > 0 else max(1, int(round(total_out_est / max(0.1, desired_mult))))
        if norm_dur > 0:
            total_out_est = max(1, int(round(est_norm_frames * desired_mult)))

        if not uhd_flag and (meta["width"] * meta["height"] >= int(3840 * 2160 * 0.85)):
            uhd_flag = detect_uhd_flag()
            report(api_base, job_id, token, video_title, orig_name, "extracting_frames", 20, 0, total_out_est, log=f"[{video_title} · {orig_name}] Vídeo 4K detectado ({meta['width']}x{meta['height']}) — ativando {uhd_flag} automaticamente.", source_fps=detected_fps, force_ui=True)

        cpu_cores_count = os.cpu_count() or 2
        can_parallel_gpu = torch_cuda_ok and (vram_total_mb >= 20000 or (vram_total_mb >= 11000 and cpu_cores_count >= 4))
        effective_chunk_sec = chunk_sec
        if (
            effective_chunk_sec <= 0
            and (meta["width"] * meta["height"]) < int(3840 * 2160 * 0.85)
            and est_norm_frames >= 90
            and ((can_parallel_gpu and norm_dur >= 16.0) or norm_dur >= 90.0)
        ):
            effective_chunk_sec = max(12, int(math.ceil(norm_dur / 4))) if can_parallel_gpu else 45

        shutil.rmtree("parts_in", ignore_errors=True)
        shutil.rmtree("parts_out", ignore_errors=True)
        os.makedirs("parts_in", exist_ok=True)
        os.makedirs("parts_out", exist_ok=True)

        fast_copy_ok = (
            orig_ext in (".mp4", ".m4v", ".mov")
            and meta["v_codec"] == "h264"
            and meta["pix_fmt"] == "yuv420p"
            and meta["width"] > 0 and meta["height"] > 0
            and meta["width"] % 2 == 0 and meta["height"] % 2 == 0
            and is_cfr
            and not meta["has_rotation"]
            and not is_trimmed
        )

        if fast_copy_ok:
            report(api_base, job_id, token, video_title, orig_name, "extracting_frames", 22, 0, total_out_est, log=f"[{video_title} · {orig_name}] Segmentando {orig_ext.upper()} sem recodificar ({meta['width']}x{meta['height']} @ {detected_fps} fps)...", source_fps=detected_fps, force_ui=True)
            if effective_chunk_sec > 0:
                run_ffmpeg([
                    "ffmpeg", "-y", "-i", raw_input, "-map", "0:v:0",
                    "-c:v", "copy", "-an", "-avoid_negative_ts", "make_zero", "-f", "segment",
                    "-segment_time", str(effective_chunk_sec), "-reset_timestamps", "1",
                    "parts_in/part_%04d.mp4"
                ], "segmentar MP4")
            else:
                run_ffmpeg([
                    "ffmpeg", "-y", "-i", raw_input, "-map", "0:v:0",
                    "-c:v", "copy", "-an", "-avoid_negative_ts", "make_zero", "parts_in/part_0000.mp4"
                ], "preparar MP4")
        else:
            trim_msg = f" · trecho cortado {eff_start:.2f}s → {eff_end:.2f}s ({norm_dur:.2f}s)" if is_trimmed else ""
            report(api_base, job_id, token, video_title, orig_name, "extracting_frames", 22, 0, total_out_est, log=f"[{video_title} · {orig_name}] Normalizando {orig_ext.upper()} ({meta['v_codec'] or '?'}/{meta['pix_fmt'] or '?'}, {meta['width']}x{meta['height']} @ {detected_fps} fps{trim_msg}) para H.264 CFR 8-bit...", source_fps=detected_fps, force_ui=True)
            gop = max(2, int(round(base_fps * 2)))
            norm_tail = ["-f", "segment", "-segment_time", str(effective_chunk_sec), "-reset_timestamps", "1", "parts_in/part_%04d.mp4"] if effective_chunk_sec > 0 else ["parts_in/part_0000.mp4"]
            ss_prefix = ["-ss", f"{eff_start:.3f}"] if (is_trimmed and eff_start > 0) else []
            t_suffix = ["-t", f"{norm_dur:.3f}"] if is_trimmed else []
            norm_base = [
                "ffmpeg", "-y", *ss_prefix, "-i", raw_input, *t_suffix, "-map", "0:v:0", "-an",
                "-vf", "setsar=1,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p",
                "-vsync", "cfr", "-r", fps_str,
            ]
            last_norm_log_ts = [0.0]
            def _on_norm_progress(frac, f_cur, f_fps):
                pct_now = 22.0 + frac * 5.0
                norm_pct = min(100, int(round(frac * 100)))
                now_n = time.time()
                norm_log = None
                if (now_n - last_norm_log_ts[0]) >= 3.0 or frac >= 0.99:
                    last_norm_log_ts[0] = now_n
                    norm_log = f"[{video_title} · {orig_name}] Normalizando vídeo de entrada antes da GPU: {norm_pct}%"
                report(api_base, job_id, token, video_title, orig_name, "extracting_frames", pct_now, 0, total_out_est, 0.0, None, log=norm_log, source_fps=detected_fps)

            norm_done = False
            if nvenc_ok:
                nvenc_cmd = norm_base + [
                    "-c:v", "h264_nvenc", "-preset", "p1", "-rc", "vbr", "-cq", "14", "-b:v", "0",
                    "-pix_fmt", "yuv420p", "-g", str(gop), "-keyint_min", str(gop)
                ] + norm_tail
                try:
                    run_ffmpeg_with_progress(nvenc_cmd, "normalizar via GPU NVENC", norm_dur, _on_norm_progress)
                    norm_done = True
                except Exception as nv_err:
                    for leftover in glob.glob("parts_in/part_*.mp4"):
                        os.remove(leftover)
                    report(api_base, job_id, token, video_title, orig_name, "extracting_frames", 22, 0, total_out_est, log=f"[{video_title} · {orig_name}] Aviso NVENC ({nv_err}) — alternando para CPU libx264...", level="warn", source_fps=detected_fps, force_ui=True)
            if not norm_done:
                cpu_cmd = norm_base + [
                    "-c:v", "libx264", "-preset", "superfast", "-crf", "12", "-threads", "0",
                    "-pix_fmt", "yuv420p", "-g", str(gop), "-keyint_min", str(gop), "-sc_threshold", "0"
                ] + norm_tail
                run_ffmpeg_with_progress(cpu_cmd, "normalizar e segmentar vídeo", norm_dur, _on_norm_progress)

        raw_parts = sorted(glob.glob("parts_in/part_*.mp4"))
        parts = []
        for p in raw_parts:
            fc = count_video_frames(p)
            if fc <= 0:
                os.remove(p)
                continue
            if fc < 4 and len(parts) > 0:
                prev_p = parts[-1]
                merged_tmp = prev_p + ".merged.mp4"
                with open("merge_pair.txt", "w") as mf:
                    mf.write(f"file '{os.path.abspath(prev_p)}'\\n")
                    mf.write(f"file '{os.path.abspath(p)}'\\n")
                run_ffmpeg(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", "merge_pair.txt", "-c", "copy", merged_tmp], "unir trecho curto")
                os.replace(merged_tmp, prev_p)
                os.remove(p)
            else:
                parts.append(p)
        if os.path.exists("merge_pair.txt"):
            os.remove("merge_pair.txt")
        if len(parts) >= 2 and count_video_frames(parts[0]) < 4:
            merged_head = parts[1] + ".head_merged.mp4"
            with open("merge_pair.txt", "w") as mf:
                mf.write(f"file '{os.path.abspath(parts[0])}'\\n")
                mf.write(f"file '{os.path.abspath(parts[1])}'\\n")
            run_ffmpeg(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", "merge_pair.txt", "-c", "copy", merged_head], "unir trecho inicial curto")
            os.replace(merged_head, parts[1])
            os.remove(parts[0])
            parts.pop(0)
            if os.path.exists("merge_pair.txt"):
                os.remove("merge_pair.txt")
        if not parts:
            raise RuntimeError("Nenhum quadro de vídeo válido encontrado no arquivo enviado.")

        part_frame_counts = [max(1, count_video_frames(p)) for p in parts]
        total_in_frames = sum(part_frame_counts)
        total_out_frames = max(1, int(round(total_in_frames * desired_mult)))
        total_parts = max(1, len(parts))
        gpu_workers = compute_gpu_workers(torch_cuda_ok, vram_total_mb, meta["width"], meta["height"], total_parts)
        part_done_in = [0] * total_parts
        part_progress_lock = threading.Lock()
        start_ts = time.time()
        abs_model_dir = os.path.abspath(train_log_dir)

        turbo_tags = [
            f"PyTorch CUDA ({cuda_info.get('name') or 'GPU'})" if torch_cuda_ok else "CPU",
            f"{meta['width']}x{meta['height']}",
            "FP16 Tensor Cores" if fp16_flag else "FP32",
            "NVENC Pipe" if nvenc_ok else "x264 Pipe",
            f"{gpu_workers} worker(s) em paralelo",
        ]
        report(
            api_base, job_id, token, video_title, orig_name, "interpolating", 28, 0, total_out_frames,
            log=f"[{video_title} · {orig_name}] Modo Turbo ativado: {' · '.join(turbo_tags)} ({total_parts} parte(s) → {target_fps_calc:.2f} fps).",
            cur_part=1, tot_parts=total_parts, force_ui=True
        )

        def _run_part_w(idx, part_path):
            part_out = f"parts_out/interp_{idx:04d}.mp4"
            part_in_frames = part_frame_counts[idx - 1]

            if part_in_frames < 2 or exp == 0:
                run_ffmpeg([
                    "ffmpeg", "-y", "-i", part_path, "-an",
                    "-vf", f"fps={target_fps_str}",
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf),
                    "-pix_fmt", "yuv420p", "-bf", "0", part_out
                ], f"ajustar trecho {idx} para {target_fps_str} fps")
                with part_progress_lock:
                    part_done_in[idx - 1] = part_in_frames
                return

            abs_part_in = os.path.abspath(part_path)
            abs_part_out = os.path.abspath(part_out)
            local_uhd = uhd_flag
            local_fp16 = fp16_flag
            disable_pipe = False

            for attempt in range(3):
                cmd = [
                    sys.executable, "_fluxo_rife_runner.py",
                    f"--exp={exp}",
                    f"--fps={max(1, int(round(rife_in_fps)))}",
                    f"--model={abs_model_dir}",
                    f"--video={abs_part_in}",
                    f"--output={abs_part_out}",
                ]
                if local_fp16:
                    cmd.append(local_fp16)
                if local_uhd:
                    cmd.append(local_uhd)

                sub_env = os.environ.copy()
                sub_env["FLUXO_USE_NVENC"] = "1" if nvenc_ok else "0"
                sub_env["FLUXO_TARGET_CODEC"] = codec
                sub_env["FLUXO_TARGET_CRF"] = str(crf)
                sub_env["FLUXO_PIPE_IN_FPS"] = f"{rife_in_fps:.6f}"
                sub_env["FLUXO_TARGET_FPS"] = f"{target_fps_calc:.6f}"
                sub_env["FLUXO_SCENE_CUT_SSIM"] = str(scene_cut_ssim)
                if disable_pipe:
                    sub_env["FLUXO_DISABLE_PIPE_WRITER"] = "1"

                proc = subprocess.Popen(cmd, cwd="Practical-RIFE", env=sub_env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
                line_q = queue.Queue(maxsize=256)
                def _drain_stdout_w(p_out, q_out):
                    try:
                        for raw_ln in p_out:
                            q_out.put(raw_ln)
                    except Exception:
                        pass
                    finally:
                        q_out.put(None)
                threading.Thread(target=_drain_stdout_w, args=(proc.stdout, line_q), daemon=True).start()

                tail_lines = []
                last_activity_ts = time.time()
                last_hb_ts = time.time()
                stalled = False
                while True:
                    try:
                        line = line_q.get(timeout=2.0)
                    except queue.Empty:
                        now_loop = time.time()
                        if proc.poll() is not None:
                            break
                        if (now_loop - last_activity_ts) > 180.0:
                            stalled = True
                            tail_lines.append("pipe writer watchdog: processo sem progresso por 180s")
                            try:
                                proc.kill()
                            except Exception:
                                pass
                            break
                        if (now_loop - last_hb_ts) >= 20.0:
                            last_hb_ts = now_loop
                            with part_progress_lock:
                                total_done_in = sum(part_done_in)
                                overall_frac = sum(part_done_in[i] / max(1, part_frame_counts[i]) for i in range(total_parts)) / total_parts
                            cur_out = min(total_out_frames, int(round(total_done_in * desired_mult)))
                            elapsed = max(0.1, now_loop - start_ts)
                            fps_now = cur_out / elapsed
                            eta_sec = int(max(0, (total_out_frames - cur_out) / max(0.1, fps_now)))
                            pct = 28.0 + overall_frac * 58.0
                            report(api_base, job_id, token, video_title, orig_name, "interpolating", pct, cur_out, total_out_frames, fps_now, eta_sec, cur_part=idx, tot_parts=total_parts)
                        continue
                    if line is None:
                        break
                    last_activity_ts = time.time()
                    tail_lines.append(line.rstrip())
                    if len(tail_lines) > 25:
                        tail_lines.pop(0)
                    m = re.search(r"(\\d+)/(\\d+)", line)
                    if m:
                        done_in = int(m.group(1))
                        tot_in = max(1, int(m.group(2)))
                        with part_progress_lock:
                            part_done_in[idx - 1] = min(part_in_frames, int(round((done_in / tot_in) * part_in_frames)))
                            total_done_in = sum(part_done_in)
                            overall_frac = sum(part_done_in[i] / max(1, part_frame_counts[i]) for i in range(total_parts)) / total_parts
                        cur_out = min(total_out_frames, int(round(total_done_in * desired_mult)))
                        elapsed = max(0.1, time.time() - start_ts)
                        fps_now = cur_out / elapsed
                        eta_sec = int(max(0, (total_out_frames - cur_out) / max(0.1, fps_now)))
                        pct = 28.0 + overall_frac * 58.0
                        last_hb_ts = time.time()
                        report(api_base, job_id, token, video_title, orig_name, "interpolating", pct, cur_out, total_out_frames, fps_now, eta_sec, cur_part=idx, tot_parts=total_parts)
                try:
                    proc.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    stalled = True
                    tail_lines.append("pipe writer watchdog: timeout ao aguardar encerramento do subprocesso")
                    try:
                        proc.kill()
                        proc.wait(timeout=5)
                    except Exception:
                        pass
                gc.collect()

                out_ok = (not stalled) and proc.returncode == 0 and os.path.exists(abs_part_out) and os.path.getsize(abs_part_out) > 0
                if out_ok:
                    if disable_pipe and abs(float(max(1, int(round(rife_in_fps)))) - target_fps_calc) > 0.01:
                        raw_fallback = abs_part_out + ".rife_raw.mp4"
                        os.replace(abs_part_out, raw_fallback)
                        pts_scale = float(max(1, int(round(rife_in_fps)))) / max(0.1, rife_in_fps)
                        run_ffmpeg([
                            "ffmpeg", "-y", "-i", raw_fallback, "-an",
                            "-vf", f"setpts=PTS*{pts_scale:.6f},fps={target_fps_str}",
                            "-c:v", "libx264", "-preset", "veryfast", "-crf", str(crf),
                            "-pix_fmt", "yuv420p", "-bf", "0", abs_part_out
                        ], f"ajustar fps da parte {idx}")
                        if os.path.exists(raw_fallback):
                            os.remove(raw_fallback)
                    with part_progress_lock:
                        part_done_in[idx - 1] = part_in_frames
                    return

                joined_tail = "\\n".join(tail_lines)
                lower_tail = joined_tail.lower()
                if attempt < 2:
                    if not local_uhd and ("out of memory" in lower_tail or "cuda error" in lower_tail):
                        local_uhd = detect_uhd_flag()
                        report(api_base, job_id, token, video_title, orig_name, "interpolating", 28, int(round(sum(part_done_in) * desired_mult)), total_out_frames, log=f"[{video_title} · {orig_name}] Memória GPU apertada na parte {idx}/{total_parts} — tentando novamente com {local_uhd}...", level="warn", cur_part=idx, tot_parts=total_parts, force_ui=True)
                        continue
                    if ("pipe writer" in lower_tail or stalled) and not disable_pipe:
                        disable_pipe = True
                        report(api_base, job_id, token, video_title, orig_name, "interpolating", 28, int(round(sum(part_done_in) * desired_mult)), total_out_frames, log=f"[{video_title} · {orig_name}] Parte {idx}/{total_parts}: alternando gravador para modo compatível...", level="warn", cur_part=idx, tot_parts=total_parts, force_ui=True)
                        continue
                    if local_fp16:
                        local_fp16 = ""
                        report(api_base, job_id, token, video_title, orig_name, "interpolating", 28, int(round(sum(part_done_in) * desired_mult)), total_out_frames, log=f"[{video_title} · {orig_name}] Parte {idx}/{total_parts}: alternando para FP32 padrão por compatibilidade...", level="warn", cur_part=idx, tot_parts=total_parts, force_ui=True)
                        continue

                print(joined_tail)
                err_detail = " | ".join([ln.strip() for ln in tail_lines if ln.strip()][-3:])[:260]
                raise RuntimeError(f"Falha ao interpolar parte {idx}/{total_parts}" + (f": {err_detail}" if err_detail else ""))

        with concurrent.futures.ThreadPoolExecutor(max_workers=gpu_workers) as gpu_pool:
            futures = [gpu_pool.submit(_run_part_w, idx, part_path) for idx, part_path in enumerate(parts, start=1)]
            for fut in futures:
                fut.result()

        if seamless_loop:
            def _loop_log_w(msg, lvl="info"):
                report(api_base, job_id, token, video_title, orig_name, "interpolating", 85.5, total_out_frames, total_out_frames, 0.0, 0, log=f"[{video_title} · {orig_name}] {msg}", level=lvl, cur_part=total_parts, tot_parts=total_parts, force_ui=True)
            loop_timescale = None
            try:
                _first_out = next((ip for ip in sorted(glob.glob("parts_out/interp_*.mp4")) if os.path.getsize(ip) > 0), None)
                if _first_out:
                    _tb_str = probe_media(_first_out).get("time_base") or ""
                    if "/" in _tb_str:
                        _tb_parts = _tb_str.split("/", 1)
                        if _tb_parts[0] == "1" and _tb_parts[1].isdigit():
                            loop_timescale = int(_tb_parts[1])
            except Exception:
                loop_timescale = None
            extra_loop_frames = create_seamless_loop_bridge_part_w(
                parts, fps_str, max(1, exp), target_fps_calc, abs_model_dir, fp16_flag, uhd_flag,
                codec, crf, nvenc_ok, meta["width"], meta["height"], log_cb=_loop_log_w, target_timescale=loop_timescale
            )
            if extra_loop_frames > 0:
                total_out_frames += extra_loop_frames

        final_interp_fps = total_out_frames / max(0.1, time.time() - start_ts)
        report(api_base, job_id, token, video_title, orig_name, "interpolating", 86, total_out_frames, total_out_frames, final_interp_fps, 0, log=f"[{video_title} · {orig_name}] Interpolação GPU 100% concluída ({total_out_frames:,} quadros).", cur_part=total_parts, tot_parts=total_parts, force_ui=True)

        report(api_base, job_id, token, video_title, orig_name, "encoding_video", 86, total_out_frames, total_out_frames, 0.0, None, log=f"[{video_title} · {orig_name}] Unindo partes e finalizando vídeo...", cur_part=total_parts, tot_parts=total_parts, force_ui=True)
        interp_parts = [ip for ip in sorted(glob.glob("parts_out/interp_*.mp4")) if os.path.getsize(ip) > 0]
        if not interp_parts:
            raise RuntimeError("Nenhuma parte interpolada válida foi gerada para união final.")
        with open("concat_list.txt", "w") as cf:
            for ip in interp_parts:
                cf.write(f"file '{os.path.abspath(ip)}'\\n")

        can_stream_copy = False
        if codec in ("h264", "mov"):
            try:
                ip_metas = [probe_media(ip) for ip in interp_parts]
                first_m = ip_metas[0]
                can_stream_copy = (
                    first_m["v_codec"] == "h264"
                    and first_m["pix_fmt"] == "yuv420p"
                    and all(
                        m["v_codec"] == "h264"
                        and m["pix_fmt"] == "yuv420p"
                        and m["width"] == first_m["width"]
                        and m["height"] == first_m["height"]
                        and m["time_base"] == first_m["time_base"]
                        and (m["avg_fps"] or 0.0) >= target_fps_calc * 0.90
                        and (m["avg_fps"] or 0.0) <= target_fps_calc * 1.10
                        for m in ip_metas
                    )
                )
            except Exception:
                can_stream_copy = False
        enc_candidates = build_final_video_candidates(codec, crf, target_fps_calc)
        if can_stream_copy:
            enc_candidates = [("Direct Stream Copy", ["-c:v", "copy"])] + enc_candidates

        audio_args = build_audio_args(raw_input, meta["audio_codec"], output_ext, audio_copy, codec, eff_start, norm_dur, is_trimmed)
        faststart_args = ["-movflags", "+faststart"] if output_ext in ("mp4", "mov") else []
        def _on_enc_progress(frac, f_cur, f_fps):
            pct_now = 86.0 + frac * 5.0
            report(api_base, job_id, token, video_title, orig_name, "encoding_video", pct_now, total_out_frames, total_out_frames, 0.0, None, cur_part=total_parts, tot_parts=total_parts)
        audio_attempts = [audio_args, ["-an"]] if audio_args != ["-an"] else [audio_args]
        enc_done = False
        last_enc_err = None
        for a_idx, cur_audio in enumerate(audio_attempts):
            if a_idx > 0:
                report(api_base, job_id, token, video_title, orig_name, "encoding_video", 88, total_out_frames, total_out_frames, 0.0, None, log=f"[{video_title} · {orig_name}] Aviso ao copiar/converter faixa de áudio ({last_enc_err}). Finalizando vídeo sem áudio...", level="warn", cur_part=total_parts, tot_parts=total_parts, force_ui=True)
            for enc_name, c_args in enc_candidates:
                ff_cmd = ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", "concat_list.txt"] + cur_audio + c_args + faststart_args + [output_video]
                try:
                    run_ffmpeg_with_progress(ff_cmd, f"codificar vídeo final ({enc_name})", norm_dur, _on_enc_progress)
                    if codec != "gif" and os.path.exists(output_video):
                        out_meta = probe_media(output_video)
                        out_fps = out_meta.get("avg_fps") or out_meta.get("r_fps") or 0.0
                        out_frames = count_video_frames(output_video)
                        min_expected_fps = max(1.0, target_fps_calc * 0.85)
                        min_expected_frames = max(1, int(total_out_frames * 0.85)) if total_out_frames >= 4 else 1
                        if out_fps < min_expected_fps or out_frames < min_expected_frames:
                            raise RuntimeError(
                                f"saída ficou com {out_fps:.2f} fps ({out_frames} quadros), abaixo do esperado ({target_fps_calc:.2f} fps / {total_out_frames} quadros)"
                            )
                    enc_done = True
                    break
                except Exception as enc_err:
                    last_enc_err = enc_err
                    if os.path.exists(output_video):
                        os.remove(output_video)
            if enc_done:
                break
        if not enc_done:
            raise last_enc_err or RuntimeError("Falha ao codificar vídeo final.")

        file_size = os.path.getsize(output_video)
        if source_drive_id:
            _stem = re.sub(r"[_\\-\\s]+\\d+(?:[.,]\\d+)?\\s*fps$", "", os.path.splitext(orig_name)[0], flags=re.IGNORECASE).strip() or os.path.splitext(orig_name)[0]
            _stem = re.sub(r"[_\\-\\s]+loop$", "", _stem, flags=re.IGNORECASE).strip() or _stem
            _stem = re.sub(r"[_\\-\\s]+cut_\\d+(?:\\.\\d+)?s-\\d+(?:\\.\\d+)?s$", "", _stem, flags=re.IGNORECASE).strip() or _stem
            _fps_val = round(target_fps_calc, 2)
            _fps_lbl = str(int(_fps_val)) if float(_fps_val).is_integer() else str(_fps_val)
            _fmt_s = lambda v: str(int(round(v, 2))) if float(round(v, 2)).is_integer() else str(round(v, 2))
            _trim_tag = f"_cut_{_fmt_s(eff_start)}s-{_fmt_s(eff_end)}s" if is_trimmed else ""
            _loop_tag = "_loop" if seamless_loop else ""
            drive_out_name = f"{_stem}{_trim_tag}{_loop_tag}_{_fps_lbl}fps.{output_ext}"
            report(api_base, job_id, token, video_title, orig_name, "uploading_result", 92, total_out_frames, total_out_frames, log=f"[{video_title} · {orig_name}] Salvando vídeo interpolado direto no Google Drive (0 MB no servidor)...", cur_part=total_parts, tot_parts=total_parts, force_ui=True)
            def _on_worker_drive_up(frac):
                report(api_base, job_id, token, video_title, orig_name, "uploading_result", 92 + frac * 7, total_out_frames, total_out_frames, cur_part=total_parts, tot_parts=total_parts)
            drive_res_id, drive_res_bytes = upload_drive_file(output_video, drive_out_name, output_ext, drive_folder_id, get_drive_token(), _on_worker_drive_up)
            if not drive_res_id:
                raise RuntimeError("Google Drive não retornou o ID do vídeo final salvo.")
            reg = requests.post(
                f"{api_base}/api/jobs/{job_id}/result/drive",
                json={
                    "token": token,
                    "driveFileId": drive_res_id,
                    "fileName": drive_out_name,
                    "fileSizeBytes": drive_res_bytes,
                },
                timeout=30,
            )
            reg.raise_for_status()
        else:
            upload_chunks = max(1, math.ceil(file_size / UPLOAD_CHUNK_BYTES))
            report(api_base, job_id, token, video_title, orig_name, "uploading_result", 92, total_out_frames, total_out_frames, log=f"[{video_title} · {orig_name}] Enviando vídeo pronto em {upload_chunks} parte(s)...", cur_part=total_parts, tot_parts=total_parts, force_ui=True)

            with open(output_video, "rb") as f:
                for chunk_idx in range(upload_chunks):
                    chunk_data = f.read(UPLOAD_CHUNK_BYTES)
                    up = requests.post(
                        f"{api_base}/api/jobs/{job_id}/result/chunk?token={token}&index={chunk_idx}&total={upload_chunks}",
                        data=chunk_data,
                        headers={"Content-Type": "application/octet-stream", "X-Filename": output_video},
                        timeout=120
                    )
                    up.raise_for_status()
                    up_pct = 92 + ((chunk_idx + 1) / upload_chunks) * 7
                    report(api_base, job_id, token, video_title, orig_name, "uploading_result", up_pct, total_out_frames, total_out_frames, cur_part=chunk_idx + 1, tot_parts=upload_chunks)

        report(api_base, job_id, token, video_title, orig_name, "completed", 100, total_out_frames, total_out_frames, 0, 0, log=f"[{video_title} · {orig_name}] Concluído! Disponível no site para baixar.", level="success", status="completed", cur_part=total_parts, tot_parts=total_parts, force_ui=True)
        print(f"\\n[{video_title} · {orig_name}] Finalizado! Aguardando próximo vídeo do site...")
    except JobCanceledError as c_err:
        print(f"\\n[{video_title}] {c_err} Aguardando próximo vídeo...")
    except BaseException as e:
        report(api_base, job_id, token, video_title, orig_name, "error", 0, log=f"[{video_title} · {orig_name}] Erro no Colab: {e}", level="error", status="error", error_message=str(e), force_ui=True)
        print(f"[{video_title}] Erro: {e}")
    finally:
        _hb_state["active"] = False
        for tmp_path in [raw_input, output_video, "concat_list.txt", "merge_pair.txt"]:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        shutil.rmtree("parts_in", ignore_errors=True)
        shutil.rmtree("parts_out", ignore_errors=True)
        gc.collect()

gpu_name, _, vram_total = get_gpu_stats()
print(f"2/3 GPU detectada: {gpu_name} ({vram_total} MB)")
print("3/3 Sites monitorados no FluxoFrame:")
for u in API_BASES:
    print(f"   • {u}")
print("Agora pode enviar vídeos e acompanhar tudo direto pelo site.")

blocked_bases = set()
_last_idle_keepalive = time.time()
while True:
    picked = False
    for api_base in API_BASES:
        try:
            gpu_name, _, vram_total = get_gpu_stats()
            res = requests.post(
                f"{api_base}/api/worker/claim",
                json={"gpuName": gpu_name, "vramTotalMb": vram_total, "workerToken": WORKER_TOKEN},
                allow_redirects=False,
                timeout=15
            )
            if 300 <= res.status_code < 400 or "text/html" in res.headers.get("content-type", "").lower():
                if api_base not in blocked_bases:
                    blocked_bases.add(api_base)
                    print(f"[Aviso] {api_base} exigiu autenticação HTML ou redirecionou a conexão do Colab.")
                continue
            if res.status_code == 401:
                if api_base not in blocked_bases:
                    blocked_bases.add(api_base)
                    print(f"[Aviso] {api_base}: token do Worker ausente/expirado. Copie ou baixe o script atualizado em 'Conectar Google Colab'.")
                continue
            if res.ok:
                blocked_bases.discard(api_base)
                data = res.json()
                next_job = data.get("job")
                if next_job:
                    print(f"\\n>>> Nova tarefa ({api_base}): {next_job.get('title')} ({next_job.get('fileName')})")
                    process_job(next_job, api_base)
                    picked = True
                    _last_idle_keepalive = time.time()
                    break
        except Exception as exc:
            print(f"Reconectando a {api_base}...", exc)
    if not picked:
        if (time.time() - _last_idle_keepalive) >= 60.0:
            _last_idle_keepalive = time.time()
            print(".", end="", flush=True)
        time.sleep(4)
`;
}

export function buildColabWorkerNotebook(
  appBaseUrl: string,
  workerToken = '',
  extraBaseUrls: string[] = []
): string {
  const script = buildColabWorkerSnippet(appBaseUrl, workerToken, extraBaseUrls);
  const lines = script.split('\n').map((line, i, arr) => (i < arr.length - 1 ? `${line}\n` : line));

  const notebook = {
    nbformat: 4,
    nbformat_minor: 0,
    metadata: {
      colab: {
        provenance: [],
        gpuType: 'T4',
      },
      kernelspec: {
        name: 'python3',
        display_name: 'Python 3',
      },
      language_info: {
        name: 'python',
      },
      accelerator: 'GPU',
    },
    cells: [
      {
        cell_type: 'markdown',
        metadata: {},
        source: [
          '# FluxoFrame — Worker Contínuo no Google Colab\n',
          '\n',
          'Dê **Play** uma única vez aqui no Colab (com **GPU T4** ativada em *Ambiente de execução → Alterar tipo*) e faça **todo o resto direto pelo site**:\n',
          '- Envie vídeos pelo site\n',
          '- Escolha o multiplicador e clique em **Interpolar no Colab**\n',
          '- Acompanhe tudo ao vivo e baixe o vídeo pronto\n',
        ],
      },
      {
        cell_type: 'code',
        execution_count: null,
        metadata: {},
        outputs: [],
        source: lines,
      },
    ],
  };

  return JSON.stringify(notebook, null, 2);
}

