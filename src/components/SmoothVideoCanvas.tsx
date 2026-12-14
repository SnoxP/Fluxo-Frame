import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Pause, Play } from 'lucide-react';
import { clampPlaybackSpeed } from '../utils/interpolation';
import {
  type SmoothFrameCache,
  findFrameIndexAtTime,
  loadSmoothFrameCache,
} from '../utils/smoothFramePlayer';

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00.0';
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${mins}:${rem < 10 ? '0' : ''}${rem.toFixed(1)}`;
}

export interface SmoothVideoCanvasProps {
  mediaUrl: string;
  title: string;
  loopEnabled: boolean;
  playbackSpeed: number;
  autoPlay?: boolean;
  fpsLabel?: string;
  fpsTone?: 'source' | 'result';
  onFallbackFailed?: () => void;
  onCacheLoaded?: (info: { durationSec: number; fps: number }) => void;
}

export const SmoothVideoCanvas = memo<SmoothVideoCanvasProps>(({
  mediaUrl,
  title,
  loopEnabled,
  playbackSpeed,
  autoPlay = false,
  fpsLabel,
  fpsTone = 'result',
  onFallbackFailed,
  onCacheLoaded,
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const cacheRef = useRef<SmoothFrameCache | null>(null);
  const currentTimeRef = useRef(0);
  const lastFrameIdxRef = useRef(-1);
  const playingRef = useRef(Boolean(autoPlay));
  const loopEnabledRef = useRef(loopEnabled);
  const speedRef = useRef(clampPlaybackSpeed(playbackSpeed));
  const lastUiSyncRef = useRef(0);

  const [cacheReady, setCacheReady] = useState(false);
  const [loading, setLoading] = useState(true);
  const [playing, setPlaying] = useState(Boolean(autoPlay));
  const [durationSec, setDurationSec] = useState(1);
  const [displayTimeSec, setDisplayTimeSec] = useState(0);
  const [hasAudio, setHasAudio] = useState(false);

  const onFallbackFailedRef = useRef(onFallbackFailed);
  const onCacheLoadedRef = useRef(onCacheLoaded);

  loopEnabledRef.current = loopEnabled;
  speedRef.current = clampPlaybackSpeed(playbackSpeed);
  playingRef.current = playing;
  onFallbackFailedRef.current = onFallbackFailed;
  onCacheLoadedRef.current = onCacheLoaded;

  const drawFrameAt = useCallback((timeSec: number, forceRedraw = false) => {
    const cache = cacheRef.current;
    const canvas = canvasRef.current;
    if (!cache || !canvas || cache.frames.length === 0) return;

    const idx = findFrameIndexAtTime(cache.frames, timeSec);
    if (!forceRedraw && idx === lastFrameIdxRef.current) return;
    const targetFrame = cache.frames[idx];
    if (!targetFrame) return;

    const bmp = targetFrame.bitmap;
    if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
      canvas.width = bmp.width;
      canvas.height = bmp.height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    lastFrameIdxRef.current = idx;
  }, []);

  const syncAudioRateAndPlay = useCallback((shouldPlay: boolean, seekSec?: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    const rate = speedRef.current;
    try {
      audio.defaultPlaybackRate = rate;
      audio.playbackRate = rate;
      if (typeof seekSec === 'number' && Number.isFinite(seekSec)) {
        audio.currentTime = Math.max(0, seekSec);
      }
      if (shouldPlay) {
        if (audio.paused) {
          void audio.play().catch(() => {});
        }
      } else if (!audio.paused) {
        audio.pause();
      }
    } catch {
      // Ignore audio element sync errors when media has no active audio stream
    }
  }, []);

  useEffect(() => {
    syncAudioRateAndPlay(playingRef.current);
  }, [playbackSpeed, syncAudioRateAndPlay]);

  useEffect(() => {
    const ac = new AbortController();
    let disposed = false;

    setLoading(true);
    setCacheReady(false);
    setHasAudio(false);
    currentTimeRef.current = 0;
    lastFrameIdxRef.current = -1;
    setDisplayTimeSec(0);

    if (cacheRef.current) {
      cacheRef.current.dispose();
      cacheRef.current = null;
    }

    void (async () => {
      const cache = await loadSmoothFrameCache(mediaUrl, { signal: ac.signal });
      if (disposed || ac.signal.aborted) {
        cache?.dispose();
        return;
      }

      if (!cache || cache.frames.length === 0) {
        setLoading(false);
        setCacheReady(false);
        onFallbackFailedRef.current?.();
        return;
      }

      cacheRef.current = cache;
      setDurationSec(cache.durationSec);
      setHasAudio(cache.hasAudio);
      setCacheReady(true);
      setLoading(false);
      lastFrameIdxRef.current = -1;
      drawFrameAt(currentTimeRef.current, true);
      onCacheLoadedRef.current?.({ durationSec: cache.durationSec, fps: cache.sourceFps });

      if (playingRef.current) {
        syncAudioRateAndPlay(true, currentTimeRef.current);
      }
    })();

    return () => {
      disposed = true;
      ac.abort();
      if (cacheRef.current) {
        cacheRef.current.dispose();
        cacheRef.current = null;
      }
      if (audioRef.current && !audioRef.current.paused) {
        audioRef.current.pause();
      }
    };
  }, [mediaUrl, drawFrameAt, syncAudioRateAndPlay]);

  // Main high-precision playback loop
  useEffect(() => {
    if (!playing || !cacheReady) return;

    let rafId = 0;
    let lastTs = performance.now();

    const step = (now: number) => {
      if (!playingRef.current || !cacheRef.current) return;
      const cache = cacheRef.current;
      const dur = Math.max(0.05, cache.durationSec);
      const dtRealSec = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;

      let nextTime = currentTimeRef.current + dtRealSec * speedRef.current;
      if (nextTime >= dur) {
        if (loopEnabledRef.current) {
          nextTime = nextTime % dur;
          if (audioRef.current && hasAudio) {
            try {
              audioRef.current.currentTime = nextTime;
              if (audioRef.current.paused) {
                void audioRef.current.play().catch(() => {});
              }
            } catch {
              // Ignore
            }
          }
        } else {
          nextTime = dur;
          currentTimeRef.current = dur;
          drawFrameAt(dur, false);
          setDisplayTimeSec(dur);
          playingRef.current = false;
          setPlaying(false);
          syncAudioRateAndPlay(false);
          return;
        }
      }

      currentTimeRef.current = nextTime;
      drawFrameAt(nextTime, false);

      if (now - lastUiSyncRef.current >= 32) {
        lastUiSyncRef.current = now;
        setDisplayTimeSec(nextTime);
      }

      rafId = requestAnimationFrame(step);
    };

    lastTs = performance.now();
    rafId = requestAnimationFrame(step);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [playing, cacheReady, drawFrameAt, hasAudio, syncAudioRateAndPlay]);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden && playingRef.current) {
        playingRef.current = false;
        setPlaying(false);
        syncAudioRateAndPlay(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [syncAudioRateAndPlay]);

  const togglePlay = useCallback(() => {
    if (!cacheReady || !cacheRef.current) {
      const next = !playingRef.current;
      playingRef.current = next;
      setPlaying(next);
      return;
    }
    const next = !playingRef.current;
    if (next) {
      const dur = Math.max(0.05, cacheRef.current.durationSec);
      if (currentTimeRef.current >= dur - 0.015) {
        currentTimeRef.current = 0;
        setDisplayTimeSec(0);
        drawFrameAt(0, true);
      }
      playingRef.current = true;
      setPlaying(true);
      syncAudioRateAndPlay(true, currentTimeRef.current);
    } else {
      playingRef.current = false;
      setPlaying(false);
      syncAudioRateAndPlay(false);
    }
  }, [cacheReady, drawFrameAt, syncAudioRateAndPlay]);

  const handleScrub = useCallback(
    (nextSec: number) => {
      const dur = cacheRef.current?.durationSec ?? durationSec;
      const clamped = Math.max(0, Math.min(dur, nextSec));
      currentTimeRef.current = clamped;
      setDisplayTimeSec(clamped);
      drawFrameAt(clamped, true);
      syncAudioRateAndPlay(playingRef.current, clamped);
    },
    [durationSec, drawFrameAt, syncAudioRateAndPlay]
  );

  return (
    <div data-testid="smooth-canvas-player" className="bg-black">
      <div className="relative aspect-video w-full bg-black select-none">
        <canvas
          ref={canvasRef}
          aria-label={title}
          onClick={togglePlay}
          className="h-full w-full cursor-pointer bg-black object-contain"
        />

        {hasAudio && (
          <audio
            ref={audioRef}
            src={mediaUrl}
            preload="auto"
            loop={loopEnabled}
            className="hidden"
          />
        )}

        {fpsLabel && (
          <span
            className={`pointer-events-none absolute left-3 top-3 rounded bg-black/80 px-2 py-0.5 font-mono text-[11px] ${
              fpsTone === 'result' ? 'text-emerald-300' : 'text-slate-200'
            }`}
          >
            {fpsLabel}
          </span>
        )}

        {cacheReady && (
          <span
            data-testid="smooth-player-badge"
            title="Reprodução otimizada por quadros em memória para alta taxa de FPS"
            className="pointer-events-none absolute right-3 top-3 rounded bg-black/80 px-2 py-0.5 font-mono text-[10px] font-medium text-sky-300"
          >
            Modo fluido
          </span>
        )}

        {loading && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/75 text-xs text-slate-200">
            <Loader2 className="h-6 w-6 animate-spin text-sky-400" />
            <span>Preparando reprodução fluida em alta taxa de FPS...</span>
          </div>
        )}

        {cacheReady && !loading && !playing && (
          <button
            type="button"
            onClick={togglePlay}
            aria-label="Reproduzir vídeo"
            className="absolute inset-0 m-auto flex h-14 w-14 items-center justify-center rounded-full border border-white/25 bg-black/70 text-white shadow-lg backdrop-blur-sm transition-transform hover:scale-105"
          >
            <Play className="ml-0.5 h-6 w-6 fill-current" />
          </button>
        )}
      </div>

      {/* Interactive Timeline & Play Controls */}
      <div className="flex items-center gap-3 border-t border-white/[0.06] bg-[#0A0F1A] px-4 py-2">
        <button
          type="button"
          data-testid="smooth-player-play-toggle"
          disabled={!cacheReady}
          onClick={togglePlay}
          aria-label={playing ? 'Pausar' : 'Reproduzir'}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-white/[0.12] bg-[#141B29] text-slate-100 transition-colors hover:border-sky-400/70 hover:text-white disabled:opacity-45"
        >
          {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="ml-0.5 h-3.5 w-3.5" />}
        </button>

        <span
          data-testid="smooth-player-clock"
          className="font-mono text-[11px] text-slate-300 tabular-nums shrink-0"
        >
          {formatClock(displayTimeSec)}
        </span>

        <input
          data-testid="smooth-player-timeline"
          aria-label="Linha do tempo do vídeo"
          type="range"
          min={0}
          max={durationSec > 0 ? durationSec : 1}
          step={0.01}
          value={Math.min(displayTimeSec, durationSec > 0 ? durationSec : 1)}
          onChange={(e) => handleScrub(Number(e.target.value))}
          className="w-full accent-sky-400 cursor-pointer"
        />

        <span className="font-mono text-[11px] text-slate-500 tabular-nums shrink-0">
          {formatClock(durationSec)}
        </span>
      </div>
    </div>
  );
});
SmoothVideoCanvas.displayName = 'SmoothVideoCanvas';
