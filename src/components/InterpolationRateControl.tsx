import React, { useEffect, useRef, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import type { InterpolationTargetMode } from '../types/interpolation';
import {
  MAX_INTERPOLATION_MULTIPLIER,
  MIN_INTERPOLATION_MULTIPLIER,
  calculateTargetSpecs,
  formatFpsLabel,
  formatMultiplierLabel,
  normalizeInterpolationMultiplier,
  parseInterpolationTargetInput,
  roundRateValue,
} from '../utils/interpolation';

export interface InterpolationRateCommit {
  multiplier: number;
  targetFps: number;
  targetMode: InterpolationTargetMode;
}

export interface InterpolationRateControlProps {
  sourceFps: number;
  multiplier: number;
  targetFps: number;
  targetMode?: InterpolationTargetMode;
  disabled?: boolean;
  compact?: boolean;
  onChangeCommit: (next: InterpolationRateCommit) => Promise<void> | void;
}

const SLIDER_MIN_MULT = 0.5;
const SLIDER_MAX_MULT = 16;
const LOG_MIN = Math.log2(SLIDER_MIN_MULT);
const LOG_MAX = Math.log2(SLIDER_MAX_MULT);

const SCALE_STOPS: number[] = [0.5, 1, 1.5, 2, 2.5, 3, 4, 6, 8, 12, 16];

function multiplierToPercent(mult: number): number {
  const clamped = Math.max(SLIDER_MIN_MULT, Math.min(SLIDER_MAX_MULT, mult));
  const logVal = Math.log2(clamped);
  return ((logVal - LOG_MIN) / (LOG_MAX - LOG_MIN)) * 100;
}

function percentToSnappedMultiplier(pct: number): number {
  const clampedPct = Math.max(0, Math.min(100, pct));
  const raw = Math.pow(2, LOG_MIN + (clampedPct / 100) * (LOG_MAX - LOG_MIN));
  let step = 0.25;
  if (raw >= 8) {
    step = 1;
  } else if (raw >= 4) {
    step = 0.5;
  } else if (raw < 1) {
    step = 0.25;
  }
  const snapped = Math.round(raw / step) * step;
  return normalizeInterpolationMultiplier(
    Math.max(SLIDER_MIN_MULT, Math.min(SLIDER_MAX_MULT, snapped)),
    2
  );
}

function formatInputValueFromProps(
  mode: InterpolationTargetMode,
  multiplier: number,
  targetFps: number
): string {
  if (mode === 'fps') {
    return formatFpsLabel(targetFps);
  }
  const multStr = formatMultiplierLabel(multiplier).replace(/x$/i, '');
  return `x${multStr}`;
}

export const InterpolationRateControl: React.FC<InterpolationRateControlProps> = ({
  sourceFps,
  multiplier,
  targetFps,
  targetMode = 'multiplier',
  disabled = false,
  compact = false,
  onChangeCommit,
}) => {
  const safeSourceFps = Math.max(1, Math.min(480, Number.isFinite(sourceFps) ? sourceFps : 30));
  const committedMode: InterpolationTargetMode = targetMode === 'fps' ? 'fps' : 'multiplier';
  const committedSpecs = calculateTargetSpecs({
    sourceFps: safeSourceFps,
    multiplier,
    targetFps,
    targetMode: committedMode,
    durationSec: 10,
    width: 1920,
    height: 1080,
    engine: 'rife-v4.25',
    codec: 'h264',
    crf: 16,
  });

  const [previewState, setPreviewState] = useState<InterpolationRateCommit | null>(null);
  const [dragging, setDragging] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [customInput, setCustomInput] = useState(() =>
    formatInputValueFromProps(
      committedSpecs.resolvedMode,
      committedSpecs.resolvedMultiplier,
      committedSpecs.targetFps
    )
  );
  const [inputError, setInputError] = useState<string | null>(null);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const latestPreviewRef = useRef<InterpolationRateCommit | null>(null);
  const wheelCommitTimerRef = useRef<number | null>(null);

  const activeState: InterpolationRateCommit = previewState ?? {
    multiplier: committedSpecs.resolvedMultiplier,
    targetFps: committedSpecs.targetFps,
    targetMode: committedSpecs.resolvedMode,
  };

  // Sync text field when external state changes and user is not actively typing/dragging
  useEffect(() => {
    if (inputFocused || dragging) return;
    setPreviewState(null);
    latestPreviewRef.current = null;
    setInputError(null);
    setCustomInput(
      formatInputValueFromProps(
        committedSpecs.resolvedMode,
        committedSpecs.resolvedMultiplier,
        committedSpecs.targetFps
      )
    );
  }, [
    committedSpecs.resolvedMode,
    committedSpecs.resolvedMultiplier,
    committedSpecs.targetFps,
    inputFocused,
    dragging,
  ]);

  useEffect(() => {
    return () => {
      if (wheelCommitTimerRef.current !== null) {
        window.clearTimeout(wheelCommitTimerRef.current);
      }
    };
  }, []);

  const commitRate = (next: InterpolationRateCommit) => {
    setPreviewState(null);
    latestPreviewRef.current = null;
    setInputError(null);
    setCustomInput(formatInputValueFromProps(next.targetMode, next.multiplier, next.targetFps));
    if (
      Math.abs(next.multiplier - committedSpecs.resolvedMultiplier) < 0.005 &&
      Math.abs(next.targetFps - committedSpecs.targetFps) < 0.01 &&
      next.targetMode === committedSpecs.resolvedMode
    ) {
      return;
    }
    void onChangeCommit(next);
  };

  const buildMultiplierState = (mult: number): InterpolationRateCommit => {
    const cleanMult = normalizeInterpolationMultiplier(mult, 2);
    const nextFps = roundRateValue(safeSourceFps * cleanMult);
    return {
      multiplier: cleanMult,
      targetFps: nextFps,
      targetMode: 'multiplier',
    };
  };

  const computeMultiplierFromClientX = (clientX: number): number => {
    const el = trackRef.current;
    if (!el) return activeState.multiplier;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return activeState.multiplier;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    return percentToSnappedMultiplier(pct);
  };

  const handleTrackPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    const el = trackRef.current;
    if (el) {
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // ignore pointer capture fallback
      }
    }
    activePointerIdRef.current = e.pointerId;
    setDragging(true);
    setInputError(null);
    const next = buildMultiplierState(computeMultiplierFromClientX(e.clientX));
    latestPreviewRef.current = next;
    setPreviewState(next);
    setCustomInput(formatInputValueFromProps(next.targetMode, next.multiplier, next.targetFps));
  };

  const handleTrackPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging || activePointerIdRef.current !== e.pointerId) return;
    const next = buildMultiplierState(computeMultiplierFromClientX(e.clientX));
    latestPreviewRef.current = next;
    setPreviewState(next);
    setCustomInput(formatInputValueFromProps(next.targetMode, next.multiplier, next.targetFps));
  };

  const finishPointerDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging || activePointerIdRef.current !== e.pointerId) return;
    const el = trackRef.current;
    if (el) {
      try {
        if (el.hasPointerCapture(e.pointerId)) {
          el.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
    }
    activePointerIdRef.current = null;
    setDragging(false);
    const finalState =
      latestPreviewRef.current ?? buildMultiplierState(computeMultiplierFromClientX(e.clientX));
    commitRate(finalState);
  };

  const handleWheelOnTrack = (e: React.WheelEvent<HTMLDivElement>) => {
    if (disabled) return;
    const dominantDelta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(dominantDelta) < 1) return;
    e.preventDefault();
    const baseMult = activeState.multiplier;
    const step = baseMult >= 8 ? 1 : baseMult >= 4 ? 0.5 : 0.25;
    const dir = dominantDelta > 0 ? 1 : -1;
    const nextMult = Math.max(
      SLIDER_MIN_MULT,
      Math.min(SLIDER_MAX_MULT, roundRateValue(baseMult + dir * step))
    );
    const next = buildMultiplierState(nextMult);
    latestPreviewRef.current = next;
    setPreviewState(next);
    setCustomInput(formatInputValueFromProps(next.targetMode, next.multiplier, next.targetFps));
    if (wheelCommitTimerRef.current !== null) {
      window.clearTimeout(wheelCommitTimerRef.current);
    }
    wheelCommitTimerRef.current = window.setTimeout(() => {
      wheelCommitTimerRef.current = null;
      if (latestPreviewRef.current) {
        commitRate(latestPreviewRef.current);
      }
    }, 260);
  };

  const handleSliderKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const baseMult = activeState.multiplier;
    const step = baseMult >= 8 ? 1 : baseMult >= 4 ? 0.5 : 0.25;
    let nextMult: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
      nextMult = Math.min(SLIDER_MAX_MULT, roundRateValue(baseMult + step));
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
      nextMult = Math.max(SLIDER_MIN_MULT, roundRateValue(baseMult - step));
    } else if (e.key === 'Home') {
      nextMult = SLIDER_MIN_MULT;
    } else if (e.key === 'End') {
      nextMult = SLIDER_MAX_MULT;
    }
    if (nextMult !== null) {
      e.preventDefault();
      commitRate(buildMultiplierState(nextMult));
    }
  };

  const applyCustomInput = (raw: string, revertIfEmptyOrUnchanged = false): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (revertIfEmptyOrUnchanged) {
        setInputError(null);
        setCustomInput(
          formatInputValueFromProps(
            committedSpecs.resolvedMode,
            committedSpecs.resolvedMultiplier,
            committedSpecs.targetFps
          )
        );
        return true;
      }
      setInputError('Digite x3 para multiplicador ou 60 para FPS exato.');
      return false;
    }
    const parsed = parseInterpolationTargetInput(trimmed, safeSourceFps);
    if (!parsed.valid) {
      setInputError(parsed.error);
      return false;
    }
    commitRate({
      multiplier: parsed.multiplier,
      targetFps: parsed.targetFps,
      targetMode: parsed.mode,
    });
    return true;
  };

  const parsedDraft = parseInterpolationTargetInput(customInput, safeSourceFps);
  const detectedModeHint: InterpolationTargetMode =
    parsedDraft.valid
      ? parsedDraft.mode
      : /[x×]/i.test(customInput)
        ? 'multiplier'
        : 'fps';

  const thumbPct = multiplierToPercent(activeState.multiplier);
  const isOutOfSliderBounds =
    activeState.multiplier < MIN_INTERPOLATION_MULTIPLIER ||
    activeState.multiplier > MAX_INTERPOLATION_MULTIPLIER;

  return (
    <div
      className={`rounded-xl border border-indigo-300/[0.14] bg-[#060917]/90 ${
        compact ? 'p-3' : 'p-3.5'
      }`}
    >
      {/* Top Header + Custom Input */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.1em] text-slate-300">
              <SlidersHorizontal className="h-3.5 w-3.5 text-cyan-300" />
              Quantidade de interpolamento
            </span>
            <span
              data-testid="interpolation-rate-summary"
              className="rounded-lg border border-cyan-400/25 bg-cyan-500/10 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-cyan-200 tabular-nums"
            >
              {formatFpsLabel(safeSourceFps)} → {formatFpsLabel(activeState.targetFps)} fps ·{' '}
              {formatMultiplierLabel(activeState.multiplier)}
            </span>
            <span
              data-testid="interpolation-mode-badge"
              className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider ${
                activeState.targetMode === 'fps'
                  ? 'border-indigo-400/35 bg-indigo-500/15 text-indigo-200'
                  : 'border-emerald-400/30 bg-emerald-500/10 text-emerald-200'
              }`}
            >
              {activeState.targetMode === 'fps' ? 'FPS exato' : 'Multiplicador'}
            </span>
          </div>
        </div>

        {/* Custom Input ("x3" = multiplicador | "60" = FPS exato) */}
        <div className="flex items-center gap-1.5">
          <label htmlFor="interpolation-custom-input" className="sr-only">
            Valor personalizado (com x para multiplicador ou número puro para FPS exato)
          </label>
          <div className="relative flex items-center">
            <input
              id="interpolation-custom-input"
              data-testid="interpolation-custom-input"
              type="text"
              inputMode="decimal"
              disabled={disabled}
              value={customInput}
              onFocus={() => setInputFocused(true)}
              onBlur={() => {
                setInputFocused(false);
                if (customInput.trim() === '') {
                  applyCustomInput('', true);
                  return;
                }
                const ok = applyCustomInput(customInput, true);
                if (!ok) {
                  setInputError(null);
                  setCustomInput(
                    formatInputValueFromProps(
                      committedSpecs.resolvedMode,
                      committedSpecs.resolvedMultiplier,
                      committedSpecs.targetFps
                    )
                  );
                }
              }}
              onChange={(e) => {
                setCustomInput(e.target.value);
                if (inputError) setInputError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  const ok = applyCustomInput(customInput);
                  if (ok) {
                    (e.currentTarget as HTMLInputElement).blur();
                  }
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setInputError(null);
                  setCustomInput(
                    formatInputValueFromProps(
                      committedSpecs.resolvedMode,
                      committedSpecs.resolvedMultiplier,
                      committedSpecs.targetFps
                    )
                  );
                  (e.currentTarget as HTMLInputElement).blur();
                }
              }}
              placeholder="Ex.: x3 ou 60"
              className="w-32 rounded-lg border border-indigo-300/20 bg-[#0B1126] py-1.5 pl-2.5 pr-12 font-mono text-xs font-semibold text-white placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none disabled:opacity-50"
            />
            <span
              className={`pointer-events-none absolute right-1.5 rounded px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase ${
                detectedModeHint === 'multiplier'
                  ? 'bg-emerald-500/15 text-emerald-300'
                  : 'bg-indigo-500/20 text-indigo-200'
              }`}
            >
              {detectedModeHint === 'multiplier' ? 'MULT' : 'FPS'}
            </span>
          </div>
          <button
            type="button"
            data-testid="interpolation-custom-apply-btn"
            disabled={disabled}
            onMouseDown={(e) => {
              // Prevent blur from reverting before click runs
              e.preventDefault();
            }}
            onClick={() => {
              const ok = applyCustomInput(customInput);
              if (ok) setInputFocused(false);
            }}
            className="rounded-lg border border-indigo-300/20 bg-[#0F1733] px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 transition-colors hover:border-cyan-400/50 hover:text-white disabled:opacity-45"
          >
            Aplicar
          </button>
        </div>
      </div>

      {/* Draggable Horizontal Scroll / Ruler Track */}
      <div className="mt-3">
        <div
          ref={trackRef}
          role="slider"
          tabIndex={disabled ? -1 : 0}
          aria-label="Controle horizontal da quantidade de interpolamento"
          aria-valuemin={SLIDER_MIN_MULT}
          aria-valuemax={SLIDER_MAX_MULT}
          aria-valuenow={activeState.multiplier}
          aria-valuetext={`${formatMultiplierLabel(activeState.multiplier)}, ${formatFpsLabel(
            activeState.targetFps
          )} FPS`}
          data-testid="interpolation-rate-scroll"
          onPointerDown={handleTrackPointerDown}
          onPointerMove={handleTrackPointerMove}
          onPointerUp={finishPointerDrag}
          onPointerCancel={finishPointerDrag}
          onWheel={handleWheelOnTrack}
          onKeyDown={handleSliderKeyDown}
          className={`relative h-11 w-full select-none rounded-xl border border-indigo-300/15 bg-[#090F24] px-3 touch-none focus-visible:outline-2 focus-visible:outline-cyan-400 ${
            disabled ? 'cursor-not-allowed opacity-55' : dragging ? 'cursor-grabbing' : 'cursor-grab'
          }`}
        >
          {/* Recessed Track Bar */}
          <div className="pointer-events-none absolute left-3 right-3 top-1/2 h-2 -translate-y-1/2 rounded-full bg-[#131C3A]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-indigo-500 via-cyan-400 to-emerald-400 transition-[width] duration-75"
              style={{ width: `${Math.max(0, Math.min(100, thumbPct))}%` }}
            />
          </div>

          {/* Ruler Ticks */}
          <div className="pointer-events-none absolute inset-x-3 inset-y-0">
            {SCALE_STOPS.map((stop) => {
              const pct = multiplierToPercent(stop);
              const isNear = Math.abs(activeState.multiplier - stop) < 0.08;
              return (
                <div
                  key={stop}
                  style={{ left: `${pct}%` }}
                  className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 flex flex-col items-center"
                >
                  <span
                    className={`block w-px transition-colors ${
                      isNear ? 'h-4 bg-cyan-200/90' : 'h-2.5 bg-slate-500/50'
                    }`}
                  />
                </div>
              );
            })}
          </div>

          {/* Draggable Scrub Handle */}
          {!isOutOfSliderBounds && (
            <div
              style={{ left: `calc(12px + (100% - 24px) * ${thumbPct / 100})` }}
              className={`pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 flex h-7 min-w-[44px] items-center justify-center rounded-lg border px-2 font-mono text-[11px] font-bold tabular-nums shadow-lg transition-transform ${
                dragging
                  ? 'scale-105 border-cyan-200 bg-cyan-400 text-[#050816]'
                  : 'border-cyan-300/70 bg-[#0F1E3F] text-cyan-200'
              }`}
            >
              {activeState.targetMode === 'fps'
                ? `${formatFpsLabel(activeState.targetFps)}f`
                : formatMultiplierLabel(activeState.multiplier)}
            </div>
          )}
        </div>

        {/* Interactive Landmark Labels Below Track */}
        <div className="mt-1.5 flex items-center justify-between gap-1 overflow-x-auto pb-0.5">
          {SCALE_STOPS.map((stop) => {
            const isActive =
              activeState.targetMode === 'multiplier' &&
              Math.abs(activeState.multiplier - stop) < 0.02;
            return (
              <button
                key={stop}
                type="button"
                disabled={disabled}
                onClick={() => commitRate(buildMultiplierState(stop))}
                className={`rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums transition-colors whitespace-nowrap disabled:opacity-45 ${
                  isActive
                    ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-400/35'
                    : 'text-slate-400 hover:bg-white/[0.06] hover:text-white'
                }`}
              >
                {formatMultiplierLabel(stop)}
              </button>
            );
          })}
        </div>

        {/* Explanatory Helper + Validation Error */}
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <p className="text-slate-400">
            Arraste a barra horizontal ou digite em{' '}
            <span className="font-semibold text-slate-200">Personalizado</span>:{' '}
            <span className="font-mono text-emerald-300">x3</span> = multiplica 3x ·{' '}
            <span className="font-mono text-indigo-300">60</span> (sem &quot;x&quot;) = 60 FPS exatos.
          </p>
        </div>

        {inputError && (
          <p role="alert" data-testid="interpolation-custom-error" className="mt-1.5 text-[11px] font-medium text-rose-400">
            {inputError}
          </p>
        )}
      </div>
    </div>
  );
};
