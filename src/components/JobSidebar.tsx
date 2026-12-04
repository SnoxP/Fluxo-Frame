import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Film,
  History,
  Lock,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { VideoJob } from '../types/interpolation';
import { getStatusLabel } from '../utils/interpolation';

interface JobSidebarProps {
  jobs: VideoJob[];
  activeJobId: string | null;
  isLoggedIn: boolean;
  authResolved?: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectJob: (jobId: string) => void;
  onDeleteJob: (jobId: string) => Promise<void>;
  onOpenNewModal: () => void;
  onGoogleConnect: () => void;
}

type StatusFilter = 'all' | 'active' | 'completed';

export const JobSidebar: React.FC<JobSidebarProps> = ({
  jobs,
  activeJobId,
  isLoggedIn,
  authResolved = true,
  mobileOpen,
  onCloseMobile,
  onSelectJob,
  onDeleteJob,
  onOpenNewModal,
  onGoogleConnect,
}) => {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');

  const filteredJobs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return jobs.filter((job) => {
      const matchesFilter =
        filter === 'all' ||
        (filter === 'active' && (job.status === 'running' || job.status === 'waiting_colab')) ||
        (filter === 'completed' && job.status === 'completed');
      if (!matchesFilter) return false;
      if (!q) return true;
      return (
        job.title.toLowerCase().includes(q) ||
        job.fileName.toLowerCase().includes(q) ||
        job.engine.toLowerCase().includes(q)
      );
    });
  }, [jobs, query, filter]);

  const content = (
    <div className="sidebar-ambient-bg flex h-full flex-col border-r border-indigo-300/[0.1]">
      <div className="flex h-16 items-center justify-between border-b border-indigo-300/[0.08] px-5 shrink-0">
        <a
          href="/"
          className="flex items-center gap-2.5 font-display text-[17px] font-bold tracking-tight text-white whitespace-nowrap shrink-0"
        >
          <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500 via-indigo-500 to-blue-500 text-white shadow-[0_0_18px_rgba(124,58,237,0.65)] ring-1 ring-white/20">
            <svg viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
              <rect x="2.5" y="4" width="15" height="12" rx="2.2" />
              <polygon points="8.5,7.5 13,10 8.5,12.5" fill="currentColor" stroke="none" />
            </svg>
          </span>
          <span>
            Fluxo
            <span className="bg-gradient-to-r from-indigo-300 via-violet-300 to-sky-300 bg-clip-text text-transparent">
              Frame
            </span>
          </span>
        </a>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Fechar menu lateral"
          className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-white/[0.07] hover:text-white lg:hidden"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="space-y-3 border-b border-indigo-300/[0.08] p-4 shrink-0">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold tracking-tight text-slate-200">
            Histórico · Vídeos Recentes
          </span>
          {isLoggedIn && (
            <span className="inline-flex items-center gap-1 font-mono text-xs text-indigo-300/80 tabular-nums">
              <History className="h-3.5 w-3.5 text-indigo-400/80" aria-hidden="true" />
              {jobs.length}
            </span>
          )}
        </div>

        {isLoggedIn && (
          <>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
              <label htmlFor="sidebar-search" className="sr-only">
                Buscar vídeo no histórico
              </label>
              <input
                id="sidebar-search"
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Buscar no histórico..."
                className="w-full rounded-xl border border-indigo-300/[0.12] bg-[#0B1022]/85 py-2 pl-8.5 pr-3 text-xs text-slate-100 placeholder:text-slate-500 transition-colors focus:border-indigo-400/70 focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { key: 'all', label: 'Todos' },
                  { key: 'active', label: 'Ativos' },
                  { key: 'completed', label: 'Prontos' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setFilter(tab.key)}
                  className={`rounded-full py-1.5 text-[11px] font-semibold transition-all whitespace-nowrap ${
                    filter === tab.key
                      ? 'btn-indigo-glow text-white'
                      : 'border border-indigo-300/[0.12] bg-white/[0.03] text-slate-300 hover:border-indigo-300/30 hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => {
                onOpenNewModal();
                onCloseMobile();
              }}
              className="btn-indigo-glow inline-flex w-full items-center justify-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all whitespace-nowrap focus-visible:outline-2 focus-visible:outline-indigo-400"
            >
              <Plus className="h-3.5 w-3.5" />
              Novo Vídeo
            </button>
          </>
        )}
      </div>

      <nav aria-label="Histórico de vídeos recentes" className="flex-1 overflow-y-auto p-3.5 space-y-2">
        {!authResolved ? (
          <div className="space-y-2.5">
            <div className="h-16 rounded-2xl border border-indigo-300/[0.08] bg-[#0B1022]/60 animate-pulse" />
            <div className="h-16 rounded-2xl border border-indigo-300/[0.08] bg-[#0B1022]/40 animate-pulse" />
          </div>
        ) : !isLoggedIn ? (
          <div
            data-testid="sidebar-login-required"
            className="flex flex-col items-center justify-center rounded-2xl border border-indigo-300/[0.12] bg-[#0B1022]/70 px-4 py-10 text-center"
          >
            <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-500/12 border border-indigo-400/25 text-indigo-300 shadow-[0_0_24px_-6px_rgba(99,102,241,0.55)]">
              <Lock className="h-5 w-5" />
            </div>
            <p className="mt-4 text-xs font-semibold text-white">
              Entre para ver seu histórico
            </p>
            <p className="mt-1.5 text-[11px] text-slate-400 leading-relaxed">
              O histórico de vídeos aparece apenas quando você está conectado na sua conta Google.
            </p>
            <button
              type="button"
              data-testid="sidebar-google-login-btn"
              onClick={() => {
                onCloseMobile();
                onGoogleConnect();
              }}
              className="btn-indigo-glow mt-5 inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition-all whitespace-nowrap"
            >
              Conectar com Google
            </button>
          </div>
        ) : filteredJobs.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-2xl border border-indigo-300/[0.1] bg-[#0B1022]/65 px-4 py-10 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-500/12 border border-indigo-400/25 text-indigo-300 shadow-[0_0_24px_-6px_rgba(99,102,241,0.55)]">
              <Film className="h-5 w-5" />
            </div>
            <p className="mt-4 text-xs font-semibold text-white">
              {jobs.length === 0 ? 'Nenhum vídeo no histórico ainda.' : 'Nenhum vídeo corresponde ao filtro.'}
            </p>
            <p className="mt-1.5 text-[11px] text-slate-400 leading-relaxed">
              {jobs.length === 0
                ? 'Salve vídeos processados para acessá-los aqui.'
                : 'Tente limpar a busca ou trocar o filtro acima.'}
            </p>
            <button
              type="button"
              onClick={
                jobs.length === 0
                  ? onOpenNewModal
                  : () => {
                      setQuery('');
                      setFilter('all');
                    }
              }
              className="btn-indigo-glow mt-5 inline-flex w-full items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition-all whitespace-nowrap"
            >
              {jobs.length === 0 && <Plus className="h-3.5 w-3.5" />}
              {jobs.length === 0 ? 'Adicionar primeiro vídeo' : 'Limpar filtros'}
            </button>
          </div>
        ) : (
          filteredJobs.map((job) => {
            const isActive = job.id === activeJobId;
            return (
              <div
                key={job.id}
                className={`group flex items-center gap-1 rounded-xl border transition-all ${
                  isActive
                    ? 'border-indigo-400/40 bg-indigo-500/15 text-white shadow-[0_0_22px_-8px_rgba(99,102,241,0.55)]'
                    : 'border-transparent bg-white/[0.02] text-slate-300 hover:border-indigo-300/[0.12] hover:bg-white/[0.04]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    onSelectJob(job.id);
                    onCloseMobile();
                  }}
                  className="flex-1 min-w-0 px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-indigo-400 rounded-xl"
                >
                  <p className="truncate text-xs font-semibold text-inherit">{job.title}</p>
                  <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-slate-400 tabular-nums">
                    <span className="whitespace-nowrap">
                      {job.sourceFps}→{job.targetFps} fps · {job.multiplier}x
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 whitespace-nowrap shrink-0 ${
                        job.status === 'completed'
                          ? 'text-emerald-400'
                          : job.status === 'running'
                            ? 'text-sky-400'
                            : job.status === 'error'
                              ? 'text-rose-400'
                              : 'text-amber-300'
                      }`}
                    >
                      {job.status === 'running' && (
                        <span className="h-1.5 w-1.5 rounded-full bg-sky-400 shadow-[0_0_6px_rgba(56,189,248,0.85)]" aria-hidden="true" />
                      )}
                      {job.status === 'completed' && <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />}
                      {job.status === 'waiting_colab' && <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />}
                      {job.status === 'error' && <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />}
                      {job.status === 'running'
                        ? `${Math.round(job.progressPercent)}%`
                        : getStatusLabel(job.status)}
                    </span>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => onDeleteJob(job.id)}
                  aria-label={`Excluir ${job.title}`}
                  className="mr-1.5 rounded-lg p-1.5 text-slate-500 opacity-0 transition-opacity hover:bg-white/[0.08] hover:text-rose-400 group-hover:opacity-100 focus:opacity-100"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })
        )}
      </nav>
    </div>
  );

  return (
    <>
      {/* Desktop sidebar */}
      <aside className="hidden lg:block lg:w-[276px] lg:shrink-0">{content}</aside>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/75"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-[276px] max-w-[85vw]">{content}</aside>
        </div>
      )}
    </>
  );
};
