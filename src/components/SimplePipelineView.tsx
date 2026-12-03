import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  Cpu,
  Download,
  ExternalLink,
  FileVideo,
  Film,
  Layers,
  Lock,
  LogOut,
  Maximize2,
  Minimize2,
  MonitorPlay,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  ShieldCheck,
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
  OutputCodec,
  VideoJob,
  WorkerStatus,
} from '../types/interpolation';
import { GoogleSignInButton } from './GoogleSignInButton';
import { fetchDriveFileBlobUrl } from '../utils/googleDrive';
import {
  CODEC_DESCRIPTIONS,
  ENGINE_DESCRIPTIONS,
  buildOutputFileNameWithFps,
  buildVideoTitleWithFps,
  calculateChunkPlan,
  calculateInterpolationSteps,
  calculateTargetSpecs,
  computeVideoSyncAction,
  describeFormatConversion,
  formatBytes,
  formatDuration,
  formatEta,
  getDefaultCodecForFileName,
  getQualityAssuranceRecommendation,
  getStageLabel,
  inspectVideoFile,
  isAutoVideoTitleForFile,
  isGenericOrAutoVideoTitle,
  isGifFileName,
} from '../utils/interpolation';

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
  onGoogleConnect?: () => Promise<void>;
  onGoogleDisconnect?: () => Promise<void>;
  onUploadSource: (jobId: string, file: File, onProgress: (pct: number) => void) => Promise<unknown>;
  onCreateAndUpload?: (
    payload: CreateJobPayload,
    file: File,
    onProgress: (pct: number) => void
  ) => Promise<void>;
  onSaveConfig: (jobId: string, patch: Partial<CreateJobPayload>) => Promise<void>;
  onQueueForWorker: (jobId: string) => Promise<void>;
  onCancel: (jobId: string) => Promise<void>;
  onSimulate: (jobId: string) => Promise<void>;
  onReset: (jobId: string) => Promise<void>;
  onReportError?: (message: string, jobId?: string) => void;
  onOpenColabModal: (tab?: 'auto' | 'manual') => void;
}

function formatVideoClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00.0';
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}:${rem < 10 ? '0' : ''}${rem.toFixed(1)}`;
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
  onGoogleConnect,
  onGoogleDisconnect,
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
  const origVideoRef = useRef<HTMLVideoElement>(null);
  const interpVideoRef = useRef<HTMLVideoElement>(null);
  const compareContainerRef = useRef<HTMLDivElement>(null);
  const compareBoxRef = useRef<HTMLDivElement>(null);
  const draggingSplitRef = useRef(false);
  const uploadingRef = useRef(false);
  const prevJobIdRef = useRef(job.id);
  const prevStatusRef = useRef(job.status);
  const prevQueuedRef = useRef(Boolean(job.queuedForWorker));
  const prevErrorLogCountRef = useRef(0);

  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadErr, setUploadErr] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [starting, setStarting] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [startErr, setStartErr] = useState<string | null>(null);
  const [titleDraft, setTitleDraft] = useState(job.title);
  const [fpsInspectNote, setFpsInspectNote] = useState<string | null>(null);

  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [compareMode, setCompareMode] = useState(false);
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [isOverlayFullscreen, setIsOverlayFullscreen] = useState(false);
  const [splitPct, setSplitPct] = useState(50);
  const [playing, setPlaying] = useState(true);
  const [compareTime, setCompareTime] = useState(0);
  const [compareDuration, setCompareDuration] = useState(job.durationSec);
  const [isBuffering, setIsBuffering] = useState(false);
  const [syncDriftMs, setSyncDriftMs] = useState(0);
  const [driveSourceBlobUrl, setDriveSourceBlobUrl] = useState<string | null>(null);
  const [driveResultBlobUrl, setDriveResultBlobUrl] = useState<string | null>(null);
  const [driveMediaLoading, setDriveMediaLoading] = useState(false);
  const [driveMediaError, setDriveMediaError] = useState<string | null>(null);
  const [driveReloadTick, setDriveReloadTick] = useState(0);

  const isCompareFullscreen = isNativeFullscreen || isOverlayFullscreen;

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsNativeFullscreen(
        Boolean(compareContainerRef.current && document.fullscreenElement === compareContainerRef.current)
      );
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOverlayFullscreen(false);
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  useEffect(() => {
    if (!compareMode) {
      setIsOverlayFullscreen(false);
      if (document.fullscreenElement && document.fullscreenElement === compareContainerRef.current) {
        void document.exitFullscreen().catch(() => {});
      }
    }
  }, [compareMode, job.id]);

  const toggleCompareFullscreen = async () => {
    const el = compareContainerRef.current;
    if (!el) return;
    if (isCompareFullscreen) {
      setIsOverlayFullscreen(false);
      if (document.fullscreenElement === el) {
        await document.exitFullscreen().catch(() => {});
      }
      return;
    }
    try {
      if (typeof el.requestFullscreen === 'function') {
        await el.requestFullscreen();
        return;
      }
    } catch {
      // Fallback to full-viewport overlay when native fullscreen is restricted (e.g., iframe)
    }
    setIsOverlayFullscreen(true);
  };

  useEffect(() => {
    setTitleDraft(job.title);
    if (!uploadingRef.current) {
      setFpsInspectNote(null);
    }
  }, [job.id, job.title]);

  useEffect(() => {
    const isSameJob = prevJobIdRef.current === job.id;
    const statusStarted = prevStatusRef.current !== 'running' && job.status === 'running';
    const queuedStarted = !prevQueuedRef.current && Boolean(job.queuedForWorker);
    const errorLogCount = job.logs.filter((l) => l.level === 'error').length;
    const hasNewErrorLog = isSameJob ? errorLogCount > prevErrorLogCountRef.current : errorLogCount > 0;

    if (job.status === 'running' || job.queuedForWorker || job.status === 'error' || hasNewErrorLog) {
      setShowLogs(true);
    }

    if ((isSameJob && (statusStarted || queuedStarted)) || (job.status === 'running' && statusStarted)) {
      progressSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    prevJobIdRef.current = job.id;
    prevStatusRef.current = job.status;
    prevQueuedRef.current = Boolean(job.queuedForWorker);
    prevErrorLogCountRef.current = errorLogCount;
  }, [job.id, job.status, job.queuedForWorker, job.logs]);

  useEffect(() => {
    if (showLogs && logsRef.current) {
      logsRef.current.scrollTop = logsRef.current.scrollHeight;
    }
  }, [showLogs, job.logs.length]);

  const tokenQuery = `token=${encodeURIComponent(job.token)}&v=${encodeURIComponent(job.updatedAt)}`;
  const securedResultUrl = job.resultUrl ? `${job.resultUrl}?${tokenQuery}` : undefined;
  const securedSourceUrl = job.sourceUrl ? `${job.sourceUrl}?${tokenQuery}` : undefined;

  useEffect(() => {
    let active = true;
    let createdSourceUrl: string | null = null;
    let createdResultUrl: string | null = null;

    const needsSourceDrive = Boolean(job.sourceDriveFileId && !securedSourceUrl);
    const needsResultDrive = Boolean(job.hasUploadedResult && job.resultDriveFileId && !securedResultUrl);

    if (!googleAccessToken || (!needsSourceDrive && !needsResultDrive)) {
      setDriveSourceBlobUrl(null);
      setDriveResultBlobUrl(null);
      setDriveMediaLoading(false);
      setDriveMediaError(null);
      return () => {};
    }

    setDriveMediaLoading(true);
    setDriveMediaError(null);

    (async () => {
      try {
        const [srcUrl, resUrl] = await Promise.all([
          needsSourceDrive && job.sourceDriveFileId
            ? fetchDriveFileBlobUrl(job.sourceDriveFileId, googleAccessToken)
            : Promise.resolve(null),
          needsResultDrive && job.resultDriveFileId
            ? fetchDriveFileBlobUrl(job.resultDriveFileId, googleAccessToken)
            : Promise.resolve(null),
        ]);
        if (!active) {
          if (srcUrl) URL.revokeObjectURL(srcUrl);
          if (resUrl) URL.revokeObjectURL(resUrl);
          return;
        }
        createdSourceUrl = srcUrl;
        createdResultUrl = resUrl;
        setDriveSourceBlobUrl(srcUrl);
        setDriveResultBlobUrl(resUrl);
      } catch (err) {
        if (active) {
          const msg =
            err instanceof Error ? err.message : 'Erro ao carregar vídeo do Google Drive.';
          setDriveMediaError(msg);
          onReportError?.(`Google Drive: ${msg}`, job.id);
          setDriveSourceBlobUrl(null);
          setDriveResultBlobUrl(null);
        }
      } finally {
        if (active) {
          setDriveMediaLoading(false);
        }
      }
    })();

    return () => {
      active = false;
      if (createdSourceUrl) URL.revokeObjectURL(createdSourceUrl);
      if (createdResultUrl) URL.revokeObjectURL(createdResultUrl);
    };
  }, [
    googleAccessToken,
    job.sourceDriveFileId,
    job.resultDriveFileId,
    job.hasUploadedResult,
    securedSourceUrl,
    securedResultUrl,
    driveReloadTick,
  ]);

  const effectiveResultUrl = securedResultUrl ?? driveResultBlobUrl ?? undefined;
  const effectiveSourceUrl = securedSourceUrl ?? driveSourceBlobUrl ?? undefined;

  const syncPlayState = useCallback(async (shouldPlay: boolean) => {
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    if (!v1 || !v2) return;

    if (!shouldPlay) {
      v1.pause();
      v2.pause();
      v1.playbackRate = 1;
      v2.playbackRate = 1;
      if (Number.isFinite(v2.currentTime)) {
        v1.currentTime = v2.currentTime;
        setCompareTime(v2.currentTime);
        setSyncDriftMs(0);
      }
      return;
    }

    if (v1.readyState < 3 || v2.readyState < 3) {
      setIsBuffering(true);
      v1.pause();
      v2.pause();
      return;
    }

    setIsBuffering(false);
    v1.playbackRate = 1;
    v2.playbackRate = 1;
    if (Math.abs(v1.currentTime - v2.currentTime) > 0.04) {
      v1.currentTime = v2.currentTime;
    }
    try {
      await Promise.all([v2.play(), v1.play()]);
    } catch {
      // Autoplay or transient seek interruption
    }
  }, []);

  useEffect(() => {
    if (!compareMode) return;
    setCompareTime(0);
    setSyncDriftMs(0);
    setIsBuffering(true);
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    if (v1 && v2) {
      v1.currentTime = 0;
      v2.currentTime = 0;
      if (playing && v1.readyState >= 3 && v2.readyState >= 3) {
        void syncPlayState(true);
      }
    }
  }, [compareMode, job.id, effectiveResultUrl, playing, syncPlayState]);

  useEffect(() => {
    if (!compareMode || !playing) return;
    let rafId = 0;
    let lastUiUpdate = 0;

    const tick = (ts: number) => {
      const v1 = origVideoRef.current;
      const v2 = interpVideoRef.current;
      if (v1 && v2 && !v2.paused && !v1.paused && v1.readyState >= 2 && v2.readyState >= 2) {
        const sync = computeVideoSyncAction(v2.currentTime, v1.currentTime);
        if (sync.action === 'seek' && sync.targetTime !== undefined) {
          v1.playbackRate = 1;
          v1.currentTime = sync.targetTime;
        } else if (v1.playbackRate !== sync.playbackRate) {
          v1.playbackRate = sync.playbackRate;
        }

        if (ts - lastUiUpdate >= 60) {
          lastUiUpdate = ts;
          setCompareTime(v2.currentTime);
          setSyncDriftMs(Math.round(Math.abs(v1.currentTime - v2.currentTime) * 1000));
        }
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [compareMode, playing]);

  const handleVideoCanPlay = () => {
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    if (!v1 || !v2) return;
    if (Number.isFinite(v2.duration) && v2.duration > 0) {
      setCompareDuration(v2.duration);
    }
    if (v1.readyState >= 3 && v2.readyState >= 3) {
      setIsBuffering(false);
      if (playing && (v1.paused || v2.paused)) {
        void syncPlayState(true);
      }
    }
  };

  const handleVideoWaiting = () => {
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    setIsBuffering(true);
    v1?.pause();
    v2?.pause();
  };

  const handleMasterEnded = () => {
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    if (!v1 || !v2) return;
    v1.playbackRate = 1;
    v2.playbackRate = 1;
    v1.currentTime = 0;
    v2.currentTime = 0;
    setCompareTime(0);
    if (playing) {
      void syncPlayState(true);
    }
  };

  const handleScrub = (nextTime: number) => {
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    setCompareTime(nextTime);
    setSyncDriftMs(0);
    if (v2) v2.currentTime = nextTime;
    if (v1) {
      v1.playbackRate = 1;
      v1.currentTime = nextTime;
    }
  };

  const updateSplitFromPointer = (clientX: number) => {
    const box = compareBoxRef.current;
    if (!box) return;
    const rect = box.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPct(Math.max(5, Math.min(95, Math.round(pct))));
  };

  const chunkPlan = calculateChunkPlan(job.durationSec, job.chunkDurationSec, job.fileSizeBytes);
  const hasRealResult = Boolean(job.hasUploadedResult && effectiveResultUrl);
  const hasPendingDriveAuth = Boolean(
    !googleAccessToken &&
      ((job.hasUploadedResult && job.resultDriveFileId && !effectiveResultUrl) ||
        (job.hasUploadedSource && job.sourceDriveFileId && !effectiveSourceUrl && !job.hasUploadedResult))
  );
  const driveDownloadName =
    job.resultFileName ||
    buildOutputFileNameWithFps(job.fileName, job.targetFps, job.codec);
  const sourceIsGif = isGifFileName(job.fileName);
  const resultIsGif = job.codec === 'gif';
  const canCompareVideos = Boolean(
    hasRealResult && job.hasUploadedSource && effectiveSourceUrl && !sourceIsGif && !resultIsGif
  );
  const conversionInfo = describeFormatConversion(job.fileName, job.codec);
  const qa = getQualityAssuranceRecommendation({
    width: job.width,
    height: job.height,
    targetFps: job.targetFps,
    codec: job.codec,
    crf: job.crf,
    hasUploadedResult: Boolean(job.hasUploadedResult && (effectiveResultUrl || job.resultDriveFileId)),
  });
  const estimatedInputFrames = Math.max(1, Math.round(job.sourceFps * job.durationSec));

  const commitTitleChange = async () => {
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      setTitleDraft(job.title);
      return;
    }
    if (trimmed !== job.title && job.status !== 'running') {
      await onSaveConfig(job.id, { title: trimmed });
    }
  };

  const handleFilePicked = async (file: File | null) => {
    if (!file) return;
    if (!isLoggedIn) {
      setUploadErr('Entre com sua conta Google antes de enviar um vídeo.');
      return;
    }
    uploadingRef.current = true;
    setUploading(true);
    setUploadPct(0);
    setUploadErr(null);
    setStartErr(null);
    setCompareMode(false);
    setFpsInspectNote(null);

    try {
      const info = await inspectVideoFile(file, {
        width: job.width,
        height: job.height,
        durationSec: job.durationSec,
      });

      const matchedCodec = getDefaultCodecForFileName(file.name);
      const effectiveSourceFps = info.sourceFps ?? job.sourceFps;
      const effectiveSpecs = calculateTargetSpecs({
        sourceFps: effectiveSourceFps,
        multiplier: job.multiplier,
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
        ? buildVideoTitleWithFps(file.name, effectiveSpecs.targetFps)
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

      if (isDraft && onCreateAndUpload) {
        await onCreateAndUpload(
          {
            title: nextTitle,
            fileName: file.name,
            fileSizeBytes: file.size,
            width: info.width,
            height: info.height,
            durationSec: info.durationSec,
            sourceFps: effectiveSourceFps,
            multiplier: job.multiplier,
            engine: job.engine,
            uhdMode: job.uhdMode || info.width >= 3840 || info.height >= 2160,
            sceneDetection: job.sceneDetection,
            sceneThreshold: job.sceneThreshold,
            codec: matchedCodec,
            crf: job.crf,
            audioMode: job.audioMode,
            chunkDurationSec: job.chunkDurationSec,
          },
          file,
          setUploadPct
        );
      } else {
        await onSaveConfig(job.id, {
          ...(shouldUpdateTitle ? { title: nextTitle } : {}),
          fileName: file.name,
          fileSizeBytes: file.size,
          width: info.width,
          height: info.height,
          durationSec: info.durationSec,
          codec: matchedCodec,
          ...(info.width >= 3840 || info.height >= 2160 ? { uhdMode: true } : {}),
          ...(info.sourceFps !== null ? { sourceFps: info.sourceFps } : {}),
        });

        await onUploadSource(job.id, file, setUploadPct);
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

  const handleMultiplierChange = async (mult: 2 | 4 | 8) => {
    if (job.status === 'running' || job.multiplier === mult) return;
    const currentTitle = titleDraft.trim() || job.title;
    const shouldSyncAutoTitle =
      !isDraft && isAutoVideoTitleForFile(currentTitle, job.fileName, job.targetFps);
    const nextTargetFps = calculateTargetSpecs({
      sourceFps: job.sourceFps,
      multiplier: mult,
      durationSec: job.durationSec,
      width: job.width,
      height: job.height,
      engine: job.engine,
      codec: job.codec,
      crf: job.crf,
    }).targetFps;
    const nextTitle = shouldSyncAutoTitle
      ? buildVideoTitleWithFps(job.fileName, nextTargetFps)
      : undefined;
    if (nextTitle) {
      setTitleDraft(nextTitle);
    }
    await onSaveConfig(job.id, {
      multiplier: mult,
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
    progressSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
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
    uploading,
    uploadPercent: uploadPct,
    queuedForWorker: job.queuedForWorker,
    status: job.status,
    stage: job.stage,
    progressPercent: job.progressPercent,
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
                  {googleUser && googleAccessToken
                    ? 'Envio, Colab e download direto pelo seu Google Drive (sem gastar banda do servidor).'
                    : googleUser
                      ? 'Login Google salvo por 14 dias. Reative o acesso ao Drive/Colab em 1 clique quando quiser enviar ou processar.'
                      : 'Conecte sua conta Google para enviar vídeos ao seu Drive e interpolar no Colab.'}
                </p>
              </div>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept=".mov,.mp4,.m4v,.webm,.mkv,.gif,video/quicktime,video/mp4,video/webm,video/x-matroska,image/gif"
              className="hidden"
              onChange={(e) => {
                const picked = e.target.files?.[0] ?? null;
                e.target.value = '';
                void handleFilePicked(picked);
              }}
            />

            <button
              type="button"
              disabled={!isLoggedIn || uploading || job.status === 'running'}
              title={!isLoggedIn ? 'Entre com sua conta Google para enviar um vídeo' : undefined}
              onClick={() => fileInputRef.current?.click()}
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
          <div className="mt-4">
            {googleUser && googleAccessToken ? (
              <div
                data-testid="drive-mode-active"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-400/30 bg-emerald-950/25 px-3.5 py-2.5 text-xs"
              >
                <div className="flex items-center gap-2 text-emerald-300">
                  <Cloud className="h-4 w-4 shrink-0 text-emerald-400" />
                  <span>
                    <strong className="font-semibold text-emerald-200">Modo Zero-Banda · Google Drive</strong>{' '}
                    — pasta <span className="font-mono text-emerald-100">FluxoFrame</span> ({googleUser.email})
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
                  <Cloud className="h-4 w-4 shrink-0 text-sky-400 animate-pulse" />
                  <span>
                    Logado como <strong className="text-white">{googleUser.email}</strong> · restaurando acesso ao Google Drive e Colab...
                  </span>
                </div>
              </div>
            ) : googleUser ? (
              <div
                data-testid="drive-mode-saved-login"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-400/30 bg-[#0B1228] px-3.5 py-2.5 text-xs text-slate-200"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                  <span>
                    <strong className="text-emerald-300">Logado</strong> como <strong className="text-white">{googleUser.email}</strong>
                    {googleLoginExpiresAt
                      ? ` (salvo até ${new Date(googleLoginExpiresAt).toLocaleDateString('pt-BR')})`
                      : ''}
                    {' '}— a permissão temporária de 1h do Drive/Colab expirou.
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {onGoogleConnect && (
                    <button
                      type="button"
                      disabled={colabBusy}
                      onClick={() => void onGoogleConnect()}
                      className="btn-indigo-glow rounded-xl px-3.5 py-1.5 text-xs font-semibold text-white transition-all disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      {colabBusy ? 'Reativando...' : 'Renovar Drive / Colab (1 clique)'}
                    </button>
                  )}
                  {onGoogleDisconnect && (
                    <button
                      type="button"
                      disabled={colabBusy}
                      onClick={() => void onGoogleDisconnect()}
                      title="Sair desta conta Google"
                      className="inline-flex items-center gap-1 rounded-xl border border-indigo-300/[0.16] bg-white/[0.03] px-2.5 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-rose-400/50 hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-50 whitespace-nowrap shrink-0"
                    >
                      <LogOut className="h-3 w-3" aria-hidden="true" />
                      Sair
                    </button>
                  )}
                </div>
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
                    label={colabBusy ? 'Conectando...' : 'Conectar com Google'}
                  />
                )}
              </div>
            )}
          </div>

          {/* Drag-and-drop Upload / Selected File Surface */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (isLoggedIn && !uploading && job.status !== 'running') setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              if (!isLoggedIn) {
                setUploadErr('Entre com sua conta Google antes de enviar um vídeo.');
                return;
              }
              if (uploading || job.status === 'running') return;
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
              disabled={uploading || job.status === 'running' || (!isLoggedIn && colabBusy)}
              onClick={() => {
                if (!isLoggedIn) {
                  void onGoogleConnect?.();
                  return;
                }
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
                      {job.width}×{job.height} · {formatDuration(job.durationSec)}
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

          {/* Multiplier + Primary Action Row */}
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div
                role="group"
                aria-label="Multiplicador de FPS"
                className="flex items-center gap-1 rounded-xl border border-indigo-300/[0.12] bg-[#060917]/85 p-1"
              >
                {([2, 4, 8] as const).map((mult) => (
                  <button
                    key={mult}
                    type="button"
                    disabled={job.status === 'running'}
                    onClick={() => handleMultiplierChange(mult)}
                    className={`rounded-lg px-3.5 py-1.5 text-xs font-semibold tabular-nums transition-all whitespace-nowrap disabled:opacity-50 ${
                      job.multiplier === mult
                        ? 'btn-cyan-glow text-white'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    {mult}x
                  </button>
                ))}
              </div>
              <span className="rounded-lg border border-indigo-300/[0.12] bg-[#0A1022]/90 px-3 py-1.5 font-mono text-xs text-slate-200 tabular-nums whitespace-nowrap">
                {job.sourceFps} → {job.targetFps} fps
              </span>
            </div>

            {job.queuedForWorker || job.status === 'running' ? (
              <button
                type="button"
                disabled={canceling}
                onClick={handleCancelColab}
                className="btn-danger-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <X className="h-3.5 w-3.5" />
                {canceling ? 'Cancelando...' : 'Cancelar'}
              </button>
            ) : (
              <button
                type="button"
                disabled={!isLoggedIn || starting || (isColabActive && !job.hasUploadedSource)}
                title={
                  !isLoggedIn
                    ? 'Entre com sua conta Google antes de interpolar'
                    : !isColabActive
                      ? 'Conectar GPU no Colab Auto antes de interpolar'
                      : !job.hasUploadedSource
                        ? 'Envie um vídeo primeiro para iniciar'
                        : undefined
                }
                onClick={handleStartColab}
                className="btn-emerald-glow inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all disabled:opacity-45 disabled:shadow-none whitespace-nowrap shrink-0"
              >
                <Play className="h-3.5 w-3.5" />
                {starting ? 'Iniciando...' : 'Interpolar no Colab'}
              </button>
            )}
          </div>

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
                disabled={job.status === 'running'}
                value={job.codec}
                onChange={(e) => onSaveConfig(job.id, { codec: e.target.value as OutputCodec })}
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
                disabled={job.status === 'running'}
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

          {uploadErr && <p className="mt-3 text-xs font-medium text-rose-400">{uploadErr}</p>}
          {startErr && <p className="mt-3 text-xs font-medium text-rose-400">{startErr}</p>}

          {!workerStatus.connected && job.hasUploadedSource && job.status === 'waiting_colab' && (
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
              ) : googleUser ? (
                <>
                  <span className="text-amber-200">
                    Conta Google salva ({googleUser.email}). Reative o acesso do Colab em 1 clique para iniciar automaticamente na GPU.
                  </span>
                  <div className="flex flex-wrap items-center gap-3">
                    {onGoogleConnect && (
                      <button
                        type="button"
                        disabled={colabBusy}
                        onClick={() => void onGoogleConnect()}
                        className="btn-indigo-glow rounded-xl px-3 py-1.5 text-xs font-semibold text-white transition-all disabled:opacity-50 whitespace-nowrap"
                      >
                        {colabBusy ? 'Reativando...' : 'Reativar acesso →'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenColabModal('auto')}
                      className="font-semibold text-sky-400 transition-colors hover:text-sky-300 whitespace-nowrap"
                    >
                      Gerenciar Colab →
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
                {job.chunkDurationSec > 0 ? `partes de ${job.chunkDurationSec}s` : 'sem dividir'})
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
                    disabled={job.status === 'running'}
                    value={job.engine}
                    onChange={(e) => onSaveConfig(job.id, { engine: e.target.value as InterpolationEngine })}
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
                    disabled={job.status === 'running'}
                    value={job.audioMode}
                    onChange={(e) => onSaveConfig(job.id, { audioMode: e.target.value as AudioMode })}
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
                    disabled={job.status === 'running'}
                    value={job.chunkDurationSec}
                    onChange={(e) => onSaveConfig(job.id, { chunkDurationSec: Number(e.target.value) })}
                    className="w-full rounded-xl border border-indigo-300/[0.14] bg-[#070B1A] px-3 py-2 text-xs text-white transition-colors focus:border-indigo-400/70 focus:outline-none"
                  >
                    <option value={0}>Nenhum (sem dividir)</option>
                    <option value={15}>
                      {(() => {
                        const parts = calculateChunkPlan(job.durationSec, 15).totalParts;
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
                      job.status === 'running'
                        ? 'border-sky-400/40 bg-sky-500/15 text-sky-200'
                        : job.status === 'completed'
                          ? 'border-emerald-400/40 bg-emerald-500/15 text-emerald-200'
                          : job.status === 'error'
                            ? 'border-rose-400/45 bg-rose-500/15 text-rose-200'
                            : job.queuedForWorker
                              ? 'border-amber-400/40 bg-amber-500/15 text-amber-200'
                              : isColabActive
                                ? 'border-emerald-400/35 bg-emerald-950/35 text-emerald-300'
                                : 'border-rose-500/45 bg-rose-600/20 text-rose-200'
                    }`}
                  >
                    {job.status === 'running' && (
                      <span className="h-1.5 w-1.5 rounded-full bg-sky-400 animate-pulse" aria-hidden="true" />
                    )}
                    {job.status === 'completed' && (
                      <CheckCircle2 className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                    )}
                    {job.status === 'error' && (
                      <AlertCircle className="h-3 w-3 text-rose-400" aria-hidden="true" />
                    )}
                    {job.status === 'running'
                      ? `Colab ao vivo · ${job.progressPercent.toFixed(0)}%`
                      : job.status === 'completed'
                        ? 'Concluído'
                        : job.status === 'error'
                          ? 'Erro no Colab'
                          : job.queuedForWorker
                            ? 'Na fila do Colab'
                            : isColabActive
                              ? 'Colab conectado'
                              : 'Desconectado do Colab'}
                  </span>
                </div>
                <p className={`mt-0.5 text-xs ${job.status === 'error' ? 'font-medium text-rose-400' : 'text-slate-400'}`}>
                  {job.status === 'waiting_colab' && job.queuedForWorker
                    ? 'Na fila aguardando o Google Colab iniciar...'
                    : job.status === 'error'
                      ? job.errorMessage || 'Erro reportado pelo Colab.'
                      : getStageLabel(job.stage)}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {job.status === 'waiting_colab' ? (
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
                {job.progressPercent.toFixed(1)}%
              </span>
            </div>
            <div
              className="h-2.5 w-full overflow-hidden rounded-full bg-[#060917] ring-1 ring-indigo-300/[0.12]"
              role="progressbar"
              aria-valuenow={Math.round(job.progressPercent)}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Progresso da interpolação"
            >
              <div
                className={`h-full transition-all duration-300 ${
                  job.status === 'error'
                    ? 'bg-rose-500'
                    : job.status === 'completed'
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                      : 'bg-gradient-to-r from-indigo-500 via-sky-400 to-cyan-300'
                }`}
                style={{ width: `${Math.max(0, Math.min(100, job.progressPercent))}%` }}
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
                  : `${job.currentFrame.toLocaleString('pt-BR')} / ${job.totalTargetFrames.toLocaleString('pt-BR')}`}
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
                {formatEta(job.etaSeconds)}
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
              {job.status === 'running' && (
                <span className="inline-flex items-center gap-1.5 font-mono text-[10px] text-sky-300">
                  <span className="h-1.5 w-1.5 rounded-full bg-sky-400 animate-pulse" aria-hidden="true" />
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
                    {job.logs.map((entry) => {
                      const time = new Date(entry.timestamp).toLocaleTimeString('pt-BR', {
                        hour12: false,
                      });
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

      {/* RIGHT STUDIO MONITOR COLUMN: Step 3 (Output, Source Preview & Synchronized Comparator) */}
      <section className="studio-surface rounded-2xl p-6 xl:col-span-5">
        <div className="flex flex-col gap-3">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-sky-400 to-blue-600 text-white shadow-[0_0_16px_rgba(56,189,248,0.5)] ring-1 ring-white/20"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
            </span>
            <div>
              <h2 className="font-display text-base font-semibold tracking-tight text-white">
                3. Saída do Vídeo Interpolado
              </h2>
              <p className="mt-0.5 text-xs text-slate-400 leading-relaxed">
                {hasRealResult
                  ? `Vídeo pronto em ${job.targetFps} fps (${job.multiplier}x). Compare sincronizado ou baixe abaixo.`
                  : job.status === 'completed'
                    ? 'Simulação concluída. Processe um vídeo real pelo Colab para liberar o download do MP4.'
                    : 'Assim que o Colab finalizar a interpolação, o vídeo aparecerá aqui para download.'}
              </p>
            </div>
          </div>

          {(hasRealResult || (job.hasUploadedSource && effectiveSourceUrl) || job.resultDriveFileId) && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {canCompareVideos && (
                <button
                  type="button"
                  onClick={() => setCompareMode((v) => !v)}
                  className="rounded-xl border border-indigo-300/[0.16] bg-[#101833]/90 px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-sky-400/70 hover:text-white whitespace-nowrap"
                >
                  {compareMode ? 'Mostrar Só Saída' : 'Comparar Antes / Depois'}
                </button>
              )}

              {hasRealResult && effectiveResultUrl && (
                <a
                  href={job.resultDriveFileId ? effectiveResultUrl : `${job.resultUrl}?download=1&${tokenQuery}`}
                  download={job.resultDriveFileId ? driveDownloadName : undefined}
                  className="btn-emerald-glow inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all whitespace-nowrap shrink-0"
                >
                  <Download className="h-3.5 w-3.5" />
                  {resultIsGif
                    ? `Baixar GIF (${Math.min(50, job.targetFps)} fps)`
                    : `Baixar Vídeo (${job.targetFps} fps)`}
                </a>
              )}

              {job.resultDriveFileId && (
                <a
                  href={`https://drive.google.com/file/d/${encodeURIComponent(job.resultDriveFileId)}/view`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-300/[0.16] bg-[#101833]/90 px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-emerald-400/60 hover:text-white whitespace-nowrap"
                >
                  <ExternalLink className="h-3.5 w-3.5 text-emerald-400" />
                  Abrir no Drive
                </a>
              )}
            </div>
          )}
        </div>

        {/* 16:9 Cinema Monitor Viewport */}
        <div className="mt-5 overflow-hidden rounded-xl border border-indigo-300/[0.16] bg-[#050814]">
          {hasRealResult && effectiveResultUrl ? (
            compareMode && canCompareVideos && effectiveSourceUrl ? (
              <div
                ref={compareContainerRef}
                data-testid="video-compare-container"
                className={
                  isCompareFullscreen
                    ? 'fixed inset-0 z-50 flex h-screen w-screen flex-col bg-[#040712]'
                    : 'flex flex-col'
                }
              >
                <div
                  ref={compareBoxRef}
                  onPointerDown={(e) => {
                    draggingSplitRef.current = true;
                    updateSplitFromPointer(e.clientX);
                  }}
                  onPointerMove={(e) => {
                    if (draggingSplitRef.current) updateSplitFromPointer(e.clientX);
                  }}
                  onPointerUp={() => {
                    draggingSplitRef.current = false;
                  }}
                  onPointerLeave={() => {
                    draggingSplitRef.current = false;
                  }}
                  className={`relative w-full overflow-hidden select-none cursor-ew-resize bg-black ${
                    isCompareFullscreen ? 'flex-1 min-h-0' : 'aspect-video'
                  }`}
                >
                  <video
                    ref={interpVideoRef}
                    src={effectiveResultUrl}
                    muted
                    playsInline
                    preload="auto"
                    onCanPlay={handleVideoCanPlay}
                    onLoadedMetadata={handleVideoCanPlay}
                    onWaiting={handleVideoWaiting}
                    onEnded={handleMasterEnded}
                    className="h-full w-full object-contain pointer-events-none"
                  />
                  <div
                    className="absolute inset-0 overflow-hidden pointer-events-none"
                    style={{ clipPath: `inset(0 ${100 - splitPct}% 0 0)` }}
                  >
                    <video
                      ref={origVideoRef}
                      src={effectiveSourceUrl}
                      muted
                      playsInline
                      preload="auto"
                      onCanPlay={handleVideoCanPlay}
                      onWaiting={handleVideoWaiting}
                      className="h-full w-full object-contain"
                    />
                  </div>
                  <div
                    className="pointer-events-none absolute inset-y-0 w-0.5 bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.65)]"
                    style={{ left: `${splitPct}%` }}
                  />
                  <span className="pointer-events-none absolute left-3 top-3 rounded bg-black/75 px-2 py-0.5 font-mono text-[11px] text-slate-200">
                    Original · {job.sourceFps} fps
                  </span>
                  <span className="pointer-events-none absolute right-3 top-3 rounded bg-black/75 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                    Interpolado · {job.targetFps} fps
                  </span>
                  {isBuffering && (
                    <span className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded bg-black/80 px-2.5 py-1 text-[11px] text-sky-300">
                      Sincronizando quadros...
                    </span>
                  )}
                </div>

                {/* Synchronized Timeline Scrubber */}
                <div className="flex items-center gap-3 border-t border-white/[0.06] bg-[#0A0F1A] px-4 py-2.5 shrink-0">
                  <span className="font-mono text-[11px] text-slate-300 tabular-nums shrink-0">
                    {formatVideoClock(compareTime)}
                  </span>
                  <input
                    aria-label="Linha do tempo sincronizada"
                    type="range"
                    min={0}
                    max={compareDuration > 0 ? compareDuration : job.durationSec}
                    step={0.01}
                    value={Math.min(compareTime, compareDuration > 0 ? compareDuration : job.durationSec)}
                    onChange={(e) => handleScrub(Number(e.target.value))}
                    className="w-full accent-sky-400"
                  />
                  <span className="font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
                    {formatVideoClock(compareDuration > 0 ? compareDuration : job.durationSec)}
                  </span>
                </div>

                {/* Play/Pause, Split & Fullscreen Controls */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] bg-[#0D131F] px-4 py-2.5 shrink-0">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const next = !playing;
                        setPlaying(next);
                        void syncPlayState(next);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.12] bg-[#141B29] px-3 py-1.5 text-xs text-slate-200 transition-colors hover:border-sky-400/70 hover:text-white"
                    >
                      {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
                      {playing ? 'Pausar' : 'Reproduzir'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleScrub(0)}
                      className="rounded-md border border-white/[0.08] bg-[#141B29] px-2.5 py-1.5 text-[11px] text-slate-400 transition-colors hover:text-white"
                    >
                      Início
                    </button>
                  </div>

                  <div className="flex items-center gap-2 flex-1 min-w-[140px] max-w-xs">
                    <span className="text-[11px] text-slate-400 whitespace-nowrap">Divisor</span>
                    <input
                      aria-label="Divisor Antes e Depois"
                      type="range"
                      min={5}
                      max={95}
                      value={splitPct}
                      onChange={(e) => setSplitPct(Number(e.target.value))}
                      className="w-full accent-sky-400"
                    />
                  </div>

                  <div className="flex items-center gap-2.5">
                    <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                      {isBuffering ? 'Sincronizando...' : `Sync Δ ${syncDriftMs} ms`}
                    </span>
                    <button
                      type="button"
                      onClick={() => void toggleCompareFullscreen()}
                      aria-label={isCompareFullscreen ? 'Sair da tela cheia' : 'Abrir comparação em tela cheia'}
                      className="inline-flex items-center gap-1.5 rounded-md border border-indigo-300/[0.18] bg-[#141B29] px-2.5 py-1.5 text-[11px] font-medium text-slate-200 transition-colors hover:border-sky-400/70 hover:text-white whitespace-nowrap"
                    >
                      {isCompareFullscreen ? (
                        <>
                          <Minimize2 className="h-3.5 w-3.5 text-sky-400" />
                          Sair da tela cheia
                        </>
                      ) : (
                        <>
                          <Maximize2 className="h-3.5 w-3.5 text-sky-400" />
                          Tela cheia
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            ) : resultIsGif ? (
              <div className="relative bg-black">
                <img
                  key={effectiveResultUrl}
                  src={effectiveResultUrl}
                  alt={job.title}
                  className="aspect-video w-full bg-black object-contain"
                />
                <span className="pointer-events-none absolute right-3 top-3 rounded bg-black/75 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                  GIF Interpolado · {Math.min(50, job.targetFps)} fps
                </span>
              </div>
            ) : (
              <video
                key={effectiveResultUrl}
                src={effectiveResultUrl}
                controls
                playsInline
                className="aspect-video w-full bg-black object-contain"
              />
            )
          ) : driveMediaLoading ? (
            <div className="monitor-grid-bg flex aspect-video flex-col items-center justify-center px-6 py-8 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-sky-400/30 bg-sky-500/12 text-sky-300 animate-pulse">
                <Cloud className="h-5 w-5" />
              </div>
              <p className="mt-3.5 font-display text-sm font-semibold text-white">
                Carregando vídeo direto do seu Google Drive...
              </p>
              <p className="mt-1 max-w-xs text-xs text-slate-400 leading-relaxed">
                Transferência direta navegador ↔ Google Drive sem passar pelo servidor.
              </p>
            </div>
          ) : driveMediaError ? (
            <div className="monitor-grid-bg flex aspect-video flex-col items-center justify-center px-6 py-8 text-center">
              <AlertCircle className="h-8 w-8 text-rose-400" />
              <p className="mt-3 font-display text-sm font-semibold text-white">
                Não foi possível ler o vídeo do Google Drive
              </p>
              <p className="mt-1 max-w-xs text-xs text-rose-300 leading-relaxed">{driveMediaError}</p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setDriveReloadTick((t) => t + 1)}
                  className="rounded-xl border border-indigo-300/[0.18] bg-[#101833] px-3.5 py-2 text-xs font-semibold text-white hover:border-sky-400/60"
                >
                  Tentar carregar novamente
                </button>
                {onGoogleConnect && (
                  <GoogleSignInButton
                    onClick={() => void onGoogleConnect()}
                    disabled={colabBusy}
                    label={colabBusy ? 'Conectando...' : 'Reconectar com Google'}
                  />
                )}
              </div>
            </div>
          ) : hasPendingDriveAuth ? (
            <div className="monitor-grid-bg flex aspect-video flex-col items-center justify-center px-6 py-8 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-emerald-400/35 bg-emerald-500/12 text-emerald-300">
                <Cloud className="h-5 w-5" />
              </div>
              <p className="mt-3.5 font-display text-sm font-semibold text-white">
                {job.hasUploadedResult ? 'Vídeo salvo no seu Google Drive' : 'Vídeo de entrada no Google Drive'}
              </p>
              <p className="mt-1 max-w-xs text-xs text-slate-300 leading-relaxed">
                Conecte sua conta Google para assistir e baixar direto do Drive (0 MB no servidor).
              </p>
              {onGoogleConnect && (
                <div className="mt-4">
                  <GoogleSignInButton
                    onClick={() => void onGoogleConnect()}
                    disabled={colabBusy}
                    label={colabBusy ? 'Conectando...' : 'Conectar com Google'}
                  />
                </div>
              )}
            </div>
          ) : job.hasUploadedSource && effectiveSourceUrl ? (
            <div className="relative bg-black">
              {sourceIsGif ? (
                <img
                  key={effectiveSourceUrl}
                  src={effectiveSourceUrl}
                  alt={job.title}
                  className="aspect-video w-full bg-black object-contain"
                />
              ) : (
                <video
                  key={effectiveSourceUrl}
                  src={effectiveSourceUrl}
                  controls
                  playsInline
                  className="aspect-video w-full bg-black object-contain"
                />
              )}
              <span className="pointer-events-none absolute left-3 top-3 rounded bg-black/75 px-2 py-0.5 font-mono text-[11px] text-slate-200">
                Original · {job.sourceFps} fps{sourceIsGif ? ' (GIF)' : ''}
              </span>
            </div>
          ) : (
            <div className="monitor-grid-bg flex aspect-video flex-col items-center justify-center px-6 py-8 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-sky-400/30 bg-sky-500/12 text-sky-300 shadow-[0_0_24px_-4px_rgba(56,189,248,0.5)]">
                <MonitorPlay className="h-5 w-5" />
              </div>
              <p className="mt-3.5 font-display text-sm font-semibold text-white">
                Monitor de Saída e Comparação
              </p>
              <p className="mt-1 max-w-xs text-xs text-slate-400 leading-relaxed">
                Aguardando arquivo final processado pelo Colab ({job.targetFps} fps · {job.codec.toUpperCase()}).
              </p>
              <p className="mt-3 font-mono text-xs font-semibold text-sky-300 tabular-nums">
                {job.sourceFps} fps → {job.targetFps} fps ({job.multiplier}x)
              </p>
            </div>
          )}
        </div>

        {/* Clean Specification Hairline Table */}
        <dl className="mt-3.5 divide-y divide-indigo-300/[0.08] border-t border-indigo-300/[0.08] text-xs">
          <div className="flex items-center justify-between py-2">
            <dt className="inline-flex items-center gap-2 text-slate-400">
              <Film className="h-3.5 w-3.5 text-sky-400/80" aria-hidden="true" />
              Taxa de quadros
            </dt>
            <dd className="font-mono font-semibold text-white tabular-nums">
              {job.sourceFps} → {job.targetFps} fps ({job.multiplier}x)
            </dd>
          </div>
          <div className="flex items-center justify-between py-2">
            <dt className="inline-flex items-center gap-2 text-slate-400">
              <Cpu className="h-3.5 w-3.5 text-indigo-400/85" aria-hidden="true" />
              Modelo de IA
            </dt>
            <dd className="font-medium text-slate-100">{ENGINE_LABELS[job.engine]}</dd>
          </div>
          <div className="flex items-center justify-between py-2">
            <dt className="inline-flex items-center gap-2 text-slate-400">
              <FileVideo className="h-3.5 w-3.5 text-violet-400/85" aria-hidden="true" />
              Formato de saída
            </dt>
            <dd className="font-medium text-slate-100">{CODEC_LABELS[job.codec]}</dd>
          </div>
          <div className="flex items-center justify-between py-2">
            <dt className="inline-flex items-center gap-2 text-slate-400">
              <Layers className="h-3.5 w-3.5 text-sky-400/80" aria-hidden="true" />
              Segmentação Colab
            </dt>
            <dd className="font-mono text-slate-200 tabular-nums">
              {job.chunkDurationSec > 0 ? `Partes de ${job.chunkDurationSec}s` : 'Sem dividir'}
            </dd>
          </div>
        </dl>

        {/* Quality Assurance Recommendation Indicator */}
        <div
          data-testid="quality-assurance-indicator"
          className={`mt-3.5 rounded-xl border px-4 py-3 ${
            hasRealResult
              ? 'border-emerald-400/35 bg-emerald-950/20 shadow-[0_0_24px_-10px_rgba(16,185,129,0.45)]'
              : 'border-indigo-300/[0.14] bg-[#070B1A]/90'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck
                className={`h-4 w-4 shrink-0 ${
                  hasRealResult ? 'text-emerald-400' : 'text-sky-400'
                }`}
              />
              <h3 className="font-display text-xs font-semibold tracking-tight text-white">
                {qa.label}
              </h3>
            </div>
            <span
              className={`font-mono text-[11px] font-medium ${
                hasRealResult ? 'text-emerald-300' : 'text-sky-300'
              }`}
            >
              {qa.statusLabel}
            </span>
          </div>

          <dl className="mt-2 divide-y divide-indigo-300/[0.08] border-t border-indigo-300/[0.08] text-xs">
            <div className="flex items-center justify-between gap-3 py-1.5">
              <dt className="text-slate-400 shrink-0">Codec ideal</dt>
              <dd className="truncate text-right font-mono text-[11px] font-medium text-slate-100">
                {qa.recommendedCodec}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-3 py-1.5">
              <dt className="text-slate-400 shrink-0">Bitrate ideal</dt>
              <dd className="text-right font-mono text-[11px] font-medium text-slate-100 tabular-nums">
                {qa.idealBitrateRange} · {qa.crfGuidance}
              </dd>
            </div>
          </dl>

          <p className="mt-2 text-xs leading-relaxed text-slate-300">
            {qa.downloadAdvice}
          </p>
          <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
            {qa.sharingNote}
          </p>
        </div>
      </section>
    </div>
  );
};
