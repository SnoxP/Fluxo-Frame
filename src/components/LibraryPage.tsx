import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  Download,
  Film,
  Gauge,
  GripVertical,
  History,
  LayoutGrid,
  Loader2,
  Lock,
  Maximize2,
  Minimize2,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { VideoJob } from '../types/interpolation';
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
  PLAYBACK_SPEED_OPTIONS,
  clampPlaybackSpeed,
  formatBytes,
  formatPlaybackSpeedLabel,
} from '../utils/interpolation';
import { type DriveLibraryFileEntry } from '../utils/googleDrive';
import {
  invalidateDriveStreamTicket,
  probeDriveStreamError,
  resolveDriveStreamUrl,
} from '../utils/driveStream';
import {
  type LibraryFilterMode,
  type LibrarySortMode,
  type LibraryVideoItem,
  buildLibraryCatalog,
  computeLibrarySummary,
  filterAndSortLibraryItems,
  findHistoryJobForLibraryItem,
  formatInterpolatedStatusLabel,
  getLibraryItemsMissingFromHistory,
} from '../utils/libraryCatalog';
import {
  extractFirstFrameFromDriveFile,
  extractFirstFrameFromUrl,
  fetchDriveFileThumbMeta,
  getCachedJobThumbnailBlob,
  getLibraryThumbStorageKey,
  matchesLibraryThumbUpdateKey,
  onThumbnailCacheUpdated,
  saveJobThumbnailBlob,
  shouldUseJobIdThumbFallback,
} from '../utils/videoThumbnails';
import { shouldUseSmoothFramePlayer } from '../utils/smoothFramePlayer';
import { SmoothVideoCanvas } from './SmoothVideoCanvas';

interface LibraryPageProps {
  jobs: VideoJob[];
  driveFiles: DriveLibraryFileEntry[];
  driveLoading: boolean;
  driveError: string | null;
  driveScopeLimited: boolean;
  isLoggedIn: boolean;
  authResolved: boolean;
  googleAccessToken: string | null;
  restoringGoogleOAuth?: boolean;
  colabBusy: boolean;
  onRefreshDrive: () => Promise<void>;
  onUpgradeDriveScope: () => Promise<void>;
  onGoogleConnect: () => void;
  onOpenNewModal: () => void;
  onOpenInStudio: (item: LibraryVideoItem) => Promise<void>;
  onImportToHistory: (item: LibraryVideoItem) => Promise<VideoJob>;
  onImportAllToHistory: (
    items: LibraryVideoItem[],
    onProgress?: (done: number, total: number) => void
  ) => Promise<{ importedJobs: number; coveredItems: number }>;
  onOpenHistoryJob: (jobId: string) => void;
  onDeleteItem: (item: LibraryVideoItem, alsoDeleteFromDrive: boolean) => Promise<void>;
}

interface CachedThumbEntry {
  url: string;
  revocable: boolean;
}

const getThumbStorageKey = getLibraryThumbStorageKey;

function formatLibraryDate(iso: string, ts: number): string {
  const effectiveMs = ts > 0 ? ts : Date.parse(iso);
  if (!Number.isFinite(effectiveMs) || effectiveMs <= 0) return '';
  return new Date(effectiveMs).toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: 'short',
  });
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

const LIBRARY_ORDER_STORAGE_KEY = 'fluxoframe_library_order';
const LIBRARY_SORT_STORAGE_KEY = 'fluxoframe_library_sort';

function readStoredLibrarySort(): LibrarySortMode {
  if (typeof window === 'undefined') return 'newest';
  try {
    const raw = window.localStorage.getItem(LIBRARY_SORT_STORAGE_KEY);
    if (raw === 'newest' || raw === 'fps_desc' || raw === 'name_asc' || raw === 'custom') {
      return raw;
    }
  } catch {
    // Ignore storage read errors
  }
  return 'newest';
}

function writeStoredLibrarySort(mode: LibrarySortMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LIBRARY_SORT_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota errors
  }
}

export const LibraryPage: React.FC<LibraryPageProps> = ({
  jobs,
  driveFiles,
  driveLoading,
  driveError,
  driveScopeLimited,
  isLoggedIn,
  authResolved,
  googleAccessToken,
  restoringGoogleOAuth = false,
  colabBusy,
  onRefreshDrive,
  onUpgradeDriveScope,
  onGoogleConnect,
  onOpenNewModal,
  onOpenInStudio,
  onImportToHistory,
  onImportAllToHistory,
  onOpenHistoryJob,
  onDeleteItem,
}) => {
  const [filter, setFilter] = useState<LibraryFilterMode>('all');
  const [sort, setSort] = useState<LibrarySortMode>(readStoredLibrarySort);
  const [customOrderIds, setCustomOrderIds] = useState<string[]>(() =>
    readOrderFromStorage(LIBRARY_ORDER_STORAGE_KEY)
  );
  const [query, setQuery] = useState('');
  const [openingItemId, setOpeningItemId] = useState<string | null>(null);
  const [downloadingItemId, setDownloadingItemId] = useState<string | null>(null);
  const [importingItemId, setImportingItemId] = useState<string | null>(null);
  const [importingAll, setImportingAll] = useState(false);
  const [importBatchProgress, setImportBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionStatus, setActionStatus] = useState<string | null>(null);

  // Delete confirmation modal state
  const [pendingDeleteItem, setPendingDeleteItem] = useState<LibraryVideoItem | null>(null);
  const [deletingItem, setDeletingItem] = useState(false);
  const [deleteItemError, setDeleteItemError] = useState<string | null>(null);

  // Preview modal state
  const previewVideoRef = useRef<HTMLVideoElement>(null);
  const previewLastProgressRef = useRef<{ time: number; wallMs: number }>({ time: 0, wallMs: 0 });
  const [previewItem, setPreviewItem] = useState<LibraryVideoItem | null>(null);
  const [previewMediaUrl, setPreviewMediaUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoop, setPreviewLoop] = useState(false);
  const [previewSpeed, setPreviewSpeed] = useState(1);
  const [previewMeasuredDurationSec, setPreviewMeasuredDurationSec] = useState(0);
  const [previewStalled, setPreviewStalled] = useState(false);
  const [previewSmoothFailed, setPreviewSmoothFailed] = useState(false);
  const [previewNativePlaying, setPreviewNativePlaying] = useState(false);
  const gifPreviewContainerRef = useRef<HTMLDivElement>(null);
  const [gifFullscreenNative, setGifFullscreenNative] = useState(false);
  const [gifFullscreenOverlay, setGifFullscreenOverlay] = useState(false);
  const isGifFullscreen = gifFullscreenNative || gifFullscreenOverlay;

  // Thumbnails
  const [thumbMap, setThumbMap] = useState<Record<string, string>>({});
  const thumbEntriesRef = useRef<Map<string, CachedThumbEntry>>(new Map());
  const attemptedResolveRef = useRef<Set<string>>(new Set());
  const failedExternalUrlsRef = useRef<Set<string>>(new Set());
  const inFlightFallbackIdsRef = useRef<Set<string>>(new Set());

  const catalogItems = useMemo(
    () => (isLoggedIn ? buildLibraryCatalog({ jobs, driveFiles }) : []),
    [isLoggedIn, jobs, driveFiles]
  );

  const summary = useMemo(() => computeLibrarySummary(catalogItems), [catalogItems]);

  const mergedCustomOrderIds = useMemo(() => {
    const currentIds = catalogItems.map((i) => i.id);
    if (customOrderIds.length === 0) return currentIds;
    return mergeOrderedIds(currentIds, customOrderIds);
  }, [catalogItems, customOrderIds]);

  const filteredItems = useMemo(
    () =>
      filterAndSortLibraryItems(catalogItems, {
        filter,
        query,
        sort,
        customOrderIds: mergedCustomOrderIds,
      }),
    [catalogItems, filter, query, sort, mergedCustomOrderIds]
  );

  const fullSortedIdsRef = useRef<string[]>([]);
  fullSortedIdsRef.current =
    sort === 'custom'
      ? mergedCustomOrderIds
      : filterAndSortLibraryItems(catalogItems, {
          filter: 'all',
          query: '',
          sort,
          customOrderIds: mergedCustomOrderIds,
        }).map((i) => i.id);

  const visibleIdsRef = useRef<string[]>([]);
  visibleIdsRef.current = filteredItems.map((i) => i.id);

  const sortRef = useRef<LibrarySortMode>(sort);
  sortRef.current = sort;

  const handleSortChange = useCallback((nextSort: LibrarySortMode) => {
    setSort(nextSort);
    writeStoredLibrarySort(nextSort);
  }, []);

  const handleReorderLibrary = useCallback((fromId: string, toId: string) => {
    const baseIds = fullSortedIdsRef.current;
    const nextIds = reorderSubsetIds(baseIds, visibleIdsRef.current, fromId, toId);
    if (nextIds === baseIds) return;
    setCustomOrderIds(nextIds);
    writeOrderToStorage(LIBRARY_ORDER_STORAGE_KEY, nextIds);
    if (sortRef.current !== 'custom') {
      setSort('custom');
      writeStoredLibrarySort('custom');
    }
  }, []);

  const handleStepMoveLibrary = useCallback((itemId: string, delta: -1 | 1) => {
    const baseIds = fullSortedIdsRef.current;
    const nextIds = moveItemByOffset(baseIds, visibleIdsRef.current, itemId, delta);
    if (nextIds === baseIds) return;
    setCustomOrderIds(nextIds);
    writeOrderToStorage(LIBRARY_ORDER_STORAGE_KEY, nextIds);
    if (sortRef.current !== 'custom') {
      setSort('custom');
      writeStoredLibrarySort('custom');
    }
  }, []);

  const { draggingId, dragPreview, getHandleProps } = usePointerGridDrag({
    onReorder: handleReorderLibrary,
    onStepMove: handleStepMoveLibrary,
  });

  const missingHistoryItems = useMemo(
    () => getLibraryItemsMissingFromHistory(catalogItems, jobs),
    [catalogItems, jobs]
  );

  const itemsRef = useRef<LibraryVideoItem[]>(catalogItems);
  itemsRef.current = catalogItems;

  // Cleanup object URLs on unmount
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

  // Listen to IndexedDB thumbnail cache updates (match ALL exact non-colliding items)
  useEffect(() => {
    return onThumbnailCacheUpdated((updatedKey) => {
      const matchedItems = itemsRef.current.filter((item) =>
        matchesLibraryThumbUpdateKey(item, updatedKey)
      );
      if (matchedItems.length === 0) return;
      void (async () => {
        const blob = await getCachedJobThumbnailBlob(updatedKey);
        if (!blob) return;
        for (const matchingItem of matchedItems) {
          const prev = thumbEntriesRef.current.get(matchingItem.id);
          const nextUrl = URL.createObjectURL(blob);
          thumbEntriesRef.current.set(matchingItem.id, { url: nextUrl, revocable: true });
          setThumbMap((curr) => ({ ...curr, [matchingItem.id]: nextUrl }));
          if (prev?.revocable) {
            scheduleRevokeUrl(prev.url);
          }
        }
      })();
    });
  }, []);

  // Resolve a single failed thumbnail inline without cancelling the entire batch
  const handleThumbImgError = useCallback(
    (itemId: string, failedUrl: string) => {
      if (!failedUrl || failedUrl.startsWith('blob:') || failedUrl.startsWith('data:')) {
        return;
      }
      failedExternalUrlsRef.current.add(failedUrl);

      const existing = thumbEntriesRef.current.get(itemId);
      if (existing && existing.url === failedUrl) {
        thumbEntriesRef.current.delete(itemId);
      }
      setThumbMap((curr) => {
        if (curr[itemId] !== failedUrl) return curr;
        const next = { ...curr };
        delete next[itemId];
        return next;
      });

      if (inFlightFallbackIdsRef.current.has(itemId)) return;
      const item = itemsRef.current.find((i) => i.id === itemId);
      if (!item) return;
      inFlightFallbackIdsRef.current.add(itemId);

      void (async () => {
        try {
          const storageKey = getThumbStorageKey(item);
          const cached = await getCachedJobThumbnailBlob(storageKey);
          if (cached) {
            await saveJobThumbnailBlob(storageKey, cached, true);
            return;
          }
          if (item.driveFileId && googleAccessToken) {
            const extractedBlob = await extractFirstFrameFromDriveFile(
              item.driveFileId,
              googleAccessToken,
              {
                sizeBytes: item.sizeBytes > 0 ? item.sizeBytes : null,
                mimeType: item.mimeType || null,
                isGif: item.isGif,
              }
            );
            if (extractedBlob) {
              await saveJobThumbnailBlob(storageKey, extractedBlob, true);
              return;
            }
          }
          if (item.serverUrl) {
            const sep = item.serverUrl.includes('?') ? '&' : '?';
            const authedUrl = item.jobToken
              ? `${item.serverUrl}${sep}token=${encodeURIComponent(item.jobToken)}`
              : item.serverUrl;
            const extractedBlob = await extractFirstFrameFromUrl(authedUrl, item.isGif);
            if (extractedBlob) {
              await saveJobThumbnailBlob(storageKey, extractedBlob, true);
            }
          }
        } finally {
          inFlightFallbackIdsRef.current.delete(itemId);
        }
      })();
    },
    [googleAccessToken]
  );

  const mediaSignature = useMemo(
    () =>
      catalogItems
        .map((i) => `${i.id}:${i.driveFileId || ''}:${i.serverUrl || ''}:${i.thumbnailLink || ''}`)
        .join('|'),
    [catalogItems]
  );

  useEffect(() => {
    let cancelled = false;
    const currentItems = itemsRef.current;
    const activeIds = new Set(currentItems.map((i) => i.id));
    let removedAny = false;
    for (const [id, entry] of thumbEntriesRef.current.entries()) {
      if (!activeIds.has(id)) {
        if (entry.revocable) scheduleRevokeUrl(entry.url);
        thumbEntriesRef.current.delete(id);
        removedAny = true;
      }
    }
    if (removedAny) {
      const snap: Record<string, string> = {};
      for (const [id, entry] of thumbEntriesRef.current.entries()) {
        snap[id] = entry.url;
      }
      setThumbMap(snap);
    }

    if (currentItems.length === 0) return () => {};

    const resolveThumbnails = async () => {
      const uncached: LibraryVideoItem[] = [];
      for (const item of currentItems) {
        if (cancelled) return;
        const existingEntry = thumbEntriesRef.current.get(item.id);
        if (existingEntry?.revocable) continue;

        const storageKey = getThumbStorageKey(item);
        let blob = await getCachedJobThumbnailBlob(storageKey);
        if (!blob && shouldUseJobIdThumbFallback(item) && item.jobId) {
          blob = await getCachedJobThumbnailBlob(item.jobId);
        }
        if (cancelled) return;
        if (blob) {
          const objUrl = URL.createObjectURL(blob);
          thumbEntriesRef.current.set(item.id, { url: objUrl, revocable: true });
          setThumbMap((curr) => ({ ...curr, [item.id]: objUrl }));
        } else if (!existingEntry) {
          if (
            item.thumbnailLink &&
            !failedExternalUrlsRef.current.has(item.thumbnailLink)
          ) {
            thumbEntriesRef.current.set(item.id, { url: item.thumbnailLink, revocable: false });
            setThumbMap((curr) =>
              curr[item.id] ? curr : { ...curr, [item.id]: item.thumbnailLink! }
            );
          } else {
            uncached.push(item);
          }
        }
      }

      for (const item of uncached) {
        if (cancelled) return;
        const attemptKey = `${item.id}:${googleAccessToken ? '1' : '0'}:${item.driveFileId || ''}:${item.serverUrl || ''}`;
        if (attemptedResolveRef.current.has(attemptKey)) continue;

        let resolved = false;
        const storageKey = getThumbStorageKey(item);

        if (item.driveFileId && googleAccessToken) {
          let thumbUrl = item.thumbnailLink ?? null;
          let sizeBytes: number | null = item.sizeBytes > 0 ? item.sizeBytes : null;
          let mimeType: string | null = item.mimeType || null;

          if (!thumbUrl) {
            const meta = await fetchDriveFileThumbMeta(item.driveFileId, googleAccessToken);
            if (cancelled) return;
            thumbUrl = meta?.thumbnailLink ?? null;
            sizeBytes = meta?.sizeBytes ?? sizeBytes;
            mimeType = meta?.mimeType ?? mimeType;
          }

          if (thumbUrl && !failedExternalUrlsRef.current.has(thumbUrl)) {
            thumbEntriesRef.current.set(item.id, { url: thumbUrl, revocable: false });
            setThumbMap((curr) => (curr[item.id] ? curr : { ...curr, [item.id]: thumbUrl! }));
            resolved = true;
          } else {
            const extractedBlob = await extractFirstFrameFromDriveFile(
              item.driveFileId,
              googleAccessToken,
              { sizeBytes, mimeType, isGif: item.isGif }
            );
            if (cancelled) return;
            if (extractedBlob) {
              await saveJobThumbnailBlob(storageKey, extractedBlob, true);
              resolved = true;
            }
          }
        }

        if (!resolved && item.serverUrl) {
          const sep = item.serverUrl.includes('?') ? '&' : '?';
          const authedUrl = item.jobToken
            ? `${item.serverUrl}${sep}token=${encodeURIComponent(item.jobToken)}`
            : item.serverUrl;
          const extractedBlob = await extractFirstFrameFromUrl(authedUrl, item.isGif);
          if (cancelled) return;
          if (extractedBlob) {
            await saveJobThumbnailBlob(storageKey, extractedBlob, true);
            resolved = true;
          }
        }

        if (!cancelled) {
          attemptedResolveRef.current.add(attemptKey);
          if (uncached.length > 1) {
            await new Promise<void>((r) => setTimeout(r, 120));
          }
        }
      }
    };

    void resolveThumbnails();
    return () => {
      cancelled = true;
    };
  }, [mediaSignature, googleAccessToken]);

  // Load media URL for Preview Modal (on-demand HTTP Range streaming for Drive files)
  const previewAutoRetriedUrlRef = useRef<string | null>(null);

  useEffect(() => {
    if (!previewItem) {
      setPreviewMediaUrl(null);
      setPreviewError(null);
      setPreviewLoading(false);
      setPreviewMeasuredDurationSec(0);
      setPreviewStalled(false);
      setPreviewSmoothFailed(false);
      setPreviewNativePlaying(false);
      previewAutoRetriedUrlRef.current = null;
      return;
    }

    let cancelled = false;
    setPreviewLoop(Boolean(previewItem.seamlessLoop));
    setPreviewSpeed(1);
    setPreviewMeasuredDurationSec(previewItem.durationSec ?? 0);
    setPreviewStalled(false);
    setPreviewSmoothFailed(false);
    setPreviewNativePlaying(false);
    setPreviewError(null);
    previewAutoRetriedUrlRef.current = null;

    if (previewItem.driveFileId) {
      const targetDriveId = previewItem.driveFileId;
      if (!googleAccessToken) {
        setPreviewMediaUrl(null);
        setPreviewLoading(false);
        setPreviewError(
          'Conecte sua conta Google para reproduzir este vídeo direto do Google Drive.'
        );
      } else {
        setPreviewMediaUrl(null);
        setPreviewLoading(true);
        void resolveDriveStreamUrl(targetDriveId, googleAccessToken, {
          mimeType: previewItem.mimeType,
        })
          .then((streamUrl) => {
            if (!cancelled) {
              setPreviewMediaUrl(streamUrl);
            }
          })
          .catch((err) => {
            if (!cancelled) {
              setPreviewError(
                err instanceof Error
                  ? err.message
                  : 'Não foi possível preparar o streaming do Google Drive.'
              );
            }
          })
          .finally(() => {
            if (!cancelled) setPreviewLoading(false);
          });
      }
    } else if (previewItem.serverUrl) {
      const sep = previewItem.serverUrl.includes('?') ? '&' : '?';
      const url = previewItem.jobToken
        ? `${previewItem.serverUrl}${sep}token=${encodeURIComponent(previewItem.jobToken)}`
        : previewItem.serverUrl;
      setPreviewMediaUrl(url);
      setPreviewLoading(false);
    } else {
      setPreviewError('Nenhuma fonte de reprodução disponível para este item.');
    }

    return () => {
      cancelled = true;
    };
  }, [previewItem, googleAccessToken]);

  const handlePreviewStreamError = useCallback(() => {
    if (!previewItem?.driveFileId || !previewMediaUrl || !previewMediaUrl.includes('/api/drive/stream/')) {
      return;
    }
    if (previewAutoRetriedUrlRef.current !== previewMediaUrl && googleAccessToken) {
      previewAutoRetriedUrlRef.current = previewMediaUrl;
      invalidateDriveStreamTicket();
      void resolveDriveStreamUrl(previewItem.driveFileId, googleAccessToken, {
        mimeType: previewItem.mimeType,
        forceRefresh: true,
        reloadTick: Date.now(),
      })
        .then((freshUrl) => {
          setPreviewMediaUrl(freshUrl);
        })
        .catch((err) => {
          setPreviewError(
            err instanceof Error
              ? err.message
              : 'Não foi possível transmitir o vídeo do Google Drive.'
          );
        });
      return;
    }
    void probeDriveStreamError(previewMediaUrl).then((probe) => {
      setPreviewError(probe.message);
    });
  }, [previewItem, previewMediaUrl, googleAccessToken]);

  const effectivePreviewDuration =
    (previewItem?.durationSec && previewItem.durationSec > 0 ? previewItem.durationSec : 0) ||
    previewMeasuredDurationSec;
  const effectivePreviewFps = previewItem?.fps && previewItem.fps > 0 ? previewItem.fps : 60;
  const usePreviewSmooth = Boolean(
    previewItem &&
      !previewItem.isGif &&
      previewMediaUrl &&
      !previewSmoothFailed &&
      shouldUseSmoothFramePlayer({
        durationSec: effectivePreviewDuration,
        videoFps: effectivePreviewFps,
        playbackSpeed: previewSpeed,
        isGif: previewItem.isGif,
        stalledDetected: previewStalled,
      })
  );

  useEffect(() => {
    const video = previewVideoRef.current;
    if (!video || usePreviewSmooth) return;
    const rate = clampPlaybackSpeed(previewSpeed);
    video.defaultPlaybackRate = rate;
    video.playbackRate = rate;
  }, [previewSpeed, previewMediaUrl, usePreviewSmooth]);

  // Stall watchdog for Library preview <video>
  useEffect(() => {
    if (!previewItem || previewItem.isGif || usePreviewSmooth || previewSmoothFailed || !previewNativePlaying) {
      return;
    }
    const vid = previewVideoRef.current;
    if (!vid) return;
    previewLastProgressRef.current = { time: vid.currentTime, wallMs: performance.now() };
    const timerId = setInterval(() => {
      const v = previewVideoRef.current;
      if (!v || v.paused || v.ended) return;
      const now = performance.now();
      const prev = previewLastProgressRef.current;
      if (Math.abs(v.currentTime - prev.time) > 0.015) {
        previewLastProgressRef.current = { time: v.currentTime, wallMs: now };
        return;
      }
      const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : effectivePreviewDuration;
      if (v.readyState >= 2 && now - prev.wallMs >= 650 && (dur <= 0 || dur <= 15)) {
        setPreviewStalled(true);
      }
    }, 250);
    return () => clearInterval(timerId);
  }, [previewItem, usePreviewSmooth, previewSmoothFailed, previewNativePlaying, effectivePreviewDuration]);

  useEffect(() => {
    const onFullscreenChange = () => {
      setGifFullscreenNative(
        Boolean(
          gifPreviewContainerRef.current &&
            document.fullscreenElement === gifPreviewContainerRef.current
        )
      );
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFullscreenChange);
    };
  }, []);

  useEffect(() => {
    if (!previewItem) {
      setGifFullscreenOverlay(false);
      if (
        document.fullscreenElement &&
        document.fullscreenElement === gifPreviewContainerRef.current
      ) {
        void document.exitFullscreen().catch(() => {});
      }
    }
  }, [previewItem]);

  const toggleGifPreviewFullscreen = useCallback(async () => {
    const el = gifPreviewContainerRef.current;
    if (!el) return;
    if (gifFullscreenNative || gifFullscreenOverlay) {
      setGifFullscreenOverlay(false);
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
    setGifFullscreenOverlay(true);
  }, [gifFullscreenNative, gifFullscreenOverlay]);

  useEffect(() => {
    if (!previewItem || pendingDeleteItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (gifFullscreenOverlay || gifFullscreenNative) {
          setGifFullscreenOverlay(false);
          if (
            document.fullscreenElement &&
            document.fullscreenElement === gifPreviewContainerRef.current
          ) {
            void document.exitFullscreen().catch(() => {});
          }
          return;
        }
        setPreviewItem(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewItem, pendingDeleteItem, gifFullscreenOverlay, gifFullscreenNative]);

  useEffect(() => {
    if (!pendingDeleteItem) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deletingItem) {
        setPendingDeleteItem(null);
        setDeleteItemError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingDeleteItem, deletingItem]);

  const handleOpenItem = async (item: LibraryVideoItem) => {
    setActionError(null);
    setActionStatus(null);
    setOpeningItemId(item.id);
    try {
      await onOpenInStudio(item);
      setPreviewItem(null);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Não foi possível abrir este vídeo no Estúdio.'
      );
    } finally {
      setOpeningItemId(null);
    }
  };

  const handleImportToHistory = async (item: LibraryVideoItem) => {
    setActionError(null);
    setActionStatus(null);
    setImportingItemId(item.id);
    try {
      await onImportToHistory(item);
      setActionStatus(`"${item.title}" importado para o Histórico.`);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Não foi possível importar este vídeo para o Histórico.'
      );
    } finally {
      setImportingItemId(null);
    }
  };

  const handleImportAllMissing = async () => {
    if (importingAll || missingHistoryItems.length === 0) return;
    setActionError(null);
    setActionStatus(null);
    setImportingAll(true);
    setImportBatchProgress({ done: 0, total: missingHistoryItems.length });
    try {
      const result = await onImportAllToHistory(catalogItems, (done, total) => {
        setImportBatchProgress({ done, total });
      });
      if (result.coveredItems > 0) {
        setActionStatus(
          `${result.coveredItems} ${
            result.coveredItems === 1 ? 'vídeo importado' : 'vídeos importados'
          } para o Histórico.`
        );
      } else {
        setActionStatus('Todos os vídeos da Biblioteca já estão no Histórico.');
      }
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Não foi possível importar os vídeos para o Histórico.'
      );
    } finally {
      setImportingAll(false);
      setImportBatchProgress(null);
    }
  };

  const handleDownloadItem = async (item: LibraryVideoItem) => {
    setActionError(null);
    setDownloadingItemId(item.id);
    try {
      const downloadName = item.fileName || `${item.title}.mp4`;
      let href = '';
      if (item.driveFileId) {
        if (!googleAccessToken) {
          throw new Error('Conecte sua conta Google para baixar arquivos do Google Drive.');
        }
        href = await resolveDriveStreamUrl(item.driveFileId, googleAccessToken, {
          mimeType: item.mimeType,
          download: true,
          fileName: downloadName,
        });
      } else if (item.serverUrl) {
        const sep = item.serverUrl.includes('?') ? '&' : '?';
        href = item.jobToken
          ? `${item.serverUrl}${sep}token=${encodeURIComponent(item.jobToken)}`
          : item.serverUrl;
      } else {
        throw new Error('Link de download indisponível para este vídeo.');
      }

      const anchor = document.createElement('a');
      anchor.href = href;
      anchor.download = downloadName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Falha ao baixar o vídeo.');
    } finally {
      setDownloadingItemId(null);
    }
  };

  const handleConfirmDelete = async (alsoDeleteFromDrive: boolean) => {
    if (!pendingDeleteItem || deletingItem) return;
    const target = pendingDeleteItem;
    setDeletingItem(true);
    setDeleteItemError(null);
    setActionError(null);
    try {
      await onDeleteItem(target, alsoDeleteFromDrive);
      setPendingDeleteItem(null);
      if (previewItem?.id === target.id) {
        setPreviewItem(null);
      }
    } catch (err) {
      setDeleteItemError(
        err instanceof Error ? err.message : 'Não foi possível excluir este vídeo.'
      );
    } finally {
      setDeletingItem(false);
    }
  };

  const summaryParts = useMemo(() => {
    const parts: string[] = [
      `${summary.totalCount} ${summary.totalCount === 1 ? 'vídeo' : 'vídeos'}`,
      `${summary.interpolatedCount} ${summary.interpolatedCount === 1 ? 'interpolado' : 'interpolados'}`,
      `${summary.uploadedCount} ${summary.uploadedCount === 1 ? 'original' : 'originais'}`,
    ];
    if (summary.duplicateCount > 0) {
      parts.push(
        `${summary.duplicateCount} ${summary.duplicateCount === 1 ? 'repetido' : 'repetidos'}`
      );
    }
    if (summary.totalBytes > 0) {
      parts.push(formatBytes(summary.totalBytes));
    }
    return parts.join(' · ');
  }, [summary]);

  return (
    <div data-testid="library-page" className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3.5 min-w-0">
          <div
            aria-hidden="true"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-indigo-400/35 bg-gradient-to-br from-violet-500/25 via-indigo-500/20 to-sky-500/20 text-indigo-300 shadow-[0_0_24px_-4px_rgba(99,102,241,0.55)]"
          >
            <LayoutGrid className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h1 className="font-display text-2xl sm:text-[28px] font-bold tracking-tight leading-tight text-white">
              Biblioteca de Vídeos
            </h1>
            <p className="mt-1 text-xs text-slate-400 tabular-nums">
              {isLoggedIn
                ? summaryParts
                : 'Todos os seus vídeos enviados e versões interpoladas em um só lugar.'}
            </p>
          </div>
        </div>

        {isLoggedIn && (
          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {missingHistoryItems.length > 0 && (
              <button
                type="button"
                data-testid="library-import-all-btn"
                disabled={importingAll || Boolean(importingItemId)}
                onClick={() => void handleImportAllMissing()}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-xl border border-indigo-400/35 bg-indigo-500/15 px-3.5 py-2 text-xs font-semibold text-indigo-100 transition-colors hover:border-indigo-300/60 hover:bg-indigo-500/25 hover:text-white disabled:cursor-not-allowed disabled:opacity-55 whitespace-nowrap"
              >
                {importingAll ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-300" aria-hidden="true" />
                ) : (
                  <History className="h-3.5 w-3.5 text-indigo-300" aria-hidden="true" />
                )}
                {importingAll && importBatchProgress
                  ? `Importando ${importBatchProgress.done}/${importBatchProgress.total}...`
                  : `Importar p/ Histórico (${missingHistoryItems.length})`}
              </button>
            )}
            <button
              type="button"
              data-testid="library-refresh-drive-btn"
              disabled={driveLoading || !googleAccessToken}
              onClick={() => void onRefreshDrive()}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-xl border border-indigo-300/[0.16] bg-[#0B1022]/90 px-3.5 py-2 text-xs font-semibold text-slate-200 transition-colors hover:border-indigo-300/40 hover:text-white disabled:cursor-not-allowed disabled:opacity-55 whitespace-nowrap"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 text-indigo-300 ${driveLoading ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {driveLoading ? 'Sincronizando Drive...' : 'Sincronizar Drive'}
            </button>
            <button
              type="button"
              data-testid="library-new-video-btn"
              onClick={onOpenNewModal}
              className="btn-indigo-glow inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Novo Vídeo
            </button>
          </div>
        )}
      </div>

      {/* Notices */}
      {isLoggedIn && !googleAccessToken && !restoringGoogleOAuth && (
        <div
          role="status"
          data-testid="library-google-reconnect-banner"
          className="flex flex-col gap-3 rounded-2xl border border-amber-400/30 bg-amber-950/25 p-4 text-xs text-amber-100 sm:flex-row sm:items-center sm:justify-between"
        >
          <p className="leading-relaxed text-amber-100/90">
            Sua conta Google continua logada, mas a permissão temporária do Google Drive expirou.
            Reconecte em 1 clique para sincronizar a pasta <strong className="text-white">FluxoFrame</strong> e reproduzir vídeos salvos apenas no Drive.
          </p>
          <button
            type="button"
            data-testid="library-google-reconnect-btn"
            disabled={colabBusy}
            onClick={onGoogleConnect}
            className="inline-flex min-h-[40px] shrink-0 items-center justify-center rounded-xl border border-amber-300/40 bg-amber-500/20 px-3.5 py-2 text-xs font-semibold text-amber-100 transition-colors hover:bg-amber-500/30 hover:text-white disabled:cursor-not-allowed disabled:opacity-55 whitespace-nowrap"
          >
            {colabBusy ? 'Reconectando...' : 'Reconectar Google Drive'}
          </button>
        </div>
      )}

      {isLoggedIn && driveScopeLimited && (
        <div
          role="status"
          className="flex flex-col gap-3 rounded-2xl border border-amber-400/30 bg-amber-950/25 p-4 text-xs text-amber-100 sm:flex-row sm:items-center sm:justify-between"
        >
          <p className="leading-relaxed text-amber-100/90">
            Sua sessão Google atual lista apenas arquivos criados por este navegador. Libere a
            leitura completa do Google Drive para exibir também todos os vídeos antigos da pasta{' '}
            <strong className="text-white">FluxoFrame</strong>.
          </p>
          <button
            type="button"
            onClick={() => void onUpgradeDriveScope()}
            className="inline-flex min-h-[40px] shrink-0 items-center justify-center rounded-xl border border-amber-300/40 bg-amber-500/20 px-3.5 py-2 text-xs font-semibold text-amber-100 transition-colors hover:bg-amber-500/30 hover:text-white whitespace-nowrap"
          >
            Liberar leitura do Drive
          </button>
        </div>
      )}

      {(driveError || actionError) && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-2xl border border-rose-500/35 bg-rose-950/35 p-4 text-xs text-rose-100"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
          <p className="flex-1 leading-relaxed">{actionError || driveError}</p>
          <button
            type="button"
            onClick={() => setActionError(null)}
            aria-label="Fechar aviso"
            className="rounded-lg p-1 text-rose-300/80 hover:bg-white/[0.06] hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {actionStatus && (
        <div
          role="status"
          data-testid="library-action-status"
          className="flex items-start gap-2.5 rounded-2xl border border-emerald-400/30 bg-emerald-950/30 p-4 text-xs text-emerald-100"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
          <p className="flex-1 leading-relaxed">{actionStatus}</p>
          <button
            type="button"
            onClick={() => setActionStatus(null)}
            aria-label="Fechar confirmação"
            className="rounded-lg p-1 text-emerald-300/80 hover:bg-white/[0.06] hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Body */}
      {!authResolved ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          <div className="aspect-video rounded-2xl studio-surface animate-pulse" />
          <div className="aspect-video rounded-2xl studio-surface animate-pulse" />
          <div className="aspect-video rounded-2xl studio-surface animate-pulse hidden xl:block" />
        </div>
      ) : !isLoggedIn ? (
        <div
          data-testid="library-login-required"
          className="studio-surface flex flex-col items-center justify-center rounded-2xl px-6 py-16 text-center"
        >
          <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-indigo-400/30 bg-indigo-500/15 text-indigo-300 shadow-[0_0_28px_-6px_rgba(99,102,241,0.55)]">
            <Lock className="h-6 w-6" aria-hidden="true" />
          </div>
          <h2 className="mt-5 font-display text-lg font-semibold text-white">
            Conecte sua conta Google para acessar a Biblioteca
          </h2>
          <p className="mt-2 max-w-md text-xs leading-relaxed text-slate-400">
            Aqui ficam reunidos todos os vídeos originais enviados e todas as versões interpoladas
            salvas no seu histórico e na pasta FluxoFrame do Google Drive.
          </p>
          <button
            type="button"
            data-testid="library-google-login-btn"
            disabled={colabBusy}
            onClick={onGoogleConnect}
            className="btn-indigo-glow mt-6 inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl px-5 py-2.5 text-xs font-semibold text-white transition-all disabled:cursor-not-allowed disabled:opacity-60 whitespace-nowrap"
          >
            {colabBusy ? 'Conectando...' : 'Conectar com Google'}
          </button>
        </div>
      ) : (
        <>
          {/* Filter, Search & Sort Toolbar */}
          <div className="studio-surface flex flex-col gap-3 rounded-2xl p-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div
              role="tablist"
              aria-label="Filtrar biblioteca por tipo de vídeo"
              className="grid grid-cols-2 gap-1.5 sm:inline-flex sm:flex-wrap"
            >
              {(
                [
                  { key: 'all', label: `Todos (${summary.totalCount})` },
                  { key: 'interpolated', label: `Interpolados (${summary.interpolatedCount})` },
                  { key: 'uploaded', label: `Originais (${summary.uploadedCount})` },
                  { key: 'duplicates', label: `Repetidos (${summary.duplicateCount})` },
                ] as const
              ).map((tab) => {
                const selected = filter === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    data-testid={`library-filter-${tab.key}`}
                    onClick={() => setFilter(tab.key)}
                    className={`min-h-[40px] rounded-xl px-3.5 py-2 text-xs font-semibold transition-all whitespace-nowrap tabular-nums ${
                      selected
                        ? 'btn-indigo-glow text-white'
                        : 'border border-indigo-300/[0.12] bg-[#0B1022]/80 text-slate-300 hover:border-indigo-300/30 hover:text-white'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-2.5">
              <div className="relative min-w-0 sm:w-64">
                <Search className="pointer-events-none absolute left-3 top-3 h-3.5 w-3.5 text-slate-400" />
                <label htmlFor="library-search-input" className="sr-only">
                  Buscar vídeos na biblioteca
                </label>
                <input
                  id="library-search-input"
                  data-testid="library-search-input"
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Buscar por nome, FPS ou formato..."
                  className="min-h-[40px] w-full rounded-xl border border-indigo-300/[0.14] bg-[#0B1022]/90 py-2 pl-8.5 pr-3 text-xs text-slate-100 placeholder:text-slate-500 transition-colors focus:border-indigo-400/70 focus:outline-none"
                />
              </div>

              <label htmlFor="library-sort-select" className="sr-only">
                Ordenar biblioteca
              </label>
              <select
                id="library-sort-select"
                data-testid="library-sort-select"
                value={sort}
                onChange={(e) => handleSortChange(e.target.value as LibrarySortMode)}
                className="min-h-[40px] rounded-xl border border-indigo-300/[0.14] bg-[#0B1022]/90 px-3 py-2 text-xs font-medium text-slate-200 transition-colors focus:border-indigo-400/70 focus:outline-none"
              >
                <option value="newest">Mais recentes</option>
                <option value="custom">Ordem personalizada</option>
                <option value="fps_desc">Maior FPS</option>
                <option value="name_asc">Nome (A–Z)</option>
              </select>
            </div>
          </div>

          {filteredItems.length === 0 ? (
            <div className="studio-surface flex flex-col items-center justify-center rounded-2xl px-6 py-16 text-center">
              <div className="flex h-13 w-13 items-center justify-center rounded-2xl border border-indigo-400/25 bg-indigo-500/12 text-indigo-300">
                <Film className="h-6 w-6" aria-hidden="true" />
              </div>
              <h2 className="mt-4 font-display text-base font-semibold text-white">
                {catalogItems.length === 0
                  ? 'Sua biblioteca ainda está vazia'
                  : 'Nenhum vídeo encontrado para este filtro'}
              </h2>
              <p className="mt-1.5 max-w-md text-xs leading-relaxed text-slate-400">
                {catalogItems.length === 0
                  ? 'Envie um vídeo no Estúdio ou sincronize sua pasta FluxoFrame do Google Drive para ver seus arquivos aqui.'
                  : 'Altere o filtro acima ou limpe a busca para visualizar os outros vídeos.'}
              </p>
              <div className="mt-6 flex flex-wrap items-center justify-center gap-2.5">
                {catalogItems.length === 0 ? (
                  <>
                    <button
                      type="button"
                      onClick={onOpenNewModal}
                      className="btn-indigo-glow inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white"
                    >
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      Enviar primeiro vídeo
                    </button>
                    {googleAccessToken && (
                      <button
                        type="button"
                        disabled={driveLoading}
                        onClick={() => void onRefreshDrive()}
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-indigo-300/[0.16] bg-[#0B1022]/90 px-4 py-2 text-xs font-semibold text-slate-200 hover:text-white"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${driveLoading ? 'animate-spin' : ''}`}
                          aria-hidden="true"
                        />
                        Sincronizar Drive
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setFilter('all');
                      setQuery('');
                    }}
                    className="btn-indigo-glow inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white"
                  >
                    Limpar filtros
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div
              data-testid="library-grid"
              data-drag-container="library"
              className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 touch-pan-y"
            >
              {filteredItems.map((item) => {
                const thumbUrl = thumbMap[item.id];
                const isInterp = item.kind === 'interpolated';
                const isDragging = draggingId === item.id;
                const dateLabel = formatLibraryDate(item.updatedAt || item.createdAt, item.timestampMs);
                const specParts = [
                  item.fps ? `${item.fps} fps` : null,
                  item.codecLabel,
                  item.sizeBytes > 0 ? formatBytes(item.sizeBytes) : null,
                  dateLabel || null,
                ].filter((p): p is string => Boolean(p));

                const isOpening = openingItemId === item.id;
                const isDownloading = downloadingItemId === item.id;
                const isImporting = importingItemId === item.id;
                const historyJob = findHistoryJobForLibraryItem(item, jobs);

                return (
                  <article
                    key={item.id}
                    data-testid="library-card"
                    data-drag-item-id={item.id}
                    data-kind={item.kind}
                    className={`studio-surface group flex flex-col overflow-hidden rounded-2xl transition-all ${
                      isDragging
                        ? 'border-dashed border-indigo-400/75 bg-indigo-500/10 opacity-45 scale-[0.985]'
                        : 'hover:border-indigo-400/35'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setPreviewItem(item)}
                      aria-label={`Assistir ${item.title}`}
                      className="relative aspect-video w-full overflow-hidden bg-[#060916] text-left focus-visible:outline-2 focus-visible:outline-indigo-400"
                    >
                      {thumbUrl ? (
                        <img
                          src={thumbUrl}
                          alt={`Miniatura de ${item.title}`}
                          referrerPolicy="no-referrer"
                          onError={() => handleThumbImgError(item.id, thumbUrl)}
                          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-[#0A1024] via-[#090F20] to-[#060915]">
                          <Film className="h-7 w-7 text-indigo-300/40" aria-hidden="true" />
                        </div>
                      )}

                      <div
                        className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/80 via-black/10 to-transparent"
                        aria-hidden="true"
                      />

                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-200 group-hover:opacity-100"
                      >
                        <span className="flex h-11 w-11 items-center justify-center rounded-full border border-white/25 bg-black/70 text-white backdrop-blur-sm">
                          <Play className="ml-0.5 h-4 w-4 fill-current" />
                        </span>
                      </span>

                      {item.fps && (
                        <span className="pointer-events-none absolute bottom-2.5 left-2.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-100 tabular-nums backdrop-blur-sm">
                          {item.fps} fps
                        </span>
                      )}
                    </button>

                    <div className="flex flex-1 flex-col p-4">
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span
                          data-testid="library-card-status"
                          className={`min-w-0 truncate font-semibold tracking-wide ${
                            isInterp ? 'text-emerald-400' : 'text-sky-400'
                          }`}
                        >
                          {formatInterpolatedStatusLabel(item)}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <span className="text-slate-500">
                            {item.isDuplicate ? 'Repetido · ' : ''}
                            {item.driveFileId ? 'Google Drive' : 'Servidor'}
                          </span>
                          <button
                            type="button"
                            data-testid="library-drag-handle"
                            aria-label={`Mover ${item.title}`}
                            title="Arrastar para reordenar (você também pode usar o scroll ao mesmo tempo)"
                            {...getHandleProps({ id: item.id, label: item.title, thumbUrl })}
                            className="-my-1.5 -mr-1 inline-flex h-8 w-8 items-center justify-center rounded-lg border border-indigo-300/[0.14] bg-[#0B1022]/90 text-slate-400 transition-colors hover:border-indigo-400/55 hover:text-white focus-visible:outline-2 focus-visible:outline-indigo-400 touch-none cursor-grab active:cursor-grabbing active:border-indigo-400 active:text-indigo-200"
                          >
                            <GripVertical className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </div>
                      </div>

                      <h2
                        title={item.fileName}
                        className="mt-1 truncate font-display text-sm font-semibold text-white"
                      >
                        {item.title}
                      </h2>

                      <p
                        title={item.fileName}
                        className="mt-0.5 truncate font-mono text-[11px] text-slate-400"
                      >
                        {item.fileName}
                      </p>

                      <p className="mt-2 text-xs text-slate-300 tabular-nums truncate">
                        {specParts.join(' · ')}
                      </p>

                      <div className="mt-auto pt-3.5 space-y-2">
                        <div className="flex items-center gap-2 border-t border-indigo-300/[0.08] pt-3">
                        <button
                          type="button"
                          onClick={() => setPreviewItem(item)}
                          className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl border border-indigo-300/[0.16] bg-[#0B1022]/90 px-3 py-2 text-xs font-semibold text-slate-200 transition-colors hover:border-indigo-400/50 hover:text-white whitespace-nowrap"
                        >
                          <Play className="h-3.5 w-3.5 text-indigo-300" aria-hidden="true" />
                          Assistir
                        </button>

                        <button
                          type="button"
                          disabled={isOpening}
                          onClick={() => void handleOpenItem(item)}
                          className={`inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold text-white transition-all disabled:opacity-55 whitespace-nowrap ${
                            isInterp ? 'btn-emerald-glow' : 'btn-indigo-glow'
                          }`}
                        >
                          {isOpening ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          ) : isInterp ? (
                            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                          {isInterp ? 'Estúdio' : 'Interpolar'}
                        </button>

                        <button
                          type="button"
                          disabled={isDownloading}
                          onClick={() => void handleDownloadItem(item)}
                          aria-label={`Baixar ${item.fileName}`}
                          title={`Baixar ${item.fileName}`}
                          className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-xl border border-indigo-300/[0.16] bg-[#0B1022]/90 text-slate-300 transition-colors hover:border-sky-400/55 hover:text-white disabled:opacity-55 shrink-0"
                        >
                          {isDownloading ? (
                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                          ) : (
                            <Download className="h-4 w-4" aria-hidden="true" />
                          )}
                        </button>

                        <button
                          type="button"
                          data-testid="library-delete-btn"
                          disabled={deletingItem}
                          onClick={() => {
                            setDeleteItemError(null);
                            setPendingDeleteItem(item);
                          }}
                          aria-label={`Excluir ${item.fileName}`}
                          title={`Excluir ${item.fileName}`}
                          className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-xl border border-indigo-300/[0.16] bg-[#0B1022]/90 text-slate-300 transition-colors hover:border-rose-400/55 hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-55 shrink-0"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </button>
                        </div>

                        {historyJob ? (
                          <button
                            type="button"
                            data-testid="library-in-history-btn"
                            onClick={() => onOpenHistoryJob(historyJob.id)}
                            className="inline-flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-400/25 bg-emerald-500/[0.08] px-3 py-1.5 text-xs font-semibold text-emerald-300 transition-colors hover:border-emerald-400/50 hover:bg-emerald-500/15 hover:text-white"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            No histórico · Abrir
                          </button>
                        ) : (
                          <button
                            type="button"
                            data-testid="library-import-history-btn"
                            disabled={isImporting || importingAll}
                            onClick={() => void handleImportToHistory(item)}
                            className="inline-flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-xl border border-indigo-400/28 bg-indigo-500/12 px-3 py-1.5 text-xs font-semibold text-indigo-200 transition-colors hover:border-indigo-400/60 hover:bg-indigo-500/22 hover:text-white disabled:cursor-not-allowed disabled:opacity-55"
                          >
                            {isImporting ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
                            ) : (
                              <History className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            )}
                            {isImporting ? 'Importando...' : 'Importar para o Histórico'}
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* Preview Modal */}
      {previewItem && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="library-preview-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4"
          onClick={() => setPreviewItem(null)}
        >
          <div
            className="studio-surface w-full max-w-4xl overflow-hidden rounded-2xl shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-4 border-b border-indigo-300/[0.1] px-5 py-3.5">
              <div className="min-w-0">
                <h2
                  id="library-preview-title"
                  className="truncate font-display text-base font-semibold text-white"
                >
                  {previewItem.title}
                </h2>
                <p className="mt-0.5 truncate text-xs text-slate-400 tabular-nums">
                  {formatInterpolatedStatusLabel(previewItem)}
                  {previewItem.fps ? ` · ${previewItem.fps} fps` : ''}
                  {` · ${previewItem.codecLabel}`}
                  {previewItem.sizeBytes > 0 ? ` · ${formatBytes(previewItem.sizeBytes)}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewItem(null)}
                aria-label="Fechar reprodução"
                className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-xl text-slate-400 transition-colors hover:bg-white/[0.08] hover:text-white shrink-0"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="relative bg-black">
              {previewLoading ? (
                <div className="flex aspect-video w-full flex-col items-center justify-center gap-3 text-xs text-slate-300">
                  <Loader2 className="h-6 w-6 animate-spin text-indigo-400" />
                  <span>Carregando vídeo do Google Drive...</span>
                </div>
              ) : previewError ? (
                <div className="flex aspect-video w-full flex-col items-center justify-center gap-3 px-6 text-center text-xs text-rose-200">
                  <AlertCircle className="h-6 w-6 text-rose-400" />
                  <p className="max-w-md leading-relaxed">{previewError}</p>
                </div>
              ) : previewMediaUrl ? (
                previewItem.isGif ? (
                  <div
                    ref={gifPreviewContainerRef}
                    data-testid="library-gif-fullscreen-container"
                    className={
                      isGifFullscreen
                        ? 'fixed inset-0 z-[70] flex h-screen w-screen flex-col items-center justify-center bg-[#040712]'
                        : 'relative bg-black'
                    }
                  >
                    <img
                      src={previewMediaUrl}
                      alt={previewItem.title}
                      onError={handlePreviewStreamError}
                      className={
                        isGifFullscreen
                          ? 'h-full w-full bg-black object-contain'
                          : 'aspect-video w-full bg-black object-contain'
                      }
                    />
                    <button
                      type="button"
                      data-testid="library-gif-fullscreen-btn"
                      onClick={() => void toggleGifPreviewFullscreen()}
                      aria-label={
                        isGifFullscreen ? 'Sair da tela cheia' : 'Abrir GIF em tela cheia'
                      }
                      className="absolute bottom-3 right-3 inline-flex items-center gap-1.5 rounded-lg border border-indigo-300/30 bg-black/80 px-2.5 py-1.5 text-[11px] font-medium text-slate-100 backdrop-blur-sm transition-colors hover:border-sky-400/70 hover:text-white"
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
                ) : usePreviewSmooth ? (
                  <SmoothVideoCanvas
                    key={`${previewItem.id}:${previewMediaUrl}:smooth`}
                    mediaUrl={previewMediaUrl}
                    title={previewItem.title}
                    loopEnabled={previewLoop}
                    playbackSpeed={previewSpeed}
                    autoPlay
                    onFallbackFailed={() => setPreviewSmoothFailed(true)}
                    onCacheLoaded={(info) => {
                      if (info.durationSec > 0) setPreviewMeasuredDurationSec(info.durationSec);
                    }}
                  />
                ) : (
                  <video
                    ref={previewVideoRef}
                    src={previewMediaUrl}
                    controls
                    autoPlay
                    loop={previewLoop}
                    playsInline
                    preload="metadata"
                    onError={handlePreviewStreamError}
                    onLoadedMetadata={(e) => {
                      const d = e.currentTarget.duration;
                      if (Number.isFinite(d) && d > 0) {
                        setPreviewMeasuredDurationSec(d);
                      }
                      const rate = clampPlaybackSpeed(previewSpeed);
                      e.currentTarget.defaultPlaybackRate = rate;
                      e.currentTarget.playbackRate = rate;
                    }}
                    onPlay={(e) => {
                      setPreviewNativePlaying(true);
                      previewLastProgressRef.current = {
                        time: e.currentTarget.currentTime,
                        wallMs: performance.now(),
                      };
                      const rate = clampPlaybackSpeed(previewSpeed);
                      e.currentTarget.defaultPlaybackRate = rate;
                      e.currentTarget.playbackRate = rate;
                    }}
                    onTimeUpdate={(e) => {
                      previewLastProgressRef.current = {
                        time: e.currentTarget.currentTime,
                        wallMs: performance.now(),
                      };
                    }}
                    onPause={(e) => {
                      const vid = e.currentTarget;
                      if (previewLoop && vid.ended) {
                        vid.currentTime = 0;
                        void vid.play().catch(() => {});
                        return;
                      }
                      setPreviewNativePlaying(false);
                    }}
                    onEnded={(e) => {
                      if (!previewLoop) {
                        setPreviewNativePlaying(false);
                        return;
                      }
                      const vid = e.currentTarget;
                      vid.currentTime = 0;
                      void vid.play().catch(() => {});
                    }}
                    className="aspect-video w-full bg-black object-contain"
                  />
                )
              ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-indigo-300/[0.1] bg-[#0B1022]/95 px-5 py-3">
              {!previewItem.isGif ? (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    data-testid="library-preview-loop-toggle"
                    aria-pressed={previewLoop}
                    onClick={() => setPreviewLoop((v) => !v)}
                    className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                      previewLoop
                        ? 'border-sky-400/60 bg-sky-500/15 text-sky-200 hover:border-sky-300/80 hover:text-white'
                        : 'border-indigo-300/[0.14] bg-[#101833] text-slate-300 hover:border-indigo-300/35 hover:text-white'
                    }`}
                  >
                    <Repeat className={`h-3.5 w-3.5 ${previewLoop ? 'text-sky-300' : 'text-slate-400'}`} />
                    {previewLoop ? 'Loop ativado' : 'Loop'}
                  </button>

                  <label className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-indigo-300/[0.14] bg-[#101833] px-3 py-2 text-xs font-medium text-slate-200">
                    <Gauge className="h-3.5 w-3.5 text-sky-400 shrink-0" aria-hidden="true" />
                    <span className="sr-only">Velocidade de reprodução</span>
                    <select
                      data-testid="library-preview-speed-select"
                      aria-label="Velocidade de reprodução"
                      value={previewSpeed}
                      onChange={(e) => setPreviewSpeed(clampPlaybackSpeed(Number(e.target.value)))}
                      className="bg-transparent font-mono text-xs font-semibold text-white tabular-nums focus:outline-none cursor-pointer"
                    >
                      {PLAYBACK_SPEED_OPTIONS.map((spd) => (
                        <option key={spd} value={spd} className="bg-[#0B1022] text-white">
                          {formatPlaybackSpeedLabel(spd)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              ) : (
                <div className="flex items-center gap-2.5">
                  <span className="text-xs text-slate-400">GIF animado</span>
                  <button
                    type="button"
                    disabled={!previewMediaUrl}
                    onClick={() => void toggleGifPreviewFullscreen()}
                    aria-label={
                      isGifFullscreen ? 'Sair da tela cheia' : 'Abrir GIF em tela cheia'
                    }
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-indigo-300/[0.16] bg-[#101833] px-3 py-2 text-xs font-medium text-slate-200 transition-colors hover:border-sky-400/60 hover:text-white disabled:opacity-45 whitespace-nowrap"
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
              )}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  data-testid="library-preview-delete-btn"
                  disabled={deletingItem}
                  onClick={() => {
                    setDeleteItemError(null);
                    setPendingDeleteItem(previewItem);
                  }}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-rose-500/35 bg-rose-950/30 px-3.5 py-2 text-xs font-semibold text-rose-200 transition-colors hover:border-rose-400/70 hover:bg-rose-900/45 hover:text-white disabled:opacity-55 whitespace-nowrap"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  Excluir
                </button>

                {(() => {
                  const previewHistoryJob = findHistoryJobForLibraryItem(previewItem, jobs);
                  if (previewHistoryJob) {
                    return (
                      <button
                        type="button"
                        data-testid="library-preview-in-history-btn"
                        onClick={() => {
                          setPreviewItem(null);
                          onOpenHistoryJob(previewHistoryJob.id);
                        }}
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-emerald-400/35 bg-emerald-500/10 px-3.5 py-2 text-xs font-semibold text-emerald-200 transition-colors hover:border-emerald-400/60 hover:text-white whitespace-nowrap"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        No histórico
                      </button>
                    );
                  }
                  return (
                    <button
                      type="button"
                      data-testid="library-preview-import-history-btn"
                      disabled={importingItemId === previewItem.id || importingAll}
                      onClick={() => void handleImportToHistory(previewItem)}
                      className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-indigo-400/35 bg-indigo-500/15 px-3.5 py-2 text-xs font-semibold text-indigo-100 transition-colors hover:border-indigo-300/60 hover:bg-indigo-500/25 hover:text-white disabled:opacity-55 whitespace-nowrap"
                    >
                      {importingItemId === previewItem.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <History className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      {importingItemId === previewItem.id ? 'Importando...' : 'Importar p/ Histórico'}
                    </button>
                  );
                })()}

                <button
                  type="button"
                  disabled={downloadingItemId === previewItem.id}
                  onClick={() => void handleDownloadItem(previewItem)}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-indigo-300/[0.16] bg-[#101833] px-3.5 py-2 text-xs font-semibold text-slate-200 transition-colors hover:border-sky-400/50 hover:text-white disabled:opacity-55 whitespace-nowrap"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Baixar vídeo
                </button>

                <button
                  type="button"
                  disabled={openingItemId === previewItem.id}
                  onClick={() => void handleOpenItem(previewItem)}
                  className="btn-indigo-glow inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-semibold text-white transition-all disabled:opacity-55 whitespace-nowrap"
                >
                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  {previewItem.kind === 'interpolated' ? 'Abrir no Estúdio' : 'Interpolar no Estúdio'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {pendingDeleteItem && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="library-delete-title"
          data-testid="library-delete-modal"
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4"
          onClick={() => {
            if (!deletingItem) {
              setPendingDeleteItem(null);
              setDeleteItemError(null);
            }
          }}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-indigo-300/[0.18] bg-[#0B1022] p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-rose-400/35 bg-rose-500/15 text-rose-300">
                <Trash2 className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h2 id="library-delete-title" className="font-display text-base font-semibold text-white">
                  Excluir vídeo da Biblioteca
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-slate-300">
                  {pendingDeleteItem.driveFileId ? (
                    <>
                      Este arquivo também será removido da pasta{' '}
                      <strong className="text-white">FluxoFrame</strong> no seu Google Drive.
                    </>
                  ) : (
                    'Esta ação removerá o vídeo da sua Biblioteca e do histórico.'
                  )}
                </p>
              </div>
            </div>

            <div className="mt-4 space-y-1 rounded-xl border border-indigo-300/[0.1] bg-[#070B1A] p-3 text-xs text-slate-300">
              <p className="truncate font-semibold text-white" title={pendingDeleteItem.title}>
                {pendingDeleteItem.title}
              </p>
              <p className="truncate font-mono text-[11px] text-slate-400" title={pendingDeleteItem.fileName}>
                {pendingDeleteItem.fileName}
              </p>
              <p className="text-[11px] text-slate-400 tabular-nums">
                {formatInterpolatedStatusLabel(pendingDeleteItem)}
                {pendingDeleteItem.sizeBytes > 0 ? ` · ${formatBytes(pendingDeleteItem.sizeBytes)}` : ''}
                {pendingDeleteItem.driveFileId ? ' · Google Drive' : ' · Servidor'}
              </p>
            </div>

            {pendingDeleteItem.driveFileId && !googleAccessToken && (
              <p className="mt-3 text-xs leading-relaxed text-amber-300">
                Conecte sua conta Google para confirmar a exclusão permanente no Google Drive.
              </p>
            )}

            {deleteItemError && (
              <p role="alert" className="mt-3 text-xs font-medium leading-relaxed text-rose-400">
                {deleteItemError}
              </p>
            )}

            <div className="mt-5 flex flex-col gap-2">
              {pendingDeleteItem.driveFileId ? (
                <>
                  <button
                    type="button"
                    data-testid="library-delete-confirm-drive-btn"
                    disabled={deletingItem || !googleAccessToken}
                    onClick={() => void handleConfirmDelete(true)}
                    className="btn-danger-glow inline-flex min-h-[42px] w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition-all disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {deletingItem && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                    {deletingItem ? 'Excluindo...' : 'Excluir da Biblioteca e do Drive'}
                  </button>
                  {pendingDeleteItem.jobId && pendingDeleteItem.origin !== 'drive_only' && (
                    <button
                      type="button"
                      data-testid="library-delete-confirm-library-only-btn"
                      disabled={deletingItem}
                      onClick={() => void handleConfirmDelete(false)}
                      className="min-h-[40px] w-full rounded-xl border border-indigo-300/[0.18] bg-[#121933] px-4 py-2.5 text-xs font-semibold text-slate-200 transition-colors hover:border-sky-400/60 hover:text-white disabled:opacity-50"
                    >
                      Desvincular do histórico (manter no Drive)
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  data-testid="library-delete-confirm-local-btn"
                  disabled={deletingItem}
                  onClick={() => void handleConfirmDelete(false)}
                  className="btn-danger-glow inline-flex min-h-[42px] w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition-all disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {deletingItem && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                  {deletingItem ? 'Excluindo...' : 'Excluir vídeo'}
                </button>
              )}
              <button
                type="button"
                data-testid="library-delete-cancel-btn"
                disabled={deletingItem}
                onClick={() => {
                  setPendingDeleteItem(null);
                  setDeleteItemError(null);
                }}
                className="min-h-[40px] w-full rounded-xl px-4 py-2 text-xs font-medium text-slate-400 transition-colors hover:text-white disabled:opacity-50"
              >
                Cancelar
              </button>
            </div>
          </div>
        </div>
      )}
      <DragPreviewOverlay preview={dragPreview} />
    </div>
  );
};
