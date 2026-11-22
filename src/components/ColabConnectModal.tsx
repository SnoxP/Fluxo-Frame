import React, { useMemo, useState } from 'react';
import { Check, Copy, Download, ExternalLink, Globe, Plus, Radio, X } from 'lucide-react';
import type { VideoJob, WorkerStatus } from '../types/interpolation';
import {
  buildColabNotebook,
  buildColabSnippet,
  buildColabWorkerNotebook,
  buildColabWorkerSnippet,
  normalizeWorkerBaseUrls,
} from '../utils/interpolation';

interface ColabConnectModalProps {
  open: boolean;
  onClose: () => void;
  publicBaseUrl: string;
  knownBaseUrls?: string[];
  workerStatus: WorkerStatus;
  workerToken: string;
  activeJob: VideoJob | null;
}

export const ColabConnectModal: React.FC<ColabConnectModalProps> = ({
  open,
  onClose,
  publicBaseUrl,
  knownBaseUrls = [],
  workerStatus,
  workerToken,
  activeJob,
}) => {
  const [mode, setMode] = useState<'worker' | 'single'>('worker');
  const [copied, setCopied] = useState(false);
  const [customUrlInput, setCustomUrlInput] = useState('');
  const [extraUrls, setExtraUrls] = useState<string[]>([]);

  const combinedUrls = useMemo(
    () => normalizeWorkerBaseUrls(publicBaseUrl, [...knownBaseUrls, ...extraUrls]),
    [publicBaseUrl, knownBaseUrls, extraUrls]
  );

  if (!open) return null;

  const code =
    mode === 'worker' || !activeJob
      ? buildColabWorkerSnippet(publicBaseUrl, workerToken, combinedUrls)
      : buildColabSnippet(activeJob, publicBaseUrl);

  const notebookDownloadName =
    mode === 'worker' || !activeJob
      ? 'FluxoFrame_Worker_Colab.ipynb'
      : `FluxoFrame_${activeJob.id}.ipynb`;

  const handleAddExtraUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = customUrlInput.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s"']+$/i.test(cleaned)) return;
    setExtraUrls((prev) => (prev.includes(cleaned) ? prev : [...prev, cleaned]));
    setCustomUrlInput('');
  };

  const handleDownloadNotebook = () => {
    const content =
      mode === 'worker' || !activeJob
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

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4"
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
                workerStatus.connected ? 'text-emerald-400' : 'text-slate-400'
              }`}
            >
              <Radio className="h-3.5 w-3.5" />
              {workerStatus.connected
                ? `Conectado (${workerStatus.gpuName || 'GPU'})`
                : 'Aguardando conexão'}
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

        <div className="space-y-5 p-6">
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

          {mode === 'worker' && (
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
              {mode === 'worker' ? 'Baixar Worker (.ipynb)' : 'Baixar desta Tarefa (.ipynb)'}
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
                  onClick={() => setMode('worker')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    mode === 'worker' ? 'bg-[#161E2E] text-white' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Worker Contínuo (Recomendado)
                </button>
                {activeJob && (
                  <button
                    type="button"
                    onClick={() => setMode('single')}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                      mode === 'single' ? 'bg-[#161E2E] text-white' : 'text-slate-400 hover:text-slate-200'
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
        </div>
      </div>
    </div>
  );
};
