import React, { useEffect, useMemo, useRef, useState } from 'react';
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
import { getStatusLabel, isGifFileName } from '../utils/interpolation';
import {
  HISTORY_GRID_MODES,
  type HistoryGridMode,
  extractFirstFrameFromUrl,
  fetchDriveThumbnailUrl,
  getCachedJobThumbnailBlob,
  getHistoryGridConfig,
  normalizeHistoryGridMode,
  onThumbnailCacheUpdated,
  saveJobThumbnailBlob,
} from '../utils/videoThumbnails';

interface JobSidebarProps {
  jobs: VideoJob[];
  activeJobId: string | null;
  isLoggedIn: boolean;
  authResolved?: boolean;
  googleAccessToken?: string | null;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onSelectJob: (jobId: string) => void;
  onDeleteJob: (jobId: string) => Promise<void>;
  onOpenNewModal: () => void;
  onGoogleConnect: () => void;
}

type StatusFilter = 'all' | 'active' | 'completed';

const HISTORY_GRID_STORAGE_KEY = 'fluxoframe_history_grid';

interface CachedThumbEntry {
  url: string;
  revocable: boolean;
}

function readStoredGridMode(): HistoryGridMode {
  if (typeof window === 'undefined') return '1x1';
  try {
    return normalizeHistoryGridMode(window.localStorage.getItem(HISTORY_GRID_STORAGE_KEY));
  } catch {
    return '1x1';
  }
}

export const JobSidebar: React.FC<JobSidebarProps> = ({
  jobs,
  activeJobId,
  isLoggedIn,
  authResolved = true,
  googleAccessToken = null,
  mobileOpen,
  onCloseMobile,
  onSelectJob,
  onDeleteJob,
  onOpenNewModal,
  onGoogleConnect,
}) => {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [gridMode, setGridMode] = useState<HistoryGridMode>(readStoredGridMode);
  const [thumbMap, setThumbMap] = useState<Record<string, string>>({});

  const thumbEntriesRef = useRef<Map<string, CachedThumbEntry>>(new Map());
  const attemptedResolveRef = useRef<Set<string>>(new Set());

  const gridLayout = useMemo(() => getHistoryGridConfig(gridMode), [gridMode]);

  const handleChangeGridMode = (nextMode: HistoryGridMode) => {
    setGridMode(nextMode);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(HISTORY_GRID_STORAGE_KEY, nextMode);
      } catch {
        // Ignore storage quota errors
      }
    }
  };

  // Cleanup all object URLs on unmount
  useEffect(() => {
    const entries = thumbEntriesRef.current;
    return () => {
      for (const entry of entries.values()) {
        if (entry.revocable) {
          URL.revokeObjectURL(entry.url);
        }
      }
      entries.clear();
    };
  }, []);

  // Refresh immediately when captureAndCacheFirstFrame writes a new blob into IndexedDB
  useEffect(() => {
    return onThumbnailCacheUpdated((updatedJobId) => {
      void (async () => {
        const blob = await getCachedJobThumbnailBlob(updatedJobId);
        if (!blob) return;
        const prev = thumbEntriesRef.current.get(updatedJobId);
        if (prev?.revocable) {
          URL.revokeObjectURL(prev.url);
        }
        const nextUrl = URL.createObjectURL(blob);
        thumbEntriesRef.current.set(updatedJobId, { url: nextUrl, revocable: true });
        setThumbMap((curr) => ({ ...curr, [updatedJobId]: nextUrl }));
      })();
    });
  }, []);

  const jobMediaSignature = useMemo(
    () =>
      jobs
        .map(
          (j) =>
            `${j.id}:${j.hasUploadedSource ? 1 : 0}:${j.hasUploadedResult ? 1 : 0}:${
              j.resultDriveFileId || ''
            }:${j.sourceDriveFileId || ''}:${j.resultUrl || ''}:${j.sourceUrl || ''}`
        )
        .join('|'),
    [jobs]
  );

  // Hydrate cached thumbnails from IndexedDB and sequentially resolve uncached ones
  useEffect(() => {
    let cancelled = false;

    const activeIds = new Set(jobs.map((j) => j.id));
    let removedAny = false;
    for (const [id, entry] of thumbEntriesRef.current.entries()) {
      if (!activeIds.has(id)) {
        if (entry.revocable) {
          URL.revokeObjectURL(entry.url);
        }
        thumbEntriesRef.current.delete(id);
        removedAny = true;
      }
    }
    if (removedAny) {
      const nextSnapshot: Record<string, string> = {};
      for (const [id, entry] of thumbEntriesRef.current.entries()) {
        nextSnapshot[id] = entry.url;
      }
      setThumbMap(nextSnapshot);
    }

    if (jobs.length === 0) return () => {};

    const resolveThumbnails = async () => {
      // 1. Hydrate from local IndexedDB first (zero network)
      const uncached: VideoJob[] = [];
      for (const job of jobs) {
        if (cancelled) return;
        const cachedEntry = thumbEntriesRef.current.get(job.id);
        if (cachedEntry?.revocable) continue;

        const blob = await getCachedJobThumbnailBlob(job.id);
        if (cancelled) return;
        if (blob) {
          if (cachedEntry?.revocable) {
            URL.revokeObjectURL(cachedEntry.url);
          }
          const objUrl = URL.createObjectURL(blob);
          thumbEntriesRef.current.set(job.id, { url: objUrl, revocable: true });
          setThumbMap((curr) => ({ ...curr, [job.id]: objUrl }));
        } else if (!cachedEntry) {
          uncached.push(job);
        }
      }

      // 2. Sequentially fetch Drive thumbnailLink or extract first frame from server media URL
      for (const job of uncached.slice(0, 24)) {
        if (cancelled) return;
        const attemptKey = `${job.id}:${googleAccessToken ? '1' : '0'}:${
          job.resultDriveFileId || job.sourceDriveFileId || job.resultUrl || job.sourceUrl || ''
        }`;
        if (attemptedResolveRef.current.has(attemptKey)) continue;
        attemptedResolveRef.current.add(attemptKey);

        const driveFileId = job.resultDriveFileId || job.sourceDriveFileId;
        if (driveFileId && googleAccessToken) {
          const driveThumb = await fetchDriveThumbnailUrl(driveFileId, googleAccessToken);
          if (cancelled) return;
          if (driveThumb) {
            thumbEntriesRef.current.set(job.id, { url: driveThumb, revocable: false });
            setThumbMap((curr) =>
              curr[job.id] ? curr : { ...curr, [job.id]: driveThumb }
            );
            continue;
          }
        }

        const rawMediaUrl = job.resultUrl || job.sourceUrl;
        if (rawMediaUrl) {
          const isGif =
            (job.resultUrl ? job.codec === 'gif' : false) || isGifFileName(job.fileName);
          const sep = rawMediaUrl.includes('?') ? '&' : '?';
          const authedUrl = job.token
            ? `${rawMediaUrl}${sep}token=${encodeURIComponent(job.token)}`
            : rawMediaUrl;
          const extractedBlob = await extractFirstFrameFromUrl(authedUrl, isGif);
          if (cancelled) return;
          if (extractedBlob) {
            await saveJobThumbnailBlob(job.id, extractedBlob);
          }
        }
      }
    };

    void resolveThumbnails();
    return () => {
      cancelled = true;
    };
  }, [jobs, jobMediaSignature, googleAccessToken]);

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
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="truncate text-xs font-semibold tracking-tight text-slate-200">
              Histórico
            </span>
            {isLoggedIn && (
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-indigo-300/80 tabular-nums shrink-0">
                <History className="h-3 w-3 text-indigo-400/80" aria-hidden="true" />
                {jobs.length}
              </span>
            )}
          </div>

          <div
            role="group"
            aria-label="Layout de grade do histórico"
            data-testid="history-grid-switcher"
            className="inline-flex items-center rounded-lg border border-indigo-300/[0.14] bg-[#0B1022]/90 p-0.5 gap-0.5 shrink-0"
          >
            {HISTORY_GRID_MODES.map((mode) => {
              const cfg = getHistoryGridConfig(mode);
              const selected = gridMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={selected}
                  aria-label={`Grade ${cfg.label}`}
                  title={`Visualizar histórico em ${cfg.label}`}
                  onClick={() => handleChangeGridMode(mode)}
                  className={`rounded-md px-2 py-1 font-mono text-[10px] font-semibold transition-all whitespace-nowrap ${
                    selected
                      ? 'btn-indigo-glow text-white'
                      : 'text-slate-400 hover:bg-white/[0.05] hover:text-slate-200'
                  }`}
                >
                  {cfg.label}
                </button>
              );
            })}
          </div>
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

      <nav aria-label="Histórico de vídeos recentes" className="flex-1 overflow-y-auto p-3.5">
        {!authResolved ? (
          <div className={gridLayout.gridClass}>
            <div className="aspect-video rounded-xl border border-indigo-300/[0.08] bg-[#0B1022]/60 animate-pulse" />
            <div className="aspect-video rounded-xl border border-indigo-300/[0.08] bg-[#0B1022]/40 animate-pulse" />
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
          <div
            data-testid="history-grid"
            data-grid-mode={gridMode}
            className={gridLayout.gridClass}
          >
            {filteredJobs.map((job) => {
              const isActive = job.id === activeJobId;
              const thumbUrl = thumbMap[job.id];
              const isCompact3 = gridMode === '3x3';
              const isGrid2 = gridMode === '2x2';

              const statusColorCls =
                job.status === 'completed'
                  ? 'text-emerald-400'
                  : job.status === 'running'
                    ? 'text-sky-400'
                    : job.status === 'error'
                      ? 'text-rose-400'
                      : 'text-amber-300';

              return (
                <div
                  key={job.id}
                  data-testid="history-card"
                  className={`group relative overflow-hidden rounded-xl border transition-all ${
                    isActive
                      ? 'border-indigo-400/60 bg-indigo-500/15 text-white shadow-[0_0_22px_-8px_rgba(99,102,241,0.65)]'
                      : 'border-indigo-300/[0.1] bg-[#0B1022]/75 text-slate-300 hover:border-indigo-300/30 hover:bg-[#101833]/85'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      onSelectJob(job.id);
                      onCloseMobile();
                    }}
                    className="block w-full text-left focus-visible:outline-2 focus-visible:outline-indigo-400 rounded-xl"
                  >
                    {/* First-Frame Video Thumbnail (16:9) */}
                    <div className="relative aspect-video w-full overflow-hidden bg-[#060916]">
                      {thumbUrl ? (
                        <img
                          src={thumbUrl}
                          alt={`Primeiro frame de ${job.title}`}
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-[#0A1024] via-[#090F20] to-[#060915]">
                          <Film
                            className={`${isCompact3 ? 'h-4 w-4' : 'h-5 w-5'} text-indigo-300/45`}
                            aria-hidden="true"
                          />
                        </div>
                      )}
                      <div
                        className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/80 via-black/15 to-transparent"
                        aria-hidden="true"
                      />

                      <span
                        className={`pointer-events-none absolute left-1.5 top-1.5 rounded bg-black/75 font-mono font-semibold text-slate-100 tabular-nums backdrop-blur-sm ${
                          isCompact3 ? 'px-1 py-0.5 text-[9px]' : 'px-1.5 py-0.5 text-[10px]'
                        }`}
                      >
                        {job.targetFps}fps
                      </span>

                      <span
                        className={`pointer-events-none absolute bottom-1.5 left-1.5 inline-flex items-center gap-1 rounded bg-black/75 font-medium backdrop-blur-sm ${statusColorCls} ${
                          isCompact3 ? 'px-1 py-0.5 text-[9px]' : 'px-1.5 py-0.5 text-[10px]'
                        }`}
                      >
                        {job.status === 'running' && (
                          <span
                            className="h-1.5 w-1.5 rounded-full bg-sky-400 shadow-[0_0_6px_rgba(56,189,248,0.85)]"
                            aria-hidden="true"
                          />
                        )}
                        {job.status === 'completed' && (
                          <CheckCircle2 className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                        )}
                        {job.status === 'waiting_colab' && (
                          <Clock className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                        )}
                        {job.status === 'error' && (
                          <AlertCircle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                        )}
                        {job.status === 'running'
                          ? `${Math.round(job.progressPercent)}%`
                          : isCompact3
                            ? `${job.multiplier}x`
                            : getStatusLabel(job.status)}
                      </span>
                    </div>

                    {/* Metadata */}
                    <div className={isCompact3 ? 'px-1.5 py-1.5' : isGrid2 ? 'px-2.5 py-2' : 'px-3 py-2'}>
                      <p
                        className={`truncate font-semibold text-inherit ${
                          isCompact3 ? 'text-[10px]' : isGrid2 ? 'text-[11px]' : 'text-xs'
                        }`}
                      >
                        {job.title}
                      </p>
                      {!isCompact3 && (
                        <p className="mt-0.5 truncate font-mono text-[10px] text-slate-400 tabular-nums">
                          {job.sourceFps}→{job.targetFps} fps · {job.multiplier}x
                        </p>
                      )}
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => onDeleteJob(job.id)}
                    aria-label={`Excluir ${job.title}`}
                    className={`absolute top-1.5 right-1.5 z-10 rounded-lg bg-black/75 text-slate-300 opacity-0 backdrop-blur-sm transition-all hover:bg-rose-500 hover:text-white group-hover:opacity-100 focus:opacity-100 ${
                      isCompact3 ? 'p-1' : 'p-1.5'
                    }`}
                  >
                    <Trash2 className={isCompact3 ? 'h-3 w-3' : 'h-3.5 w-3.5'} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </nav>
    </div>
  );

  return (
    <>
      {/* Desktop sidebar */}
      <aside className={`hidden lg:block lg:shrink-0 transition-[width] duration-200 ${gridLayout.sidebarWidthClass}`}>
        {content}
      </aside>

      {/* Mobile drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/75"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside
            className={`relative z-10 max-w-[92vw] ${
              gridMode === '3x3'
                ? 'w-[348px]'
                : gridMode === '2x2'
                  ? 'w-[320px]'
                  : 'w-[288px]'
            }`}
          >
            {content}
          </aside>
        </div>
      )}
    </>
  );
};
