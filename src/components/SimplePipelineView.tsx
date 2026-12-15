import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  Film,
  Lock,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Terminal,
  Upload,
  X,
} from 'lucide-react';
import type {
  AudioMode,
  CreateJobPayload,
  GoogleUserInfo,
  InterpolationEngine,
  InterpolationTargetMode,
  JobStatus,
  OutputCodec,
  PipelineStage,
  VideoJob,
  WorkerStatus,
} from '../types/interpolation';
import { GoogleSignInButton } from './GoogleSignInButton';
import { InterpolationRateControl, type InterpolationRateCommit } from './InterpolationRateControl';
import { VideoMonitor } from './VideoMonitor';
import { VideoTrimEditor } from './VideoTrimEditor';
import { fetchDriveFileBlobUrl } from '../utils/googleDrive';
import { getCachedDriveVideoBlob } from '../utils/driveVideoCache';
import { isJobEffectivelyCompleted } from '../utils/firestoreDocHelpers';
import {
  getBrowserNotificationPermission,
  requestBrowserNotificationPermission,
} from '../utils/notifications';
import {
  CODEC_DESCRIPTIONS,
  ENGINE_DESCRIPTIONS,
  buildVideoTitleWithFps,
  calculateChunkPlan,
  calculateInterpolationSteps,
  calculateTargetSpecs,
  describeFormatConversion,
  formatBytes,
  formatDuration,
  formatEta,
  formatFpsLabel,
  formatMultiplierLabel,
  formatTrimTimestamp,
  getDefaultCodecForFileName,
  getStageLabel,
  inferVideoMimeType,
  inspectVideoFile,
  isAutoVideoTitleForFile,
  isGenericOrAutoVideoTitle,
  isGifFileName,
  normalizePickedVideoFileName,
  normalizeTrimRange,
} from '../utils/interpolation';

export interface UploadSourceOptions {
  targetFps?: number;
  targetMode?: InterpolationTargetMode;
  codec?: OutputCodec;
  multiplier?: number;
  seamlessLoop?: boolean;
  durationSec?: number;
  trimStartSec?: number | null;
  trimEndSec?: number | null;
  sourceFps?: number;
  sourceFpsKnown?: boolean;
  allowInferBestMultiplier?: boolean;
  title?: string;
}

export interface UploadSourceResultInfo {
  reusedFromDrive?: boolean;
  reusedInterpolatedFromDrive?: boolean;
  existingDriveFileName?: string;
}

interface SimplePipelineViewProps {
  job: VideoJob;
  isDraft?: boolean;
  isColabActive?: boolean;
  workerStatus: WorkerStatus;
  googleUser?: GoogleUserInfo | null;
  googleAccessToken?: string | null;
  googleLoginExpiresAt?: number | null;
  restoringGoogleOAuth?: boolean;
  colabBusy?: boolean;
  colabError?: string | null;
  externalDriveDuplicateNotice?: string | null;
  externalDriveDuplicateActionLabel?: string | null;
  onExecuteExternalDriveDuplicateAction?: () => Promise<void> | void;
  onDismissExternalDriveDuplicateNotice?: () => void;
  onRecheckDrive?: (jobId: string) => Promise<void>;
  onGoogleConnect?: () => Promise<void>;
  onCancelGoogleConnect?: () => void;
  onDismissColabError?: () => void;
  onGoogleDisconnect?: () => Promise<void>;
  onUploadSource: (
    jobId: string,
    file: File,
    onProgress: (pct: number) => void,
    options?: UploadSourceOptions
  ) => Promise<UploadSourceResultInfo | unknown>;
  onCreateAndUpload?: (
    payload: CreateJobPayload,
    file: File,
    onProgress: (pct: number) => void,
    options?: UploadSourceOptions
  ) => Promise<UploadSourceResultInfo | unknown>;
  onSaveConfig: (
    jobId: string,
    patch: Omit<Partial<CreateJobPayload>, 'trimStartSec' | 'trimEndSec'> & {
      trimStartSec?: number | null;
      trimEndSec?: number | null;
      clearResult?: boolean;
    }
  ) => Promise<void>;
  onQueueForWorker: (jobId: string) => Promise<void>;
  onCancel: (jobId: string) => Promise<void>;
  onSimulate: (jobId: string) => Promise<void>;
  onReset: (jobId: string) => Promise<void>;
  onReportError?: (message: string, jobId?: string) => void;
  onOpenColabModal: (tab?: 'auto' | 'manual') => void;
}

const ENGINE_LABELS: Record<InterpolationEngine, string> = {
  'rife-v4.25': 'RIFE v4.25',
  'rife-v4.6': 'RIFE v4.6',
  'film-net': 'FILM Net',
};

const CODEC_LABELS: Record<OutputCodec, string> = {
  h264: 'H.264 / MP4',
  hevc: 'H.265 / HEVC',
  mov: 'H.264 / MOV',
  prores: 'ProRes 422',
  gif: 'GIF Animado',
};

const LOG_TIME_FORMATTER = new Intl.DateTimeFormat('pt-BR', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export const SimplePipelineView: React.FC<SimplePipelineViewProps> = ({
  job,
  isDraft = false,
  isColabActive = false,
  workerStatus,
  googleUser = null,
  googleAccessToken = null,
  googleLoginExpiresAt = null,
  restoringGoogleOAuth = false,
  colabBusy = false,
  colabError = null,
  externalDriveDuplicateNotice = null,
  externalDriveDuplicateActionLabel = null,
  onExecuteExternalDriveDuplicateAction,
  onDismissExternalDriveDuplicateNotice,
  onRecheckDrive,
  onGoogleConnect,
  onCancelGoogleConnect,
  onDismissColabError,
  onUploadSource,
  onCreateAndUpload,
  onSaveConfig,
  onQueueForWorker,
  onCancel,
  onSimulate,
  onReset,
  onReportError,
  onOpenColabModal,
}) => {
  const isLoggedIn = Boolean(googleUser);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const progressSectionRef = useRef<HTMLElement>(null);
  const logsRef = useRef<HTMLDivElement>(null);
  const uploadingRef = useRef(false);
  const prevJobIdRef = useRef(job.id);
  const prevErrorLogCountRef = useRef(0);

  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadErr, setUploadErr] = useState<string | null>(null);
  const [driveReuseNotice, setDriveReuseNotice] = useState<string | null>(null);
  const [applyingAlternateDrive, setApplyingAlternateDrive] = useState(false);
  const [checkingDrive, setCheckingDrive] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [starting, setStarting] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [startErr, setStartErr] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState(job.title);
  const [fpsInspectNote, setFpsInspectNote] = useState<string | null>(null);

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [localPreviewUrl, setLocalPreviewUrl] = useState<string | null>(null);
  const [drivePreviewBlobUrl, setDrivePreviewBlobUrl] = useState<string | null>(null);
  const [drivePreviewLoading, setDrivePreviewLoading] = useState(false);
  const [browserNotifPerm, setBrowserNotifPerm] = useState<NotificationPermission | 'unsupported'>(() =>
    getBrowserNotificationPermission()
  );

  useEffect(() => {
    setTitleDraft(job.title);
    if (!uploadingRef.current) {
      setFpsInspectNote(null);
      setDriveReuseNotice(null);
    }
  }, [job.id, job.title]);

  useEffect(() => {
    setDrivePreviewBlobUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
    setDrivePreviewLoading(false);

    if (!job.sourceDriveFileId || job.sourceUrl) return;
    let active = true;
    const targetFileId = job.sourceDriveFileId;
    const fallbackMime = inferVideoMimeType(job.fileName);
    void getCachedDriveVideoBlob(targetFileId, fallbackMime).then((cachedBlob) => {
      if (!active || !cachedBlob) return;
      const url = URL.createObjectURL(cachedBlob);
      setDrivePreviewBlobUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return url;
      });
    });
    return () => {
      active = false;
    };
  }, [job.id, job.sourceDriveFileId, job.sourceUrl, job.fileName]);

  useEffect(() => {
    return () => {
      if (localPreviewUrl) URL.revokeObjectURL(localPreviewUrl);
    };
  }, [localPreviewUrl]);

  useEffect(() => {
    return () => {
      if (drivePreviewBlobUrl) URL.revokeObjectURL(drivePreviewBlobUrl);
    };
  }, [drivePreviewBlobUrl]);

  useEffect(() => {
    const isSameJob = prevJobIdRef.current === job.id;
    const errorLogCount = job.logs.filter((l) => l.level === 'error').length;
    const hasNewErrorLog = isSameJob ? errorLogCount > prevErrorLogCountRef.current : errorLogCount > 0;

    if (job.status === 'running' || job.queuedForWorker || job.status === 'error' || hasNewErrorLog) {
      setShowLogs(true);
    }

    prevJobIdRef.current = job.id;
    prevErrorLogCountRef.current = errorLogCount;
  }, [job.id, job.status, job.queuedForWorker, job.logs]);

  useEffect(() => {
    if (showLogs && logsRef.current) {
      logsRef.current.scrollTop = logsRef.current.scrollHeight;
    }
  }, [showLogs, job.logs.length]);

  const effectivelyCompleted = isJobEffectivelyCompleted(job);
  const effectiveStatus: JobStatus = effectivelyCompleted ? 'completed' : job.status;
  const effectiveStage: PipelineStage = effectivelyCompleted ? 'completed' : job.stage;
  const effectiveProgress = effectivelyCompleted ? 100 : job.progressPercent;
  const effectiveQueuedForWorker = effectivelyCompleted ? false : Boolean(job.queuedForWorker);
  const isEffectiveRunning = effectiveStatus === 'running';

  const trimInfo = normalizeTrimRange(job.durationSec, job.trimStartSec, job.trimEndSec);
  const effectiveDurationSec = trimInfo.enabled ? trimInfo.effectiveDurationSec : job.durationSec;
  const chunkPlan = calculateChunkPlan(effectiveDurationSec, job.chunkDurationSec, job.fileSizeBytes);
  const sourceIsGif = isGifFileName(job.fileName);
  const conversionInfo = describeFormatConversion(job.fileName, job.codec);
  const estimatedInputFrames = Math.max(1, Math.round(job.sourceFps * effectiveDurationSec));

  const serverSourcePreviewUrl = job.sourceUrl
    ? `${job.sourceUrl}?token=${encodeURIComponent(job.token)}&v=${encodeURIComponent(`${job.fileName}:${job.fileSizeBytes || 0}`)}`
    : null;
  const effectiveTrimPreviewUrl = localPreviewUrl || serverSourcePreviewUrl || drivePreviewBlobUrl;

  const handleLoadDrivePreview = async () => {
    if (!googleAccessToken || !job.sourceDriveFileId || drivePreviewLoading) return;
    setDrivePreviewLoading(true);
    try {
      const url = await fetchDriveFileBlobUrl(
        job.sourceDriveFileId,
        googleAccessToken,
        inferVideoMimeType(job.fileName)
      );
      setDrivePreviewBlobUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return url;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao carregar prévia do Drive.';
      onReportError?.(msg, job.id);
    } finally {
      setDrivePreviewLoading(false);
    }
  };

  const runSaveConfig = async (
    patch: Omit<Partial<CreateJobPayload>, 'trimStartSec' | 'trimEndSec'> & {
      trimStartSec?: number | null;
      trimEndSec?: number | null;
      clearResult?: boolean;
    }
  ) => {
    setSavingConfig(true);
    try {
      await onSaveConfig(job.id, patch);
    } finally {
      setSavingConfig(false);
    }
  };

  const commitTitleChange = async () => {
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      setTitleDraft(job.title);
      return;
    }
    if (trimmed !== job.title && job.status !== 'running') {
      await runSaveConfig({ title: trimmed });
    }
  };

  const handleFilePicked = async (file: File | null) => {
    if (!file) return;
    if (!isLoggedIn) {
      setUploadErr('Entre com sua conta Google antes de enviar um vídeo.');
      return;
    }
    if (file.size <= 0) {
      setUploadErr('Não foi possível ler o vídeo selecionado do aparelho (arquivo vazio). Tente novamente ou escolha em Arquivos.');
      return;
    }

    const safeFileName = normalizePickedVideoFileName(file.name, file.type);
    const nextLocalUrl = URL.createObjectURL(file);
    setLocalPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return nextLocalUrl;
    });
    uploadingRef.current = true;
    setUploading(true);
    setUploadPct(0);
    setUploadErr(null);
    setDriveReuseNotice(null);
    setStartErr(null);
    setFpsInspectNote(null);

    try {
      const info = await inspectVideoFile(file, {
        width: job.width,
        height: job.height,
        durationSec: job.durationSec,
      });

      const matchedCodec = getDefaultCodecForFileName(safeFileName);
      const effectiveSourceFps = info.sourceFps ?? job.sourceFps;
      const effectiveSpecs = calculateTargetSpecs({
        sourceFps: effectiveSourceFps,
        multiplier: job.multiplier,
        targetFps: job.targetFps,
        targetMode: job.targetMode,
        durationSec: info.durationSec,
        width: info.width,
        height: info.height,
        engine: job.engine,
        codec: matchedCodec,
        crf: job.crf,
      });

      const currentTitle = titleDraft.trim() || job.title;
      const shouldUpdateTitle = isGenericOrAutoVideoTitle(currentTitle, job.fileName, job.targetFps);
      const nextTitle = shouldUpdateTitle
        ? buildVideoTitleWithFps(safeFileName, effectiveSpecs.targetFps)
        : currentTitle;

      if (shouldUpdateTitle) {
        setTitleDraft(nextTitle);
      }

      if (info.sourceFps !== null) {
        setFpsInspectNote(
          `Quadros detectados do arquivo: ${info.sourceFps} fps${
            info.totalFrames ? ` (${info.totalFrames.toLocaleString('pt-BR')} quadros)` : ''
          }`
        );
      } else {
        setFpsInspectNote('FPS e quadros exatos serão conferidos automaticamente via ffprobe no Colab.');
      }

      const uploadHints: UploadSourceOptions = {
        targetFps: effectiveSpecs.targetFps,
        targetMode: effectiveSpecs.resolvedMode,
        codec: matchedCodec,
        multiplier: effectiveSpecs.resolvedMultiplier,
        seamlessLoop: Boolean(job.seamlessLoop),
        durationSec: info.durationSec,
        trimStartSec: null,
        trimEndSec: null,
        sourceFps: effectiveSourceFps,
        sourceFpsKnown: info.sourceFps !== null,
        allowInferBestMultiplier: isDraft,
        title: shouldUpdateTitle ? nextTitle : currentTitle,
      };

      let outcome: UploadSourceResultInfo | undefined;
      if (isDraft && onCreateAndUpload) {
        const res = await onCreateAndUpload(
          {
            title: nextTitle,
            fileName: safeFileName,
            fileSizeBytes: file.size,
            width: info.width,
            height: info.height,
            durationSec: info.durationSec,
            sourceFps: effectiveSourceFps,
            multiplier: effectiveSpecs.resolvedMultiplier,
            targetFps: effectiveSpecs.targetFps,
            targetMode: effectiveSpecs.resolvedMode,
            engine: job.engine,
            uhdMode: job.uhdMode || info.width >= 3840 || info.height >= 2160,
            sceneDetection: job.sceneDetection,
            sceneThreshold: job.sceneThreshold,
            codec: matchedCodec,
            crf: job.crf,
            audioMode: job.audioMode,
            seamlessLoop: Boolean(job.seamlessLoop),
            chunkDurationSec: job.chunkDurationSec,
          },
          file,
          setUploadPct,
          uploadHints
        );
        outcome = (res as UploadSourceResultInfo | undefined) ?? undefined;
      } else {
        await onSaveConfig(job.id, {
          ...(shouldUpdateTitle ? { title: nextTitle } : {}),
          fileName: safeFileName,
          fileSizeBytes: file.size,
          width: info.width,
          height: info.height,
          durationSec: info.durationSec,
          trimStartSec: null,
          trimEndSec: null,
          codec: matchedCodec,
          ...(info.width >= 3840 || info.height >= 2160 ? { uhdMode: true } : {}),
          ...(info.sourceFps !== null ? { sourceFps: info.sourceFps } : {}),
        });

        const res = await onUploadSource(job.id, file, setUploadPct, uploadHints);
        outcome = (res as UploadSourceResultInfo | undefined) ?? undefined;
      }

      if (outcome?.reusedInterpolatedFromDrive) {
        const matchedName = outcome.existingDriveFileName || safeFileName;
        setDriveReuseNotice(
          `Aviso: o vídeo já interpolado "${matchedName}" foi encontrado no seu Google Drive e carregado direto na saída do site, sem precisar interpolar novamente.`
        );
      } else if (outcome?.reusedFromDrive) {
        const matchedName = outcome.existingDriveFileName || safeFileName;
        setDriveReuseNotice(
          `Aviso: já existe um vídeo com o nome "${matchedName}" no seu Google Drive. O FluxoFrame pegou esse vídeo do Drive e carregou na tarefa automaticamente.`
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Falha ao enviar vídeo.';
      setUploadErr(msg);
      setShowLogs(true);
      onReportError?.(`Falha no upload: ${msg}`, job.id);
    } finally {
      uploadingRef.current = false;
      setUploading(false);
    }
  };

  const handleRateChange = async (next: InterpolationRateCommit) => {
    if (job.status === 'running') return;
    if (
      Math.abs(job.multiplier - next.multiplier) < 0.005 &&
      Math.abs(job.targetFps - next.targetFps) < 0.01 &&
      (job.targetMode ?? 'multiplier') === next.targetMode
    ) {
      return;
    }
    const currentTitle = titleDraft.trim() || job.title;
    const shouldSyncAutoTitle =
      !isDraft && isAutoVideoTitleForFile(currentTitle, job.fileName, job.targetFps);
    const nextTargetFps = calculateTargetSpecs({
      sourceFps: job.sourceFps,
      multiplier: next.multiplier,
      targetFps: next.targetFps,
      targetMode: next.targetMode,
      durationSec: job.durationSec,
      width: job.width,
      height: job.height,
      engine: job.engine,
      codec: job.codec,
      crf: job.crf,
      trimStartSec: job.trimStartSec,
      trimEndSec: job.trimEndSec,
    }).targetFps;
    const nextTitle = shouldSyncAutoTitle
      ? buildVideoTitleWithFps(job.fileName, nextTargetFps)
      : undefined;
    if (nextTitle) {
      setTitleDraft(nextTitle);
    }
    await runSaveConfig({
      multiplier: next.multiplier,
      targetFps: nextTargetFps,
      targetMode: next.targetMode,
      ...(nextTitle ? { title: nextTitle } : {}),
    });
  };

  const handleStartColab = async () => {
    setStartErr(null);
    if (!isLoggedIn) {
      if (onGoogleConnect) {
        void onGoogleConnect();
      } else {
        onOpenColabModal('auto');
      }
      return;
    }
    if (!isColabActive) {
      onOpenColabModal('auto');
      return;
    }
    setStarting(true);
    setShowLogs(true);
    try {
      await onQueueForWorker(job.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao iniciar tarefa.';
      setStartErr(msg);
      setShowLogs(true);
      onReportError?.(`Falha ao iniciar no Colab: ${msg}`, job.id);
    } finally {
      setStarting(false);
    }
  };

  const handleCancelColab = async () => {
    setStartErr(null);
    setCanceling(true);
    try {
      await onCancel(job.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao cancelar tarefa.';
      setStartErr(msg);
      setShowLogs(true);
      onReportError?.(`Falha ao cancelar: ${msg}`, job.id);
    } finally {
      setCanceling(false);
    }
  };

  const pipelineSteps = calculateInterpolationSteps({
    hasUploadedSource: job.hasUploadedSource,
    hasUploadedResult: job.hasUploadedResult,
    uploading,
    uploadPercent: uploadPct,
    queuedForWorker: effectiveQueuedForWorker,
    status: effectiveStatus,
    stage: effectiveStage,
    progressPercent: effectiveProgress,
  });

  return (
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-12 items-start">
      {/* LEFT WORKFLOW COLUMN: Step 1 (Upload & Config) + Step 2 (Progress & Telemetry) */}
      <div className="space-y-6 xl:col-span-7">
        {/* 1. UPLOAD DO VÍDEO + FORMATO + NOME */}
        <section className="studio-surface rounded-2xl p-6">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <span
                aria-hidden="true"
                className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-violet-500 to-indigo-600 text-xs font-bold text-white shadow-[0_0_16px_rgba(124,58,237,0.5)] ring-1 ring-white/20"
              >
                1
              </span>
              <div>
                <h2 className="font-display text-base font-semibold tracking-tight text-white">
                  Upload do Vídeo
                </h2>
                <p className="mt-0.5 text-xs text-slate-400">
                  {googleUser
                    ? googleAccessToken
                      ? 'Envio, Colab e download direto pelo seu Google Drive (sem gastar banda do servidor).'
                      : 'Conta Google conectada — renove a permissão do Drive e Colab abaixo para enviar direto ao Google Drive.'
                    : 'Conecte sua conta Google para enviar vídeos ao seu Drive e interpolar no Colab.'}
                </p>
              </div>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept="video/*,image/gif"
              className="hidden"
              onChange={(e) => {
                const input = e.currentTarget;
                const picked = input.files?.[0] ?? null;
                void handleFilePicked(picked).finally(() => {
                  input.value = '';
                });
              }}
            />

            <button
              type="button"
              disabled={!isLoggedIn || uploading || isEffectiveRunning}
              title={!isLoggedIn ? 'Entre com sua conta Google para enviar um vídeo' : undefined}
              onClick={() => {
                if (fileInputRef.current) fileInputRef.current.value = '';
                fileInputRef.current?.click();
              }}
              className="inline-flex items-center gap-2 rounded-xl border border-indigo-400/35 bg-indigo-500/15 px-4 py-2 text-xs font-semibold text-white transition-all hover:border-sky-400/75 hover:bg-indigo-500/25 hover:shadow-[0_0_20px_-6px_rgba(56,189,248,0.6)] disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
            >
              {!isLoggedIn ? (
                <Lock className="h-3.5 w-3.5 text-indigo-300" />
              ) : (
                <Upload className="h-3.5 w-3.5 text-sky-400" />
              )}
              {uploading
                ? `Enviando... ${uploadPct}%`
                : job.hasUploadedSource
                  ? 'Trocar Vídeo'
                  : 'Enviar Vídeo'}
            </button>
          </div>

          {/* Zero-bandwidth Google Drive Mode Bar */}
          <div className="mt-4 space-y-2.5">
            {googleUser && googleAccessToken && !restoringGoogleOAuth ? (
              <div
                data-testid="drive-mode-active"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-400/30 bg-emerald-950/25 px-3.5 py-2.5 text-xs"
              >
                <div className="flex items-center gap-2 text-emerald-300">
                  <Cloud className="h-4 w-4 shrink-0 text-emerald-400" />
                  <span>
                    <strong className="font-semibold text-emerald-200">Modo Zero-Banda · Google Drive</strong>{' '}
                    — pasta <span className="font-mono text-emerald-100">FluxoFrame</span> ({googleUser.email})
                    {googleLoginExpiresAt
                      ? ` · ativo até ${new Date(googleLoginExpiresAt).toLocaleTimeString('pt-BR', {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}`
                      : ''}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-emerald-300/90">0 MB no servidor</span>
              </div>
            ) : googleUser && restoringGoogleOAuth ? (
              <div
                data-testid="drive-mode-restoring"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-400/30 bg-indigo-950/25 px-3.5 py-2.5 text-xs text-slate-200"
              >
                <div className="flex items-center gap-2">
                  <Cloud className="h-4 w-4 shrink-0 text-sky-400" />
                  <span>
                    Logado como <strong className="text-white">{googleUser.email}</strong> · validando sessão do Google Drive e Colab...
                  </span>
                </div>
              </div>
            ) : googleUser ? (
              <div
                data-testid="drive-mode-reconnect"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/30 bg-amber-950/25 px-3.5 py-2.5 text-xs text-amber-100"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <Cloud className="h-4 w-4 shrink-0 text-amber-400" />
                  <span>
                    Logado como <strong className="text-white">{googleUser.email}</strong> · a permissão temporária do Drive e Colab expirou.
                  </span>
                </div>
                {onGoogleConnect && (
                  <GoogleSignInButton
                    onClick={() => void onGoogleConnect()}
                    disabled={colabBusy}
                    isConnecting={colabBusy}
                    onCancel={onCancelGoogleConnect}
                    label={colabBusy ? 'Reconectando...' : 'Reconectar Drive e Colab'}
                  />
                )}
              </div>
            ) : (
              <div
                data-testid="drive-mode-prompt"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-400/25 bg-[#081126] px-3.5 py-2.5 text-xs text-slate-300"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <Cloud className="h-4 w-4 shrink-0 text-sky-400" />
                  <span>
                    Conecte com o Google antes de enviar para usar seu <strong className="text-white">Google Drive</strong> e economizar 100% da banda do servidor.
                  </span>
                </div>
                {onGoogleConnect && (
                  <GoogleSignInButton
                    onClick={() => void onGoogleConnect()}
                    disabled={colabBusy}
                    isConnecting={colabBusy}
                    onCancel={onCancelGoogleConnect}
                    label={colabBusy ? 'Conectando...' : 'Conectar com Google'}
                  />
                )}
              </div>
            )}

            {colabError && (
              <div
                role="alert"
                data-testid="google-auth-error-banner"
                className="flex items-start justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-950/35 px-3.5 py-2.5 text-xs text-rose-200"
              >
                <div className="flex items-start gap-2 min-w-0">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
                  <span className="leading-relaxed">{colabError}</span>
                </div>
                {onDismissColabError && (
                  <button
                    type="button"
                    onClick={onDismissColabError}
                    aria-label="Fechar erro de login"
                    className="rounded-md p-0.5 text-rose-300/80 transition-colors hover:bg-rose-400/15 hover:text-rose-100 shrink-0"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Drag-and-drop Upload / Selected File Surface */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (isLoggedIn && !uploading && !isEffectiveRunning) setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              if (!isLoggedIn) {
                setUploadErr('Entre com sua conta Google antes de enviar um vídeo.');
                return;
              }
              if (uploading || isEffectiveRunning) return;
              const dropped = e.dataTransfer.files?.[0] ?? null;
              if (dropped) void handleFilePicked(dropped);
            }}
            className={`mt-5 rounded-xl border-2 border-dashed transition-all ${
              !isLoggedIn
                ? 'border-indigo-300/20 bg-[#060917]/65'
                : dragOver
                  ? 'border-sky-400 bg-sky-500/[0.1] shadow-[0_0_28px_-8px_rgba(56,189,248,0.45)]'
                  : job.hasUploadedSource
                    ? 'border-emerald-400/35 bg-[#060917]/80'
                    : 'border-sky-400/30 bg-[#060917]/75 hover:border-sky-400/65'
            } px-5 py-6`}
          >
            <button
              type="button"
              disabled={uploading || isEffectiveRunning || (!isLoggedIn && colabBusy)}
              onClick={() => {
                if (!isLoggedIn) {
                  void onGoogleConnect?.();
                  return;
                }
                if (fileInputRef.current) fileInputRef.current.value = '';
                fileInputRef.current?.click();
              }}
              className="flex w-full flex-col items-center justify-center text-center disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-sky-500 rounded-lg"
            >
              <div
                className={`flex h-11 w-11 items-center justify-center rounded-xl border ${
                  !isLoggedIn
                    ? 'border-indigo-400/30 bg-indigo-500/12 text-indigo-300 shadow-[0_0_20px_-4px_rgba(99,102,241,0.45)]'
                    : job.hasUploadedSource
                      ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300 shadow-[0_0_20px_-4px_rgba(16,185,129,0.5)]'
                      : 'border-sky-400/30 bg-sky-500/12 text-sky-300 shadow-[0_0_20px_-4px_rgba(56,189,248,0.55)]'
                }`}
              >
                {!isLoggedIn ? (
                  <Lock className="h-5 w-5" />
                ) : job.hasUploadedSource ? (
                  <Film className="h-5 w-5" />
                ) : (
                  <Upload className="h-5 w-5" />
                )}
              </div>

              <div className="mt-3 max-w-full">
                <p className="truncate text-sm font-semibold text-white">
                  {!isLoggedIn
                    ? 'Conecte sua conta Google para enviar um vídeo'
                    : isDraft
                      ? 'Nenhum arquivo selecionado'
                      : job.fileName}
                </p>
                <p className="mt-1 text-xs text-slate-400 tabular-nums">
                  {!isLoggedIn ? (
                    'Faça login com o Google acima (ou clique aqui) para liberar o envio e a interpolação no Colab.'
                  ) : isDraft ? (
                    'Arraste um vídeo MP4, MOV, WebM ou GIF aqui ou clique para selecionar do computador'
                  ) : (
                    <>
                      {job.width}×{job.height} ·{' '}
                      {trimInfo.enabled
                        ? `${formatDuration(effectiveDurationSec)} (corte ${formatTrimTimestamp(trimInfo.startSec)}–${formatTrimTimestamp(trimInfo.endSec)})`
                        : formatDuration(job.durationSec)}
                      {job.fileSizeBytes > 0 ? ` · ${formatBytes(job.fileSizeBytes)}` : ''}
                      {' · '}
                      {job.sourceFps} → {job.targetFps} fps ({estimatedInputFrames.toLocaleString('pt-BR')} →{' '}
                      {job.totalTargetFrames.toLocaleString('pt-BR')} quadros)
                    </>
                  )}
                </p>
                {fpsInspectNote && isLoggedIn && (
                  <p className="mt-1.5 text-[11px] font-medium text-sky-300">{fpsInspectNote}</p>
                )}
                <p
                  className={`mt-2 inline-block rounded-lg border px-3 py-1 text-[11px] font-medium ${
                    !isLoggedIn
                      ? 'border-indigo-400/25 bg-indigo-500/10 text-indigo-200'
                      : job.hasUploadedSource
                        ? 'border-emerald-400/25 bg-emerald-500/10 text-emerald-300'
                        : 'border-indigo-300/[0.12] bg-[#0B1022] text-slate-300'
                  }`}
                >
                  {!isLoggedIn
                    ? 'Login Google necessário'
                    : job.hasUploadedSource
                      ? job.sourceDriveFileId
                        ? 'Arquivo no seu Google Drive (0 MB no servidor) · Pronto para o Colab'
                        : 'Arquivo pronto para o Colab processar'
                      : 'Nenhum vídeo enviado ainda'}
                </p>
              </div>
            </button>

            {uploading && (
              <div className="mt-4 border-t border-indigo-300/[0.1] pt-3">
                <div className="mb-1 flex items-center justify-between text-[11px] text-slate-300 tabular-nums">
                  <span>
                    {googleAccessToken
                      ? 'Enviando vídeo direto para o seu Google Drive...'
                      : 'Enviando arquivo em partes...'}
                  </span>
                  <span className="font-mono text-sky-300">{uploadPct}%</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800/90">
                  <div className="h-full bg-gradient-to-r from-indigo-500 to-sky-400 transition-all" style={{ width: `${uploadPct}%` }} />
                </div>
              </div>
            )}
          </div>

          {(externalDriveDuplicateNotice || driveReuseNotice) && (
            <div
              role="status"
              data-testid="drive-duplicate-warning"
              className="mt-3 flex items-start justify-between gap-3 rounded-xl border border-amber-400/40 bg-amber-950/30 px-3.5 py-2.5 text-xs text-amber-200"
            >
              <div className="flex items-start gap-2 min-w-0">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="leading-relaxed">{externalDriveDuplicateNotice || driveReuseNotice}</p>
                  {externalDriveDuplicateActionLabel && onExecuteExternalDriveDuplicateAction && (
                    <button
                      type="button"
                      data-testid="drive-use-alternate-interpolated-btn"
                      disabled={applyingAlternateDrive}
                      onClick={() => {
                        setApplyingAlternateDrive(true);
                        void Promise.resolve(onExecuteExternalDriveDuplicateAction()).finally(() => {
                          setApplyingAlternateDrive(false);
                        });
                      }}
                      className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-amber-300/45 bg-amber-400/15 px-3 py-1.5 text-[11px] font-semibold text-amber-100 transition-colors hover:bg-amber-400/25 hover:text-white disabled:opacity-50"
                    >
                      <Play className="h-3 w-3 text-amber-300" />
                      {applyingAlternateDrive ? 'Processando...' : externalDriveDuplicateActionLabel}
                    </button>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setDriveReuseNotice(null);
                  onDismissExternalDriveDuplicateNotice?.();
                }}
                aria-label="Fechar aviso"
                className="rounded-md p-0.5 text-amber-300/80 transition-colors hover:bg-amber-400/10 hover:text-amber-100 shrink-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {uploadErr && (
            <p role="alert" className="mt-3 text-xs font-medium text-rose-400">
              {uploadErr}
            </p>
          )}

          {/* Draggable Horizontal Interpolation Rate Control + Primary Action */}
          <div className="mt-4 space-y-3">
            <InterpolationRateControl
              sourceFps={job.sourceFps}
              multiplier={job.multiplier}
              targetFps={job.targetFps}
              targetMode={job.targetMode}
              disabled={isEffectiveRunning}
              onChangeCommit={handleRateChange}
            />

            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="rounded-lg border border-indigo-300/[0.12] bg-[#0A1022]/90 px-3 py-1.5 font-mono text-xs text-slate-200 tabular-nums whitespace-nowrap">
                {formatFpsLabel(job.sourceFps)} → {formatFpsLabel(job.targetFps)} fps ({formatMultiplierLabel(job.multiplier)})
              </span>

              {effectiveQueuedForWorker || isEffectiveRunning ? (
                <button
                  type="button"
                  disabled={canceling}
                  onClick={handleCancelColab}
                  className="btn-danger-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <X className="h-3.5 w-3.5" />
                  {canceling ? 'Cancelando...' : 'Cancelar'}
                </button>
              ) : (() => {
                const alreadyInterpolated = Boolean(effectivelyCompleted || job.hasUploadedResult);
                return (
                  <button
                    type="button"
                    data-testid="interpolate-submit-btn"
                    disabled={!isLoggedIn || starting || savingConfig || uploading || (isColabActive && !job.hasUploadedSource)}
                    title={
                      !isLoggedIn
                        ? 'Entre com sua conta Google antes de interpolar'
                        : !isColabActive
                          ? 'Conectar GPU no Colab Auto antes de interpolar'
                          : !job.hasUploadedSource
                            ? alreadyInterpolated
                              ? 'Envie ou vincule o vídeo original para interpolar novamente'
                              : 'Envie um vídeo primeiro para iniciar'
                            : alreadyInterpolated
                              ? 'Interpolar novamente usando o vídeo original'
                              : undefined
                    }
                    onClick={handleStartColab}
                    className="btn-emerald-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all disabled:opacity-45 disabled:shadow-none whitespace-nowrap shrink-0"
                  >
                    {alreadyInterpolated ? (
                      <RotateCcw className="h-3.5 w-3.5" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    {starting
                      ? 'Iniciando...'
                      : savingConfig
                        ? 'Salvando...'
                        : alreadyInterpolated
                          ? 'Interpolar novamente'
                          : 'Interpolar no Colab'}
                  </button>
                );
              })()}
            </div>
          </div>

          {/* Seamless Loop Interpolation Toggle */}
          <div className="mt-4 flex items-center justify-between gap-3 rounded-xl border border-indigo-300/[0.12] bg-[#070B1A]/90 px-3.5 py-2.5">
            <div className="min-w-0">
              <span className="block text-xs font-medium text-slate-200">
                Loop contínuo (interpolar fim → início)
              </span>
              <span className="block text-[11px] leading-snug text-slate-400">
                Ideal para vídeos muito curtos e GIFs: gera quadros extras ligando o último quadro ao primeiro para eliminar o corte seco ao repetir.
              </span>
            </div>
            <button
              type="button"
              role="switch"
              data-testid="seamless-loop-toggle"
              aria-checked={Boolean(job.seamlessLoop)}
              aria-label="Loop contínuo (interpolar fim para início)"
              disabled={isEffectiveRunning || savingConfig}
              onClick={() => void runSaveConfig({ seamlessLoop: !job.seamlessLoop })}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 ${
                job.seamlessLoop
                  ? 'border-sky-400/70 bg-sky-500/80'
                  : 'border-indigo-300/20 bg-[#0D1326]'
              }`}
            >
              <span
                aria-hidden="true"
                className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                  job.seamlessLoop ? 'translate-x-5' : 'translate-x-1'
                }`}
              />
            </button>
          </div>

          {/* Non-destructive Segment Trim Editor */}
          {!isDraft && job.hasUploadedSource && (
            <div className="mt-4">
              <VideoTrimEditor
                durationSec={job.durationSec}
                sourceFps={job.sourceFps}
                targetFps={job.targetFps}
                multiplier={job.multiplier}
                trimStartSec={job.trimStartSec}
                trimEndSec={job.trimEndSec}
                previewUrl={effectiveTrimPreviewUrl}
                isGif={sourceIsGif}
                previewLoading={drivePreviewLoading}
                canLoadDrivePreview={Boolean(!effectiveTrimPreviewUrl && googleAccessToken && job.sourceDriveFileId)}
                onLoadDrivePreview={() => void handleLoadDrivePreview()}
                disabled={isEffectiveRunning || effectiveQueuedForWorker}
                saving={savingConfig}
                hasExistingResult={job.hasUploadedResult}
                onApplyTrim={async (startSec, endSec) => {
                  await runSaveConfig({
                    trimStartSec: startSec,
                    trimEndSec: endSec,
                    ...(job.hasUploadedResult ? { clearResult: true } : {}),
                  });
                }}
              />
            </div>
          )}

          {/* 2. Output Format & Explicit Conversion Selector */}
          <div className="mt-5 border-t border-indigo-300/[0.08] pt-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-3">
                <span
                  aria-hidden="true"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-violet-500 to-indigo-600 text-xs font-bold text-white shadow-[0_0_16px_rgba(124,58,237,0.5)] ring-1 ring-white/20"
                >
                  2
                </span>
                <label htmlFor="adv-codec" className="font-display text-sm font-semibold text-white">
                  Formato de saída / Conversão
                </label>
              </div>
              <select
                id="adv-codec"
                disabled={isEffectiveRunning}
                value={job.codec}
                onChange={(e) => void runSaveConfig({ codec: e.target.value as OutputCodec })}
                className="w-full sm:w-64 rounded-xl border border-indigo-300/[0.16] bg-[#070B1A] px-3.5 py-2 text-xs font-medium text-white transition-colors focus:border-indigo-400/70 focus:outline-none disabled:opacity-60"
              >
                <option value="h264">H.264 / MP4 (Universal)</option>
                <option value="mov">H.264 / MOV (QuickTime)</option>
                <option value="hevc">H.265 / HEVC (.MP4 compacto)</option>
                <option value="prores">Apple ProRes 422 (.MOV edição)</option>
                <option value="gif">GIF Animado (.GIF)</option>
              </select>
            </div>
            <div className="mt-2.5 pl-10 flex flex-col gap-1">
              {!isDraft ? (
                <p
                  data-testid="format-conversion-status"
                  className={`text-[11px] font-medium ${
                    conversionInfo.isSameFormat ? 'text-emerald-400' : 'text-sky-300'
                  }`}
                >
                  {conversionInfo.summary}
                </p>
              ) : (
                <p className="text-[11px] text-slate-300 leading-relaxed">
                  Ao enviar o arquivo, o mesmo formato da entrada é mantido automaticamente — ou escolha outro formato acima para converter.
                </p>
              )}
              <p className="text-[11px] leading-relaxed text-slate-400">
                {CODEC_DESCRIPTIONS[job.codec]}
              </p>
            </div>
          </div>

          {/* 3. Linked Video Name */}
          <div className="mt-5 border-t border-indigo-300/[0.08] pt-5">
            <div className="mb-2.5 flex items-center gap-3">
              <span
                aria-hidden="true"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-violet-500 to-indigo-600 text-xs font-bold text-white shadow-[0_0_16px_rgba(124,58,237,0.5)] ring-1 ring-white/20"
              >
                3
              </span>
              <label htmlFor="job-history-title" className="text-xs font-semibold text-slate-200">
                Nome do vídeo <span className="font-normal text-slate-400">(vinculado ao histórico e logs do Colab)</span>
              </label>
            </div>
            <div className="relative">
              <Pencil className="pointer-events-none absolute left-3.5 top-2.5 h-3.5 w-3.5 text-indigo-300/70" aria-hidden="true" />
              <input
                id="job-history-title"
                type="text"
                disabled={isEffectiveRunning}
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={commitTitleChange}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.currentTarget.blur();
                  }
                }}
                placeholder="Ex.: Cena Anime 60fps"
                className="w-full rounded-xl border border-indigo-300/[0.14] bg-[#070B1A] py-2 pl-9 pr-3.5 text-xs font-medium text-white placeholder:text-slate-500 transition-colors focus:border-indigo-400/70 focus:outline-none disabled:opacity-60"
              />
            </div>
          </div>

          {startErr && <p className="mt-3 text-xs font-medium text-rose-400">{startErr}</p>}

          {!workerStatus.connected && job.hasUploadedSource && effectiveStatus === 'waiting_colab' && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-indigo-300/[0.08] pt-3.5 text-xs text-slate-300">
              {googleUser && googleAccessToken ? (
                <>
                  <span className="text-emerald-300">
                    Google conectado ({googleUser.email}). Clique em <strong className="text-white">Interpolar no Colab</strong> para iniciar automaticamente na GPU.
                  </span>
                  <button
                    type="button"
                    onClick={() => onOpenColabModal('auto')}
                    className="font-semibold text-sky-400 transition-colors hover:text-sky-300 whitespace-nowrap"
                  >
                    Gerenciar Colab →
                  </button>
                </>
              ) : googleUser && !googleAccessToken ? (
                <>
                  <span className="text-amber-200">
                    Conta logada ({googleUser.email}), mas a permissão temporária do Drive e Colab expirou.
                  </span>
                  <div className="flex flex-wrap items-center gap-3">
                    {onGoogleConnect && (
                      <GoogleSignInButton
                        onClick={() => void onGoogleConnect()}
                        disabled={colabBusy}
                        isConnecting={colabBusy}
                        onCancel={onCancelGoogleConnect}
                        label={colabBusy ? 'Reconectando...' : 'Reconectar Drive e Colab'}
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenColabModal('manual')}
                      className="font-semibold text-sky-400 transition-colors hover:text-sky-300 whitespace-nowrap"
                    >
                      Conectar manualmente →
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <span>
                    {job.queuedForWorker
                      ? 'Vídeo na fila. Abra o notebook Worker no Google Colab e dê Play para iniciar.'
                      : 'Conecte sua conta Google para executar automaticamente no Colab, ou use o Worker manual.'}
                  </span>
                  <div className="flex flex-wrap items-center gap-3">
                    {onGoogleConnect && (
                      <GoogleSignInButton
                        onClick={() => void onGoogleConnect()}
                        disabled={colabBusy}
                        isConnecting={colabBusy}
                        onCancel={onCancelGoogleConnect}
                        label={colabBusy ? 'Conectando...' : 'Conectar com Google'}
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenColabModal('manual')}
                      className="font-semibold text-sky-400 transition-colors hover:text-sky-300 whitespace-nowrap"
                    >
                      Conectar manualmente →
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* Collapsible Advanced Options */}
          <div className="mt-5 border-t border-indigo-300/[0.08] pt-4">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="inline-flex items-center gap-2 text-xs font-semibold text-indigo-200 transition-colors hover:text-white"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-sky-400" />
              <span>Ajustes avançados</span>
              <span className="hidden sm:inline font-normal text-slate-400">
                ({ENGINE_LABELS[job.engine]} · {CODEC_LABELS[job.codec]} ·{' '}
                {job.chunkDurationSec > 0 ? `partes de ${job.chunkDurationSec}s` : 'sem dividir'}
                {job.seamlessLoop ? ' · loop contínuo' : ''})
              </span>
              {showAdvanced ? <ChevronUp className="h-3.5 w-3.5 text-slate-400" /> : <ChevronDown className="h-3.5 w-3.5 text-slate-400" />}
            </button>

            {showAdvanced && (
              <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="adv-engine" className="mb-1.5 block text-xs font-medium text-slate-300">
                    Modelo de IA
                  </label>
                  <select
                    id="adv-engine"
                    disabled={isEffectiveRunning}
                    value={job.engine}
                    onChange={(e) => void runSaveConfig({ engine: e.target.value as InterpolationEngine })}
                    className="w-full rounded-xl border border-indigo-300/[0.14] bg-[#070B1A] px-3 py-2 text-xs text-white transition-colors focus:border-indigo-400/70 focus:outline-none"
                  >
                    <option value="rife-v4.25">RIFE v4.25</option>
                    <option value="rife-v4.6">RIFE v4.6</option>
                    <option value="film-net">FILM Net</option>
                  </select>
                  <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
                    {ENGINE_DESCRIPTIONS[job.engine]}
                  </p>
                </div>

                <div>
                  <label htmlFor="adv-audio" className="mb-1.5 block text-xs font-medium text-slate-300">
                    Áudio
                  </label>
                  <select
                    id="adv-audio"
                    disabled={isEffectiveRunning}
                    value={job.audioMode}
                    onChange={(e) => void runSaveConfig({ audioMode: e.target.value as AudioMode })}
                    className="w-full rounded-xl border border-indigo-300/[0.14] bg-[#070B1A] px-3 py-2 text-xs text-white transition-colors focus:border-indigo-400/70 focus:outline-none"
                  >
                    <option value="copy">Manter áudio original</option>
                    <option value="mute">Sem áudio</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="adv-chunk" className="mb-1.5 block text-xs font-medium text-slate-300">
                    Dividir no Colab
                  </label>
                  <select
                    id="adv-chunk"
                    disabled={isEffectiveRunning}
                    value={job.chunkDurationSec}
                    onChange={(e) => void runSaveConfig({ chunkDurationSec: Number(e.target.value) })}
                    className="w-full rounded-xl border border-indigo-300/[0.14] bg-[#070B1A] px-3 py-2 text-xs text-white transition-colors focus:border-indigo-400/70 focus:outline-none"
                  >
                    <option value={0}>Nenhum (sem dividir)</option>
                    <option value={15}>
                      {(() => {
                        const parts = calculateChunkPlan(effectiveDurationSec, 15).totalParts;
                        return `Partes de 15s (~${parts} ${parts === 1 ? 'parte' : 'partes'})`;
                      })()}
                    </option>
                    <option value={30}>Partes de 30s</option>
                    <option value={60}>Partes de 60s</option>
                  </select>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* 2. PROGRESSO DA INTERPOLAÇÃO */}
        <section
          ref={progressSectionRef}
          data-testid="quadro-2-progresso"
          className="studio-surface scroll-mt-6 rounded-2xl p-6"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <span
                aria-hidden="true"
                className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-violet-500 to-indigo-600 text-xs font-bold text-white shadow-[0_0_16px_rgba(124,58,237,0.5)] ring-1 ring-white/20"
              >
                2
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-base font-semibold tracking-tight text-white">
                    2. Progresso da Interpolação
                  </h2>
                  <span
                    data-testid="quadro-2-status-span"
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap ${
                      isEffectiveRunning
                        ? 'border-sky-400/40 bg-sky-500/15 text-sky-200'
                        : effectiveStatus === 'completed'
                          ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
                          : effectiveStatus === 'error'
                            ? 'border-rose-400/45 bg-rose-500/15 text-rose-200'
                            : effectiveQueuedForWorker
                              ? 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                              : isColabActive
                                ? 'border-emerald-400/35 bg-emerald-950/35 text-emerald-300'
                                : 'border-rose-500/45 bg-rose-600/20 text-rose-200'
                    }`}
                  >
                    {isEffectiveRunning && (
                      <span className="h-1.5 w-1.5 rounded-full bg-sky-400 shadow-[0_0_6px_rgba(56,189,248,0.85)]" aria-hidden="true" />
                    )}
                    {effectiveStatus === 'completed' && (
                      <CheckCircle2 className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                    )}
                    {effectiveStatus === 'error' && (
                      <AlertCircle className="h-3 w-3 text-rose-400" aria-hidden="true" />
                    )}
                    {isEffectiveRunning
                      ? `Colab ao vivo · ${effectiveProgress.toFixed(0)}%`
                      : effectiveStatus === 'completed'
                        ? 'Concluído'
                        : effectiveStatus === 'error'
                          ? 'Erro no Colab'
                          : effectiveQueuedForWorker
                            ? 'Na fila do Colab'
                            : isColabActive
                              ? 'Colab conectado'
                              : 'Desconectado do Colab'}
                  </span>
                </div>
                <p className={`mt-0.5 text-xs ${effectiveStatus === 'error' ? 'font-medium text-rose-400' : 'text-slate-400'}`}>
                  {effectiveStatus === 'waiting_colab' && effectiveQueuedForWorker
                    ? 'Na fila aguardando o Google Colab iniciar...'
                    : effectiveStatus === 'error'
                      ? job.errorMessage || 'Erro reportado pelo Colab.'
                      : getStageLabel(effectiveStage)}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {(isEffectiveRunning || effectiveQueuedForWorker) && browserNotifPerm === 'default' && (
                <button
                  type="button"
                  data-testid="enable-browser-notif-btn"
                  onClick={() => {
                    void requestBrowserNotificationPermission().then((perm) => {
                      setBrowserNotifPerm(perm);
                    });
                  }}
                  title="Receber notificação do navegador mesmo em outra aba quando a interpolação terminar"
                  className="inline-flex items-center gap-1.5 rounded-xl border border-sky-400/35 bg-sky-500/10 px-3 py-2 text-xs font-semibold text-sky-200 transition-all hover:border-sky-300/70 hover:bg-sky-500/20 hover:text-white whitespace-nowrap"
                >
                  <Bell className="h-3.5 w-3.5 text-sky-300" />
                  Avisar ao concluir
                </button>
              )}
              {onRecheckDrive && googleAccessToken && job.hasUploadedSource && !effectivelyCompleted && !isDraft && (
                <button
                  type="button"
                  data-testid="recheck-drive-btn"
                  disabled={checkingDrive}
                  onClick={() => {
                    setCheckingDrive(true);
                    void Promise.resolve(onRecheckDrive(job.id)).finally(() => {
                      setCheckingDrive(false);
                    });
                  }}
                  title="Verificar novamente se a versão interpolada já está pronta no seu Google Drive"
                  className="inline-flex items-center gap-1.5 rounded-xl border border-sky-400/35 bg-sky-500/10 px-3.5 py-2 text-xs font-semibold text-sky-200 transition-all hover:border-sky-300/70 hover:bg-sky-500/20 hover:text-white disabled:opacity-50 whitespace-nowrap"
                >
                  <RefreshCw className={`h-3.5 w-3.5 text-sky-300 ${checkingDrive ? 'animate-spin' : ''}`} />
                  {checkingDrive ? 'Verificando...' : 'Verificar no Drive'}
                </button>
              )}
              {effectiveStatus === 'waiting_colab' ? (
                <button
                  type="button"
                  disabled={isDraft}
                  title={isDraft ? 'Envie um vídeo primeiro para simular ou processar' : undefined}
                  onClick={() => onSimulate(job.id)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-300/[0.16] bg-[#101833]/90 px-3.5 py-2 text-xs font-semibold text-slate-200 transition-all hover:border-sky-400/70 hover:text-white disabled:opacity-40 whitespace-nowrap"
                >
                  <Play className="h-3.5 w-3.5 text-sky-400" />
                  Simular Progresso
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => onReset(job.id)}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-300/[0.16] bg-[#101833]/90 px-3.5 py-2 text-xs font-semibold text-slate-200 transition-all hover:border-indigo-300/40 hover:text-white whitespace-nowrap"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Reiniciar
                </button>
              )}
            </div>
          </div>

          {/* Numbered 4-stage pipeline step track with per-step percentage */}
          <div className="mt-5 grid grid-cols-1 gap-2.5 sm:grid-cols-2 text-[11px]">
            {pipelineSteps.map((step) => {
              const badgeCls =
                step.state === 'completed'
                  ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/45 shadow-[0_0_12px_-3px_rgba(16,185,129,0.55)]'
                  : step.state === 'active'
                    ? 'bg-gradient-to-br from-violet-500 to-indigo-600 text-white border-white/20 shadow-[0_0_14px_rgba(99,102,241,0.55)]'
                    : step.state === 'error'
                      ? 'bg-rose-500/20 text-rose-300 border-rose-400/45'
                      : 'bg-[#090F24] text-slate-400 border-indigo-300/[0.15]';

              const barCls =
                step.state === 'completed'
                  ? 'bg-gradient-to-r from-emerald-500 to-teal-400 shadow-[0_0_10px_rgba(16,185,129,0.4)]'
                  : step.state === 'error'
                    ? 'bg-rose-500'
                    : 'bg-gradient-to-r from-indigo-500 via-sky-400 to-cyan-300 shadow-[0_0_10px_rgba(56,189,248,0.4)]';

              const pctTextCls =
                step.state === 'completed'
                  ? 'text-emerald-400'
                  : step.state === 'active'
                    ? 'text-sky-300'
                    : step.state === 'error'
                      ? 'text-rose-400'
                      : 'text-slate-500';

              return (
                <div
                  key={step.stepNumber}
                  data-testid={`pipeline-step-${step.stepNumber}`}
                  className="space-y-2 rounded-xl border border-indigo-300/[0.08] bg-[#070B1A]/75 px-3 py-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        aria-hidden="true"
                        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-bold tabular-nums ${badgeCls}`}
                      >
                        {step.stepNumber}
                      </span>
                      <span
                        className={`truncate font-medium ${
                          step.state === 'pending' ? 'text-slate-400' : 'text-slate-100'
                        }`}
                      >
                        {step.label}
                      </span>
                    </div>
                    <span className={`font-mono text-[11px] font-semibold tabular-nums shrink-0 ${pctTextCls}`}>
                      {step.percent}%
                    </span>
                  </div>
                  <div
                    className="h-1.5 w-full overflow-hidden rounded-full bg-[#040712] ring-1 ring-indigo-300/[0.1]"
                    role="progressbar"
                    aria-label={`Etapa ${step.stepNumber}: ${step.label}`}
                    aria-valuenow={step.percent}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className={`h-full transition-all duration-300 ${barCls}`}
                      style={{ width: `${step.percent}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          {/* Precision Progress Bar */}
          <div className="mt-5">
            <div className="mb-2 flex items-baseline justify-between">
              <span className="text-xs text-slate-400 tabular-nums">
                {job.totalParts && job.totalParts > 1
                  ? `Parte ${job.currentPart ?? 1} de ${job.totalParts}`
                  : chunkPlan.totalParts > 1
                    ? `${chunkPlan.totalParts} partes planejadas`
                    : 'Processamento contínuo'}
              </span>
              <span className="font-mono text-lg font-semibold text-white tabular-nums">
                {effectiveProgress.toFixed(1)}%
              </span>
            </div>
            <div
              className="h-2.5 w-full overflow-hidden rounded-full bg-[#060917] ring-1 ring-indigo-300/[0.12]"
              role="progressbar"
              aria-valuenow={Math.round(effectiveProgress)}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Progresso da interpolação"
            >
              <div
                className={`h-full transition-all duration-300 ${
                  effectiveStatus === 'error'
                    ? 'bg-rose-500'
                    : effectiveStatus === 'completed'
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                      : 'bg-gradient-to-r from-indigo-500 via-sky-400 to-cyan-300'
                }`}
                style={{ width: `${Math.max(0, Math.min(100, effectiveProgress))}%` }}
              />
            </div>
          </div>

          {/* Hairline 4-metric Strip (No nested boxes) */}
          <div className="mt-5 grid grid-cols-2 divide-y divide-indigo-300/[0.08] border-t border-indigo-300/[0.08] pt-4 sm:grid-cols-4 sm:divide-x sm:divide-y-0">
            <div className="py-2 sm:pr-4">
              <p className="text-[11px] text-slate-400">Quadros</p>
              <p className="mt-1 font-mono text-sm font-semibold text-white tabular-nums">
                {isDraft
                  ? '—'
                  : `${(effectivelyCompleted ? job.totalTargetFrames : job.currentFrame).toLocaleString('pt-BR')} / ${job.totalTargetFrames.toLocaleString('pt-BR')}`}
              </p>
            </div>
            <div className="py-2 sm:px-4">
              <p className="text-[11px] text-slate-400">Velocidade</p>
              <p className="mt-1 font-mono text-sm font-semibold text-white tabular-nums">
                {job.processingFps > 0 ? `${job.processingFps.toFixed(1)} fps` : '—'}
              </p>
            </div>
            <div className="py-2 sm:px-4">
              <p className="text-[11px] text-slate-400">Restante (ETA)</p>
              <p className="mt-1 font-mono text-sm font-semibold text-white tabular-nums">
                {formatEta(effectivelyCompleted ? 0 : job.etaSeconds)}
              </p>
            </div>
            <div className="py-2 sm:pl-4">
              <p className="text-[11px] text-slate-400">GPU</p>
              <p className="mt-1 truncate text-sm font-semibold text-white">
                {job.gpuName || 'Aguardando'}
              </p>
            </div>
          </div>

          {/* Live Colab Log Stream (Synced with Colab UI) */}
          <div className="mt-4 border-t border-indigo-300/[0.08] pt-3.5">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setShowLogs((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-300 transition-colors hover:text-white"
              >
                <Terminal className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
                {showLogs ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                Logs do Colab em tempo real ({job.logs.length})
              </button>
              {isEffectiveRunning && (
                <span className="inline-flex items-center gap-1.5 font-mono text-[10px] text-sky-300">
                  <span className="h-1.5 w-1.5 rounded-full bg-sky-400 shadow-[0_0_6px_rgba(56,189,248,0.85)]" aria-hidden="true" />
                  Sincronizado
                </span>
              )}
            </div>

            {showLogs && (
              <div
                ref={logsRef}
                data-testid="quadro-2-live-logs"
                className="mt-3 max-h-56 overflow-y-auto rounded-xl border border-indigo-300/[0.12] bg-[#060916] p-3.5 font-mono text-[11px] leading-relaxed"
              >
                {job.logs.length === 0 ? (
                  <p className="text-slate-500">Nenhum evento registrado ainda. Ao iniciar no Colab, os logs aparecerão aqui em tempo real.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {job.logs.slice(-150).map((entry) => {
                      const time = LOG_TIME_FORMATTER.format(new Date(entry.timestamp));
                      const levelCls =
                        entry.level === 'error'
                          ? 'text-rose-300'
                          : entry.level === 'warn'
                            ? 'text-amber-300'
                            : entry.level === 'success'
                              ? 'text-emerald-300'
                              : 'text-slate-200';
                      return (
                        <li key={entry.id} className="flex items-start gap-2.5">
                          <span className="shrink-0 text-slate-500 tabular-nums">[{time}]</span>
                          <span className={levelCls}>{entry.message}</span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
        </section>
      </div>

      {/* RIGHT STUDIO MONITOR COLUMN: Step 3 (Memoized Output, Source Preview & Synchronized Comparator) */}
      <VideoMonitor
        jobId={job.id}
        title={job.title}
        fileName={job.fileName}
        fileSizeBytes={job.fileSizeBytes}
        token={job.token}
        sourceFps={job.sourceFps}
        targetFps={job.targetFps}
        multiplier={job.multiplier}
        durationSec={job.durationSec}
        width={job.width}
        height={job.height}
        engine={job.engine}
        codec={job.codec}
        crf={job.crf}
        seamlessLoop={Boolean(job.seamlessLoop)}
        trimStartSec={job.trimStartSec}
        trimEndSec={job.trimEndSec}
        chunkDurationSec={job.chunkDurationSec}
        status={effectiveStatus}
        queuedForWorker={effectiveQueuedForWorker}
        hasUploadedSource={job.hasUploadedSource}
        hasUploadedResult={job.hasUploadedResult || effectivelyCompleted}
        sourceUrl={job.sourceUrl}
        resultUrl={job.resultUrl}
        resultFileName={job.resultFileName}
        sourceDriveFileId={job.sourceDriveFileId}
        resultDriveFileId={job.resultDriveFileId}
        completedAt={job.completedAt}
        googleAccessToken={googleAccessToken}
        colabBusy={colabBusy}
        onGoogleConnect={onGoogleConnect}
        onCancelGoogleConnect={onCancelGoogleConnect}
        onReportError={onReportError}
      />
    </div>
  );
};
