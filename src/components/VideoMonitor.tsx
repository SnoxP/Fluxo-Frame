import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Cloud,
  Cpu,
  Download,
  ExternalLink,
  FileVideo,
  Film,
  Gauge,
  Layers,
  Maximize2,
  Minimize2,
  MonitorPlay,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  Scissors,
  ShieldCheck,
} from 'lucide-react';
import type {
  InterpolationEngine,
  JobStatus,
  OutputCodec,
} from '../types/interpolation';
import { GoogleSignInButton } from './GoogleSignInButton';
import {
  invalidateDriveStreamTicket,
  probeDriveStreamError,
  resolveDriveStreamUrl,
} from '../utils/driveStream';
import {
  captureAndCacheFirstFrameFromVideoUrl,
  captureFirstFrameFromVideoElement,
  getCachedJobThumbnailBlob,
  getSettledThumbnailStatus,
  isGifResultMedia,
  isImageBlobNearBlack,
  saveJobThumbnailBlob,
  shouldAttemptPlayerThumbCapture,
} from '../utils/videoThumbnails';
import {
  PLAYBACK_SPEED_OPTIONS,
  buildOutputFileNameWithFps,
  canCompareJobMedia,
  clampPlaybackSpeed,
  evaluateComparePlaybackSync,
  formatMultiplierLabel,
  formatPlaybackSpeedLabel,
  formatTrimTimestamp,
  getQualityAssuranceRecommendation,
  inferVideoMimeType,
  isGifFileName,
  isInterpolationInProgress,
  normalizeTrimRange,
  resolveCompareEndAction,
  resolveCompareLayoutMode,
} from '../utils/interpolation';
import {
  type SmoothFrameCache,
  findFrameIndexAtTime,
  loadSmoothFrameCache,
  shouldUseSmoothFramePlayer,
} from '../utils/smoothFramePlayer';
import { SmoothVideoCanvas } from './SmoothVideoCanvas';

export interface VideoMonitorProps {
  jobId: string;
  title: string;
  fileName: string;
  fileSizeBytes: number;
  token: string;
  sourceFps: number;
  targetFps: number;
  multiplier: number;
  durationSec: number;
  width: number;
  height: number;
  engine: InterpolationEngine;
  codec: OutputCodec;
  crf: number;
  seamlessLoop?: boolean;
  trimStartSec?: number;
  trimEndSec?: number;
  chunkDurationSec: number;
  status: JobStatus;
  queuedForWorker?: boolean;
  hasUploadedSource: boolean;
  hasUploadedResult: boolean;
  sourceUrl?: string;
  resultUrl?: string;
  resultFileName?: string;
  sourceDriveFileId?: string;
  resultDriveFileId?: string;
  completedAt?: string;
  googleAccessToken?: string | null;
  colabBusy?: boolean;
  onGoogleConnect?: () => Promise<void>;
  onCancelGoogleConnect?: () => void;
  onReportError?: (message: string, jobId?: string) => void;
}

export { isInterpolationInProgress };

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

interface SingleMediaPlayerProps {
  jobId: string;
  mediaUrl: string;
  title: string;
  isGif: boolean;
  seamlessLoop?: boolean;
  videoFps?: number;
  durationSec?: number;
  fpsLabel?: string;
  fpsTone?: 'source' | 'result';
  onMediaError?: (mediaUrl: string) => void;
}

async function captureAndCacheNonBlackVideoFrame(
  jobId: string,
  video: HTMLVideoElement,
  allowNearBlackFallback: boolean
): Promise<'cached' | 'captured' | 'pending'> {
  if (!jobId || jobId === '__draft__') return 'cached';
  if (getSettledThumbnailStatus(jobId) === 'non_black') return 'cached';

  const existing = await getCachedJobThumbnailBlob(jobId);
  if (existing) {
    const black = await isImageBlobNearBlack(existing);
    if (!black) return 'cached';
  }

  if (!video.paused && !video.ended) {
    return 'pending';
  }

  if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
    const nonBlackBlob = await captureFirstFrameFromVideoElement(video);
    if (nonBlackBlob) {
      await saveJobThumbnailBlob(jobId, nonBlackBlob, true);
      return 'captured';
    }
    if (!existing && allowNearBlackFallback) {
      const fallbackBlob = await captureFirstFrameFromVideoElement(video, {
        allowNearBlack: true,
      });
      if (fallbackBlob) {
        await saveJobThumbnailBlob(jobId, fallbackBlob, false);
        return 'pending';
      }
    }
  }

  return 'pending';
}

const SingleMediaPlayer = memo<SingleMediaPlayerProps>(({
  jobId,
  mediaUrl,
  title,
  isGif,
  seamlessLoop = false,
  videoFps = 60,
  durationSec = 0,
  fpsLabel,
  fpsTone = 'result',
  onMediaError,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const gifContainerRef = useRef<HTMLDivElement>(null);
  const capturedKeyRef = useRef<string | null>(null);
  const capturingRef = useRef(false);
  const rafTimerRef = useRef<number | null>(null);
  const resumeSmoothPlayRef = useRef(false);
  const lastProgressCheckRef = useRef<{ time: number; wallMs: number }>({ time: 0, wallMs: 0 });

  const [loopEnabled, setLoopEnabled] = useState(() => Boolean(seamlessLoop));
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [measuredDurationSec, setMeasuredDurationSec] = useState(durationSec);
  const [stalledDetected, setStalledDetected] = useState(false);
  const [smoothFallbackFailed, setSmoothFallbackFailed] = useState(false);
  const [isNativePlaying, setIsNativePlaying] = useState(false);
  const [isGifNativeFullscreen, setIsGifNativeFullscreen] = useState(false);
  const [isGifOverlayFullscreen, setIsGifOverlayFullscreen] = useState(false);
  const isGifFullscreen = isGifNativeFullscreen || isGifOverlayFullscreen;

  const captureKey = `${jobId}:${mediaUrl}`;

  useEffect(() => {
    setLoopEnabled(Boolean(seamlessLoop));
  }, [jobId, seamlessLoop]);

  useEffect(() => {
    setPlaybackSpeed(1);
    setStalledDetected(false);
    setSmoothFallbackFailed(false);
    setIsNativePlaying(false);
    resumeSmoothPlayRef.current = false;
  }, [captureKey]);

  useEffect(() => {
    if (durationSec > 0) {
      setMeasuredDurationSec(durationSec);
    }
  }, [durationSec, captureKey]);

  const effectiveDurationSec = durationSec > 0 ? durationSec : measuredDurationSec;
  const effectiveFps = videoFps > 0 ? videoFps : 60;
  const useSmoothMode =
    !smoothFallbackFailed &&
    shouldUseSmoothFramePlayer({
      durationSec: effectiveDurationSec,
      videoFps: effectiveFps,
      playbackSpeed,
      isGif,
      stalledDetected,
    });

  useEffect(() => {
    if (!useSmoothMode || !jobId || jobId === '__draft__' || capturedKeyRef.current === captureKey) {
      return;
    }
    capturedKeyRef.current = captureKey;
    void captureAndCacheFirstFrameFromVideoUrl(jobId, mediaUrl, isGif);
  }, [useSmoothMode, jobId, captureKey, mediaUrl, isGif]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || isGif || useSmoothMode) return;
    const rate = clampPlaybackSpeed(playbackSpeed);
    video.defaultPlaybackRate = rate;
    video.playbackRate = rate;
    if (!video.paused && !video.ended) {
      resumeSmoothPlayRef.current = true;
    }
  }, [playbackSpeed, captureKey, isGif, useSmoothMode]);

  // Stall watchdog: if native <video> stalls on a short clip (e.g. decoder bottleneck), switch smoothly to frame cache
  useEffect(() => {
    if (isGif || useSmoothMode || smoothFallbackFailed || !isNativePlaying) return;
    const vid = videoRef.current;
    if (!vid) return;

    lastProgressCheckRef.current = { time: vid.currentTime, wallMs: performance.now() };

    const timerId = setInterval(() => {
      const v = videoRef.current;
      if (!v || v.paused || v.ended) return;
      const now = performance.now();
      const prev = lastProgressCheckRef.current;
      if (Math.abs(v.currentTime - prev.time) > 0.015) {
        lastProgressCheckRef.current = { time: v.currentTime, wallMs: now };
        return;
      }
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : effectiveDurationSec;
      if (
        v.readyState >= 2 &&
        now - prev.wallMs >= 650 &&
        (dur <= 0 || dur <= 15)
      ) {
        resumeSmoothPlayRef.current = true;
        setStalledDetected(true);
      }
    }, 250);

    return () => clearInterval(timerId);
  }, [isGif, useSmoothMode, smoothFallbackFailed, isNativePlaying, effectiveDurationSec]);

  useEffect(() => {
    capturingRef.current = false;
    return () => {
      if (rafTimerRef.current !== null) {
        cancelAnimationFrame(rafTimerRef.current);
        rafTimerRef.current = null;
      }
    };
  }, [captureKey]);

  useEffect(() => {
    if (isGif) return;
    const onVisibilityChange = () => {
      if (document.hidden && videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }
    };
  }, [isGif, mediaUrl]);

  const attemptPausedFrameCapture = useCallback(
    (allowNearBlackFallback: boolean) => {
      const video = videoRef.current;
      if (
        !video ||
        !shouldAttemptPlayerThumbCapture({
          jobId,
          captureKey,
          capturedKey: capturedKeyRef.current,
          capturing: capturingRef.current,
          readyState: video.readyState,
          videoWidth: video.videoWidth,
          videoHeight: video.videoHeight,
          isPlaying: !video.paused && !video.ended,
          settledStatus: getSettledThumbnailStatus(jobId),
        })
      ) {
        return;
      }

      if (rafTimerRef.current !== null) {
        cancelAnimationFrame(rafTimerRef.current);
      }

      // Wait two composited animation frames while paused so frame 0 texture is painted once
      rafTimerRef.current = requestAnimationFrame(() => {
        rafTimerRef.current = requestAnimationFrame(() => {
          rafTimerRef.current = null;
          const curVideo = videoRef.current;
          if (
            !curVideo ||
            !curVideo.isConnected ||
            capturingRef.current ||
            (!curVideo.paused && !curVideo.ended)
          ) {
            return;
          }
          capturingRef.current = true;
          void (async () => {
            try {
              const status = await captureAndCacheNonBlackVideoFrame(
                jobId,
                curVideo,
                allowNearBlackFallback
              );
              if (status === 'cached' || status === 'captured') {
                capturedKeyRef.current = captureKey;
              }
            } finally {
              capturingRef.current = false;
            }
          })();
        });
      });
    },
    [jobId, captureKey]
  );

  const handleCaptureGifFirstFrame = useCallback(() => {
    if (!jobId || jobId === '__draft__' || capturedKeyRef.current === captureKey) return;
    capturedKeyRef.current = captureKey;
    void captureAndCacheFirstFrameFromVideoUrl(jobId, mediaUrl, true);
  }, [jobId, mediaUrl, captureKey]);

  const handleSmoothFallbackFailed = useCallback(() => {
    setSmoothFallbackFailed(true);
  }, []);

  const handleSmoothCacheLoaded = useCallback((info: { durationSec: number }) => {
    if (info.durationSec > 0) {
      setMeasuredDurationSec(info.durationSec);
    }
  }, []);

  useEffect(() => {
    if (!isGif) return;
    const onFullscreenChange = () => {
      setIsGifNativeFullscreen(
        Boolean(gifContainerRef.current && document.fullscreenElement === gifContainerRef.current)
      );
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsGifOverlayFullscreen(false);
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      window.removeEventListener('keydown', onKeyDown);
      if (document.fullscreenElement && document.fullscreenElement === gifContainerRef.current) {
        void document.exitFullscreen().catch(() => {});
      }
    };
  }, [isGif]);

  const toggleGifFullscreen = useCallback(async () => {
    const el = gifContainerRef.current;
    if (!el) return;
    if (isGifFullscreen) {
      setIsGifOverlayFullscreen(false);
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
      // Fallback to full-viewport overlay when native fullscreen is blocked (e.g., iframe)
    }
    setIsGifOverlayFullscreen(true);
  }, [isGifFullscreen]);

  if (isGif) {
    return (
      <div
        ref={gifContainerRef}
        data-testid="gif-player-container"
        className={
          isGifFullscreen
            ? 'fixed inset-0 z-50 flex h-screen w-screen flex-col items-center justify-center bg-[#040712]'
            : 'relative bg-black'
        }
      >
        <img
          src={mediaUrl}
          alt={title}
          onLoad={handleCaptureGifFirstFrame}
          onError={() => onMediaError?.(mediaUrl)}
          className={
            isGifFullscreen
              ? 'h-full w-full bg-black object-contain'
              : 'aspect-video w-full bg-black object-contain'
          }
        />
        {fpsLabel && (
          <span
            className={`pointer-events-none absolute right-3 top-3 rounded bg-black/80 px-2 py-0.5 font-mono text-[11px] ${
              fpsTone === 'result' ? 'text-emerald-300' : 'text-slate-200'
            }`}
          >
            {fpsLabel}
          </span>
        )}
        <button
          type="button"
          data-testid="gif-fullscreen-btn"
          onClick={() => void toggleGifFullscreen()}
          aria-label={isGifFullscreen ? 'Sair da tela cheia' : 'Abrir GIF em tela cheia'}
          className="absolute bottom-3 right-3 inline-flex items-center gap-1.5 rounded-md border border-indigo-300/30 bg-black/80 px-2.5 py-1.5 text-[11px] font-medium text-slate-100 backdrop-blur-sm transition-colors hover:border-sky-400/70 hover:text-white"
        >
          {isGifFullscreen ? (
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
    );
  }

  return (
    <div className="bg-black">
      {useSmoothMode ? (
        <SmoothVideoCanvas
          key={`${captureKey}:smooth`}
          mediaUrl={mediaUrl}
          title={title}
          loopEnabled={loopEnabled}
          playbackSpeed={playbackSpeed}
          autoPlay={resumeSmoothPlayRef.current}
          fpsLabel={fpsLabel}
          fpsTone={fpsTone}
          onFallbackFailed={handleSmoothFallbackFailed}
          onCacheLoaded={handleSmoothCacheLoaded}
        />
      ) : (
        <div className="relative bg-black">
          <video
            key={captureKey}
            ref={videoRef}
            src={mediaUrl}
            controls
            loop={loopEnabled}
            playsInline
            preload="metadata"
            disablePictureInPicture
            onError={() => onMediaError?.(mediaUrl)}
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d) && d > 0) {
                setMeasuredDurationSec(d);
              }
            }}
            onLoadedData={(e) => {
              const rate = clampPlaybackSpeed(playbackSpeed);
              e.currentTarget.defaultPlaybackRate = rate;
              e.currentTarget.playbackRate = rate;
              attemptPausedFrameCapture(true);
            }}
            onPlay={(e) => {
              setIsNativePlaying(true);
              resumeSmoothPlayRef.current = true;
              lastProgressCheckRef.current = {
                time: e.currentTarget.currentTime,
                wallMs: performance.now(),
              };
              const rate = clampPlaybackSpeed(playbackSpeed);
              e.currentTarget.defaultPlaybackRate = rate;
              e.currentTarget.playbackRate = rate;
            }}
            onTimeUpdate={(e) => {
              lastProgressCheckRef.current = {
                time: e.currentTarget.currentTime,
                wallMs: performance.now(),
              };
            }}
            onEnded={(e) => {
              if (!loopEnabled) {
                setIsNativePlaying(false);
                resumeSmoothPlayRef.current = false;
                return;
              }
              const vid = e.currentTarget;
              vid.currentTime = 0;
              void vid.play().catch(() => {});
            }}
            onSeeked={() => attemptPausedFrameCapture(false)}
            onPause={(e) => {
              const vid = e.currentTarget;
              if (loopEnabled && vid.ended) {
                vid.currentTime = 0;
                void vid.play().catch(() => {});
                return;
              }
              setIsNativePlaying(false);
              resumeSmoothPlayRef.current = false;
              attemptPausedFrameCapture(false);
            }}
            className="aspect-video w-full bg-black object-contain"
          />
          {fpsLabel && (
            <span className="pointer-events-none absolute left-3 top-3 rounded bg-black/80 px-2 py-0.5 font-mono text-[11px] text-slate-200">
              {fpsLabel}
            </span>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-white/[0.06] bg-[#0D131F] px-4 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="single-video-loop-toggle"
            aria-pressed={loopEnabled}
            title={loopEnabled ? 'Desativar loop do vídeo' : 'Ativar loop do vídeo'}
            onClick={() => setLoopEnabled((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition-colors whitespace-nowrap ${
              loopEnabled
                ? 'border-sky-400/60 bg-sky-500/15 text-sky-200 hover:border-sky-300/80 hover:text-white'
                : 'border-white/[0.08] bg-[#141B29] text-slate-400 hover:border-white/[0.2] hover:text-white'
            }`}
          >
            <Repeat className={`h-3 w-3 ${loopEnabled ? 'text-sky-300' : 'text-slate-400'}`} />
            Loop
          </button>

          <label className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.08] bg-[#141B29] px-2 py-1 text-[11px] text-slate-300">
            <Gauge className="h-3 w-3 text-sky-400 shrink-0" aria-hidden="true" />
            <span className="sr-only">Velocidade de reprodução</span>
            <select
              data-testid="single-video-speed-select"
              aria-label="Velocidade de reprodução"
              value={playbackSpeed}
              onChange={(e) => {
                const next = clampPlaybackSpeed(Number(e.target.value));
                if (isNativePlaying) {
                  resumeSmoothPlayRef.current = true;
                }
                setPlaybackSpeed(next);
              }}
              className="bg-transparent font-mono text-[11px] font-semibold text-white tabular-nums focus:outline-none cursor-pointer"
            >
              {PLAYBACK_SPEED_OPTIONS.map((spd) => (
                <option key={spd} value={spd} className="bg-[#0D131F] text-white">
                  {formatPlaybackSpeedLabel(spd)}
                </option>
              ))}
            </select>
          </label>
        </div>

        <span className="text-[11px] text-slate-400 tabular-nums">
          {loopEnabled ? 'Repetição contínua' : 'Reprodução única'} · {formatPlaybackSpeedLabel(playbackSpeed)}
        </span>
      </div>
    </div>
  );
});
SingleMediaPlayer.displayName = 'SingleMediaPlayer';

interface CompareVideoLayersProps {
  interpVideoRef: React.RefObject<HTMLVideoElement | null>;
  origVideoRef: React.RefObject<HTMLVideoElement | null>;
  effectiveResultUrl: string;
  effectiveSourceUrl: string;
  splitPct: number;
  sourceFps: number;
  targetFps: number;
  isBuffering: boolean;
  onCanPlay: () => void;
  onWaiting: () => void;
  onPlaying: () => void;
  onMasterEnded: () => void;
  onMediaError?: (mediaUrl: string) => void;
}

const CompareVideoLayers = memo<CompareVideoLayersProps>(({
  interpVideoRef,
  origVideoRef,
  effectiveResultUrl,
  effectiveSourceUrl,
  splitPct,
  sourceFps,
  targetFps,
  isBuffering,
  onCanPlay,
  onWaiting,
  onPlaying,
  onMasterEnded,
  onMediaError,
}) => (
  <>
    <video
      ref={interpVideoRef}
      src={effectiveResultUrl}
      muted
      playsInline
      preload="auto"
      disablePictureInPicture
      onCanPlay={onCanPlay}
      onCanPlayThrough={onCanPlay}
      onLoadedMetadata={onCanPlay}
      onSeeked={onCanPlay}
      onWaiting={onWaiting}
      onStalled={onWaiting}
      onPlaying={onPlaying}
      onEnded={onMasterEnded}
      onError={() => onMediaError?.(effectiveResultUrl)}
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
        disablePictureInPicture
        onCanPlay={onCanPlay}
        onCanPlayThrough={onCanPlay}
        onLoadedMetadata={onCanPlay}
        onSeeked={onCanPlay}
        onWaiting={onWaiting}
        onStalled={onWaiting}
        onPlaying={onPlaying}
        onError={() => onMediaError?.(effectiveSourceUrl)}
        className="h-full w-full object-contain"
      />
    </div>
    <div
      className="pointer-events-none absolute inset-y-0 w-0.5 bg-sky-400"
      style={{ left: `${splitPct}%` }}
    />
    <span className="pointer-events-none absolute left-3 top-3 rounded bg-black/80 px-2 py-0.5 font-mono text-[11px] text-slate-200">
      Original · {sourceFps} fps
    </span>
    <span className="pointer-events-none absolute right-3 top-3 rounded bg-black/80 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
      Interpolado · {targetFps} fps
    </span>
    {isBuffering && (
      <span className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded bg-black/85 px-2.5 py-1 text-[11px] text-sky-300">
        Sincronizando quadros...
      </span>
    )}
  </>
));
CompareVideoLayers.displayName = 'CompareVideoLayers';

interface CompareMonitorPlayerProps {
  jobId: string;
  durationSec: number;
  sourceFps: number;
  targetFps: number;
  effectiveResultUrl: string;
  effectiveSourceUrl: string;
  onMediaError?: (mediaUrl: string) => void;
}

const CompareMonitorPlayer = memo<CompareMonitorPlayerProps>(({
  jobId,
  durationSec,
  sourceFps,
  targetFps,
  effectiveResultUrl,
  effectiveSourceUrl,
  onMediaError,
}) => {
  const origVideoRef = useRef<HTMLVideoElement>(null);
  const interpVideoRef = useRef<HTMLVideoElement>(null);
  const compareCanvasRef = useRef<HTMLCanvasElement>(null);
  const compareContainerRef = useRef<HTMLDivElement>(null);
  const compareBoxRef = useRef<HTMLDivElement>(null);
  const smoothCachesRef = useRef<{ orig: SmoothFrameCache; interp: SmoothFrameCache } | null>(null);
  const draggingSplitRef = useRef(false);
  const lastSyncSeekAtRef = useRef(0);
  const waitingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastInterpProgressRef = useRef<{ time: number; wallMs: number }>({ time: 0, wallMs: 0 });
  const compareTimeRef = useRef(0);
  const splitPctRef = useRef(50);
  const playingRef = useRef(false);
  const syncSeqRef = useRef(0);
  const pausedForBufferRef = useRef(false);

  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [isOverlayFullscreen, setIsOverlayFullscreen] = useState(false);
  const [splitPct, setSplitPct] = useState(50);
  const [playing, setPlaying] = useState(false);
  const [compareTime, setCompareTime] = useState(0);
  const [compareDuration, setCompareDuration] = useState(durationSec);
  const [isBuffering, setIsBuffering] = useState(false);
  const [syncDriftMs, setSyncDriftMs] = useState(0);
  const [loopEnabled, setLoopEnabled] = useState(true);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [compareStalled, setCompareStalled] = useState(false);
  const [compareSmoothFailed, setCompareSmoothFailed] = useState(false);
  const [compareSmoothReady, setCompareSmoothReady] = useState(false);
  const loopEnabledRef = useRef(true);
  const playbackSpeedRef = useRef(1);

  loopEnabledRef.current = loopEnabled;
  playbackSpeedRef.current = clampPlaybackSpeed(playbackSpeed);
  playingRef.current = playing;
  splitPctRef.current = splitPct;
  const isCompareFullscreen = isNativeFullscreen || isOverlayFullscreen;

  const useSmoothCompare =
    !compareSmoothFailed &&
    shouldUseSmoothFramePlayer({
      durationSec: compareDuration > 0 ? compareDuration : durationSec,
      videoFps: targetFps,
      playbackSpeed,
      isGif: false,
      stalledDetected: compareStalled,
    });

  const drawSmoothCompareFrame = useCallback((timeSec: number) => {
    const caches = smoothCachesRef.current;
    const canvas = compareCanvasRef.current;
    if (!caches || !canvas) return;
    const { orig, interp } = caches;
    if (orig.frames.length === 0 || interp.frames.length === 0) return;

    const iIdx = findFrameIndexAtTime(interp.frames, timeSec);
    const oIdx = findFrameIndexAtTime(orig.frames, timeSec);
    const iBmp = interp.frames[iIdx]?.bitmap;
    const oBmp = orig.frames[oIdx]?.bitmap;
    if (!iBmp || !oBmp) return;

    if (canvas.width !== iBmp.width || canvas.height !== iBmp.height) {
      canvas.width = iBmp.width;
      canvas.height = iBmp.height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(iBmp, 0, 0, canvas.width, canvas.height);

    const splitX = Math.round((canvas.width * splitPctRef.current) / 100);
    if (splitX > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, splitX, canvas.height);
      ctx.clip();
      ctx.drawImage(oBmp, 0, 0, canvas.width, canvas.height);
      ctx.restore();
    }
  }, []);

  useEffect(() => {
    if (useSmoothCompare && compareSmoothReady) {
      drawSmoothCompareFrame(compareTimeRef.current);
    }
  }, [splitPct, useSmoothCompare, compareSmoothReady, drawSmoothCompareFrame]);

  useEffect(() => {
    if (!useSmoothCompare) {
      setCompareSmoothReady(false);
      if (smoothCachesRef.current) {
        smoothCachesRef.current.orig.dispose();
        smoothCachesRef.current.interp.dispose();
        smoothCachesRef.current = null;
      }
      return;
    }

    const ac = new AbortController();
    let disposed = false;
    setIsBuffering(true);
    setCompareSmoothReady(false);

    void (async () => {
      const [interpCache, origCache] = await Promise.all([
        loadSmoothFrameCache(effectiveResultUrl, { signal: ac.signal }),
        loadSmoothFrameCache(effectiveSourceUrl, { signal: ac.signal }),
      ]);
      if (disposed || ac.signal.aborted) {
        interpCache?.dispose();
        origCache?.dispose();
        return;
      }
      if (!interpCache || !origCache) {
        interpCache?.dispose();
        origCache?.dispose();
        setIsBuffering(false);
        setCompareSmoothFailed(true);
        return;
      }
      smoothCachesRef.current = { orig: origCache, interp: interpCache };
      const dur = Math.max(0.1, interpCache.durationSec);
      setCompareDuration(dur);
      setSyncDriftMs(0);
      setIsBuffering(false);
      setCompareSmoothReady(true);
      drawSmoothCompareFrame(compareTimeRef.current % dur);
    })();

    return () => {
      disposed = true;
      ac.abort();
      if (smoothCachesRef.current) {
        smoothCachesRef.current.orig.dispose();
        smoothCachesRef.current.interp.dispose();
        smoothCachesRef.current = null;
      }
    };
  }, [useSmoothCompare, effectiveResultUrl, effectiveSourceUrl, drawSmoothCompareFrame]);

  // Smooth RAF loop for compare canvas when high-FPS/high-speed
  useEffect(() => {
    if (!useSmoothCompare || !compareSmoothReady || !playing) return;
    let rafId = 0;
    let lastTs = performance.now();
    let lastUi = 0;

    const step = (now: number) => {
      if (!playingRef.current || !smoothCachesRef.current) return;
      const dur = Math.max(0.05, smoothCachesRef.current.interp.durationSec);
      const dtSec = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;

      let nextTime = compareTimeRef.current + dtSec * playbackSpeedRef.current;
      if (nextTime >= dur) {
        if (loopEnabledRef.current) {
          nextTime = nextTime % dur;
        } else {
          nextTime = dur;
          compareTimeRef.current = dur;
          drawSmoothCompareFrame(dur);
          setCompareTime(dur);
          playingRef.current = false;
          setPlaying(false);
          return;
        }
      }
      compareTimeRef.current = nextTime;
      drawSmoothCompareFrame(nextTime);
      if (now - lastUi >= 32) {
        lastUi = now;
        setCompareTime(nextTime);
      }
      rafId = requestAnimationFrame(step);
    };

    lastTs = performance.now();
    rafId = requestAnimationFrame(step);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [useSmoothCompare, compareSmoothReady, playing, drawSmoothCompareFrame]);

  const applySpeedToCompareVideos = useCallback((speed: number) => {
    const rate = clampPlaybackSpeed(speed);
    playbackSpeedRef.current = rate;
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    if (v1) {
      v1.defaultPlaybackRate = rate;
      v1.playbackRate = rate;
    }
    if (v2) {
      v2.defaultPlaybackRate = rate;
      v2.playbackRate = rate;
    }
  }, []);

  const clearWaitingTimer = useCallback(() => {
    if (waitingTimerRef.current) {
      clearTimeout(waitingTimerRef.current);
      waitingTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    clearWaitingTimer();
    origVideoRef.current?.pause();
    interpVideoRef.current?.pause();
    if (document.fullscreenElement && document.fullscreenElement === compareContainerRef.current) {
      void document.exitFullscreen().catch(() => {});
    }
  }, [clearWaitingTimer]);

  useEffect(() => {
    setCompareDuration((prev) => (prev > 0 ? prev : durationSec));
  }, [durationSec]);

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
    const onVisibilityChange = () => {
      if (document.hidden && playingRef.current) {
        playingRef.current = false;
        setPlaying(false);
        setIsBuffering(false);
        clearWaitingTimer();
        origVideoRef.current?.pause();
        interpVideoRef.current?.pause();
      }
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [clearWaitingTimer]);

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

  const waitForBothVideosReady = useCallback(
    (v1: HTMLVideoElement, v2: HTMLVideoElement, seq: number, timeoutMs = 600): Promise<boolean> => {
      const isReady = () =>
        !v1.seeking && !v2.seeking && v1.readyState >= 3 && v2.readyState >= 3;
      if (isReady()) {
        return Promise.resolve(true);
      }
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          for (const ev of ['seeked', 'canplay', 'canplaythrough', 'loadeddata'] as const) {
            v1.removeEventListener(ev, check);
            v2.removeEventListener(ev, check);
          }
        };
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(ok);
        };
        const check = () => {
          if (syncSeqRef.current !== seq) {
            finish(false);
            return;
          }
          if (isReady()) {
            finish(true);
          }
        };
        const timer = setTimeout(() => {
          if (syncSeqRef.current !== seq) {
            finish(false);
            return;
          }
          finish(!v1.seeking && !v2.seeking && v1.readyState >= 2 && v2.readyState >= 2);
        }, timeoutMs);
        for (const ev of ['seeked', 'canplay', 'canplaythrough', 'loadeddata'] as const) {
          v1.addEventListener(ev, check);
          v2.addEventListener(ev, check);
        }
      });
    },
    []
  );

  const syncPlayState = useCallback(async (shouldPlay: boolean) => {
    if (useSmoothCompare) return;
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    if (!v1 || !v2) return;
    const rate = playbackSpeedRef.current;
    const mySeq = ++syncSeqRef.current;

    if (!shouldPlay) {
      pausedForBufferRef.current = false;
      clearWaitingTimer();
      setIsBuffering(false);
      v1.pause();
      v2.pause();
      v1.defaultPlaybackRate = rate;
      v2.defaultPlaybackRate = rate;
      v1.playbackRate = rate;
      v2.playbackRate = rate;
      if (Number.isFinite(v2.currentTime)) {
        if (Math.abs(v1.currentTime - v2.currentTime) > 0.02) {
          v1.currentTime = v2.currentTime;
        }
        compareTimeRef.current = v2.currentTime;
        setCompareTime(v2.currentTime);
        setSyncDriftMs(0);
      }
      return;
    }

    if (v1.readyState === 0) v1.load();
    if (v2.readyState === 0) v2.load();

    const needsAlign =
      Number.isFinite(v2.currentTime) && Math.abs(v1.currentTime - v2.currentTime) > 0.025;
    const needsBarrier =
      needsAlign || v1.seeking || v2.seeking || v1.readyState < 3 || v2.readyState < 3;

    if (needsBarrier) {
      // Pause both during alignment/buffering so neither decoder runs ahead of the other
      if (!v1.paused) v1.pause();
      if (!v2.paused) v2.pause();
      if (v1.readyState < 3 || v2.readyState < 3) {
        setIsBuffering(true);
      }
      if (needsAlign && Number.isFinite(v2.currentTime)) {
        lastSyncSeekAtRef.current = performance.now();
        v1.currentTime = v2.currentTime;
      }
      const ready = await waitForBothVideosReady(v1, v2, mySeq, 650);
      if (syncSeqRef.current !== mySeq || !playingRef.current) return;
      if (!ready || v1.readyState < 2 || v2.readyState < 2) {
        pausedForBufferRef.current = true;
        setIsBuffering(true);
        return;
      }
      if (Number.isFinite(v2.currentTime) && Math.abs(v1.currentTime - v2.currentTime) > 0.025) {
        lastSyncSeekAtRef.current = performance.now();
        v1.currentTime = v2.currentTime;
        await waitForBothVideosReady(v1, v2, mySeq, 350);
        if (syncSeqRef.current !== mySeq || !playingRef.current) return;
      }
    }

    pausedForBufferRef.current = false;
    clearWaitingTimer();
    setIsBuffering(false);
    v1.defaultPlaybackRate = rate;
    v2.defaultPlaybackRate = rate;
    v1.playbackRate = rate;
    v2.playbackRate = rate;
    lastInterpProgressRef.current = { time: v2.currentTime, wallMs: performance.now() };
    try {
      await Promise.all([
        v2.paused ? v2.play() : Promise.resolve(),
        v1.paused ? v1.play() : Promise.resolve(),
      ]);
    } catch {
      // Autoplay or transient seek interruption
    }
  }, [clearWaitingTimer, useSmoothCompare, waitForBothVideosReady]);

  useEffect(() => {
    applySpeedToCompareVideos(playbackSpeed);
  }, [playbackSpeed, applySpeedToCompareVideos]);

  useEffect(() => {
    syncSeqRef.current += 1;
    pausedForBufferRef.current = false;
    compareTimeRef.current = 0;
    setCompareTime(0);
    setSyncDriftMs(0);
    setIsBuffering(false);
    setPlaying(false);
    setPlaybackSpeed(1);
    setCompareStalled(false);
    setCompareSmoothFailed(false);
    playbackSpeedRef.current = 1;
    playingRef.current = false;
    lastSyncSeekAtRef.current = 0;
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    if (v1 && v2) {
      v1.pause();
      v2.pause();
      v1.defaultPlaybackRate = 1;
      v2.defaultPlaybackRate = 1;
      v1.playbackRate = 1;
      v2.playbackRate = 1;
      v1.currentTime = 0;
      v2.currentTime = 0;
    }
  }, [jobId, effectiveResultUrl, effectiveSourceUrl]);

  const restartCompareLoop = useCallback(async () => {
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    if (!v1 || !v2) return;
    const mySeq = ++syncSeqRef.current;
    const rate = playbackSpeedRef.current;
    clearWaitingTimer();
    pausedForBufferRef.current = false;
    v1.pause();
    v2.pause();
    lastSyncSeekAtRef.current = performance.now();
    lastInterpProgressRef.current = { time: 0, wallMs: performance.now() };
    playingRef.current = true;
    setPlaying(true);
    v1.defaultPlaybackRate = rate;
    v2.defaultPlaybackRate = rate;
    v1.playbackRate = rate;
    v2.playbackRate = rate;
    v1.currentTime = 0;
    v2.currentTime = 0;
    compareTimeRef.current = 0;
    setCompareTime(0);
    setSyncDriftMs(0);

    // Wait until BOTH decoders finish seeking back to keyframe 0 before starting playback together
    const ready = await waitForBothVideosReady(v1, v2, mySeq, 500);
    if (syncSeqRef.current !== mySeq || !playingRef.current) return;
    if (!ready) {
      pausedForBufferRef.current = true;
      setIsBuffering(true);
      return;
    }
    setIsBuffering(false);
    lastInterpProgressRef.current = { time: 0, wallMs: performance.now() };
    try {
      await Promise.all([v2.play(), v1.play()]);
    } catch {
      // handleVideoCanPlay resumes if either decoder needs a moment after seeking to 0
    }
  }, [clearWaitingTimer, waitForBothVideosReady]);

  // 60Hz RAF sync + coupled buffer guard + stall watchdog for native compare <video> elements
  useEffect(() => {
    if (!playing || useSmoothCompare) return;
    let rafId = 0;
    let lastUiUpdateMs = 0;

    const tick = () => {
      if (!playingRef.current) return;
      const v1 = origVideoRef.current;
      const v2 = interpVideoRef.current;
      if (!v1 || !v2) {
        rafId = requestAnimationFrame(tick);
        return;
      }

      const endAction = resolveCompareEndAction({
        loopEnabled: loopEnabledRef.current,
        masterTime: v2.currentTime,
        masterDuration: v2.duration,
        masterEnded: v2.ended,
        slaveEnded: v1.ended,
      });
      if (endAction === 'restart') {
        void restartCompareLoop();
        rafId = requestAnimationFrame(tick);
        return;
      }

      // Coupled buffer guard: if either stream starves while the other plays, pause both until ready
      if ((v1.readyState < 3 || v2.readyState < 3) && !v1.ended && !v2.ended) {
        if (!v1.paused) v1.pause();
        if (!v2.paused) v2.pause();
        pausedForBufferRef.current = true;
        rafId = requestAnimationFrame(tick);
        return;
      }

      if (pausedForBufferRef.current) {
        if (!v1.seeking && !v2.seeking && v1.readyState >= 3 && v2.readyState >= 3) {
          pausedForBufferRef.current = false;
          void syncPlayState(true);
        }
        rafId = requestAnimationFrame(tick);
        return;
      }

      if ((v2.paused || v1.paused) && !v2.ended && !v1.ended) {
        if (!v1.seeking && !v2.seeking && v1.readyState >= 3 && v2.readyState >= 3) {
          void syncPlayState(true);
        }
        rafId = requestAnimationFrame(tick);
        return;
      }

      const nowMs = performance.now();
      const prevProg = lastInterpProgressRef.current;
      if (Math.abs(v2.currentTime - prevProg.time) > 0.015) {
        lastInterpProgressRef.current = { time: v2.currentTime, wallMs: nowMs };
      } else if (
        !v2.seeking &&
        v2.readyState >= 2 &&
        nowMs - prevProg.wallMs >= 650 &&
        (compareDuration <= 0 || compareDuration <= 15)
      ) {
        setCompareStalled(true);
        return;
      }

      const baseRate = playbackSpeedRef.current;
      if (Math.abs(v2.playbackRate - baseRate) > 0.001) {
        v2.playbackRate = baseRate;
      }

      const sync = evaluateComparePlaybackSync({
        masterTime: v2.currentTime,
        slaveTime: v1.currentTime,
        masterSeeking: v2.seeking,
        slaveSeeking: v1.seeking,
        masterReadyState: v2.readyState,
        slaveReadyState: v1.readyState,
        nowMs,
        lastSeekAtMs: lastSyncSeekAtRef.current,
        basePlaybackRate: baseRate,
      });

      if (sync.action === 'seek' && sync.targetTime !== undefined) {
        lastSyncSeekAtRef.current = nowMs;
        v1.playbackRate = sync.playbackRate;
        const dur = Number.isFinite(v2.duration) && v2.duration > 0 ? v2.duration : compareDuration;
        // Small 1-frame predictive lead compensates seek decode latency so v1 lands right on v2
        const leadTarget =
          dur > 0
            ? Math.min(dur, sync.targetTime + 0.016 * baseRate)
            : sync.targetTime + 0.016 * baseRate;
        v1.currentTime = leadTarget;
      } else if (Math.abs(v1.playbackRate - sync.playbackRate) > 0.001) {
        v1.playbackRate = sync.playbackRate;
      }

      compareTimeRef.current = v2.currentTime;
      if (nowMs - lastUiUpdateMs >= 50) {
        lastUiUpdateMs = nowMs;
        setCompareTime(v2.currentTime);
        setSyncDriftMs(Math.round(Math.abs(v1.currentTime - v2.currentTime) * 1000));
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [playing, useSmoothCompare, compareDuration, restartCompareLoop, syncPlayState]);

  const compareThumbCapturedKeyRef = useRef<string | null>(null);
  const compareThumbCapturingRef = useRef(false);

  const tryCaptureCompareThumb = useCallback(() => {
    const v2 = interpVideoRef.current;
    const captureKey = `${jobId}:${effectiveResultUrl}`;
    if (
      !v2 ||
      !shouldAttemptPlayerThumbCapture({
        jobId,
        captureKey,
        capturedKey: compareThumbCapturedKeyRef.current,
        capturing: compareThumbCapturingRef.current,
        readyState: v2.readyState,
        videoWidth: v2.videoWidth,
        videoHeight: v2.videoHeight,
        isPlaying: playingRef.current || (!v2.paused && !v2.ended),
        settledStatus: getSettledThumbnailStatus(jobId),
      })
    ) {
      return;
    }
    compareThumbCapturingRef.current = true;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        void (async () => {
          try {
            if (!v2.isConnected || !v2.paused) return;
            const status = await captureAndCacheNonBlackVideoFrame(jobId, v2, false);
            if (status === 'cached' || status === 'captured') {
              compareThumbCapturedKeyRef.current = captureKey;
            }
          } finally {
            compareThumbCapturingRef.current = false;
          }
        })();
      });
    });
  }, [jobId, effectiveResultUrl]);

  const handleVideoCanPlay = useCallback(() => {
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    if (!v1 || !v2) return;
    if (Number.isFinite(v2.duration) && v2.duration > 0) {
      setCompareDuration(v2.duration);
    }
    if (v2.readyState >= 2 && v2.paused && !playingRef.current) {
      tryCaptureCompareThumb();
    }
    if (v1.readyState >= 3 && v2.readyState >= 3 && !v1.seeking && !v2.seeking) {
      clearWaitingTimer();
      setIsBuffering(false);
      if (playingRef.current && (v1.paused || v2.paused || pausedForBufferRef.current)) {
        pausedForBufferRef.current = false;
        void syncPlayState(true);
      }
    }
  }, [clearWaitingTimer, syncPlayState, tryCaptureCompareThumb]);

  const handleVideoWaiting = useCallback(() => {
    if (!playingRef.current) return;
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    if (v1 && v2 && (v1.readyState < 3 || v2.readyState < 3)) {
      // Immediately pause the partner video so buffering on one stream never creates drift
      if (!v1.paused) v1.pause();
      if (!v2.paused) v2.pause();
      pausedForBufferRef.current = true;
    }
    if (waitingTimerRef.current) return;
    waitingTimerRef.current = setTimeout(() => {
      waitingTimerRef.current = null;
      const cur1 = origVideoRef.current;
      const cur2 = interpVideoRef.current;
      if (cur1 && cur2 && playingRef.current && (cur1.readyState < 3 || cur2.readyState < 3)) {
        setIsBuffering(true);
      }
    }, 150);
  }, []);

  const handleVideoPlaying = useCallback(() => {
    clearWaitingTimer();
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    if (v1 && v2 && v1.readyState >= 3 && v2.readyState >= 3) {
      setIsBuffering(false);
    }
  }, [clearWaitingTimer]);

  const handleMasterEnded = useCallback(() => {
    const endAction = resolveCompareEndAction({
      loopEnabled: loopEnabledRef.current,
      masterTime: interpVideoRef.current?.currentTime ?? 0,
      masterDuration: interpVideoRef.current?.duration ?? 0,
      masterEnded: true,
      slaveEnded: origVideoRef.current?.ended ?? false,
    });
    if (endAction === 'restart') {
      void restartCompareLoop();
      return;
    }
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    const rate = playbackSpeedRef.current;
    syncSeqRef.current += 1;
    pausedForBufferRef.current = false;
    clearWaitingTimer();
    playingRef.current = false;
    setPlaying(false);
    setIsBuffering(false);
    if (v1) {
      v1.pause();
      v1.playbackRate = rate;
      v1.currentTime = 0;
    }
    if (v2) {
      v2.pause();
      v2.playbackRate = rate;
      v2.currentTime = 0;
    }
    compareTimeRef.current = 0;
    setCompareTime(0);
    setSyncDriftMs(0);
  }, [clearWaitingTimer, restartCompareLoop]);

  const handleScrub = useCallback((nextTime: number) => {
    compareTimeRef.current = nextTime;
    setCompareTime(nextTime);
    setSyncDriftMs(0);
    if (useSmoothCompare) {
      drawSmoothCompareFrame(nextTime);
      return;
    }
    const v1 = origVideoRef.current;
    const v2 = interpVideoRef.current;
    const rate = playbackSpeedRef.current;
    lastSyncSeekAtRef.current = performance.now();
    lastInterpProgressRef.current = { time: nextTime, wallMs: performance.now() };
    if (v1 && v2 && playingRef.current) {
      v1.pause();
      v2.pause();
    }
    if (v2) {
      v2.playbackRate = rate;
      v2.currentTime = nextTime;
    }
    if (v1) {
      v1.playbackRate = rate;
      v1.currentTime = nextTime;
    }
    if (playingRef.current) {
      void syncPlayState(true);
    }
  }, [useSmoothCompare, drawSmoothCompareFrame, syncPlayState]);

  const updateSplitFromPointer = (clientX: number) => {
    const box = compareBoxRef.current;
    if (!box) return;
    const rect = box.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPct(Math.max(5, Math.min(95, Math.round(pct))));
  };

  return (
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
        {useSmoothCompare ? (
          <>
            <canvas
              ref={compareCanvasRef}
              aria-label="Comparação Antes e Depois"
              className="h-full w-full bg-black object-contain pointer-events-none"
            />
            <div
              className="pointer-events-none absolute inset-y-0 w-0.5 bg-sky-400"
              style={{ left: `${splitPct}%` }}
            />
            <span className="pointer-events-none absolute left-3 top-3 rounded bg-black/80 px-2 py-0.5 font-mono text-[11px] text-slate-200">
              Original · {sourceFps} fps
            </span>
            <span className="pointer-events-none absolute right-3 top-3 rounded bg-black/80 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
              Interpolado · {targetFps} fps
            </span>
            {isBuffering && (
              <span className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded bg-black/85 px-2.5 py-1 text-[11px] text-sky-300">
                Preparando comparação fluida...
              </span>
            )}
          </>
        ) : (
          <CompareVideoLayers
            interpVideoRef={interpVideoRef}
            origVideoRef={origVideoRef}
            effectiveResultUrl={effectiveResultUrl}
            effectiveSourceUrl={effectiveSourceUrl}
            splitPct={splitPct}
            sourceFps={sourceFps}
            targetFps={targetFps}
            isBuffering={isBuffering}
            onCanPlay={handleVideoCanPlay}
            onWaiting={handleVideoWaiting}
            onPlaying={handleVideoPlaying}
            onMasterEnded={handleMasterEnded}
            onMediaError={onMediaError}
          />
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
          max={compareDuration > 0 ? compareDuration : durationSec}
          step={0.01}
          value={Math.min(compareTime, compareDuration > 0 ? compareDuration : durationSec)}
          onChange={(e) => handleScrub(Number(e.target.value))}
          className="w-full accent-sky-400"
        />
        <span className="font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
          {formatVideoClock(compareDuration > 0 ? compareDuration : durationSec)}
        </span>
      </div>

      {/* Play/Pause, Split & Fullscreen Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] bg-[#0D131F] px-4 py-2.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              const next = !playing;
              if (next && useSmoothCompare && smoothCachesRef.current) {
                const dur = Math.max(0.05, smoothCachesRef.current.interp.durationSec);
                if (compareTimeRef.current >= dur - 0.015) {
                  compareTimeRef.current = 0;
                  setCompareTime(0);
                  drawSmoothCompareFrame(0);
                }
              }
              playingRef.current = next;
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
          <button
            type="button"
            data-testid="compare-loop-toggle"
            aria-pressed={loopEnabled}
            title={loopEnabled ? 'Loop ativado (repetir comparação continuamente)' : 'Ativar loop na comparação'}
            onClick={() => setLoopEnabled((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition-colors whitespace-nowrap ${
              loopEnabled
                ? 'border-sky-400/60 bg-sky-500/15 text-sky-200 hover:border-sky-300/80 hover:text-white'
                : 'border-white/[0.08] bg-[#141B29] text-slate-400 hover:border-white/[0.2] hover:text-white'
            }`}
          >
            <Repeat className={`h-3 w-3 ${loopEnabled ? 'text-sky-300' : 'text-slate-400'}`} />
            Loop
          </button>
          <label className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.08] bg-[#141B29] px-2 py-1 text-[11px] text-slate-300">
            <Gauge className="h-3 w-3 text-sky-400 shrink-0" aria-hidden="true" />
            <span className="sr-only">Velocidade da comparação</span>
            <select
              data-testid="compare-speed-select"
              aria-label="Velocidade da comparação"
              value={playbackSpeed}
              onChange={(e) => {
                const nextRate = clampPlaybackSpeed(Number(e.target.value));
                setPlaybackSpeed(nextRate);
                applySpeedToCompareVideos(nextRate);
              }}
              className="bg-transparent font-mono text-[11px] font-semibold text-white tabular-nums focus:outline-none cursor-pointer"
            >
              {PLAYBACK_SPEED_OPTIONS.map((spd) => (
                <option key={spd} value={spd} className="bg-[#0D131F] text-white">
                  {formatPlaybackSpeedLabel(spd)}
                </option>
              ))}
            </select>
          </label>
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
  );
});
CompareMonitorPlayer.displayName = 'CompareMonitorPlayer';

function appendRestartTick(url: string, tick: number): string {
  if (tick <= 0) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}gr=${tick}`;
}

interface SideBySideComparePlayerProps {
  title: string;
  sourceFps: number;
  targetFps: number;
  sourceIsGif: boolean;
  resultIsGif: boolean;
  effectiveSourceUrl: string;
  effectiveResultUrl: string;
  seamlessLoop?: boolean;
  onMediaError?: (mediaUrl: string) => void;
}

const SideBySideComparePlayer = memo<SideBySideComparePlayerProps>(({
  title,
  sourceFps,
  targetFps,
  sourceIsGif,
  resultIsGif,
  effectiveSourceUrl,
  effectiveResultUrl,
  seamlessLoop = true,
  onMediaError,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const origVideoRef = useRef<HTMLVideoElement>(null);
  const interpVideoRef = useRef<HTMLVideoElement>(null);

  const hasVideoPane = !sourceIsGif || !resultIsGif;
  const [isNativeFullscreen, setIsNativeFullscreen] = useState(false);
  const [isOverlayFullscreen, setIsOverlayFullscreen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [loopEnabled, setLoopEnabled] = useState(() => Boolean(seamlessLoop || sourceIsGif || resultIsGif));
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [gifRestartTick, setGifRestartTick] = useState(0);
  const isFullscreen = isNativeFullscreen || isOverlayFullscreen;

  const sourceRenderUrl = useMemo(
    () => (sourceIsGif ? appendRestartTick(effectiveSourceUrl, gifRestartTick) : effectiveSourceUrl),
    [sourceIsGif, effectiveSourceUrl, gifRestartTick]
  );
  const resultRenderUrl = useMemo(
    () => (resultIsGif ? appendRestartTick(effectiveResultUrl, gifRestartTick) : effectiveResultUrl),
    [resultIsGif, effectiveResultUrl, gifRestartTick]
  );

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsNativeFullscreen(
        Boolean(containerRef.current && document.fullscreenElement === containerRef.current)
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
      origVideoRef.current?.pause();
      interpVideoRef.current?.pause();
      if (document.fullscreenElement && document.fullscreenElement === containerRef.current) {
        void document.exitFullscreen().catch(() => {});
      }
    };
  }, []);

  useEffect(() => {
    const rate = clampPlaybackSpeed(playbackSpeed);
    if (origVideoRef.current) {
      origVideoRef.current.defaultPlaybackRate = rate;
      origVideoRef.current.playbackRate = rate;
    }
    if (interpVideoRef.current) {
      interpVideoRef.current.defaultPlaybackRate = rate;
      interpVideoRef.current.playbackRate = rate;
    }
  }, [playbackSpeed, sourceRenderUrl, resultRenderUrl]);

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current;
    if (!el) return;
    if (isFullscreen) {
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
      // Fallback to viewport overlay when native fullscreen is blocked (e.g., iframe)
    }
    setIsOverlayFullscreen(true);
  }, [isFullscreen]);

  const togglePlayAll = useCallback(async () => {
    const videos = [origVideoRef.current, interpVideoRef.current].filter(
      (v): v is HTMLVideoElement => Boolean(v)
    );
    if (videos.length === 0) return;
    const nextPlay = !playing;
    setPlaying(nextPlay);
    if (!nextPlay) {
      for (const v of videos) v.pause();
      return;
    }
    const rate = clampPlaybackSpeed(playbackSpeed);
    for (const v of videos) {
      v.defaultPlaybackRate = rate;
      v.playbackRate = rate;
      if (v.ended) v.currentTime = 0;
    }
    await Promise.all(videos.map((v) => v.play().catch(() => {})));
  }, [playing, playbackSpeed]);

  const restartBoth = useCallback(async () => {
    if (sourceIsGif || resultIsGif) {
      setGifRestartTick((t) => t + 1);
    }
    const videos = [origVideoRef.current, interpVideoRef.current].filter(
      (v): v is HTMLVideoElement => Boolean(v)
    );
    if (videos.length > 0) {
      const rate = clampPlaybackSpeed(playbackSpeed);
      for (const v of videos) {
        v.playbackRate = rate;
        v.currentTime = 0;
      }
      setPlaying(true);
      await Promise.all(videos.map((v) => v.play().catch(() => {})));
    }
  }, [sourceIsGif, resultIsGif, playbackSpeed]);

  return (
    <div
      ref={containerRef}
      data-testid="video-side-by-side-compare"
      className={
        isFullscreen
          ? 'fixed inset-0 z-50 flex h-screen w-screen flex-col bg-[#040712]'
          : 'flex flex-col bg-black'
      }
    >
      <div
        className={`grid grid-cols-1 gap-1 bg-indigo-950/35 md:grid-cols-2 ${
          isFullscreen ? 'flex-1 min-h-0' : ''
        }`}
      >
        <div
          className={`relative bg-black flex items-center justify-center overflow-hidden ${
            isFullscreen ? 'h-full min-h-0' : 'aspect-video'
          }`}
        >
          {sourceIsGif ? (
            <img
              src={sourceRenderUrl}
              alt={`Original: ${title}`}
              onError={() => onMediaError?.(effectiveSourceUrl)}
              className="h-full w-full bg-black object-contain"
            />
          ) : (
            <video
              ref={origVideoRef}
              src={sourceRenderUrl}
              muted
              loop={loopEnabled}
              playsInline
              preload="auto"
              onPlay={() => setPlaying(true)}
              onPause={() => {
                if (!interpVideoRef.current || interpVideoRef.current.paused) {
                  setPlaying(false);
                }
              }}
              onError={() => onMediaError?.(effectiveSourceUrl)}
              className="h-full w-full bg-black object-contain"
            />
          )}
          <span className="pointer-events-none absolute left-2.5 top-2.5 rounded bg-black/80 px-2 py-0.5 font-mono text-[11px] text-slate-200">
            Original · {sourceFps} fps{sourceIsGif ? ' (GIF)' : ''}
          </span>
        </div>

        <div
          className={`relative bg-black flex items-center justify-center overflow-hidden ${
            isFullscreen ? 'h-full min-h-0' : 'aspect-video'
          }`}
        >
          {resultIsGif ? (
            <img
              src={resultRenderUrl}
              alt={`Interpolado: ${title}`}
              onError={() => onMediaError?.(effectiveResultUrl)}
              className="h-full w-full bg-black object-contain"
            />
          ) : (
            <video
              ref={interpVideoRef}
              src={resultRenderUrl}
              muted
              loop={loopEnabled}
              playsInline
              preload="auto"
              onPlay={() => setPlaying(true)}
              onPause={() => {
                if (!origVideoRef.current || origVideoRef.current.paused) {
                  setPlaying(false);
                }
              }}
              onError={() => onMediaError?.(effectiveResultUrl)}
              className="h-full w-full bg-black object-contain"
            />
          )}
          <span className="pointer-events-none absolute right-2.5 top-2.5 rounded bg-black/80 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
            Interpolado · {resultIsGif ? Math.min(50, targetFps) : targetFps} fps{resultIsGif ? ' (GIF)' : ''}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-white/[0.06] bg-[#0D131F] px-4 py-2.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          {hasVideoPane && (
            <button
              type="button"
              onClick={() => void togglePlayAll()}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.12] bg-[#141B29] px-3 py-1.5 text-xs text-slate-200 transition-colors hover:border-sky-400/70 hover:text-white"
            >
              {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
              {playing ? 'Pausar' : 'Reproduzir'}
            </button>
          )}
          <button
            type="button"
            onClick={() => void restartBoth()}
            className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.08] bg-[#141B29] px-2.5 py-1.5 text-[11px] text-slate-300 transition-colors hover:border-sky-400/60 hover:text-white"
          >
            <RotateCcw className="h-3 w-3" />
            Reiniciar
          </button>
          {hasVideoPane && (
            <>
              <button
                type="button"
                aria-pressed={loopEnabled}
                onClick={() => setLoopEnabled((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-[11px] font-medium transition-colors whitespace-nowrap ${
                  loopEnabled
                    ? 'border-sky-400/60 bg-sky-500/15 text-sky-200 hover:border-sky-300/80 hover:text-white'
                    : 'border-white/[0.08] bg-[#141B29] text-slate-400 hover:border-white/[0.2] hover:text-white'
                }`}
              >
                <Repeat className={`h-3 w-3 ${loopEnabled ? 'text-sky-300' : 'text-slate-400'}`} />
                Loop
              </button>
              <label className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.08] bg-[#141B29] px-2 py-1 text-[11px] text-slate-300">
                <Gauge className="h-3 w-3 text-sky-400 shrink-0" aria-hidden="true" />
                <span className="sr-only">Velocidade da comparação</span>
                <select
                  aria-label="Velocidade da comparação"
                  value={playbackSpeed}
                  onChange={(e) => setPlaybackSpeed(clampPlaybackSpeed(Number(e.target.value)))}
                  className="bg-transparent font-mono text-[11px] font-semibold text-white tabular-nums focus:outline-none cursor-pointer"
                >
                  {PLAYBACK_SPEED_OPTIONS.map((spd) => (
                    <option key={spd} value={spd} className="bg-[#0D131F] text-white">
                      {formatPlaybackSpeedLabel(spd)}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
        </div>

        <button
          type="button"
          data-testid="side-by-side-fullscreen-btn"
          onClick={() => void toggleFullscreen()}
          aria-label={isFullscreen ? 'Sair da tela cheia' : 'Abrir comparação em tela cheia'}
          className="inline-flex items-center gap-1.5 rounded-md border border-indigo-300/[0.18] bg-[#141B29] px-2.5 py-1.5 text-[11px] font-medium text-slate-200 transition-colors hover:border-sky-400/70 hover:text-white whitespace-nowrap"
        >
          {isFullscreen ? (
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
  );
});
SideBySideComparePlayer.displayName = 'SideBySideComparePlayer';

export const VideoMonitor = memo<VideoMonitorProps>(({
  jobId,
  title,
  fileName,
  fileSizeBytes,
  token,
  sourceFps,
  targetFps,
  multiplier,
  durationSec,
  width,
  height,
  engine,
  codec,
  crf,
  seamlessLoop = false,
  trimStartSec,
  trimEndSec,
  chunkDurationSec,
  status,
  queuedForWorker = false,
  hasUploadedSource,
  hasUploadedResult,
  sourceUrl,
  resultUrl,
  resultFileName,
  sourceDriveFileId,
  resultDriveFileId,
  completedAt,
  googleAccessToken = null,
  colabBusy = false,
  onGoogleConnect,
  onCancelGoogleConnect,
  onReportError,
}) => {
  const isInterpolating = isInterpolationInProgress(status, queuedForWorker);
  const effectiveHasUploadedSource = Boolean(
    hasUploadedSource || sourceDriveFileId || sourceUrl
  );
  const effectiveHasUploadedResult = isInterpolating ? false : hasUploadedResult;
  const effectiveResultDriveFileId = isInterpolating ? undefined : resultDriveFileId;

  const [compareMode, setCompareMode] = useState(false);
  const [driveSourceStreamUrl, setDriveSourceStreamUrl] = useState<string | null>(null);
  const [driveResultStreamUrl, setDriveResultStreamUrl] = useState<string | null>(null);
  const [driveResultDownloadUrl, setDriveResultDownloadUrl] = useState<string | null>(null);
  const [driveResultLoading, setDriveResultLoading] = useState(false);
  const [driveSourceLoading, setDriveSourceLoading] = useState(false);
  const [driveResultError, setDriveResultError] = useState<string | null>(null);
  const [driveSourceError, setDriveSourceError] = useState<string | null>(null);
  const [driveReloadTick, setDriveReloadTick] = useState(0);
  const lastResultReloadTickRef = useRef(0);
  const lastSourceReloadTickRef = useRef(0);
  const autoRetriedStreamUrlRef = useRef<string | null>(null);
  const reportedErrorUrlsRef = useRef<Set<string>>(new Set());

  // Reset compare and error state when switching jobs
  useEffect(() => {
    setCompareMode(false);
    setDriveResultError(null);
    setDriveSourceError(null);
    autoRetriedStreamUrlRef.current = null;
    reportedErrorUrlsRef.current.clear();
  }, [jobId]);

  useEffect(() => {
    if (!effectiveHasUploadedResult) {
      setCompareMode(false);
    }
  }, [effectiveHasUploadedResult]);

  // Stable media URLs: never tie cache-buster `v=` to unrelated job.updatedAt ticks!
  const authQuery = useMemo(() => `token=${encodeURIComponent(token)}`, [token]);
  const securedResultUrl = useMemo(() => {
    if (!resultUrl || isInterpolating) return undefined;
    const resVer = encodeURIComponent(completedAt || (effectiveHasUploadedResult ? 'ready' : 'pending'));
    return `${resultUrl}?${authQuery}&v=${resVer}`;
  }, [resultUrl, isInterpolating, authQuery, completedAt, effectiveHasUploadedResult]);

  const securedSourceUrl = useMemo(() => {
    if (!sourceUrl) return undefined;
    const srcVer = encodeURIComponent(`${fileName}:${fileSizeBytes || 0}`);
    return `${sourceUrl}?${authQuery}&v=${srcVer}`;
  }, [sourceUrl, authQuery, fileName, fileSizeBytes]);

  const trimInfo = useMemo(
    () => normalizeTrimRange(durationSec, trimStartSec, trimEndSec),
    [durationSec, trimStartSec, trimEndSec]
  );
  const resultMimeFallback = useMemo(
    () =>
      inferVideoMimeType(
        resultFileName ||
          buildOutputFileNameWithFps(fileName, 60, codec, seamlessLoop, {
            durationSec,
            trimStartSec,
            trimEndSec,
          })
      ),
    [resultFileName, fileName, codec, seamlessLoop, durationSec, trimStartSec, trimEndSec]
  );
  const sourceMimeFallback = useMemo(() => inferVideoMimeType(fileName), [fileName]);

  const driveDownloadName =
    resultFileName ||
    buildOutputFileNameWithFps(fileName, targetFps, codec, seamlessLoop, {
      durationSec,
      trimStartSec,
      trimEndSec,
    });

  // Resolve on-demand HTTP Range streaming URL for output video stored in Google Drive (0 MB browser cache)
  useEffect(() => {
    let active = true;
    const forceRefresh = driveReloadTick !== lastResultReloadTickRef.current;
    lastResultReloadTickRef.current = driveReloadTick;

    const needsResultDrive = Boolean(
      !isInterpolating &&
        effectiveHasUploadedResult &&
        effectiveResultDriveFileId &&
        !securedResultUrl
    );

    if (!needsResultDrive || !effectiveResultDriveFileId || !googleAccessToken) {
      setDriveResultStreamUrl(null);
      setDriveResultDownloadUrl(null);
      setDriveResultLoading(false);
      return () => {};
    }

    setDriveResultError(null);
    setDriveResultLoading(true);

    (async () => {
      try {
        const streamUrl = await resolveDriveStreamUrl(
          effectiveResultDriveFileId,
          googleAccessToken,
          {
            mimeType: resultMimeFallback,
            reloadTick: driveReloadTick,
            forceRefresh,
          }
        );
        const dlUrl = await resolveDriveStreamUrl(
          effectiveResultDriveFileId,
          googleAccessToken,
          {
            mimeType: resultMimeFallback,
            download: true,
            fileName: driveDownloadName,
          }
        );
        if (!active) return;
        setDriveResultStreamUrl(streamUrl);
        setDriveResultDownloadUrl(dlUrl);
      } catch (err) {
        if (active) {
          const msg =
            err instanceof Error ? err.message : 'Erro ao preparar streaming do Google Drive.';
          setDriveResultError(msg);
          onReportError?.(`Google Drive: ${msg}`, jobId);
          setDriveResultStreamUrl(null);
          setDriveResultDownloadUrl(null);
        }
      } finally {
        if (active) {
          setDriveResultLoading(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [
    isInterpolating,
    googleAccessToken,
    effectiveResultDriveFileId,
    effectiveHasUploadedResult,
    securedResultUrl,
    resultMimeFallback,
    driveDownloadName,
    driveReloadTick,
    jobId,
    onReportError,
  ]);

  // Lazy-resolve original Drive video streaming URL ONLY when no output exists yet (or interpolating) OR Compare Mode is open
  const shouldFetchDriveSource = Boolean(
    sourceDriveFileId &&
      !securedSourceUrl &&
      (compareMode || !effectiveHasUploadedResult)
  );

  useEffect(() => {
    let active = true;
    const forceRefresh = driveReloadTick !== lastSourceReloadTickRef.current;
    lastSourceReloadTickRef.current = driveReloadTick;

    if (!shouldFetchDriveSource || !sourceDriveFileId || !googleAccessToken) {
      setDriveSourceStreamUrl(null);
      setDriveSourceLoading(false);
      return () => {};
    }

    setDriveSourceError(null);
    setDriveSourceLoading(true);

    (async () => {
      try {
        const srcUrl = await resolveDriveStreamUrl(sourceDriveFileId, googleAccessToken, {
          mimeType: sourceMimeFallback,
          reloadTick: driveReloadTick,
          forceRefresh,
        });
        if (!active) return;
        setDriveSourceStreamUrl(srcUrl);
      } catch (err) {
        if (active) {
          const msg =
            err instanceof Error
              ? err.message
              : 'Erro ao preparar streaming do vídeo original no Google Drive.';
          setDriveSourceError(msg);
          onReportError?.(`Google Drive: ${msg}`, jobId);
          setDriveSourceStreamUrl(null);
        }
      } finally {
        if (active) {
          setDriveSourceLoading(false);
        }
      }
    })();

    return () => {
      active = false;
    };
  }, [
    shouldFetchDriveSource,
    googleAccessToken,
    sourceDriveFileId,
    sourceMimeFallback,
    driveReloadTick,
    jobId,
    onReportError,
  ]);

  const handleDriveMediaError = useCallback(
    (failedUrl: string) => {
      if (!failedUrl.includes('/api/drive/stream/')) return;
      const isSourceFailure = Boolean(sourceDriveFileId && failedUrl.includes(sourceDriveFileId));
      if (autoRetriedStreamUrlRef.current !== failedUrl) {
        autoRetriedStreamUrlRef.current = failedUrl;
        invalidateDriveStreamTicket();
        setDriveReloadTick((t) => t + 1);
        return;
      }
      if (reportedErrorUrlsRef.current.has(failedUrl)) return;
      reportedErrorUrlsRef.current.add(failedUrl);
      void probeDriveStreamError(failedUrl).then((probe) => {
        if (isSourceFailure) {
          setDriveSourceError(probe.message);
        } else {
          setDriveResultError(probe.message);
        }
        onReportError?.(`Google Drive: ${probe.message}`, jobId);
      });
    },
    [jobId, onReportError, sourceDriveFileId]
  );

  const effectiveResultUrl = isInterpolating ? undefined : (securedResultUrl ?? driveResultStreamUrl ?? undefined);
  const effectiveSourceUrl = securedSourceUrl ?? driveSourceStreamUrl ?? undefined;
  const driveMediaLoading =
    (!isInterpolating && driveResultLoading) ||
    (driveSourceLoading && (compareMode || !effectiveHasUploadedResult));
  const activeSingleMediaError =
    !isInterpolating && effectiveHasUploadedResult ? driveResultError : driveSourceError;

  const hasRealResult = Boolean(!isInterpolating && effectiveHasUploadedResult && effectiveResultUrl);
  const hasPendingDriveAuth = Boolean(
    !googleAccessToken &&
      !driveResultLoading &&
      !driveSourceLoading &&
      ((effectiveHasUploadedResult && effectiveResultDriveFileId && !effectiveResultUrl) ||
        (effectiveHasUploadedSource && sourceDriveFileId && !effectiveSourceUrl && !effectiveHasUploadedResult))
  );
  const sourceIsGif = isGifFileName(fileName);
  const resultIsGif = isGifResultMedia(codec, resultFileName);
  const hasAvailableSource = Boolean(
    effectiveSourceUrl || (sourceDriveFileId && googleAccessToken)
  );
  const canCompareVideos = canCompareJobMedia({
    hasRealResult,
    hasUploadedSource: effectiveHasUploadedSource,
    hasAvailableSource,
  });
  const compareLayoutMode = resolveCompareLayoutMode(sourceIsGif, resultIsGif);
  const qa = useMemo(
    () =>
      getQualityAssuranceRecommendation({
        width,
        height,
        targetFps,
        codec,
        crf,
        hasUploadedResult: Boolean(effectiveHasUploadedResult && (effectiveResultUrl || effectiveResultDriveFileId)),
      }),
    [width, height, targetFps, codec, crf, effectiveHasUploadedResult, effectiveResultUrl, effectiveResultDriveFileId]
  );

  return (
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
                ? `Vídeo pronto em ${targetFps} fps (${formatMultiplierLabel(multiplier)}). Compare sincronizado ou baixe abaixo.`
                : isInterpolating
                  ? 'Interpolação em andamento no Colab. Exibindo apenas o vídeo original até a conclusão.'
                  : status === 'completed'
                    ? 'Simulação concluída. Processe um vídeo real pelo Colab para liberar o download do MP4.'
                    : 'Assim que o Colab finalizar a interpolação, o vídeo aparecerá aqui para download.'}
            </p>
          </div>
        </div>

        {(hasRealResult || (effectiveHasUploadedSource && effectiveSourceUrl) || effectiveResultDriveFileId) && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            {canCompareVideos && (
              <button
                type="button"
                data-testid="compare-toggle-btn"
                onClick={() => setCompareMode((v) => !v)}
                className="rounded-xl border border-indigo-300/[0.16] bg-[#101833]/90 px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-sky-400/70 hover:text-white whitespace-nowrap"
              >
                {compareMode
                  ? 'Mostrar Só Saída'
                  : compareLayoutMode === 'side_by_side'
                    ? 'Comparar Lado a Lado'
                    : 'Comparar Antes / Depois'}
              </button>
            )}

            {hasRealResult && effectiveResultUrl && (
              <a
                href={
                  effectiveResultDriveFileId
                    ? driveResultDownloadUrl || effectiveResultUrl
                    : `${resultUrl}?download=1&${authQuery}`
                }
                download={effectiveResultDriveFileId ? driveDownloadName : undefined}
                className="btn-emerald-glow inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all whitespace-nowrap shrink-0"
              >
                <Download className="h-3.5 w-3.5" />
                {resultIsGif
                  ? `Baixar GIF (${Math.min(50, targetFps)} fps)`
                  : `Baixar Vídeo (${targetFps} fps)`}
              </a>
            )}

            {effectiveResultDriveFileId && (
              <a
                href={`https://drive.google.com/file/d/${encodeURIComponent(effectiveResultDriveFileId)}/view`}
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
      <div
        data-testid="video-monitor-viewport"
        className="mt-5 overflow-hidden rounded-xl border border-indigo-300/[0.16] bg-[#050814]"
      >
        {compareMode && hasRealResult && effectiveResultUrl && canCompareVideos ? (
          effectiveSourceUrl ? (
            compareLayoutMode === 'side_by_side' ? (
              <SideBySideComparePlayer
                title={title}
                sourceFps={sourceFps}
                targetFps={targetFps}
                sourceIsGif={sourceIsGif}
                resultIsGif={resultIsGif}
                effectiveSourceUrl={effectiveSourceUrl}
                effectiveResultUrl={effectiveResultUrl}
                seamlessLoop={seamlessLoop}
                onMediaError={handleDriveMediaError}
              />
            ) : (
              <CompareMonitorPlayer
                jobId={jobId}
                durationSec={durationSec}
                sourceFps={sourceFps}
                targetFps={targetFps}
                effectiveResultUrl={effectiveResultUrl}
                effectiveSourceUrl={effectiveSourceUrl}
                onMediaError={handleDriveMediaError}
              />
            )
          ) : driveSourceLoading ? (
            <div className="monitor-grid-bg flex aspect-video flex-col items-center justify-center px-6 py-8 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-sky-400/30 bg-sky-500/12 text-sky-300">
                <Cloud className="h-5 w-5" />
              </div>
              <p className="mt-3.5 font-display text-sm font-semibold text-white">
                Preparando streaming do vídeo original...
              </p>
              <p className="mt-1 max-w-xs text-xs text-slate-400 leading-relaxed">
                Streaming sob demanda (HTTP Range): baixa apenas os trechos assistidos.
              </p>
            </div>
          ) : driveSourceError ? (
            <div className="monitor-grid-bg flex aspect-video flex-col items-center justify-center px-6 py-8 text-center">
              <AlertCircle className="h-8 w-8 text-rose-400" />
              <p className="mt-3 font-display text-sm font-semibold text-white">
                Não foi possível ler o vídeo original do Google Drive
              </p>
              <p className="mt-1 max-w-xs text-xs text-rose-300 leading-relaxed">{driveSourceError}</p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    autoRetriedStreamUrlRef.current = null;
                    reportedErrorUrlsRef.current.clear();
                    setDriveSourceError(null);
                    invalidateDriveStreamTicket();
                    setDriveReloadTick((t) => t + 1);
                  }}
                  className="rounded-xl border border-indigo-300/[0.18] bg-[#101833] px-3.5 py-2 text-xs font-semibold text-white hover:border-sky-400/60"
                >
                  Tentar carregar novamente
                </button>
              </div>
            </div>
          ) : (
            <SingleMediaPlayer
              jobId={jobId}
              mediaUrl={effectiveResultUrl}
              title={title}
              isGif={resultIsGif}
              seamlessLoop={seamlessLoop}
              videoFps={targetFps}
              durationSec={trimInfo.effectiveDurationSec}
              fpsLabel={resultIsGif ? `GIF Interpolado · ${Math.min(50, targetFps)} fps` : undefined}
              fpsTone="result"
              onMediaError={handleDriveMediaError}
            />
          )
        ) : hasRealResult && effectiveResultUrl && !driveResultError ? (
          <SingleMediaPlayer
            jobId={jobId}
            mediaUrl={effectiveResultUrl}
            title={title}
            isGif={resultIsGif}
            seamlessLoop={seamlessLoop}
            videoFps={targetFps}
            durationSec={trimInfo.effectiveDurationSec}
            fpsLabel={resultIsGif ? `GIF Interpolado · ${Math.min(50, targetFps)} fps` : undefined}
            fpsTone="result"
            onMediaError={handleDriveMediaError}
          />
        ) : driveMediaLoading ? (
          <div className="monitor-grid-bg flex aspect-video flex-col items-center justify-center px-6 py-8 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-sky-400/30 bg-sky-500/12 text-sky-300">
              <Cloud className="h-5 w-5" />
            </div>
            <p className="mt-3.5 font-display text-sm font-semibold text-white">
              Conectando streaming sob demanda do Google Drive...
            </p>
            <p className="mt-1 max-w-xs text-xs text-slate-400 leading-relaxed">
              Reprodução por partes (HTTP Range) sem baixar o vídeo inteiro nem encher o cache.
            </p>
          </div>
        ) : activeSingleMediaError ? (
          <div className="monitor-grid-bg flex aspect-video flex-col items-center justify-center px-6 py-8 text-center">
            <AlertCircle className="h-8 w-8 text-rose-400" />
            <p className="mt-3 font-display text-sm font-semibold text-white">
              Não foi possível ler o vídeo do Google Drive
            </p>
            <p className="mt-1 max-w-xs text-xs text-rose-300 leading-relaxed">{activeSingleMediaError}</p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => {
                  autoRetriedStreamUrlRef.current = null;
                  reportedErrorUrlsRef.current.clear();
                  setDriveResultError(null);
                  setDriveSourceError(null);
                  invalidateDriveStreamTicket();
                  setDriveReloadTick((t) => t + 1);
                }}
                className="rounded-xl border border-indigo-300/[0.18] bg-[#101833] px-3.5 py-2 text-xs font-semibold text-white hover:border-sky-400/60"
              >
                Tentar carregar novamente
              </button>
              {onGoogleConnect && (
                <GoogleSignInButton
                  onClick={() => void onGoogleConnect()}
                  disabled={colabBusy}
                  isConnecting={colabBusy}
                  onCancel={onCancelGoogleConnect}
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
              {hasUploadedResult ? 'Vídeo salvo no seu Google Drive' : 'Vídeo de entrada no Google Drive'}
            </p>
            <p className="mt-1 max-w-xs text-xs text-slate-300 leading-relaxed">
              Conecte sua conta Google para assistir por streaming e baixar direto do Drive.
            </p>
            {onGoogleConnect && (
              <div className="mt-4">
                <GoogleSignInButton
                  onClick={() => void onGoogleConnect()}
                  disabled={colabBusy}
                  isConnecting={colabBusy}
                  onCancel={onCancelGoogleConnect}
                  label={colabBusy ? 'Conectando...' : 'Conectar com Google'}
                />
              </div>
            )}
          </div>
        ) : effectiveHasUploadedSource && effectiveSourceUrl ? (
          <SingleMediaPlayer
            jobId={jobId}
            mediaUrl={effectiveSourceUrl}
            title={title}
            isGif={sourceIsGif}
            videoFps={sourceFps}
            durationSec={durationSec}
            fpsLabel={`Original · ${sourceFps} fps${sourceIsGif ? ' (GIF)' : ''}`}
            fpsTone="source"
            onMediaError={handleDriveMediaError}
          />
        ) : (
          <div className="monitor-grid-bg flex aspect-video flex-col items-center justify-center px-6 py-8 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-sky-400/30 bg-sky-500/12 text-sky-300 shadow-[0_0_24px_-4px_rgba(56,189,248,0.5)]">
              <MonitorPlay className="h-5 w-5" />
            </div>
            <p className="mt-3.5 font-display text-sm font-semibold text-white">
              Monitor de Saída e Comparação
            </p>
            <p className="mt-1 max-w-xs text-xs text-slate-400 leading-relaxed">
              Aguardando arquivo final processado pelo Colab ({targetFps} fps · {codec.toUpperCase()}).
            </p>
            <p className="mt-3 font-mono text-xs font-semibold text-sky-300 tabular-nums">
              {sourceFps} fps → {targetFps} fps ({formatMultiplierLabel(multiplier)})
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
            {sourceFps} → {targetFps} fps ({formatMultiplierLabel(multiplier)})
          </dd>
        </div>
        <div className="flex items-center justify-between py-2">
          <dt className="inline-flex items-center gap-2 text-slate-400">
            <Cpu className="h-3.5 w-3.5 text-indigo-400/85" aria-hidden="true" />
            Modelo de IA
          </dt>
          <dd className="font-medium text-slate-100">{ENGINE_LABELS[engine]}</dd>
        </div>
        <div className="flex items-center justify-between py-2">
          <dt className="inline-flex items-center gap-2 text-slate-400">
            <FileVideo className="h-3.5 w-3.5 text-violet-400/85" aria-hidden="true" />
            Formato de saída
          </dt>
          <dd className="font-medium text-slate-100">{CODEC_LABELS[codec]}</dd>
        </div>
        <div className="flex items-center justify-between py-2">
          <dt className="inline-flex items-center gap-2 text-slate-400">
            <Layers className="h-3.5 w-3.5 text-sky-400/80" aria-hidden="true" />
            Segmentação Colab
          </dt>
          <dd className="font-mono text-slate-200 tabular-nums">
            {chunkDurationSec > 0 ? `Partes de ${chunkDurationSec}s` : 'Sem dividir'}
          </dd>
        </div>
        <div className="flex items-center justify-between py-2">
          <dt className="inline-flex items-center gap-2 text-slate-400">
            <Repeat className="h-3.5 w-3.5 text-sky-400/80" aria-hidden="true" />
            Loop contínuo
          </dt>
          <dd className={`font-medium ${seamlessLoop ? 'text-sky-300' : 'text-slate-400'}`}>
            {seamlessLoop ? 'Ativado (fim → início)' : 'Desativado'}
          </dd>
        </div>
        {trimInfo.enabled && (
          <div className="flex items-center justify-between py-2" data-testid="monitor-trim-spec">
            <dt className="inline-flex items-center gap-2 text-slate-400">
              <Scissors className="h-3.5 w-3.5 text-sky-400/80" aria-hidden="true" />
              Trecho cortado
            </dt>
            <dd className="font-mono font-medium text-sky-300 tabular-nums">
              {formatTrimTimestamp(trimInfo.startSec)} → {formatTrimTimestamp(trimInfo.endSec)} ({trimInfo.effectiveDurationSec.toFixed(1)}s)
            </dd>
          </div>
        )}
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
  );
});
VideoMonitor.displayName = 'VideoMonitor';
