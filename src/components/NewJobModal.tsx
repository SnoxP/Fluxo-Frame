import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Film, Upload, X } from 'lucide-react';
import type {
  AudioMode,
  CreateJobPayload,
  InterpolationEngine,
  InterpolationTargetMode,
  OutputCodec,
} from '../types/interpolation';
import { InterpolationRateControl } from './InterpolationRateControl';
import { VideoTrimEditor } from './VideoTrimEditor';
import {
  CODEC_DESCRIPTIONS,
  ENGINE_DESCRIPTIONS,
  buildVideoTitleWithFps,
  calculateTargetSpecs,
  describeFormatConversion,
  formatBytes,
  formatDuration,
  formatFpsLabel,
  formatMultiplierLabel,
  getDefaultCodecForFileName,
  inspectVideoFile,
  isGifFileName,
  normalizePickedVideoFileName,
  normalizeTrimRange,
} from '../utils/interpolation';

interface NewJobModalProps {
  open: boolean;
  onClose: () => void;
  onCreate: (payload: CreateJobPayload, file: File | null) => Promise<void>;
}

export const NewJobModal: React.FC<NewJobModalProps> = ({ open, onClose, onCreate }) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastAutoTitleRef = useRef('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [fileName, setFileName] = useState('meu_video.mp4');
  const [fileSizeBytes, setFileSizeBytes] = useState(0);
  const [width, setWidth] = useState(1920);
  const [height, setHeight] = useState(1080);
  const [durationSec, setDurationSec] = useState(15);
  const [sourceFps, setSourceFps] = useState(30);
  const [multiplier, setMultiplier] = useState<number>(2);
  const [targetMode, setTargetMode] = useState<InterpolationTargetMode>('multiplier');
  const [customTargetFps, setCustomTargetFps] = useState<number | null>(null);
  const [engine, setEngine] = useState<InterpolationEngine>('rife-v4.25');
  const [codec, setCodec] = useState<OutputCodec>('h264');
  const [audioMode, setAudioMode] = useState<AudioMode>('copy');
  const [seamlessLoop, setSeamlessLoop] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [detectedFrames, setDetectedFrames] = useState<number | null>(null);
  const [fpsDetectedReal, setFpsDetectedReal] = useState(false);
  const [trimStartSec, setTrimStartSec] = useState<number | null>(null);
  const [trimEndSec, setTrimEndSec] = useState<number | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedFile) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(selectedFile);
    setPreviewUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [selectedFile]);

  const normalizedTrim = useMemo(
    () => normalizeTrimRange(durationSec, trimStartSec, trimEndSec),
    [durationSec, trimStartSec, trimEndSec]
  );

  if (!open) return null;

  const specs = calculateTargetSpecs({
    sourceFps,
    multiplier,
    targetFps: customTargetFps,
    targetMode,
    durationSec,
    width,
    height,
    engine,
    codec,
    crf: 16,
    trimStartSec: normalizedTrim.enabled ? normalizedTrim.startSec : undefined,
    trimEndSec: normalizedTrim.enabled ? normalizedTrim.endSec : undefined,
  });

  const syncAutoTitleForSpecs = (
    targetFileName: string,
    nextSourceFps: number,
    nextMultiplier: number,
    nextTargetFpsOverride: number | null,
    nextTargetMode: InterpolationTargetMode,
    nextDurationSec: number,
    nextWidth: number,
    nextHeight: number,
    nextCodec: OutputCodec
  ) => {
    const nextTargetFps = calculateTargetSpecs({
      sourceFps: nextSourceFps,
      multiplier: nextMultiplier,
      targetFps: nextTargetFpsOverride,
      targetMode: nextTargetMode,
      durationSec: nextDurationSec,
      width: nextWidth,
      height: nextHeight,
      engine,
      codec: nextCodec,
      crf: 16,
    }).targetFps;
    const nextAuto = buildVideoTitleWithFps(targetFileName, nextTargetFps);
    setTitle((prev) => {
      const trimmed = prev.trim();
      if (!trimmed || trimmed === lastAutoTitleRef.current) {
        lastAutoTitleRef.current = nextAuto;
        return nextAuto;
      }
      return prev;
    });
  };

  const handleFileChange = async (file: File | null) => {
    if (!file) return;
    if (file.size <= 0) {
      setError('O vídeo selecionado veio vazio do aparelho. Tente selecionar novamente ou escolher em Arquivos.');
      return;
    }
    const normalizedName = normalizePickedVideoFileName(file.name, file.type);
    const nextCodec = getDefaultCodecForFileName(normalizedName);
    setSelectedFile(file);
    setFileName(normalizedName);
    setFileSizeBytes(file.size);
    setCodec(nextCodec);
    setTrimStartSec(null);
    setTrimEndSec(null);
    syncAutoTitleForSpecs(
      normalizedName,
      sourceFps,
      multiplier,
      customTargetFps,
      targetMode,
      durationSec,
      width,
      height,
      nextCodec
    );
    setError(null);

    const info = await inspectVideoFile(file, { width, height, durationSec });
    setWidth(info.width);
    setHeight(info.height);
    setDurationSec(info.durationSec);
    const resolvedSourceFps = info.sourceFps ?? sourceFps;
    if (info.sourceFps !== null) {
      setSourceFps(info.sourceFps);
      setFpsDetectedReal(true);
    } else {
      setFpsDetectedReal(false);
    }
    setDetectedFrames(info.totalFrames);
    syncAutoTitleForSpecs(
      normalizedName,
      resolvedSourceFps,
      multiplier,
      customTargetFps,
      targetMode,
      info.durationSec,
      info.width,
      info.height,
      nextCodec
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('Informe um nome para identificar o vídeo na fila.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onCreate(
        {
          title: title.trim(),
          fileName: fileName.trim() || 'video.mp4',
          fileSizeBytes,
          width,
          height,
          durationSec,
          sourceFps,
          multiplier: specs.resolvedMultiplier,
          targetFps: specs.targetFps,
          targetMode: specs.resolvedMode,
          engine,
          uhdMode: width >= 3840 || height >= 2160,
          sceneDetection: true,
          sceneThreshold: 0.3,
          codec,
          crf: 16,
          audioMode,
          seamlessLoop,
          trimStartSec: normalizedTrim.enabled ? normalizedTrim.startSec : undefined,
          trimEndSec: normalizedTrim.enabled ? normalizedTrim.endSec : undefined,
          chunkDurationSec: 0,
        },
        selectedFile
      );
      setSelectedFile(null);
      lastAutoTitleRef.current = '';
      setTitle('');
      setSeamlessLoop(false);
      setTrimStartSec(null);
      setTrimEndSec(null);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao criar tarefa.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-job-title"
    >
      <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-indigo-300/[0.16] studio-surface text-slate-100 shadow-2xl">
        <div className="flex items-center justify-between border-b border-indigo-300/[0.1] px-6 py-4">
          <h2 id="new-job-title" className="font-display text-base font-semibold text-white">
            Novo Pipeline de Interpolação
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar janela de novo vídeo"
            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-2 focus-visible:outline-sky-500"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5 p-6">
          <div>
            <span className="mb-2 block text-xs font-medium text-slate-300">
              Arquivo de vídeo (opcional — você também pode enviar direto na tela principal)
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept="video/*,image/gif"
              className="hidden"
              onChange={(e) => {
                const input = e.currentTarget;
                const picked = input.files?.[0] ?? null;
                void handleFileChange(picked).finally(() => {
                  input.value = '';
                });
              }}
            />
            <button
              type="button"
              onClick={() => {
                if (fileInputRef.current) fileInputRef.current.value = '';
                fileInputRef.current?.click();
              }}
              className="flex w-full items-center justify-between rounded-xl border border-dashed border-white/[0.14] bg-[#080B11] px-4 py-3.5 text-left transition-colors hover:border-sky-400/60 focus-visible:outline-2 focus-visible:outline-sky-500"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-sky-500/10 border border-sky-400/20 text-sky-400">
                  {selectedFile ? <Film className="h-4 w-4" /> : <Upload className="h-4 w-4" />}
                </div>
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-slate-200">
                    {selectedFile ? selectedFile.name : 'Selecionar arquivo .mp4, .mov, .webm ou .gif'}
                  </p>
                  <p className="text-xs text-slate-400 tabular-nums">
                    {selectedFile
                      ? `${formatBytes(selectedFile.size)} · ${width}×${height} · ${formatDuration(durationSec)} · ${
                          fpsDetectedReal
                            ? `${sourceFps} fps${detectedFrames ? ` (${detectedFrames} quadros)` : ''}`
                            : 'FPS será conferido no Colab'
                        }`
                      : 'Lê resolução, duração e quadros/FPS automaticamente do MP4/MOV/GIF'}
                  </p>
                </div>
              </div>
              <span className="ml-3 shrink-0 text-xs font-medium text-sky-400 whitespace-nowrap">
                {selectedFile ? 'Trocar arquivo' : 'Escolher'}
              </span>
            </button>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label htmlFor="job-title-input" className="mb-1.5 block text-xs font-medium text-slate-300">
                Nome do projeto
              </label>
              <input
                id="job-title-input"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Ex.: Cena Anime 24fps para 60fps"
                className="w-full rounded-lg border border-white/[0.08] bg-[#080B11] px-3.5 py-2 text-sm text-white placeholder:text-slate-500 focus:border-sky-500/70 focus:outline-none"
              />
            </div>

            <div className="sm:col-span-2">
              <InterpolationRateControl
                sourceFps={sourceFps}
                multiplier={specs.resolvedMultiplier}
                targetFps={specs.targetFps}
                targetMode={specs.resolvedMode}
                compact
                onChangeCommit={(next) => {
                  setMultiplier(next.multiplier);
                  setTargetMode(next.targetMode);
                  setCustomTargetFps(next.targetMode === 'fps' ? next.targetFps : null);
                  if (selectedFile) {
                    syncAutoTitleForSpecs(
                      selectedFile.name,
                      sourceFps,
                      next.multiplier,
                      next.targetMode === 'fps' ? next.targetFps : null,
                      next.targetMode,
                      durationSec,
                      width,
                      height,
                      codec
                    );
                  }
                }}
              />
            </div>

            <div className="sm:col-span-2">
              <label htmlFor="job-codec" className="mb-1.5 block text-xs font-medium text-slate-300">
                Formato de saída / Conversão
              </label>
              <select
                id="job-codec"
                value={codec}
                onChange={(e) => setCodec(e.target.value as OutputCodec)}
                className="w-full rounded-lg border border-white/[0.08] bg-[#080B11] px-3.5 py-2 text-sm text-white focus:border-sky-500/70 focus:outline-none"
              >
                <option value="h264">H.264 / MP4 (Universal)</option>
                <option value="mov">H.264 / MOV (QuickTime)</option>
                <option value="hevc">H.265 / HEVC (.MP4 compacto)</option>
                <option value="prores">Apple ProRes 422 (.MOV edição)</option>
                <option value="gif">GIF Animado (.GIF)</option>
              </select>
              {(() => {
                const conv = describeFormatConversion(selectedFile ? selectedFile.name : fileName, codec);
                return (
                  <p className={`mt-1.5 text-[11px] font-medium ${conv.isSameFormat ? 'text-emerald-400' : 'text-sky-400'}`}>
                    {conv.summary}
                  </p>
                );
              })()}
              <p className="mt-1 text-[11px] leading-snug text-slate-400">
                {CODEC_DESCRIPTIONS[codec]}
              </p>
            </div>

            <div className="sm:col-span-2">
              <div className="flex items-center justify-between gap-3 rounded-xl border border-indigo-300/[0.12] bg-[#080B11] px-3.5 py-2.5">
                <div className="min-w-0">
                  <span className="block text-xs font-medium text-slate-200">
                    Loop contínuo (interpolar fim → início)
                  </span>
                  <span className="block text-[11px] text-slate-400 leading-snug">
                    Ideal para vídeos muito curtos e GIFs: gera quadros extras ligando o último quadro ao primeiro para eliminar o corte seco ao repetir.
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={seamlessLoop}
                  aria-label="Loop contínuo"
                  onClick={() => setSeamlessLoop((v) => !v)}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors ${
                    seamlessLoop
                      ? 'border-sky-400/70 bg-sky-500/80'
                      : 'border-indigo-300/20 bg-[#0D1326]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                      seamlessLoop ? 'translate-x-5' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>

            {selectedFile && (
              <div className="sm:col-span-2">
                <VideoTrimEditor
                  durationSec={durationSec}
                  sourceFps={sourceFps}
                  targetFps={specs.targetFps}
                  multiplier={multiplier}
                  trimStartSec={trimStartSec}
                  trimEndSec={trimEndSec}
                  previewUrl={previewUrl}
                  isGif={isGifFileName(fileName)}
                  liveCommit={true}
                  onApplyTrim={(start, end) => {
                    setTrimStartSec(start);
                    setTrimEndSec(end);
                  }}
                />
              </div>
            )}

            <div className="sm:col-span-2">
              <button
                type="button"
                onClick={() => setShowAdvanced((v) => !v)}
                className="text-xs font-medium text-slate-400 transition-colors hover:text-slate-200"
              >
                {showAdvanced ? 'Ocultar opções avançadas' : 'Opções avançadas (FPS, Modelo, Áudio)'}
              </button>
            </div>

            {showAdvanced && (
              <>
                <div>
                  <label htmlFor="job-source-fps" className="mb-1.5 block text-xs font-medium text-slate-300">
                    FPS original
                  </label>
                  <input
                    id="job-source-fps"
                    type="number"
                    min={1}
                    max={240}
                    value={sourceFps}
                    onChange={(e) => {
                      const nextFps = Math.max(1, Number(e.target.value) || 24);
                      setSourceFps(nextFps);
                      if (selectedFile) {
                        syncAutoTitleForSpecs(
                          selectedFile.name,
                          nextFps,
                          multiplier,
                          customTargetFps,
                          targetMode,
                          durationSec,
                          width,
                          height,
                          codec
                        );
                      }
                    }}
                    className="w-full rounded-lg border border-white/[0.08] bg-[#080B11] px-3.5 py-2 font-mono text-sm text-white tabular-nums focus:border-sky-500/70 focus:outline-none"
                  />
                </div>

                <div>
                  <label htmlFor="job-duration" className="mb-1.5 block text-xs font-medium text-slate-300">
                    Duração (segundos)
                  </label>
                  <input
                    id="job-duration"
                    type="number"
                    min={1}
                    max={36000}
                    value={durationSec}
                    onChange={(e) => setDurationSec(Math.max(1, Number(e.target.value) || 10))}
                    className="w-full rounded-lg border border-white/[0.08] bg-[#080B11] px-3.5 py-2 font-mono text-sm text-white tabular-nums focus:border-sky-500/70 focus:outline-none"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label htmlFor="job-engine" className="mb-1.5 block text-xs font-medium text-slate-300">
                    Modelo de IA
                  </label>
                  <select
                    id="job-engine"
                    value={engine}
                    onChange={(e) => setEngine(e.target.value as InterpolationEngine)}
                    className="w-full rounded-lg border border-white/[0.08] bg-[#080B11] px-3.5 py-2 text-sm text-white focus:border-sky-500/70 focus:outline-none"
                  >
                    <option value="rife-v4.25">RIFE v4.25 (Recomendado)</option>
                    <option value="rife-v4.6">RIFE v4.6</option>
                    <option value="film-net">FILM Net</option>
                  </select>
                  <p className="mt-1.5 text-[11px] leading-snug text-slate-400">
                    {ENGINE_DESCRIPTIONS[engine]}
                  </p>
                </div>

                <div className="sm:col-span-2">
                  <label htmlFor="job-audio" className="mb-1.5 block text-xs font-medium text-slate-300">
                    Áudio
                  </label>
                  <select
                    id="job-audio"
                    value={audioMode}
                    onChange={(e) => setAudioMode(e.target.value as AudioMode)}
                    className="w-full rounded-lg border border-white/[0.08] bg-[#080B11] px-3.5 py-2 text-sm text-white focus:border-sky-500/70 focus:outline-none"
                  >
                    <option value="copy">Manter áudio original</option>
                    <option value="mute">Sem áudio</option>
                  </select>
                </div>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.07] pt-4 text-xs text-slate-400 tabular-nums">
            <div>
              Saída: <span className="font-mono text-slate-200">{formatFpsLabel(specs.targetFps)} fps ({formatMultiplierLabel(specs.resolvedMultiplier)})</span>
              <span className="mx-2 text-slate-600">·</span>
              <span>~{formatDuration(specs.estimatedT4Seconds)} na T4</span>
            </div>
          </div>

          {error && (
            <p role="alert" className="text-xs font-medium text-rose-400">
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-3 border-t border-indigo-300/[0.1] pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-indigo-300/[0.16] px-4 py-2 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.06] hover:text-white whitespace-nowrap shrink-0"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="btn-indigo-glow rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all disabled:opacity-60 whitespace-nowrap shrink-0"
            >
              {submitting ? 'Criando...' : 'Criar Pipeline'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
