import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Cloud, Loader2, Pause, Play, RotateCcw, Scissors, ChevronDown, ChevronUp } from 'lucide-react';
import {
  calculateTargetSpecs,
  formatTrimTimestamp,
  normalizeTrimRange,
} from '../utils/interpolation';

interface VideoTrimEditorProps {
  durationSec: number;
  sourceFps: number;
  targetFps: number;
  multiplier: 2 | 4 | 8;
  trimStartSec?: number | null;
  trimEndSec?: number | null;
  previewUrl?: string | null;
  isGif?: boolean;
  previewLoading?: boolean;
  canLoadDrivePreview?: boolean;
  onLoadDrivePreview?: () => void;
  disabled?: boolean;
  saving?: boolean;
  hasExistingResult?: boolean;
  liveCommit?: boolean;
  defaultOpen?: boolean;
  onApplyTrim: (startSec: number | null, endSec: number | null) => Promise<void> | void;
}

export const VideoTrimEditor: React.FC<VideoTrimEditorProps> = ({
  durationSec,
  sourceFps,
  targetFps,
  multiplier,
  trimStartSec,
  trimEndSec,
  previewUrl = null,
  isGif = false,
  previewLoading = false,
  canLoadDrivePreview = false,
  onLoadDrivePreview,
  disabled = false,
  saving = false,
  hasExistingResult = false,
  liveCommit = false,
  defaultOpen = false,
  onApplyTrim,
}) => {
  const safeDuration = Math.max(0.2, Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 100) / 100 : 12);
  const committed = useMemo(
    () => normalizeTrimRange(safeDuration, trimStartSec, trimEndSec),
    [safeDuration, trimStartSec, trimEndSec]
  );

  const [open, setOpen] = useState(() => Boolean(defaultOpen || committed.enabled));
  const [draftStart, setDraftStart] = useState(committed.startSec);
  const [draftEnd, setDraftEnd] = useState(committed.endSec);
  const [startText, setStartText] = useState(() => String(Number(committed.startSec.toFixed(2))));
  const [endText, setEndText] = useState(() => String(Number(committed.endSec.toFixed(2))));
  const [videoDuration, setVideoDuration] = useState<number | null>(null);
  const [currentTime, setCurrentTime] = useState(committed.startSec);
  const [playingSegment, setPlayingSegment] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const editingStartRef = useRef(false);
  const editingEndRef = useRef(false);

  const effectiveTotalDuration = useMemo(() => {
    if (videoDuration && Number.isFinite(videoDuration) && videoDuration > 0.2) {
      return Math.round(videoDuration * 100) / 100;
    }
    return safeDuration;
  }, [videoDuration, safeDuration]);

  useEffect(() => {
    setDraftStart(committed.startSec);
    setDraftEnd(committed.endSec);
    if (!editingStartRef.current) {
      setStartText(String(Number(committed.startSec.toFixed(2))));
    }
    if (!editingEndRef.current) {
      setEndText(String(Number(committed.endSec.toFixed(2))));
    }
    setCurrentTime(committed.startSec);
    if (committed.enabled) {
      setOpen(true);
    }
  }, [committed.startSec, committed.endSec, committed.enabled]);

  useEffect(() => {
    setVideoDuration(null);
    setPlayingSegment(false);
  }, [previewUrl]);

  const draftTrim = useMemo(
    () => normalizeTrimRange(effectiveTotalDuration, draftStart, draftEnd),
    [effectiveTotalDuration, draftStart, draftEnd]
  );

  const hasPendingChanges = useMemo(() => {
    if (draftTrim.enabled !== committed.enabled) return true;
    if (!draftTrim.enabled && !committed.enabled) return false;
    return (
      Math.abs(draftTrim.startSec - committed.startSec) > 0.04 ||
      Math.abs(draftTrim.endSec - committed.endSec) > 0.04
    );
  }, [draftTrim, committed]);

  const estimatedSpecs = useMemo(
    () =>
      calculateTargetSpecs({
        sourceFps,
        multiplier,
        durationSec: effectiveTotalDuration,
        width: 1920,
        height: 1080,
        engine: 'rife-v4.25',
        codec: 'h264',
        crf: 16,
        trimStartSec: draftTrim.enabled ? draftTrim.startSec : undefined,
        trimEndSec: draftTrim.enabled ? draftTrim.endSec : undefined,
      }),
    [sourceFps, multiplier, effectiveTotalDuration, draftTrim.enabled, draftTrim.startSec, draftTrim.endSec]
  );

  const commitIfLive = (nextStart: number, nextEnd: number) => {
    if (!liveCommit) return;
    const normalized = normalizeTrimRange(effectiveTotalDuration, nextStart, nextEnd);
    if (normalized.enabled) {
      void onApplyTrim(normalized.startSec, normalized.endSec);
    } else {
      void onApplyTrim(null, null);
    }
  };

  const updateStart = (rawVal: number) => {
    const clamped = Math.max(0, Math.min(Math.round((draftEnd - 0.1) * 100) / 100, Math.round(rawVal * 100) / 100));
    setDraftStart(clamped);
    if (!editingStartRef.current) {
      setStartText(String(Number(clamped.toFixed(2))));
    }
    if (videoRef.current) {
      videoRef.current.currentTime = clamped;
      setCurrentTime(clamped);
    }
    commitIfLive(clamped, draftEnd);
  };

  const updateEnd = (rawVal: number) => {
    const clamped = Math.max(
      Math.round((draftStart + 0.1) * 100) / 100,
      Math.min(effectiveTotalDuration, Math.round(rawVal * 100) / 100)
    );
    setDraftEnd(clamped);
    if (!editingEndRef.current) {
      setEndText(String(Number(clamped.toFixed(2))));
    }
    if (videoRef.current && videoRef.current.currentTime > clamped) {
      videoRef.current.currentTime = clamped;
      setCurrentTime(clamped);
    }
    commitIfLive(draftStart, clamped);
  };

  const handleTogglePlaySegment = () => {
    const vid = videoRef.current;
    if (!vid) return;
    if (!vid.paused && !vid.ended) {
      vid.pause();
      setPlayingSegment(false);
      return;
    }
    if (vid.currentTime < draftTrim.startSec || vid.currentTime >= draftTrim.endSec - 0.05) {
      vid.currentTime = draftTrim.startSec;
    }
    void vid.play().then(() => {
      setPlayingSegment(true);
    }).catch(() => {
      setPlayingSegment(false);
    });
  };

  const handleMarkStartHere = () => {
    const vid = videoRef.current;
    if (!vid) return;
    updateStart(vid.currentTime);
  };

  const handleMarkEndHere = () => {
    const vid = videoRef.current;
    if (!vid) return;
    updateEnd(vid.currentTime);
  };

  const handleApply = () => {
    if (disabled || saving) return;
    if (draftTrim.enabled) {
      void onApplyTrim(draftTrim.startSec, draftTrim.endSec);
    } else {
      void onApplyTrim(null, null);
    }
  };

  const handleClearTrim = () => {
    if (disabled || saving) return;
    editingStartRef.current = false;
    editingEndRef.current = false;
    setDraftStart(0);
    setDraftEnd(effectiveTotalDuration);
    setStartText('0');
    setEndText(String(Number(effectiveTotalDuration.toFixed(2))));
    if (videoRef.current) {
      videoRef.current.currentTime = 0;
      setCurrentTime(0);
    }
    void onApplyTrim(null, null);
  };

  const startPct = effectiveTotalDuration > 0 ? Math.max(0, Math.min(100, (draftTrim.startSec / effectiveTotalDuration) * 100)) : 0;
  const endPct = effectiveTotalDuration > 0 ? Math.max(startPct, Math.min(100, (draftTrim.endSec / effectiveTotalDuration) * 100)) : 100;
  const playheadPct = effectiveTotalDuration > 0 ? Math.max(0, Math.min(100, (currentTime / effectiveTotalDuration) * 100)) : 0;
  const stepSec = effectiveTotalDuration <= 5 ? 0.05 : 0.1;

  return (
    <div
      data-testid="video-trim-editor"
      className="rounded-xl border border-indigo-300/[0.12] bg-[#070B1A]/90 px-3.5 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          data-testid="toggle-trim-editor-btn"
          onClick={() => setOpen((v) => !v)}
          className="inline-flex items-center gap-2 text-left text-xs font-medium text-slate-200 transition-colors hover:text-white"
        >
          <Scissors className={`h-3.5 w-3.5 ${committed.enabled ? 'text-sky-400' : 'text-slate-400'}`} aria-hidden="true" />
          <span>Cortar vídeo (interpolar só o trecho)</span>
          <span
            data-testid="trim-summary-label"
            className={`font-mono text-[11px] tabular-nums ${
              committed.enabled ? 'text-sky-300 font-semibold' : 'text-slate-400'
            }`}
          >
            {committed.enabled
              ? `${formatTrimTimestamp(committed.startSec)} → ${formatTrimTimestamp(committed.endSec)} (${committed.effectiveDurationSec.toFixed(1)}s)`
              : `Vídeo inteiro (${formatTrimTimestamp(effectiveTotalDuration)})`}
          </span>
        </button>

        <div className="flex items-center gap-2">
          {committed.enabled && !disabled && (
            <button
              type="button"
              data-testid="quick-clear-trim-btn"
              disabled={saving}
              onClick={handleClearTrim}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-300/[0.14] bg-[#0D1326] px-2 py-1 text-[11px] font-medium text-slate-300 transition-colors hover:border-sky-400/50 hover:text-white disabled:opacity-50"
            >
              <RotateCcw className="h-3 w-3" />
              Limpar
            </button>
          )}
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg border border-indigo-300/[0.16] bg-[#0D1326] px-2.5 py-1 text-[11px] font-medium text-slate-200 transition-colors hover:border-sky-400/60 hover:text-white"
          >
            {open ? 'Ocultar' : committed.enabled ? 'Editar corte' : 'Cortar trecho'}
            {open ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          </button>
        </div>
      </div>

      {open && (
        <div className="mt-3 space-y-3 border-t border-indigo-300/[0.08] pt-3">
          {/* Interactive segment preview */}
          {previewUrl ? (
            isGif ? (
              <div className="overflow-hidden rounded-lg border border-indigo-300/[0.12] bg-black/80 p-2 text-center">
                <img
                  src={previewUrl}
                  alt="Prévia do GIF para corte"
                  className="mx-auto max-h-44 rounded object-contain"
                />
              </div>
            ) : (
              <div className="space-y-2">
                <div className="relative overflow-hidden rounded-lg border border-indigo-300/[0.14] bg-black">
                  <video
                    ref={videoRef}
                    src={previewUrl}
                    muted
                    playsInline
                    preload="metadata"
                    onLoadedMetadata={(e) => {
                      const d = e.currentTarget.duration;
                      if (Number.isFinite(d) && d > 0.2) {
                        setVideoDuration(d);
                      }
                    }}
                    onTimeUpdate={(e) => {
                      const vid = e.currentTarget;
                      setCurrentTime(vid.currentTime);
                      if (!vid.paused && vid.currentTime >= draftTrim.endSec) {
                        vid.currentTime = draftTrim.startSec;
                      }
                    }}
                    onPause={() => setPlayingSegment(false)}
                    onPlay={() => setPlayingSegment(true)}
                    className="max-h-52 w-full object-contain"
                  />
                  <div className="pointer-events-none absolute bottom-2 left-2 rounded-md border border-white/15 bg-black/75 px-2 py-0.5 font-mono text-[10px] text-slate-200 tabular-nums">
                    {formatTrimTimestamp(currentTime)} / {formatTrimTimestamp(effectiveTotalDuration)}
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="trim-play-segment-btn"
                      onClick={handleTogglePlaySegment}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-sky-400/35 bg-sky-500/10 px-2.5 py-1 text-[11px] font-semibold text-sky-200 transition-colors hover:bg-sky-500/20 hover:text-white"
                    >
                      {playingSegment ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
                      {playingSegment ? 'Pausar trecho' : 'Pré-visualizar trecho'}
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={handleMarkStartHere}
                      className="rounded-lg border border-indigo-300/[0.14] bg-[#0B1022] px-2.5 py-1 text-[11px] font-medium text-slate-300 transition-colors hover:border-sky-400/60 hover:text-white disabled:opacity-50"
                    >
                      Definir Início aqui
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={handleMarkEndHere}
                      className="rounded-lg border border-indigo-300/[0.14] bg-[#0B1022] px-2.5 py-1 text-[11px] font-medium text-slate-300 transition-colors hover:border-sky-400/60 hover:text-white disabled:opacity-50"
                    >
                      Definir Fim aqui
                    </button>
                  </div>
                </div>
              </div>
            )
          ) : previewLoading ? (
            <div className="flex items-center gap-2 rounded-lg border border-indigo-300/[0.1] bg-[#050814] px-3 py-2.5 text-[11px] text-slate-300">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
              <span>Carregando prévia do vídeo para marcar os pontos de corte...</span>
            </div>
          ) : canLoadDrivePreview && onLoadDrivePreview ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-300/[0.1] bg-[#050814] px-3 py-2 text-[11px] text-slate-300">
              <span>Prévia sob demanda para economizar dados. Você já pode ajustar os segundos abaixo ou carregar o player:</span>
              <button
                type="button"
                onClick={onLoadDrivePreview}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-400/35 bg-sky-500/10 px-2.5 py-1 font-semibold text-sky-200 transition-colors hover:bg-sky-500/20 hover:text-white whitespace-nowrap"
              >
                <Cloud className="h-3.5 w-3.5 text-sky-400" />
                Carregar prévia do Drive
              </button>
            </div>
          ) : null}

          {/* Dual-handle timeline bar */}
          <div className="space-y-1.5">
            <div className="relative h-7 select-none">
              <div className="absolute inset-x-0 top-2.5 h-2 rounded-full bg-[#040712] ring-1 ring-indigo-300/[0.14]" />
              <div
                className="pointer-events-none absolute top-2.5 h-2 rounded-full bg-gradient-to-r from-sky-500 to-cyan-300 shadow-[0_0_12px_rgba(56,189,248,0.45)]"
                style={{
                  left: `${startPct}%`,
                  width: `${Math.max(1, endPct - startPct)}%`,
                }}
              />
              {previewUrl && !isGif && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1 h-5 w-0.5 bg-white/80"
                  style={{ left: `${playheadPct}%` }}
                />
              )}
              <input
                type="range"
                aria-label="Início do corte em segundos"
                data-testid="trim-start-slider"
                disabled={disabled}
                min={0}
                max={effectiveTotalDuration}
                step={stepSec}
                value={draftStart}
                onChange={(e) => updateStart(Number(e.target.value))}
                className="pointer-events-none absolute inset-0 z-20 h-7 w-full appearance-none bg-transparent accent-sky-400 [&::-webkit-slider-thumb]:pointer-events-auto [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:cursor-ew-resize [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-white [&::-webkit-slider-thumb]:bg-sky-400 [&::-moz-range-thumb]:pointer-events-auto [&::-moz-range-thumb]:h-4 [&::-moz-range-thumb]:w-4 [&::-moz-range-thumb]:cursor-ew-resize [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-white [&::-moz-range-thumb]:bg-sky-400"
              />
              <input
                type="range"
                aria-label="Fim do corte em segundos"
                data-testid="trim-end-slider"
                disabled={disabled}
                min={0}
                max={effectiveTotalDuration}
                step={stepSec}
                value={draftEnd}
                onChange={(e) => updateEnd(Number(e.target.value))}
                className="pointer-events-none absolute inset-0 z-10 h-7 w-full appearance-none bg-transparent accent-cyan-300 [&::-webkit-slider-thumb]:pointer-events-auto [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:cursor-ew-resize [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-white [&::-webkit-slider-thumb]:bg-cyan-300 [&::-moz-range-thumb]:pointer-events-auto [&::-moz-range-thumb]:h-4 [&::-moz-range-thumb]:w-4 [&::-moz-range-thumb]:cursor-ew-resize [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-white [&::-moz-range-thumb]:bg-cyan-300"
              />
            </div>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label className="flex items-center justify-between gap-2 rounded-lg border border-indigo-300/[0.1] bg-[#050814] px-2.5 py-1.5 text-xs">
                <span className="text-slate-400 whitespace-nowrap">Início (s)</span>
                <input
                  type="number"
                  data-testid="trim-start-input"
                  aria-label="Segundo inicial do corte"
                  disabled={disabled}
                  min={0}
                  max={Math.max(0, Number((draftEnd - 0.1).toFixed(2)))}
                  step={0.1}
                  value={startText}
                  onFocus={() => {
                    editingStartRef.current = true;
                  }}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setStartText(raw);
                    if (raw.trim() === '') return;
                    const v = Number(raw);
                    if (Number.isFinite(v)) updateStart(v);
                  }}
                  onBlur={() => {
                    editingStartRef.current = false;
                    const v = Number(startText);
                    if (startText.trim() !== '' && Number.isFinite(v)) {
                      updateStart(v);
                    } else {
                      setStartText(String(Number(draftStart.toFixed(2))));
                    }
                  }}
                  className="w-24 rounded border border-indigo-300/[0.14] bg-[#0B1022] px-2 py-1 text-right font-mono text-xs text-white tabular-nums focus:border-sky-400/70 focus:outline-none disabled:opacity-50"
                />
              </label>

              <label className="flex items-center justify-between gap-2 rounded-lg border border-indigo-300/[0.1] bg-[#050814] px-2.5 py-1.5 text-xs">
                <span className="text-slate-400 whitespace-nowrap">Fim (s)</span>
                <input
                  type="number"
                  data-testid="trim-end-input"
                  aria-label="Segundo final do corte"
                  disabled={disabled}
                  min={Number(Math.min(effectiveTotalDuration, draftStart + 0.1).toFixed(2))}
                  max={effectiveTotalDuration}
                  step={0.1}
                  value={endText}
                  onFocus={() => {
                    editingEndRef.current = true;
                  }}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setEndText(raw);
                    if (raw.trim() === '') return;
                    const v = Number(raw);
                    if (Number.isFinite(v)) updateEnd(v);
                  }}
                  onBlur={() => {
                    editingEndRef.current = false;
                    const v = Number(endText);
                    if (endText.trim() !== '' && Number.isFinite(v)) {
                      updateEnd(v);
                    } else {
                      setEndText(String(Number(draftEnd.toFixed(2))));
                    }
                  }}
                  className="w-24 rounded border border-indigo-300/[0.14] bg-[#0B1022] px-2 py-1 text-right font-mono text-xs text-white tabular-nums focus:border-sky-400/70 focus:outline-none disabled:opacity-50"
                />
              </label>
            </div>
          </div>

          {/* Summary & Apply row */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] tabular-nums">
            <div className="text-slate-300">
              Trecho:{' '}
              <span className="font-mono font-semibold text-white">
                {formatTrimTimestamp(draftTrim.startSec)} → {formatTrimTimestamp(draftTrim.endSec)}
              </span>{' '}
              <span className="text-slate-400">
                ({draftTrim.effectiveDurationSec.toFixed(1)}s · ~{estimatedSpecs.inputFrames.toLocaleString('pt-BR')} →{' '}
                {estimatedSpecs.outputFrames.toLocaleString('pt-BR')} quadros a {targetFps} fps)
              </span>
            </div>

            {!liveCommit && (
              <div className="flex items-center gap-2">
                {committed.enabled && (
                  <button
                    type="button"
                    data-testid="trim-reset-btn"
                    disabled={disabled || saving}
                    onClick={handleClearTrim}
                    className="rounded-lg border border-indigo-300/[0.16] bg-[#0D1326] px-2.5 py-1 font-medium text-slate-300 transition-colors hover:border-sky-400/60 hover:text-white disabled:opacity-50"
                  >
                    Usar vídeo inteiro
                  </button>
                )}
                {hasPendingChanges && (
                  <button
                    type="button"
                    data-testid="apply-trim-btn"
                    disabled={disabled || saving}
                    onClick={handleApply}
                    className="btn-cyan-glow rounded-lg px-3 py-1 font-semibold text-white transition-all disabled:opacity-50"
                  >
                    {saving ? 'Aplicando...' : 'Aplicar corte'}
                  </button>
                )}
              </div>
            )}
          </div>

          {!liveCommit && hasPendingChanges && hasExistingResult && (
            <p className="text-[11px] text-amber-300">
              Ao aplicar o novo corte, a saída anterior será limpa para que você interpole apenas o trecho escolhido.
            </p>
          )}
        </div>
      )}
    </div>
  );
};
