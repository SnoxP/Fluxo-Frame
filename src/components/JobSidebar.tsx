import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Film,
  GripVertical,
  History,
  LayoutGrid,
  Lock,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { JobStatus, VideoJob } from '../types/interpolation';
import { isJobEffectivelyCompleted } from '../utils/firestoreDocHelpers';
import { formatMultiplierLabel, getStatusLabel, isGifFileName } from '../utils/interpolation';
import { usePointerGridDrag } from '../hooks/usePointerGridDrag';
import {
  mergeOrderedIds,
  moveItemByOffset,
  readOrderFromStorage,
  reorderSubsetIds,
  writeOrderToStorage,
} from '../utils/reorderOrder';
import { DragPreviewOverlay } from './DragPreviewOverlay';
import {
  type DriveFileThumbMeta,
  HISTORY_GRID_MODES,
  type HistoryGridMode,
  extractFirstFrameFromDriveFile,
  extractFirstFrameFromUrl,
  fetchDriveFileThumbMeta,
  getCachedJobThumbnailBlob,
  getHistoryGridConfig,
  isGifResultMedia,
  normalizeHistoryGridMode,
  onThumbnailCacheUpdated,
  pickDriveThumbnailCandidates,
  saveJobThumbnailBlob,
} from '../utils/videoThumbnails';

interface JobSidebarProps {
  jobs: VideoJob[];
  activeJobId: string | null;
  activeRoute: '/' | '/biblioteca';
  libraryCount?: number;
  isLoggedIn: boolean;
  authResolved?: boolean;
  googleAccessToken?: string | null;
  colabBusy?: boolean;
  colabError?: string | null;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onNavigateStudio: () => void;
  onNavigateLibrary: () => void;
  onSelectJob: (jobId: string) => void;
  onDeleteJob: (jobId: string) => Promise<void>;
  onOpenNewModal: () => void;
  onGoogleConnect: () => void;
  onCancelGoogleConnect?: () => void;
}

type StatusFilter = 'all' | 'active' | 'completed';

const HISTORY_GRID_STORAGE_KEY = 'fluxoframe_history_grid';
const HISTORY_ORDER_STORAGE_KEY = 'fluxoframe_history_order';

interface CachedThumbEntry {
  url: string;
  revocable: boolean;
}

function scheduleRevokeUrl(url: string): void {
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked URL
    }
  }, 1500);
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
  activeRoute,
  libraryCount = 0,
  isLoggedIn,
  authResolved = true,
  googleAccessToken = null,
  colabBusy = false,
  colabError = null,
  mobileOpen,
  onCloseMobile,
  onNavigateStudio,
  onNavigateLibrary,
  onSelectJob,
  onDeleteJob,
  onOpenNewModal,
  onGoogleConnect,
  onCancelGoogleConnect,
}) => {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [gridMode, setGridMode] = useState<HistoryGridMode>(readStoredGridMode);
  const [customOrderIds, setCustomOrderIds] = useState<string[]>(() =>
    readOrderFromStorage(HISTORY_ORDER_STORAGE_KEY)
  );
  const [thumbMap, setThumbMap] = useState<Record<string, string>>({});

  const jobsRef = useRef<VideoJob[]>(jobs);
  jobsRef.current = jobs;
  const thumbEntriesRef = useRef<Map<string, CachedThumbEntry>>(new Map());
  const attemptedResolveRef = useRef<Set<string>>(new Set());
  const failedExternalUrlsRef = useRef<Set<string>>(new Set());
  const inFlightFallbackIdsRef = useRef<Set<string>>(new Set());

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

  // Refresh immediately when a thumbnail belonging to a visible history job (or its Drive file) is cached
  useEffect(() => {
    return onThumbnailCacheUpdated((updatedKey) => {
      const currentJobs = jobsRef.current;
      const matchedJobs = currentJobs.filter(
        (j) =>
          j.id === updatedKey ||
          (j.resultDriveFileId && `drive_${j.resultDriveFileId}` === updatedKey) ||
          (!j.resultDriveFileId && j.sourceDriveFileId && `drive_${j.sourceDriveFileId}` === updatedKey)
      );
      if (matchedJobs.length === 0) return;
      void (async () => {
        const blob = await getCachedJobThumbnailBlob(updatedKey);
        if (!blob) return;
        for (const job of matchedJobs) {
          const prev = thumbEntriesRef.current.get(job.id);
          const nextUrl = URL.createObjectURL(blob);
          thumbEntriesRef.current.set(job.id, { url: nextUrl, revocable: true });
          setThumbMap((curr) => ({ ...curr, [job.id]: nextUrl }));
          if (prev?.revocable) {
            scheduleRevokeUrl(prev.url);
          }
        }
      })();
    });
  }, []);

  // Resolve a single job fallback inline without cancelling or restarting the whole thumbnail batch
  const handleThumbImgError = useCallback(
    (jobId: string, failedUrl: string) => {
      if (!failedUrl || failedUrl.startsWith('blob:') || failedUrl.startsWith('data:')) {
        return;
      }
      failedExternalUrlsRef.current.add(failedUrl);

      const existing = thumbEntriesRef.current.get(jobId);
      if (existing && existing.url === failedUrl) {
        thumbEntriesRef.current.delete(jobId);
      }
      setThumbMap((curr) => {
        if (curr[jobId] !== failedUrl) return curr;
        const next = { ...curr };
        delete next[jobId];
        return next;
      });

      if (inFlightFallbackIdsRef.current.has(jobId)) return;
      const job = jobsRef.current.find((j) => j.id === jobId);
      if (!job) return;
      inFlightFallbackIdsRef.current.add(jobId);

      void (async () => {
        try {
          const driveCandidates = pickDriveThumbnailCandidates(
            job.resultDriveFileId,
            job.sourceDriveFileId
          );
          if (driveCandidates.length > 0 && googleAccessToken) {
            for (const fid of driveCandidates) {
              const cachedDriveBlob = await getCachedJobThumbnailBlob(`drive_${fid}`);
              if (cachedDriveBlob) {
                await saveJobThumbnailBlob(job.id, cachedDriveBlob, true);
                return;
              }
              const isResultFile = fid === job.resultDriveFileId;
              const isGif = isResultFile
                ? isGifResultMedia(job.codec, job.resultFileName)
                : isGifFileName(job.fileName);
              const meta = await fetchDriveFileThumbMeta(fid, googleAccessToken);
              const extracted = await extractFirstFrameFromDriveFile(fid, googleAccessToken, {
                sizeBytes: meta?.sizeBytes,
                mimeType: meta?.mimeType,
                isGif,
              });
              if (extracted) {
                await saveJobThumbnailBlob(job.id, extracted, true);
                return;
              }
            }
          }
        } finally {
          inFlightFallbackIdsRef.current.delete(jobId);
        }
      })();
    },
    [googleAccessToken]
  );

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
    const currentJobs = jobsRef.current;

    const activeIds = new Set(currentJobs.map((j) => j.id));
    let removedAny = false;
    for (const [id, entry] of thumbEntriesRef.current.entries()) {
      if (!activeIds.has(id)) {
        if (entry.revocable) {
          scheduleRevokeUrl(entry.url);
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

    if (currentJobs.length === 0) return () => {};

    const resolveThumbnails = async () => {
      // 1. Hydrate from local IndexedDB first (zero network), checking canonical Drive cache too
      const uncached: VideoJob[] = [];
      for (const job of currentJobs) {
        if (cancelled) return;
        const cachedEntry = thumbEntriesRef.current.get(job.id);
        if (cachedEntry?.revocable) continue;

        let blob = await getCachedJobThumbnailBlob(job.id);
        if (!blob) {
          const driveCandidates = pickDriveThumbnailCandidates(
            job.resultDriveFileId,
            job.sourceDriveFileId
          );
          for (const fid of driveCandidates) {
            blob = await getCachedJobThumbnailBlob(`drive_${fid}`);
            if (blob) break;
          }
        }
        if (cancelled) return;
        if (blob) {
          const objUrl = URL.createObjectURL(blob);
          thumbEntriesRef.current.set(job.id, { url: objUrl, revocable: true });
          setThumbMap((curr) => ({ ...curr, [job.id]: objUrl }));
        } else if (!cachedEntry) {
          uncached.push(job);
        }
      }

      // 2. Sequentially resolve Drive thumbnailLink or extract first frame from Drive / server video
      for (const job of uncached) {
        if (cancelled) return;
        const attemptKey = `${job.id}:${googleAccessToken ? '1' : '0'}:${
          job.resultDriveFileId || ''
        }:${job.sourceDriveFileId || ''}:${job.resultUrl || ''}:${job.sourceUrl || ''}`;
        if (attemptedResolveRef.current.has(attemptKey)) continue;

        let resolved = false;
        const driveCandidates = pickDriveThumbnailCandidates(
          job.resultDriveFileId,
          job.sourceDriveFileId
        );

        if (driveCandidates.length > 0 && googleAccessToken) {
          const metas: Array<{ fileId: string; meta: DriveFileThumbMeta | null }> = [];

          for (const fid of driveCandidates) {
            if (cancelled) return;
            const meta = await fetchDriveFileThumbMeta(fid, googleAccessToken);
            if (cancelled) return;
            metas.push({ fileId: fid, meta });
            if (
              meta?.thumbnailLink &&
              !failedExternalUrlsRef.current.has(meta.thumbnailLink)
            ) {
              thumbEntriesRef.current.set(job.id, {
                url: meta.thumbnailLink,
                revocable: false,
              });
              setThumbMap((curr) =>
                curr[job.id] ? curr : { ...curr, [job.id]: meta.thumbnailLink! }
              );
              resolved = true;
              break;
            }
          }

          // Fallback: extract real frame 0 directly from the Drive media when thumbnailLink is absent or blocked
          if (!resolved) {
            for (const { fileId, meta } of metas) {
              if (cancelled) return;
              const isResultFile = fileId === job.resultDriveFileId;
              const isGif = isResultFile
                ? isGifResultMedia(job.codec, job.resultFileName)
                : isGifFileName(job.fileName);
              const driveVideoBlob = await extractFirstFrameFromDriveFile(fileId, googleAccessToken, {
                sizeBytes: meta?.sizeBytes,
                mimeType: meta?.mimeType,
                isGif,
              });
              if (cancelled) return;
              if (driveVideoBlob) {
                await saveJobThumbnailBlob(job.id, driveVideoBlob);
                resolved = true;
                break;
              }
            }
          }
        }

        if (!resolved) {
          const urlCandidates: Array<{ url: string; isGif: boolean }> = [];
          if (job.sourceUrl) {
            urlCandidates.push({
              url: job.sourceUrl,
              isGif: isGifFileName(job.fileName),
            });
          }
          if (job.resultUrl && job.resultUrl !== job.sourceUrl) {
            urlCandidates.push({
              url: job.resultUrl,
              isGif: isGifResultMedia(job.codec, job.resultFileName),
            });
          }

          for (const candidate of urlCandidates) {
            if (cancelled) return;
            const sep = candidate.url.includes('?') ? '&' : '?';
            const authedUrl = job.token
              ? `${candidate.url}${sep}token=${encodeURIComponent(job.token)}`
              : candidate.url;
            const extractedBlob = await extractFirstFrameFromUrl(authedUrl, candidate.isGif);
            if (cancelled) return;
            if (extractedBlob) {
              await saveJobThumbnailBlob(job.id, extractedBlob, true);
              resolved = true;
              break;
            }
          }
        }

        if (!cancelled) {
          attemptedResolveRef.current.add(attemptKey);
          if (uncached.length > 1) {
            await new Promise<void>((resolve) => setTimeout(resolve, 120));
          }
        }
      }
    };

    void resolveThumbnails();
    return () => {
      cancelled = true;
    };
  }, [jobMediaSignature, googleAccessToken]);

  const orderedJobs = useMemo(() => {
    if (customOrderIds.length === 0) return jobs;
    const mergedIds = mergeOrderedIds(
      jobs.map((j) => j.id),
      customOrderIds
    );
    const byId = new Map(jobs.map((j) => [j.id, j]));
    return mergedIds.map((id) => byId.get(id)).filter((j): j is VideoJob => Boolean(j));
  }, [jobs, customOrderIds]);

  const filteredJobs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return orderedJobs.filter((job) => {
      const effectiveStatus: JobStatus = isJobEffectivelyCompleted(job) ? 'completed' : job.status;
      const matchesFilter =
        filter === 'all' ||
        (filter === 'active' && (effectiveStatus === 'running' || effectiveStatus === 'waiting_colab')) ||
        (filter === 'completed' && effectiveStatus === 'completed');
      if (!matchesFilter) return false;
      if (!q) return true;
      return (
        job.title.toLowerCase().includes(q) ||
        job.fileName.toLowerCase().includes(q) ||
        job.engine.toLowerCase().includes(q)
      );
    });
  }, [orderedJobs, query, filter]);

  const orderedIdsRef = useRef<string[]>([]);
  orderedIdsRef.current = orderedJobs.map((j) => j.id);
  const visibleIdsRef = useRef<string[]>([]);
  visibleIdsRef.current = filteredJobs.map((j) => j.id);

  const handleReorderHistory = useCallback((fromId: string, toId: string) => {
    const nextIds = reorderSubsetIds(
      orderedIdsRef.current,
      visibleIdsRef.current,
      fromId,
      toId
    );
    if (nextIds === orderedIdsRef.current) return;
    setCustomOrderIds(nextIds);
    writeOrderToStorage(HISTORY_ORDER_STORAGE_KEY, nextIds);
  }, []);

  const handleStepMoveHistory = useCallback((itemId: string, delta: -1 | 1) => {
    const nextIds = moveItemByOffset(
      orderedIdsRef.current,
      visibleIdsRef.current,
      itemId,
      delta
    );
    if (nextIds === orderedIdsRef.current) return;
    setCustomOrderIds(nextIds);
    writeOrderToStorage(HISTORY_ORDER_STORAGE_KEY, nextIds);
  }, []);

  const { draggingId, dragPreview, getHandleProps } = usePointerGridDrag({
    onReorder: handleReorderHistory,
    onStepMove: handleStepMoveHistory,
  });

  const content = (
    <div className="sidebar-ambient-bg flex h-full flex-col border-r border-indigo-300/[0.1]">
      <div className="flex h-16 items-center justify-between border-b border-indigo-300/[0.08] px-5 shrink-0">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            onNavigateStudio();
            onCloseMobile();
          }}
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

      <nav aria-label="Navegação principal" className="grid grid-cols-1 gap-1 border-b border-indigo-300/[0.08] p-3 shrink-0">
        <button
          type="button"
          data-testid="nav-studio-btn"
          aria-current={activeRoute === '/' ? 'page' : undefined}
          onClick={() => {
            onNavigateStudio();
            onCloseMobile();
          }}
          className={`flex min-h-[40px] w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs font-semibold transition-all focus-visible:outline-2 focus-visible:outline-indigo-400 ${
            activeRoute === '/'
              ? 'border border-indigo-400/45 bg-indigo-500/15 text-white shadow-[0_0_20px_-8px_rgba(99,102,241,0.55)]'
              : 'border border-transparent text-slate-300 hover:bg-white/[0.05] hover:text-white'
          }`}
        >
          <span className="inline-flex items-center gap-2.5">
            <Sparkles
              className={`h-4 w-4 shrink-0 ${
                activeRoute === '/' ? 'text-indigo-300' : 'text-slate-400'
              }`}
              aria-hidden="true"
            />
            <span>Estúdio</span>
          </span>
        </button>

        <button
          type="button"
          data-testid="nav-library-btn"
          aria-current={activeRoute === '/biblioteca' ? 'page' : undefined}
          onClick={() => {
            onNavigateLibrary();
            onCloseMobile();
          }}
          className={`flex min-h-[40px] w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs font-semibold transition-all focus-visible:outline-2 focus-visible:outline-indigo-400 ${
            activeRoute === '/biblioteca'
              ? 'border border-indigo-400/45 bg-indigo-500/15 text-white shadow-[0_0_20px_-8px_rgba(99,102,241,0.55)]'
              : 'border border-transparent text-slate-300 hover:bg-white/[0.05] hover:text-white'
          }`}
        >
          <span className="inline-flex items-center gap-2.5">
            <LayoutGrid
              className={`h-4 w-4 shrink-0 ${
                activeRoute === '/biblioteca' ? 'text-indigo-300' : 'text-slate-400'
              }`}
              aria-hidden="true"
            />
            <span>Biblioteca</span>
          </span>
          {isLoggedIn && libraryCount > 0 && (
            <span className="font-mono text-[11px] font-medium text-indigo-300/85 tabular-nums">
              {libraryCount}
            </span>
          )}
        </button>
      </nav>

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

      <nav aria-label="Histórico de vídeos recentes" className="flex-1 overflow-y-auto touch-pan-y p-3.5">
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
              disabled={colabBusy}
              onClick={() => {
                onCloseMobile();
                onGoogleConnect();
              }}
              className="btn-indigo-glow mt-5 inline-flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition-all disabled:cursor-not-allowed disabled:opacity-60 whitespace-nowrap"
            >
              {colabBusy ? 'Conectando...' : 'Conectar com Google'}
            </button>
            {colabBusy && onCancelGoogleConnect && (
              <button
                type="button"
                data-testid="sidebar-google-cancel-btn"
                onClick={onCancelGoogleConnect}
                className="mt-2 inline-flex w-full items-center justify-center rounded-xl border border-indigo-300/20 bg-[#101833] px-3 py-2 text-[11px] font-semibold text-slate-200 transition-colors hover:border-rose-400/50 hover:text-white whitespace-nowrap"
              >
                Cancelar e reiniciar
              </button>
            )}
            {colabError && (
              <div
                role="alert"
                data-testid="sidebar-google-error"
                className="mt-3 flex items-start gap-1.5 rounded-xl border border-rose-500/35 bg-rose-950/35 px-3 py-2 text-left text-[11px] text-rose-200"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" aria-hidden="true" />
                <span className="leading-snug">{colabError}</span>
              </div>
            )}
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
            data-drag-container="history"
            data-grid-mode={gridMode}
            className={gridLayout.gridClass}
          >
            {filteredJobs.map((job) => {
              const isActive = job.id === activeJobId;
              const isDragging = draggingId === job.id;
              const thumbUrl = thumbMap[job.id];
              const isCompact3 = gridMode === '3x3';
              const isGrid2 = gridMode === '2x2';
              const effectiveStatus: JobStatus = isJobEffectivelyCompleted(job)
                ? 'completed'
                : job.status;

              const statusColorCls =
                effectiveStatus === 'completed'
                  ? 'text-emerald-400'
                  : effectiveStatus === 'running'
                    ? 'text-sky-400'
                    : effectiveStatus === 'error'
                      ? 'text-rose-400'
                      : 'text-amber-300';

              return (
                <div
                  key={job.id}
                  data-testid="history-card"
                  data-drag-item-id={job.id}
                  className={`group relative overflow-hidden rounded-xl border transition-all ${
                    isDragging
                      ? 'border-dashed border-indigo-400/75 bg-indigo-500/12 opacity-45 scale-[0.98]'
                      : isActive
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
                    className="block w-full text-left focus-visible:outline-2 focus-visible:outline-indigo-400 rounded-t-xl"
                  >
                    {/* First-Frame Video Thumbnail (16:9) */}
                    <div className="relative aspect-video w-full overflow-hidden bg-[#060916]">
                      {thumbUrl ? (
                        <img
                          src={thumbUrl}
                          alt={`Primeiro frame de ${job.title}`}
                          referrerPolicy="no-referrer"
                          onError={() => handleThumbImgError(job.id, thumbUrl)}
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
                        {effectiveStatus === 'running' && (
                          <span
                            className="h-1.5 w-1.5 rounded-full bg-sky-400 shadow-[0_0_6px_rgba(56,189,248,0.85)]"
                            aria-hidden="true"
                          />
                        )}
                        {effectiveStatus === 'completed' && (
                          <CheckCircle2 className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                        )}
                        {effectiveStatus === 'waiting_colab' && (
                          <Clock className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                        )}
                        {effectiveStatus === 'error' && (
                          <AlertCircle className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                        )}
                        {effectiveStatus === 'running'
                          ? `${Math.round(job.progressPercent)}%`
                          : isCompact3
                            ? formatMultiplierLabel(job.multiplier)
                            : getStatusLabel(effectiveStatus)}
                      </span>
                    </div>
                  </button>

                  {/* Metadata + Drag Handle */}
                  <div
                    className={`flex items-center gap-1.5 ${
                      isCompact3 ? 'px-1.5 py-1.5' : isGrid2 ? 'pl-2.5 pr-1.5 py-1.5' : 'pl-3 pr-2 py-2'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onSelectJob(job.id);
                        onCloseMobile();
                      }}
                      className="min-w-0 flex-1 text-left focus-visible:outline-2 focus-visible:outline-indigo-400 rounded-md"
                    >
                      <p
                        className={`truncate font-semibold text-inherit ${
                          isCompact3 ? 'text-[10px]' : isGrid2 ? 'text-[11px]' : 'text-xs'
                        }`}
                      >
                        {job.title}
                      </p>
                      {!isCompact3 && (
                        <p className="mt-0.5 truncate font-mono text-[10px] text-slate-400 tabular-nums">
                          {job.sourceFps}→{job.targetFps} fps · {formatMultiplierLabel(job.multiplier)}
                        </p>
                      )}
                    </button>

                    <button
                      type="button"
                      data-testid="history-drag-handle"
                      aria-label={`Mover ${job.title}`}
                      title="Arrastar para reordenar (você também pode usar o scroll ao mesmo tempo)"
                      {...getHandleProps({ id: job.id, label: job.title, thumbUrl })}
                      className={`shrink-0 inline-flex items-center justify-center rounded-lg border border-indigo-300/[0.12] bg-[#070B1A]/80 text-slate-400 transition-colors hover:border-indigo-400/50 hover:text-white focus-visible:outline-2 focus-visible:outline-indigo-400 touch-none cursor-grab active:cursor-grabbing active:border-indigo-400 active:text-indigo-200 ${
                        isCompact3
                          ? 'h-6 w-6'
                          : isGrid2
                            ? 'h-7 w-7'
                            : 'h-8 w-8'
                      }`}
                    >
                      <GripVertical className={isCompact3 ? 'h-3 w-3' : 'h-3.5 w-3.5'} aria-hidden="true" />
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => onDeleteJob(job.id)}
                    aria-label={`Excluir ${job.title}`}
                    className={`absolute top-1.5 right-1.5 z-10 rounded-lg bg-black/75 text-slate-300 backdrop-blur-sm transition-all hover:bg-rose-500 hover:text-white ${
                      draggingId
                        ? 'pointer-events-none opacity-0'
                        : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                    } ${isCompact3 ? 'p-1' : 'p-1.5'}`}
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

      <DragPreviewOverlay preview={dragPreview} />
    </>
  );
};
