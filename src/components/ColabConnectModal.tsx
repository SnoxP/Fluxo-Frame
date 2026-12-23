import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  Globe,
  LogOut,
  Plus,
  Radio,
  RefreshCw,
  Terminal,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type {
  ColabGpuHardwareDetails,
  ColabInspectResult,
  GoogleUserInfo,
  VideoJob,
  WorkerStatus,
} from '../types/interpolation';
import {
  DEFAULT_PRODUCTION_URL,
  buildColabNotebook,
  buildColabSnippet,
  buildColabWorkerNotebook,
  buildColabWorkerSnippet,
  formatEta,
  getStageLabel,
  isEphemeralPreviewUrl,
  normalizeWorkerBaseUrls,
} from '../utils/interpolation';
import { buildColabSiteUrl } from '../utils/colabMcp';
import { GoogleSignInButton } from './GoogleSignInButton';

interface ColabConnectModalProps {
  open: boolean;
  initialTab?: 'auto' | 'manual';
  isColabActive: boolean;
  onClose: () => void;
  publicBaseUrl: string;
  knownBaseUrls?: string[];
  extraUrls: string[];
  onAddExtraUrl: (url: string) => void;
  workerStatus: WorkerStatus;
  workerToken: string;
  activeJob: VideoJob | null;
  googleUser: GoogleUserInfo | null;
  googleLoginExpiresAt?: number | null;
  hasGoogleAccessToken?: boolean;
  colabInspect: ColabInspectResult | null;
  colabGpuDetails?: ColabGpuHardwareDetails | null;
  inspectingGpuHardware?: boolean;
  inspectGpuError?: string | null;
  colabBusy: boolean;
  colabError: string | null;
  onGoogleConnect: () => Promise<void>;
  onCancelGoogleConnect?: () => void;
  onGoogleDisconnect: () => Promise<void>;
  onInspectColab: () => Promise<void>;
  onInspectActiveGpu?: (runtimeName?: string) => Promise<void>;
  onSilentInspectColab?: () => Promise<void>;
  onProvisionRuntime: () => Promise<void>;
  onDeleteRuntime: (runtimeName: string) => Promise<void>;
}

export const ColabConnectModal: React.FC<ColabConnectModalProps> = ({
  open,
  initialTab = 'auto',
  isColabActive,
  onClose,
  publicBaseUrl,
  knownBaseUrls = [],
  extraUrls,
  onAddExtraUrl,
  workerStatus,
  workerToken,
  activeJob,
  googleUser,
  googleLoginExpiresAt = null,
  hasGoogleAccessToken = true,
  colabInspect,
  colabGpuDetails = null,
  inspectingGpuHardware = false,
  inspectGpuError = null,
  colabBusy,
  colabError,
  onGoogleConnect,
  onCancelGoogleConnect,
  onGoogleDisconnect,
  onInspectColab,
  onInspectActiveGpu,
  onSilentInspectColab,
  onProvisionRuntime,
  onDeleteRuntime,
}) => {
  const [connectionTab, setConnectionTab] = useState<'auto' | 'manual'>(initialTab);
  const [manualMode, setManualMode] = useState<'worker' | 'single'>('worker');
  const [copied, setCopied] = useState(false);
  const [customUrlInput, setCustomUrlInput] = useState('');
  const [confirmDeleteRuntime, setConfirmDeleteRuntime] = useState<string | null>(null);
  const modalLogsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setConnectionTab(initialTab);
    }
  }, [open, initialTab]);

  useEffect(() => {
    if (!open || !googleUser || !hasGoogleAccessToken) return;
    const pollFn = onSilentInspectColab || onInspectColab;
    const intervalMs = activeJob?.status === 'running' ? 4000 : 7000;
    const timer = setInterval(() => {
      if (!colabBusy) {
        void pollFn();
      }
    }, intervalMs);
    return () => clearInterval(timer);
  }, [open, googleUser, hasGoogleAccessToken, colabBusy, activeJob?.status, onSilentInspectColab, onInspectColab]);

  useEffect(() => {
    if (!open || !googleUser || !hasGoogleAccessToken) return;
    const pollFn = onSilentInspectColab || onInspectColab;
    void pollFn();
  }, [open, googleUser, hasGoogleAccessToken, activeJob?.status, activeJob?.stage, onSilentInspectColab, onInspectColab]);

  useEffect(() => {
    if (open && modalLogsRef.current) {
      modalLogsRef.current.scrollTop = modalLogsRef.current.scrollHeight;
    }
  }, [open, activeJob?.logs.length]);

  const combinedUrls = useMemo(
    () => normalizeWorkerBaseUrls(publicBaseUrl, [...knownBaseUrls, ...extraUrls]),
    [publicBaseUrl, knownBaseUrls, extraUrls]
  );

  const effectiveAutoTargetUrl = useMemo(() => {
    const customPublic = extraUrls.find((u) => !isEphemeralPreviewUrl(u));
    if (customPublic) return customPublic;
    return isEphemeralPreviewUrl(publicBaseUrl) ? DEFAULT_PRODUCTION_URL : publicBaseUrl;
  }, [extraUrls, publicBaseUrl]);

  if (!open) return null;

  const code =
    manualMode === 'worker' || !activeJob
      ? buildColabWorkerSnippet(publicBaseUrl, workerToken, combinedUrls)
      : buildColabSnippet(activeJob, publicBaseUrl);

  const notebookDownloadName =
    manualMode === 'worker' || !activeJob
      ? 'FluxoFrame_Worker_Colab.ipynb'
      : `FluxoFrame_${activeJob.id}.ipynb`;

  const handleAddExtraUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = customUrlInput.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s"']+$/i.test(cleaned)) return;
    onAddExtraUrl(cleaned);
    setCustomUrlInput('');
  };

  const handleDownloadNotebook = () => {
    const content =
      manualMode === 'worker' || !activeJob
        ? buildColabWorkerNotebook(publicBaseUrl, workerToken, combinedUrls)
        : buildColabNotebook(activeJob, publicBaseUrl);
    const blob = new Blob([content], { type: 'application/x-ipynb+json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = notebookDownloadName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked
    }
  };

  const activeRuntime = colabInspect?.activeGpuRuntime ?? null;
  const headerConnected = workerStatus.connected || isColabActive;
  const colabSiteUrl = buildColabSiteUrl(googleUser?.email);
  const matchingGpuDetails =
    colabGpuDetails && (!activeRuntime || colabGpuDetails.runtimeName === activeRuntime.name)
      ? colabGpuDetails
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="colab-modal-title"
    >
      <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl border border-indigo-300/[0.16] studio-surface text-slate-100 shadow-2xl">
        <div className="flex items-center justify-between border-b border-indigo-300/[0.1] px-6 py-4">
          <div className="flex items-center gap-3">
            <h2 id="colab-modal-title" className="font-display text-base font-semibold text-white">
              Conectar GPU do Google Colab
            </h2>
            <span
              className={`inline-flex items-center gap-1.5 text-xs font-medium ${
                activeJob?.status === 'running'
                  ? 'text-sky-300'
                  : headerConnected
                    ? 'text-emerald-400'
                    : 'text-rose-400'
              }`}
            >
              <Radio className="h-3.5 w-3.5" />
              {activeJob?.status === 'running'
                ? `Rodando no Colab (${activeJob.progressPercent.toFixed(0)}%)`
                : workerStatus.connected
                  ? `Conectado (${workerStatus.gpuName || 'GPU'})`
                  : activeRuntime
                    ? `GPU Pronta (${activeRuntime.accelerator || 'Colab'})`
                    : headerConnected
                      ? 'Colab Auto conectado'
                      : 'Desconectado do Colab'}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar janela do Google Colab"
            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Mode Switcher */}
        <div className="border-b border-indigo-300/[0.08] bg-[#060917]/75 px-6 py-2.5">
          <div className="inline-flex rounded-xl border border-indigo-300/[0.12] bg-[#0B1022] p-1 gap-1">
            <button
              type="button"
              onClick={() => setConnectionTab('auto')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-all ${
                connectionTab === 'auto'
                  ? 'btn-indigo-glow text-white'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              <Zap className="h-3.5 w-3.5 text-sky-300" />
              Automático (Conta Google)
            </button>
            <button
              type="button"
              onClick={() => setConnectionTab('manual')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-all ${
                connectionTab === 'manual'
                  ? 'bg-[#161E34] text-white border border-indigo-300/[0.18]'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Worker Manual (.ipynb)
            </button>
          </div>
        </div>

        <div className="space-y-5 p-6">
          {connectionTab === 'auto' ? (
            <>
              <div className="rounded-xl border border-indigo-300/[0.14] bg-[#070B1A]/90 p-5 space-y-4">
                {!googleUser ? (
                  <div className="space-y-4">
                    <div>
                      <h3 className="font-display text-sm font-semibold text-white">
                        Integração direta com sua conta Google Colab
                      </h3>
                      <p className="mt-1 text-xs leading-relaxed text-slate-300">
                        Conecte sua conta Google para o FluxoFrame alocar automaticamente uma GPU (T4/L4) no seu Google Colab e iniciar o processamento RIFE sem precisar baixar notebook nem clicar em Play manualmente.
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                      <GoogleSignInButton
                        onClick={() => void onGoogleConnect()}
                        disabled={colabBusy}
                        isConnecting={colabBusy}
                        onCancel={onCancelGoogleConnect}
                        label={colabBusy ? 'Conectando...' : 'Conectar com Google'}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full border ${
                            hasGoogleAccessToken
                              ? 'border-emerald-400/35 bg-emerald-500/15 text-emerald-300'
                              : 'border-amber-400/35 bg-amber-500/15 text-amber-300'
                          }`}
                        >
                          {hasGoogleAccessToken ? (
                            <CheckCircle2 className="h-4 w-4" />
                          ) : (
                            <AlertCircle className="h-4 w-4" />
                          )}
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-xs font-semibold text-white">
                            {googleUser.name}
                          </p>
                          <p className="truncate text-[11px] text-slate-400">
                            {googleUser.email}
                          </p>
                          {hasGoogleAccessToken && googleLoginExpiresAt ? (
                            <p
                              data-testid="google-login-validity"
                              className="mt-0.5 text-[11px] text-emerald-300/90"
                            >
                              Sessão Google (Drive + Colab) ativa até{' '}
                              {new Date(googleLoginExpiresAt).toLocaleTimeString('pt-BR', {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </p>
                          ) : !hasGoogleAccessToken ? (
                            <p
                              data-testid="google-oauth-reconnect-status"
                              className="mt-0.5 text-[11px] text-amber-300/95"
                            >
                              Login salvo · permissão temporária do Drive e Colab expirada
                            </p>
                          ) : null}
                        </div>
                      </div>

                      <button
                        type="button"
                        disabled={colabBusy}
                        onClick={() => void onGoogleDisconnect()}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#0B1022] px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:border-rose-400/50 hover:text-rose-300 disabled:opacity-50"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                        Desconectar
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5 border-t border-indigo-300/[0.08] pt-3.5">
                      {!hasGoogleAccessToken && (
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
                        disabled={colabBusy || !hasGoogleAccessToken}
                        title={
                          !hasGoogleAccessToken
                            ? 'Reconecte o Google Drive e Colab para verificar GPUs'
                            : undefined
                        }
                        onClick={() => void onInspectColab()}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-300/[0.18] bg-[#101833] px-3.5 py-2 text-xs font-semibold text-slate-100 transition-colors hover:border-sky-400/60 hover:text-white disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 text-sky-400 ${colabBusy ? 'animate-spin' : ''}`} />
                        Verificar GPUs
                      </button>

                      <button
                        type="button"
                        disabled={colabBusy || !hasGoogleAccessToken}
                        title={
                          !hasGoogleAccessToken
                            ? 'Reconecte o Google Drive e Colab para ativar uma GPU'
                            : undefined
                        }
                        onClick={() => void onProvisionRuntime()}
                        className="btn-emerald-glow inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold text-white transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <Cpu className="h-3.5 w-3.5" />
                        {activeRuntime ? 'Atualizar / Reutilizar GPU' : 'Ativar GPU Agora'}
                      </button>

                      <a
                        href={colabSiteUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="open-colab-site-link"
                        className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-300/[0.18] bg-[#0B1022] px-3.5 py-2 text-xs font-semibold text-slate-200 transition-colors hover:border-sky-400/60 hover:text-white"
                      >
                        Abrir no site do Colab
                        <ExternalLink className="h-3.5 w-3.5 text-sky-400" />
                      </a>
                    </div>

                    {activeRuntime ? (
                      <div className="rounded-xl border border-emerald-400/30 bg-emerald-950/20 p-3.5 space-y-3">
                        <div className="flex flex-wrap items-start justify-between gap-2.5">
                          <div className="min-w-0">
                            <p className="text-xs font-semibold text-emerald-300">
                              Runtime GPU Ativo: {activeRuntime.accelerator || activeRuntime.variant}
                              {activeRuntime.state ? ` · ${activeRuntime.state}` : ''}
                            </p>
                            <p className="mt-0.5 font-mono text-[11px] text-slate-400 truncate max-w-md">
                              {activeRuntime.name}
                            </p>
                            {activeRuntime.expireTime && (
                              <p className="mt-0.5 text-[11px] text-slate-400">
                                Sessão válida até{' '}
                                {new Date(activeRuntime.expireTime).toLocaleTimeString('pt-BR', {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </p>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            {onInspectActiveGpu && (
                              <button
                                type="button"
                                data-testid="inspect-active-gpu-btn"
                                disabled={colabBusy || inspectingGpuHardware}
                                onClick={() => void onInspectActiveGpu(activeRuntime.name)}
                                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-400/40 bg-sky-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-sky-200 transition-colors hover:border-sky-300/70 hover:bg-sky-500/25 hover:text-white disabled:opacity-50"
                              >
                                <RefreshCw
                                  className={`h-3.5 w-3.5 ${inspectingGpuHardware ? 'animate-spin' : ''}`}
                                />
                                {inspectingGpuHardware ? 'Inspecionando GPU...' : 'Inspecionar GPU Ativa'}
                              </button>
                            )}

                            <button
                              type="button"
                              disabled={colabBusy}
                              onClick={() => setConfirmDeleteRuntime(activeRuntime.name)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-rose-300 transition-colors hover:bg-rose-500/20 disabled:opacity-50"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              Encerrar Runtime
                            </button>
                          </div>
                        </div>

                        {inspectGpuError && (
                          <div className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-950/30 p-2.5 text-[11px] text-rose-300">
                            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                            <span>{inspectGpuError}</span>
                          </div>
                        )}

                        {matchingGpuDetails && (
                          <div
                            data-testid="active-gpu-hardware-details"
                            className="rounded-lg border border-sky-400/25 bg-[#060917]/95 p-3 space-y-2.5 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2 min-w-0">
                                <Cpu className="h-4 w-4 shrink-0 text-sky-400" />
                                <span className="font-semibold text-white truncate">
                                  {matchingGpuDetails.gpuName || matchingGpuDetails.accelerator}
                                </span>
                                {(matchingGpuDetails.driverVersion || matchingGpuDetails.cudaVersion) && (
                                  <span className="font-mono text-[11px] text-slate-400">
                                    {[
                                      matchingGpuDetails.driverVersion
                                        ? `Driver ${matchingGpuDetails.driverVersion}`
                                        : null,
                                      matchingGpuDetails.cudaVersion
                                        ? `CUDA ${matchingGpuDetails.cudaVersion}`
                                        : null,
                                    ]
                                      .filter(Boolean)
                                      .join(' · ')}
                                  </span>
                                )}
                              </div>
                              <span className="font-mono text-[10px] text-slate-400">
                                Verificado às{' '}
                                {new Date(matchingGpuDetails.inspectedAt).toLocaleTimeString('pt-BR', {
                                  hour12: false,
                                })}
                              </span>
                            </div>

                            {matchingGpuDetails.vramTotalMb && (
                              <div className="space-y-1">
                                <div className="flex items-center justify-between text-[11px] font-mono text-slate-300 tabular-nums">
                                  <span>
                                    VRAM: {matchingGpuDetails.vramUsedMb ?? 0} /{' '}
                                    {matchingGpuDetails.vramTotalMb} MB
                                    {matchingGpuDetails.vramFreeMb !== null
                                      ? ` (${matchingGpuDetails.vramFreeMb} MB livres)`
                                      : ''}
                                  </span>
                                  <span>
                                    {matchingGpuDetails.gpuUtilPercent !== null
                                      ? `Uso GPU: ${matchingGpuDetails.gpuUtilPercent}%`
                                      : ''}
                                    {matchingGpuDetails.temperatureC !== null
                                      ? `${matchingGpuDetails.gpuUtilPercent !== null ? ' · ' : ''}${matchingGpuDetails.temperatureC}°C`
                                      : ''}
                                  </span>
                                </div>
                                <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#040712] ring-1 ring-indigo-300/[0.12]">
                                  <div
                                    className="h-full bg-gradient-to-r from-emerald-500 via-sky-400 to-cyan-300 transition-all duration-300"
                                    style={{
                                      width: `${Math.max(
                                        2,
                                        Math.min(
                                          100,
                                          Math.round(
                                            ((matchingGpuDetails.vramUsedMb ?? 0) /
                                              matchingGpuDetails.vramTotalMb) *
                                              100
                                          )
                                        )
                                      )}%`,
                                    }}
                                  />
                                </div>
                              </div>
                            )}

                            <dl className="grid grid-cols-2 gap-2 border-t border-indigo-300/[0.08] pt-2 text-[11px] sm:grid-cols-3">
                              <div>
                                <dt className="text-slate-400">RAM do Colab</dt>
                                <dd className="font-mono font-medium text-slate-100 tabular-nums">
                                  {matchingGpuDetails.ramTotalMb
                                    ? `${matchingGpuDetails.ramUsedMb ?? 0} / ${matchingGpuDetails.ramTotalMb} MB`
                                    : '—'}
                                </dd>
                              </div>
                              <div>
                                <dt className="text-slate-400">Disco livre</dt>
                                <dd className="font-mono font-medium text-slate-100 tabular-nums">
                                  {matchingGpuDetails.diskFreeGb !== null
                                    ? `${matchingGpuDetails.diskFreeGb} GB`
                                    : '—'}
                                </dd>
                              </div>
                              <div>
                                <dt className="text-slate-400">Encoder NVENC</dt>
                                <dd
                                  className={`font-medium ${
                                    matchingGpuDetails.nvencSupported === true
                                      ? 'text-emerald-300'
                                      : matchingGpuDetails.nvencSupported === false
                                        ? 'text-amber-300'
                                        : 'text-slate-300'
                                  }`}
                                >
                                  {matchingGpuDetails.nvencSupported === true
                                    ? 'Disponível'
                                    : matchingGpuDetails.nvencSupported === false
                                      ? 'Indisponível (CPU)'
                                      : '—'}
                                </dd>
                              </div>
                            </dl>

                            {matchingGpuDetails.activeProcesses.length > 0 && (
                              <div className="border-t border-indigo-300/[0.08] pt-2">
                                <p className="text-[11px] text-slate-400">Processos ativos na GPU:</p>
                                <ul className="mt-1 space-y-0.5 font-mono text-[11px] text-sky-200">
                                  {matchingGpuDetails.activeProcesses.map((proc) => (
                                    <li key={proc} className="truncate">
                                      • {proc}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}

                            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-indigo-300/[0.08] pt-2 text-[11px] text-slate-400">
                              <span>
                                No site do Colab: <strong className="text-slate-200">Ambiente de execução → Gerenciar sessões</strong>
                              </span>
                              <a
                                href={matchingGpuDetails.colabSiteUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 font-semibold text-sky-300 hover:text-sky-200"
                              >
                                Abrir no site do Colab
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            </div>
                          </div>
                        )}

                        {confirmDeleteRuntime === activeRuntime.name && (
                          <div className="rounded-lg border border-rose-400/40 bg-[#0A0E1C] p-3 text-xs space-y-2.5">
                            <p className="text-slate-200">
                              Tem certeza que deseja encerrar este runtime no Google Colab? Qualquer execução em andamento nessa GPU será interrompida.
                            </p>
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                disabled={colabBusy}
                                onClick={async () => {
                                  const target = confirmDeleteRuntime;
                                  setConfirmDeleteRuntime(null);
                                  if (target) await onDeleteRuntime(target);
                                }}
                                className="btn-danger-glow rounded-lg px-3 py-1.5 text-[11px] font-semibold text-white disabled:opacity-50"
                              >
                                Confirmar encerramento
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteRuntime(null)}
                                className="rounded-lg border border-white/[0.12] bg-[#141B29] px-3 py-1.5 text-[11px] font-medium text-slate-300 hover:text-white"
                              >
                                Cancelar
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    ) : colabInspect ? (
                      <div className="rounded-xl border border-indigo-300/[0.1] bg-[#060917] p-3.5 text-xs text-slate-300">
                        {colabInspect.eligibleGpus.length > 0 ? (
                          <div className="space-y-2">
                            <p className="font-medium text-slate-200">
                              Nenhum runtime ativo no momento. GPUs disponíveis na sua conta ({colabInspect.eligibleGpus.length}):
                            </p>
                            <div className="flex flex-wrap gap-1.5">
                              {colabInspect.eligibleGpus.slice(0, 6).map((spec, idx) => (
                                <span
                                  key={`${spec.variant}-${spec.accelerator}-${spec.shape}-${idx}`}
                                  className="rounded-md border border-sky-400/30 bg-sky-500/10 px-2 py-0.5 font-mono text-[11px] text-sky-200"
                                >
                                  {spec.accelerator}
                                </span>
                              ))}
                            </div>
                          </div>
                        ) : (
                          <p className="text-amber-300">
                            Nenhuma GPU gratuita disponível nesta conta neste instante. Tente novamente em instantes ou use o Worker Manual.
                          </p>
                        )}
                      </div>
                    ) : null}
                  </div>
                )}

                {colabError && (
                  <div className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-950/30 p-3 text-xs text-rose-300">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                    <span>{colabError}</span>
                  </div>
                )}
              </div>

              {workerStatus.connected && !activeRuntime && (
                <div
                  data-testid="connected-worker-gpu-card"
                  className="rounded-xl border border-emerald-400/30 bg-emerald-950/20 p-4 space-y-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Cpu className="h-4 w-4 shrink-0 text-emerald-400" />
                      <span className="font-semibold text-white truncate">
                        GPU Ativa via Worker: {workerStatus.gpuName || 'Google Colab GPU'}
                      </span>
                    </div>
                    <a
                      href={colabSiteUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 font-semibold text-sky-300 hover:text-sky-200"
                    >
                      Abrir no site do Colab
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-slate-300 tabular-nums">
                    {workerStatus.vramTotalMb ? (
                      <span>
                        VRAM: {activeJob?.vramUsedMb ?? 0} / {workerStatus.vramTotalMb} MB
                      </span>
                    ) : null}
                    {workerStatus.lastSeenAt ? (
                      <span>
                        Último sinal:{' '}
                        {new Date(workerStatus.lastSeenAt).toLocaleTimeString('pt-BR', {
                          hour12: false,
                        })}
                      </span>
                    ) : null}
                  </div>
                  <p className="text-[11px] text-slate-400">
                    Para gerenciar esta máquina diretamente no site do Colab, acesse{' '}
                    <strong className="text-slate-200">Ambiente de execução → Gerenciar sessões</strong>.
                  </p>
                </div>
              )}

              {activeJob &&
                (activeJob.status === 'running' ||
                  activeJob.queuedForWorker ||
                  activeJob.status === 'error' ||
                  activeJob.logs.length > 1) && (
                  <div
                    data-testid="colab-modal-live-run"
                    className="rounded-xl border border-sky-400/25 bg-[#070B1A]/95 p-4 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Terminal className="h-4 w-4 shrink-0 text-sky-400" />
                        <div className="min-w-0">
                          <p className="truncate text-xs font-semibold text-white">
                            Sincronização em tempo real · {activeJob.title}
                          </p>
                          <p className="truncate text-[11px] text-slate-400">
                            {activeJob.status === 'error'
                              ? activeJob.errorMessage || 'Erro na execução'
                              : activeJob.queuedForWorker
                                ? 'Aguardando o Worker do Colab assumir a tarefa...'
                                : getStageLabel(activeJob.stage)}
                          </p>
                        </div>
                      </div>
                      <span className="font-mono text-xs font-semibold text-sky-300 tabular-nums">
                        {activeJob.progressPercent.toFixed(1)}%
                      </span>
                    </div>

                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#040712] ring-1 ring-indigo-300/[0.12]">
                      <div
                        className={`h-full transition-all duration-300 ${
                          activeJob.status === 'error'
                            ? 'bg-rose-500'
                            : activeJob.status === 'completed'
                              ? 'bg-emerald-400'
                              : 'bg-gradient-to-r from-indigo-500 via-sky-400 to-cyan-300'
                        }`}
                        style={{ width: `${Math.max(0, Math.min(100, activeJob.progressPercent))}%` }}
                      />
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono text-slate-300 tabular-nums">
                      <span>GPU: {activeJob.gpuName || activeRuntime?.accelerator || 'Aguardando'}</span>
                      {activeJob.vramTotalMb ? (
                        <span>
                          VRAM: {activeJob.vramUsedMb ?? 0}/{activeJob.vramTotalMb} MB
                        </span>
                      ) : null}
                      <span>
                        Quadros: {activeJob.currentFrame.toLocaleString('pt-BR')}/
                        {activeJob.totalTargetFrames.toLocaleString('pt-BR')}
                      </span>
                      <span>
                        Velocidade: {activeJob.processingFps > 0 ? `${activeJob.processingFps.toFixed(1)} fps` : '—'}
                      </span>
                      <span>ETA: {formatEta(activeJob.etaSeconds)}</span>
                    </div>

                    <div
                      ref={modalLogsRef}
                      className="max-h-36 overflow-y-auto rounded-lg border border-indigo-300/[0.1] bg-[#040712] p-3 font-mono text-[11px] leading-relaxed"
                    >
                      {activeJob.logs.length === 0 ? (
                        <p className="text-slate-500">Aguardando saída do Google Colab...</p>
                      ) : (
                        <ul className="space-y-1">
                          {activeJob.logs.slice(-40).map((entry) => {
                            const t = new Date(entry.timestamp).toLocaleTimeString('pt-BR', {
                              hour12: false,
                            });
                            return (
                              <li key={entry.id} className="flex items-start gap-2">
                                <span className="shrink-0 text-slate-500 tabular-nums">{t}</span>
                                <span
                                  className={
                                    entry.level === 'error'
                                      ? 'text-rose-300'
                                      : entry.level === 'warn'
                                        ? 'text-amber-300'
                                        : entry.level === 'success'
                                          ? 'text-emerald-300'
                                          : 'text-slate-300'
                                  }
                                >
                                  {entry.message}
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  </div>
                )}

              <div className="rounded-lg border border-white/[0.07] bg-[#080B11] p-3.5 space-y-2.5">
                <div className="flex items-center gap-2 text-xs font-medium text-slate-200">
                  <Globe className="h-3.5 w-3.5 text-sky-400" />
                  <span>Servidor alcançável pelo Google Colab</span>
                </div>
                <p className="text-[11px] leading-relaxed text-slate-400">
                  A execução automática usa <span className="font-mono text-sky-300">{effectiveAutoTargetUrl}</span> para baixar seu vídeo e enviar o resultado de volta. Se estiver usando um túnel público personalizado, adicione a URL abaixo:
                </p>
                <form onSubmit={handleAddExtraUrl} className="flex gap-2">
                  <input
                    type="url"
                    value={customUrlInput}
                    onChange={(e) => setCustomUrlInput(e.target.value)}
                    placeholder="Adicionar URL pública (ex.: https://fluxo-frame.onrender.com)"
                    className="min-w-0 flex-1 rounded-md border border-white/[0.08] bg-[#0E131D] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/70 focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-[#141B29] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-sky-400/60 hover:text-white shrink-0"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Adicionar
                  </button>
                </form>
              </div>
            </>
          ) : (
            <>
              <ol className="space-y-2 text-xs text-slate-300 leading-relaxed">
                <li>
                  <span className="font-semibold text-sky-400">1.</span> Baixe o arquivo{' '}
                  <span className="font-mono text-white">.ipynb</span> abaixo e abra no{' '}
                  <span className="text-white">Google Colab</span> (ou cole o código em um novo notebook).
                </li>
                <li>
                  <span className="font-semibold text-sky-400">2.</span> Ative a GPU em{' '}
                  <span className="text-white">Ambiente de execução → Alterar o tipo → T4 GPU</span>.
                </li>
                <li>
                  <span className="font-semibold text-sky-400">3.</span> Dê <span className="text-white">Play</span> uma vez e volte para o site — todo o resto é feito aqui.
                </li>
              </ol>

              {manualMode === 'worker' && (
                <div className="rounded-lg border border-white/[0.07] bg-[#080B11] p-3.5 space-y-2.5">
                  <div className="flex items-center gap-2 text-xs font-medium text-slate-200">
                    <Globe className="h-3.5 w-3.5 text-sky-400" />
                    <span>Sites incluídos neste Worker ({combinedUrls.length})</span>
                  </div>
                  <ul className="space-y-1 font-mono text-[11px] text-slate-400">
                    {combinedUrls.map((u) => (
                      <li key={u} className="truncate">
                        • {u}
                      </li>
                    ))}
                  </ul>
                  <form onSubmit={handleAddExtraUrl} className="flex gap-2 pt-1">
                    <input
                      type="url"
                      value={customUrlInput}
                      onChange={(e) => setCustomUrlInput(e.target.value)}
                      placeholder="Adicionar outra URL (ex.: túnel ou domínio)"
                      className="min-w-0 flex-1 rounded-md border border-white/[0.08] bg-[#0E131D] px-2.5 py-1.5 text-xs text-white placeholder:text-slate-500 focus:border-sky-500/70 focus:outline-none"
                    />
                    <button
                      type="submit"
                      className="inline-flex items-center gap-1 rounded-md border border-white/[0.1] bg-[#141B29] px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:border-sky-400/60 hover:text-white shrink-0"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Adicionar
                    </button>
                  </form>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleDownloadNotebook}
                  className="btn-indigo-glow inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all whitespace-nowrap shrink-0"
                >
                  <Download className="h-3.5 w-3.5" />
                  {manualMode === 'worker' ? 'Baixar Worker (.ipynb)' : 'Baixar desta Tarefa (.ipynb)'}
                </button>
                <a
                  href="https://colab.research.google.com/#create=true"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 rounded-lg border border-white/[0.1] bg-[#080B11] px-4 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-white/25 hover:text-white whitespace-nowrap shrink-0"
                >
                  Abrir Google Colab
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.1] bg-[#080B11] px-3.5 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-white/25 hover:text-white whitespace-nowrap shrink-0"
                >
                  {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? 'Copiado!' : 'Copiar Código'}
                </button>
              </div>

              <div className="rounded-lg border border-white/[0.07] bg-[#070A10] overflow-hidden">
                <div className="flex items-center justify-between border-b border-white/[0.07] bg-[#0B0F17] px-3 py-2">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setManualMode('worker')}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                        manualMode === 'worker' ? 'bg-[#161E2E] text-white' : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      Worker Contínuo (Recomendado)
                    </button>
                    {activeJob && (
                      <button
                        type="button"
                        onClick={() => setManualMode('single')}
                        className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                          manualMode === 'single' ? 'bg-[#161E2E] text-white' : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        Apenas este vídeo
                      </button>
                    )}
                  </div>
                </div>
                <pre className="max-h-56 overflow-auto p-3.5 font-mono text-[11px] leading-relaxed text-slate-400">
                  <code>{code}</code>
                </pre>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
