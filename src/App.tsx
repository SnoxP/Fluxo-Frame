import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Home,
  LogOut,
  Menu,
  Radio,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  ColabGpuHardwareDetails,
  ColabInspectResult,
  ColabRuntimeInfo,
  CreateJobPayload,
  GoogleUserInfo,
  LogEntry,
  OutputCodec,
  VideoJob,
  WorkerStatus,
} from './types/interpolation';
import {
  UPLOAD_CHUNK_BYTES,
  buildVideoTitleWithFps,
  calculateTargetSpecs,
  formatMultiplierLabel,
  formatTrimTag,
  getDefaultCodecForFileName,
  getOutputExtensionForCodec,
  getStatusLabel,
  inferVideoMimeType,
  isEphemeralPreviewUrl,
  isGenericOrAutoVideoTitle,
  normalizePickedVideoFileName,
  normalizeTrimRange,
  normalizeWorkerBaseUrls,
} from './utils/interpolation';
import {
  cancelGoogleColabSignIn,
  clearGoogleOAuthTokenOnly,
  getFreshFirebaseIdToken,
  googleColabSignIn,
  googleColabSignOut,
  initGoogleAuth,
  saveGoogleOAuthSessionMeta,
  setInMemoryGoogleAccessToken,
  type RestoredGoogleAuth,
} from './utils/googleAuth';
import {
  formatGoogleAuthErrorMessage,
  getRemainingGoogleSessionMs,
  isGoogleAuthCancellationError,
} from './utils/googleAuthHelpers';
import {
  type DriveExistingFileMatch,
  type DriveInterpolatedFileMatch,
  type DriveLibraryFileEntry,
  GoogleDriveError,
  checkGoogleDriveFileExists,
  checkGoogleDriveReadScope,
  deleteDriveFile,
  ensureFluxoFrameDriveFolder,
  extractStemAndFpsFromFileName,
  findExistingDriveAssetsForVideo,
  listFluxoFrameDriveVideos,
  parseInterpolatedOutputFileName,
  uploadVideoToDrive,
} from './utils/googleDrive';
import { purgeLegacyDriveVideoCache } from './utils/driveVideoCache';
import { setDriveStreamAuthContext } from './utils/driveStream';
import {
  PREVIEW_RUNNING_RECONCILE_MS,
  buildAutoDriveReconcileKey,
  findInterpolatedMatchFromDriveCache,
  findMissingDriveSourceMatch,
  inferMultiplierForTargetFps,
  isDriveMatchFreshForActiveRun,
  isTimestampCompatibleAlternateMatch,
  shouldAutoReconcileJobFromDrive,
  shouldKeepLocalJobOverCloudSnapshot,
} from './utils/driveReconcile';
import {
  captureAndCacheFirstFrameFromFile,
  deleteCachedJobThumbnail,
  getCachedJobThumbnailBlob,
  saveJobThumbnailBlob,
} from './utils/videoThumbnails';
import {
  createJobInFirestore,
  deleteJobFromFirestore,
  formatErrorForColabLog,
  isFirestoreOfflineError,
  isFirestoreQuotaError,
  isHistoryVisibleJob,
  isJobEffectivelyCompleted,
  isValidFirestoreJobId,
  normalizeJobCompletionState,
  sortJobsNewestFirst,
  subscribeUserJobs,
  testFirestoreConnection,
  updateJobInFirestore,
} from './utils/firestoreHistory';
import { JobSidebar } from './components/JobSidebar';
import { SimplePipelineView, type UploadSourceOptions } from './components/SimplePipelineView';
import { ColabConnectModal } from './components/ColabConnectModal';
import { NewJobModal } from './components/NewJobModal';
import { LegalPage } from './components/LegalPage';
import { LibraryPage } from './components/LibraryPage';
import {
  type CompletionToastItem,
  NotificationBellMenu,
  NotificationToastStack,
} from './components/NotificationCenter';
import {
  type JobObservedNotifyState,
  type NotificationPreferences,
  evaluateCompletionNotifications,
  formatCompletionSummary,
  loadNotificationPreferences,
  playCompletionChime,
  saveNotificationPreferences,
  showBrowserCompletionNotification,
} from './utils/notifications';
import {
  type LibraryVideoItem,
  buildLibraryCatalog,
  findHistoryJobForLibraryItem,
  getLibraryItemsMissingFromHistory,
  inferOutputCodecFromFileName,
} from './utils/libraryCatalog';

type AppRoutePath = '/' | '/biblioteca' | '/privacidade' | '/termos';

function normalizeAppPath(rawPath: string): AppRoutePath {
  const clean = rawPath.replace(/\/+$/, '') || '/';
  if (clean === '/biblioteca' || clean === '/library') return '/biblioteca';
  if (clean === '/privacidade' || clean === '/privacy') return '/privacidade';
  if (clean === '/termos' || clean === '/terms') return '/termos';
  return '/';
}

const DRAFT_JOB_ID = '__draft__';

const DEFAULT_DRAFT_CONFIG: CreateJobPayload = {
  title: 'Nova Interpolação',
  fileName: 'video_entrada.mp4',
  fileSizeBytes: 0,
  width: 1920,
  height: 1080,
  durationSec: 12,
  sourceFps: 30,
  multiplier: 2,
  targetMode: 'multiplier',
  engine: 'rife-v4.25',
  uhdMode: false,
  sceneDetection: true,
  sceneThreshold: 0.3,
  codec: 'h264',
  crf: 16,
  audioMode: 'copy',
  seamlessLoop: false,
  chunkDurationSec: 0,
};

export default function App() {
  const [routePath, setRoutePath] = useState<AppRoutePath>(() =>
    normalizeAppPath(window.location.pathname)
  );
  const [jobs, setJobs] = useState<VideoJob[]>([]);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [publicBaseUrl, setPublicBaseUrl] = useState<string>(
    () => normalizeWorkerBaseUrls(window.location.origin, ['https://fluxo-frame.onrender.com'])[0]
  );
  const [knownBaseUrls, setKnownBaseUrls] = useState<string[]>(() =>
    normalizeWorkerBaseUrls(window.location.origin, ['https://fluxo-frame.onrender.com'])
  );
  const [workerStatus, setWorkerStatus] = useState<WorkerStatus>({
    connected: false,
    gpuName: null,
    vramTotalMb: null,
    lastSeenAt: null,
  });

  // Held strictly in React memory (never persisted in localStorage/sessionStorage)
  const [guestSession, setGuestSession] = useState<{ token: string; workerToken: string } | null>(null);
  const [sessionRetryTick, setSessionRetryTick] = useState(0);

  // Google Colab OAuth state (access token strictly in memory; 14-day identity persisted in IndexedDB + HttpOnly cookie)
  const [authResolved, setAuthResolved] = useState(false);
  const [googleUser, setGoogleUser] = useState<GoogleUserInfo | null>(null);
  const [googleAccessToken, setGoogleAccessToken] = useState<string | null>(null);
  const [googleLoginExpiresAt, setGoogleLoginExpiresAt] = useState<number | null>(null);
  const [restoringGoogleOAuth, setRestoringGoogleOAuth] = useState(false);
  const [colabInspect, setColabInspect] = useState<ColabInspectResult | null>(null);
  const [colabGpuDetails, setColabGpuDetails] = useState<ColabGpuHardwareDetails | null>(null);
  const [inspectingGpuHardware, setInspectingGpuHardware] = useState(false);
  const [inspectGpuError, setInspectGpuError] = useState<string | null>(null);
  const [colabAuthBusy, setColabAuthBusy] = useState(false);
  const [colabAuthError, setColabAuthError] = useState<string | null>(null);
  const [extraColabUrls, setExtraColabUrls] = useState<string[]>([]);

  const activeBearerTokenRef = useRef<string | null>(null);
  const handleInspectColabRef = useRef<((tokenOverride?: string) => Promise<void>) | null>(null);
  const handleGoogleDisconnectRef = useRef<(() => Promise<void>) | null>(null);
  const expireGoogleOAuthTokenOnlyRef = useRef<(() => void) | null>(null);
  const googleConnectAttemptRef = useRef(0);
  const googleUserRef = useRef<GoogleUserInfo | null>(null);
  googleUserRef.current = googleUser;
  const jobsRef = useRef<VideoJob[]>([]);
  jobsRef.current = jobs;
  const activeJobIdRef = useRef<string | null>(null);
  activeJobIdRef.current = activeJobId;
  const recentlyCreatedIdsRef = useRef<Map<string, number>>(new Map());
  const sessionJobIdsRef = useRef<Set<string>>(new Set());
  const syncedCloudIdsRef = useRef<Set<string>>(new Set());
  const cleanedCloudIdsRef = useRef<Set<string>>(new Set());
  const firestoreHydratedRef = useRef<boolean>(false);
  const lastFirestoreUiWarnRef = useRef<number>(0);
  const uploadingJobIdsRef = useRef<Set<string>>(new Set());
  const hydratedServerIdsRef = useRef<Set<string>>(new Set());
  const sessionColabStartedIdsRef = useRef<Set<string>>(new Set());
  const sessionColabStartedAtRef = useRef<Map<string, number>>(new Map());
  const excludedReconcileDriveIdsRef = useRef<Map<string, Set<string>>>(new Map());
  const autoDriveCheckRef = useRef<Map<string, number>>(new Map());
  const autoDriveInFlightIdsRef = useRef<Set<string>>(new Set());
  const firestoreSyncTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const observedJobStatesRef = useRef<Map<string, JobObservedNotifyState>>(new Map());
  const suppressCompletionNotifyIdsRef = useRef<Set<string>>(new Set());
  const baseDocumentTitleRef = useRef<string>(
    typeof document !== 'undefined' ? document.title || 'FluxoFrame' : 'FluxoFrame'
  );

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [newModalOpen, setNewModalOpen] = useState(false);
  const [colabModalOpen, setColabModalOpen] = useState(false);
  const [colabModalTab, setColabModalTab] = useState<'auto' | 'manual'>('auto');
  const [pendingDeleteDriveJob, setPendingDeleteDriveJob] = useState<VideoJob | null>(null);
  const [deletingDriveJob, setDeletingDriveJob] = useState(false);
  const [deleteDriveError, setDeleteDriveError] = useState<string | null>(null);
  const [driveDuplicateWarning, setDriveDuplicateWarning] = useState<{
    jobId: string;
    message: string;
    alternateDriveResult?: DriveInterpolatedFileMatch;
    alternateSourceDriveId?: string;
    alternateFolderId?: string;
    needsDriveScopeRefresh?: boolean;
  } | null>(null);
  const [draftConfig, setDraftConfig] = useState<CreateJobPayload>(DEFAULT_DRAFT_CONFIG);
  const [draftLogs, setDraftLogs] = useState<LogEntry[]>([]);
  const [driveLibraryFiles, setDriveLibraryFiles] = useState<DriveLibraryFileEntry[]>([]);
  const [driveLibraryLoading, setDriveLibraryLoading] = useState(false);
  const [driveLibraryError, setDriveLibraryError] = useState<string | null>(null);
  const [driveLibraryScopeLimited, setDriveLibraryScopeLimited] = useState(false);
  const driveLibraryLastFetchedRef = useRef<number>(0);
  const autoDriveSourceHealRef = useRef<Set<string>>(new Set());
  const [notifPrefs, setNotifPrefs] = useState<NotificationPreferences>(() => loadNotificationPreferences());
  const notifPrefsRef = useRef(notifPrefs);
  notifPrefsRef.current = notifPrefs;
  const [completionToasts, setCompletionToasts] = useState<CompletionToastItem[]>([]);

  const navigateTo = useCallback((nextPath: AppRoutePath) => {
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
    setRoutePath(nextPath);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  useEffect(() => {
    const handlePopState = () => {
      setRoutePath(normalizeAppPath(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const dismissCompletionToast = useCallback((toastId: string) => {
    setCompletionToasts((prev) => prev.filter((t) => t.id !== toastId));
  }, []);

  const updateNotificationPrefs = useCallback((next: NotificationPreferences) => {
    setNotifPrefs(next);
    saveNotificationPreferences(next);
  }, []);

  const notifyJobCompleted = useCallback(
    (
      job: Pick<VideoJob, 'id' | 'title' | 'targetFps' | 'codec' | 'durationSec' | 'trimStartSec' | 'trimEndSec'>,
      opts?: { isTest?: boolean }
    ) => {
      const prefs = notifPrefsRef.current;
      if (!opts?.isTest && !prefs.enabled) return;

      if (prefs.soundEnabled) {
        playCompletionChime({ force: Boolean(opts?.isTest) });
      }

      const toastId = `toast_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const summary = opts?.isTest
        ? 'Som e alerta na tela prontos para quando seu vídeo terminar'
        : formatCompletionSummary(job);

      setCompletionToasts((prev) => [
        ...prev.slice(-2),
        {
          id: toastId,
          jobId: job.id,
          title: opts?.isTest ? 'Notificações ativadas' : job.title,
          summary,
          isTest: opts?.isTest,
        },
      ]);

      window.setTimeout(() => {
        setCompletionToasts((prev) => prev.filter((t) => t.id !== toastId));
      }, 10_000);

      if (!opts?.isTest) {
        if (typeof document !== 'undefined' && document.hidden) {
          document.title = `✓ Pronto: ${job.title} — FluxoFrame`;
        }
        if (prefs.browserNotificationsEnabled) {
          showBrowserCompletionNotification(job, () => {
            setActiveJobId(job.id);
            navigateTo('/');
          });
        }
      }
    },
    [navigateTo]
  );

  useEffect(() => {
    const restoreTitle = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        document.title = baseDocumentTitleRef.current;
      }
    };
    window.addEventListener('focus', restoreTitle);
    document.addEventListener('visibilitychange', restoreTitle);
    return () => {
      window.removeEventListener('focus', restoreTitle);
      document.removeEventListener('visibilitychange', restoreTitle);
    };
  }, []);

  const activeBearerToken = guestSession?.token ?? null;
  activeBearerTokenRef.current = activeBearerToken;
  const effectiveWorkerToken = guestSession?.workerToken ?? '';

  const authHeaders = useCallback((): Record<string, string> => {
    return activeBearerToken ? { Authorization: `Bearer ${activeBearerToken}` } : {};
  }, [activeBearerToken]);

  const colabHeaders = useCallback(
    (tokenOverride?: string): Record<string, string> => {
      const tokenToUse = tokenOverride ?? googleAccessToken;
      const headers: Record<string, string> = {};
      if (tokenToUse) {
        headers.Authorization = `Bearer ${tokenToUse}`;
      }
      if (activeBearerToken) {
        headers['X-App-Session'] = activeBearerToken;
      }
      return headers;
    },
    [activeBearerToken, googleAccessToken]
  );

  useEffect(() => {
    void purgeLegacyDriveVideoCache();
  }, []);

  useEffect(() => {
    setDriveStreamAuthContext({
      appSessionToken: activeBearerToken,
      googleAccessToken,
    });
  }, [activeBearerToken, googleAccessToken]);

  const expireGoogleOAuthTokenOnly = useCallback(() => {
    setInMemoryGoogleAccessToken(null);
    setGoogleAccessToken(null);
    setGoogleLoginExpiresAt(null);
    setColabInspect(null);
    setColabGpuDetails(null);
    setDriveStreamAuthContext({ googleAccessToken: null });
    void clearGoogleOAuthTokenOnly();
  }, []);
  expireGoogleOAuthTokenOnlyRef.current = expireGoogleOAuthTokenOnly;

  const syncGoogleServerSession = useCallback(
    async (
      idToken: string,
      accessToken: string | null,
      userMeta?: { uid: string; email: string }
    ) => {
      if (!accessToken) {
        setRestoringGoogleOAuth(true);
      }
      const ctrl = new AbortController();
      const timeoutId = setTimeout(() => ctrl.abort(), 12000);
      try {
        const ensureGuestFallback = async () => {
          if (activeBearerTokenRef.current) return;
          try {
            const gRes = await fetch('/api/auth/guest', {
              method: 'POST',
              headers: { 'X-Requested-With': 'FluxoFrame' },
            });
            if (gRes.ok) {
              const gData = (await gRes.json()) as { token?: string; workerToken?: string };
              if (gData.token) {
                setGuestSession((prev) =>
                  prev ?? { token: gData.token!, workerToken: gData.workerToken ?? '' }
                );
              }
            }
          } catch {
            // Will let retry button handle offline state
            setLoading(false);
          }
        };

        let tokenToVerify = idToken.trim();
        if (!tokenToVerify) {
          tokenToVerify = (await getFreshFirebaseIdToken(true)) || '';
        }
        if (!tokenToVerify) {
          await ensureGuestFallback();
          return;
        }

        const postSession = (candidateIdToken: string) => {
          const prevBearer = activeBearerTokenRef.current;
          return fetch('/api/auth/google-session', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Requested-With': 'FluxoFrame',
              ...(prevBearer ? { Authorization: `Bearer ${prevBearer}` } : {}),
            },
            body: JSON.stringify({ idToken: candidateIdToken, accessToken }),
            signal: ctrl.signal,
          });
        };

        let res = await postSession(tokenToVerify);
        if (res.status === 401) {
          const refreshedIdToken = await getFreshFirebaseIdToken(true);
          if (refreshedIdToken && refreshedIdToken !== tokenToVerify) {
            res = await postSession(refreshedIdToken);
          }
        }
        if (!res.ok) {
          await ensureGuestFallback();
          return;
        }
        const data = (await res.json()) as {
          token?: string;
          workerToken?: string;
          expiresAt?: number | null;
          oauthExpiresAt?: number | null;
          googleAccessToken?: string | null;
          driveStreamTicket?: string | null;
          driveStreamTicketExpiresAt?: number | null;
        };
        if (data.token) {
          setGuestSession({ token: data.token, workerToken: data.workerToken ?? '' });
        }
        const effectiveOauthExpiresAt =
          typeof data.oauthExpiresAt === 'number' ? data.oauthExpiresAt : null;
        if (effectiveOauthExpiresAt !== null) {
          setGoogleLoginExpiresAt(effectiveOauthExpiresAt);
        }
        if (data.driveStreamTicket && typeof data.driveStreamTicketExpiresAt === 'number') {
          setDriveStreamAuthContext({
            appSessionToken: data.token ?? activeBearerTokenRef.current,
            googleAccessToken: accessToken ?? data.googleAccessToken ?? null,
            initialTicket: data.driveStreamTicket,
            initialTicketExpiresAt: data.driveStreamTicketExpiresAt,
          });
        }
        if (!accessToken) {
          if (data.googleAccessToken) {
            setInMemoryGoogleAccessToken(data.googleAccessToken);
            setGoogleAccessToken(data.googleAccessToken);
            if (userMeta && effectiveOauthExpiresAt) {
              void saveGoogleOAuthSessionMeta({
                uid: userMeta.uid,
                email: userMeta.email,
                accessToken: data.googleAccessToken,
                expiresAt: effectiveOauthExpiresAt,
              });
            }
            void handleInspectColabRef.current?.(data.googleAccessToken);
          } else {
            // Keep the Google/Firebase account logged in; only Drive/Colab OAuth token awaits renewal
            setInMemoryGoogleAccessToken(null);
            setGoogleAccessToken(null);
            setGoogleLoginExpiresAt(null);
          }
        }
      } catch {
        // Silent fallback; client Firebase auth state stays intact across reloads
        if (!activeBearerTokenRef.current) {
          try {
            const gRes = await fetch('/api/auth/guest', {
              method: 'POST',
              headers: { 'X-Requested-With': 'FluxoFrame' },
            });
            if (gRes.ok) {
              const gData = (await gRes.json()) as { token?: string; workerToken?: string };
              if (gData.token) {
                setGuestSession((prev) =>
                  prev ?? { token: gData.token!, workerToken: gData.workerToken ?? '' }
                );
              }
            }
          } catch {
            setLoading(false);
          }
        }
      } finally {
        clearTimeout(timeoutId);
        setRestoringGoogleOAuth(false);
      }
    },
    []
  );

  const appendErrorToLogsRef = useRef<
    (jobId: string | null, err: unknown, opts?: { context?: string; syncCloud?: boolean }) => void
  >(() => {});

  const scheduleFirestoreSync = useCallback((job: VideoJob, immediate = false) => {
    const uid = googleUserRef.current?.uid;
    if (!uid || job.isDemo || !isValidFirestoreJobId(job.id)) return;
    const prevTimer = firestoreSyncTimersRef.current.get(job.id);
    if (prevTimer) {
      clearTimeout(prevTimer);
      firestoreSyncTimersRef.current.delete(job.id);
    }
    if (!isHistoryVisibleJob(job)) {
      if (syncedCloudIdsRef.current.has(job.id)) {
        syncedCloudIdsRef.current.delete(job.id);
        void deleteJobFromFirestore(uid, job.id).catch(() => {});
      }
      return;
    }
    syncedCloudIdsRef.current.add(job.id);
    const pushNow = () => {
      const activeUid = googleUserRef.current?.uid;
      if (!activeUid) return;
      void updateJobInFirestore(activeUid, job).catch((err) => {
        if (isFirestoreQuotaError(err) || isFirestoreOfflineError(err)) {
          const nowMs = Date.now();
          if (nowMs - lastFirestoreUiWarnRef.current > 60000) {
            lastFirestoreUiWarnRef.current = nowMs;
            const friendly = isFirestoreQuotaError(err)
              ? 'Cota diária do Firestore atingida — alterações continuam salvas nesta sessão até a cota reiniciar.'
              : 'Firestore temporariamente offline — alterações continuam salvas nesta sessão.';
            console.warn(friendly);
            setError((prev) => prev ?? friendly);
          }
          return;
        }
        console.warn('Falha ao sincronizar histórico com Firestore:', formatErrorForColabLog(err));
      });
    };
    if (immediate || job.status !== 'running') {
      pushNow();
    } else {
      const timer = setTimeout(() => {
        firestoreSyncTimersRef.current.delete(job.id);
        pushNow();
      }, 2200);
      firestoreSyncTimersRef.current.set(job.id, timer);
    }
  }, []);

  const appendErrorToLogs = useCallback(
    (jobId: string | null, err: unknown, opts?: { context?: string; syncCloud?: boolean }) => {
      const message = formatErrorForColabLog(err, opts?.context);
      const nowIso = new Date().toISOString();
      const entryId = `log_err_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const entry: LogEntry = {
        id: entryId,
        timestamp: nowIso,
        level: 'error',
        message,
      };
      const targetId = jobId && jobId !== DRAFT_JOB_ID ? jobId : activeJobIdRef.current;

      if (targetId && targetId !== DRAFT_JOB_ID && jobsRef.current.some((j) => j.id === targetId)) {
        let updatedForSync: VideoJob | null = null;
        setJobs((prev) =>
          prev.map((j) => {
            if (j.id !== targetId) return j;
            const nowMs = Date.now();
            const isRecentDuplicate = j.logs
              .slice(-5)
              .some(
                (entryLog) =>
                  entryLog.level === 'error' &&
                  entryLog.message === message &&
                  nowMs - Date.parse(entryLog.timestamp) < 15000
              );
            if (isRecentDuplicate) {
              return j;
            }
            const nextJob: VideoJob = {
              ...j,
              updatedAt: nowIso,
              logs: [...j.logs.slice(-299), entry],
            };
            updatedForSync = nextJob;
            return nextJob;
          })
        );
        if (updatedForSync && opts?.syncCloud !== false) {
          scheduleFirestoreSync(updatedForSync, true);
        }
        return;
      }

      setDraftLogs((prev) => {
        const nowMs = Date.now();
        const isRecentDuplicate = prev
          .slice(-5)
          .some(
            (entryLog) =>
              entryLog.level === 'error' &&
              entryLog.message === message &&
              nowMs - Date.parse(entryLog.timestamp) < 15000
          );
        if (isRecentDuplicate) {
          return prev;
        }
        return [...prev.slice(-59), entry];
      });
    },
    [scheduleFirestoreSync]
  );

  appendErrorToLogsRef.current = appendErrorToLogs;

  const ensureJobHydratedOnServer = useCallback(
    async (jobId: string): Promise<void> => {
      if (!googleUserRef.current || !activeBearerTokenRef.current) return;
      if (hydratedServerIdsRef.current.has(jobId)) return;
      const target = jobsRef.current.find((j) => j.id === jobId);
      if (!target) return;
      try {
        const res = await fetch('/api/jobs/hydrate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${activeBearerTokenRef.current}`,
          },
          body: JSON.stringify(target),
        });
        if (res.ok) {
          hydratedServerIdsRef.current.add(jobId);
        }
      } catch {
        // Server mutation will handle or retry
      }
    },
    []
  );

  // Firestore healthcheck runs inside the signed-in subscription effect to avoid unauthenticated 403s.

  useEffect(() => {
    return initGoogleAuth(
      (restored: RestoredGoogleAuth) => {
        setGoogleUser(restored.user);
        setGoogleLoginExpiresAt(restored.expiresAt);
        setAuthResolved(true);
        if (restored.accessToken) {
          setGoogleAccessToken(restored.accessToken);
          void handleInspectColabRef.current?.(restored.accessToken);
        } else {
          setGoogleAccessToken(null);
        }
        void syncGoogleServerSession(restored.idToken, restored.accessToken, {
          uid: restored.user.uid,
          email: restored.user.email,
        });
      },
      () => {
        setGoogleUser(null);
        setGoogleAccessToken(null);
        setGoogleLoginExpiresAt(null);
        setRestoringGoogleOAuth(false);
        setJobs([]);
        setDraftLogs([]);
        setActiveJobId(null);
        sessionJobIdsRef.current.clear();
        syncedCloudIdsRef.current.clear();
        cleanedCloudIdsRef.current.clear();
        firestoreHydratedRef.current = false;
        recentlyCreatedIdsRef.current.clear();
        hydratedServerIdsRef.current.clear();
        sessionColabStartedIdsRef.current.clear();
        sessionColabStartedAtRef.current.clear();
        excludedReconcileDriveIdsRef.current.clear();
        autoDriveCheckRef.current.clear();
        autoDriveInFlightIdsRef.current.clear();
        observedJobStatesRef.current.clear();
        suppressCompletionNotifyIdsRef.current.clear();
        for (const timer of firestoreSyncTimersRef.current.values()) {
          clearTimeout(timer);
        }
        firestoreSyncTimersRef.current.clear();
        setColabInspect(null);
        setColabGpuDetails(null);
        setInspectGpuError(null);
        setDriveLibraryFiles([]);
        setDriveLibraryError(null);
        setDriveLibraryScopeLimited(false);
        driveLibraryLastFetchedRef.current = 0;
        setAuthResolved(true);
      }
    );
  }, [syncGoogleServerSession]);

  // Expire only the short-lived Google Drive/Colab OAuth token when its 55-minute window ends,
  // keeping the user account signed in across reloads and tabs.
  useEffect(() => {
    if (!googleUser || !googleAccessToken || !googleLoginExpiresAt) return;
    const remainingMs = getRemainingGoogleSessionMs(googleLoginExpiresAt);
    if (remainingMs <= 0) {
      expireGoogleOAuthTokenOnly();
      return;
    }
    const timer = setTimeout(() => {
      expireGoogleOAuthTokenOnly();
    }, remainingMs);
    return () => clearTimeout(timer);
  }, [googleUser, googleAccessToken, googleLoginExpiresAt, expireGoogleOAuthTokenOnly]);

  // Live Firestore subscription strictly for the logged-in Google user
  useEffect(() => {
    const uid = googleUser?.uid;
    if (!uid) {
      firestoreHydratedRef.current = false;
      setJobs([]);
      setActiveJobId(null);
      return;
    }
    void testFirestoreConnection(uid);
    const unsub = subscribeUserJobs(
      uid,
      (cloudJobs) => {
        firestoreHydratedRef.current = true;
        const visibleCloudJobs: VideoJob[] = [];
        for (const cloudJob of cloudJobs) {
          if (isHistoryVisibleJob(cloudJob)) {
            syncedCloudIdsRef.current.add(cloudJob.id);
            visibleCloudJobs.push(cloudJob);
          } else if (!cleanedCloudIdsRef.current.has(cloudJob.id)) {
            cleanedCloudIdsRef.current.add(cloudJob.id);
            syncedCloudIdsRef.current.delete(cloudJob.id);
            void deleteJobFromFirestore(uid, cloudJob.id).catch(() => {});
          }
        }
        const now = Date.now();
        setJobs((prev) => {
          const merged = visibleCloudJobs.map((cloudJob) => {
            const local = prev.find((p) => p.id === cloudJob.id);
            if (shouldKeepLocalJobOverCloudSnapshot(local, cloudJob)) {
              return local!;
            }
            return cloudJob;
          });
          for (const local of prev) {
            const createdTs = recentlyCreatedIdsRef.current.get(local.id);
            const isInSession = sessionJobIdsRef.current.has(local.id);
            if (
              (isInSession || (createdTs && now - createdTs < 15000)) &&
              !merged.some((m) => m.id === local.id)
            ) {
              merged.unshift(local);
            }
          }
          return sortJobsNewestFirst(merged);
        });
        setActiveJobId((prev) => {
          if (!prev) return null;
          if (visibleCloudJobs.some((j) => j.id === prev)) return prev;
          if (sessionJobIdsRef.current.has(prev)) return prev;
          const createdTs = recentlyCreatedIdsRef.current.get(prev);
          if (createdTs && Date.now() - createdTs < 15000) return prev;
          return null;
        });
      },
      (err) => {
        const nowMs = Date.now();
        if (nowMs - lastFirestoreUiWarnRef.current > 60000) {
          lastFirestoreUiWarnRef.current = nowMs;
          if (isFirestoreQuotaError(err)) {
            console.warn('Cota diária do Firestore atingida.');
            setError(
              (prev) =>
                prev ??
                'Cota diária do Firestore atingida — o app continua funcionando localmente até a cota reiniciar.'
            );
          } else if (!isFirestoreOfflineError(err)) {
            console.warn('Assinatura do Firestore:', formatErrorForColabLog(err));
          }
        }
      }
    );
    return () => {
      unsub();
    };
  }, [googleUser?.uid]);

  const mergeServerJobsIfLoggedIn = useCallback(
    (serverList: VideoJob[]) => {
      const uid = googleUserRef.current?.uid;
      if (!uid) {
        setJobs([]);
        return;
      }
      const normalizedList = serverList.map(normalizeJobCompletionState);
      for (const sJob of normalizedList) {
        hydratedServerIdsRef.current.add(sJob.id);
      }
      setJobs((prev) => {
        const byId = new Map<string, VideoJob>();
        for (const p of prev) {
          if (isHistoryVisibleJob(p) || sessionJobIdsRef.current.has(p.id)) {
            byId.set(p.id, p);
          }
        }
        for (const sJob of normalizedList) {
          const isVisible = isHistoryVisibleJob(sJob);
          if (!isVisible && !sessionJobIdsRef.current.has(sJob.id)) {
            continue;
          }
          const existing = byId.get(sJob.id);
          if (!existing) {
            byId.set(sJob.id, sJob);
            if (isVisible && firestoreHydratedRef.current && !syncedCloudIdsRef.current.has(sJob.id)) {
              syncedCloudIdsRef.current.add(sJob.id);
              void createJobInFirestore(uid, sJob).catch(() => {});
            }
          } else {
            const sDone = isJobEffectivelyCompleted(sJob);
            const existingDone = isJobEffectivelyCompleted(existing);
            const sNewer = Date.parse(sJob.updatedAt) > Date.parse(existing.updatedAt);
            const shouldAdoptServer =
              !shouldKeepLocalJobOverCloudSnapshot(existing, sJob) &&
              ((sDone && !existingDone) ||
                sNewer ||
                (sJob.status === 'running' &&
                  existing.status === 'running' &&
                  sJob.progressPercent > existing.progressPercent) ||
                (sJob.hasUploadedResult && !existing.hasUploadedResult) ||
                (sJob.hasUploadedSource && !existing.hasUploadedSource));
            if (shouldAdoptServer) {
              byId.set(sJob.id, sJob);
              if (
                isVisible &&
                ((sJob.hasUploadedSource && !existing.hasUploadedSource) ||
                  (sJob.hasUploadedResult && !existing.hasUploadedResult) ||
                  (sDone && !existingDone) ||
                  (sJob.status === 'error' && existing.status !== 'error'))
              ) {
                scheduleFirestoreSync(sJob, true);
              }
            }
          }
        }
        const nextList = sortJobsNewestFirst(Array.from(byId.values()));
        if (
          nextList.length === prev.length &&
          nextList.every((item, idx) => item === prev[idx])
        ) {
          return prev;
        }
        return nextList;
      });
    },
    [scheduleFirestoreSync]
  );

  const loadInitialData = useCallback(async () => {
    try {
      setError(null);
      const headers = authHeaders();
      const [jobsRes, cfgRes] = await Promise.all([
        googleUserRef.current ? fetch('/api/jobs', { headers }) : Promise.resolve(null),
        fetch('/api/config', { headers }),
      ]);
      if (jobsRes) {
        if (!jobsRes.ok) throw new Error('Falha ao carregar histórico de vídeos.');
        const list = (await jobsRes.json()) as VideoJob[];
        mergeServerJobsIfLoggedIn(list);
      } else {
        setJobs([]);
      }

      if (cfgRes.ok) {
        const cfg = (await cfgRes.json()) as {
          publicBaseUrl?: string;
          knownBaseUrls?: string[];
          workerStatus?: WorkerStatus;
        };
        if (cfg.publicBaseUrl) setPublicBaseUrl(cfg.publicBaseUrl);
        if (Array.isArray(cfg.knownBaseUrls) && cfg.knownBaseUrls.length > 0) {
          setKnownBaseUrls(cfg.knownBaseUrls);
        }
        if (cfg.workerStatus) setWorkerStatus(cfg.workerStatus);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao conectar com o servidor.');
    } finally {
      setLoading(false);
    }
  }, [authHeaders, mergeServerJobsIfLoggedIn]);

  const syncJobsFromServer = useCallback(async () => {
    if (!googleUserRef.current) return;
    try {
      const res = await fetch('/api/jobs', { headers: authHeaders(), cache: 'no-store' });
      if (!res.ok) return;
      const list = (await res.json()) as VideoJob[];
      mergeServerJobsIfLoggedIn(list);
    } catch {
      // Silent retry on next tick
    }
  }, [authHeaders, mergeServerJobsIfLoggedIn]);

  const hasActiveOrQueuedJobs = useMemo(
    () => jobs.some((j) => !isJobEffectivelyCompleted(j) && (j.status === 'running' || j.queuedForWorker)),
    [jobs]
  );

  // Notify ONLY when an actively observed in-progress interpolation genuinely finishes in this session
  useEffect(() => {
    if (!googleUser) return;
    const newlyCompleted = evaluateCompletionNotifications({
      jobs,
      observedStates: observedJobStatesRef.current,
      suppressedIds: suppressCompletionNotifyIdsRef.current,
      sessionStartedIds: sessionColabStartedIdsRef.current,
    });
    for (const job of newlyCompleted) {
      notifyJobCompleted(job);
    }
  }, [jobs, googleUser, notifyJobCompleted]);

  useEffect(() => {
    if (!authResolved || googleUser || guestSession) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/auth/guest', {
          method: 'POST',
          headers: { 'X-Requested-With': 'FluxoFrame' },
        });
        if (!res.ok) throw new Error('Falha ao inicializar sessão temporária.');
        const data = (await res.json()) as { token?: string; workerToken?: string };
        if (!cancelled && data.token) {
          setGuestSession((prev) => prev ?? { token: data.token!, workerToken: data.workerToken ?? '' });
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Erro ao conectar com o servidor.');
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authResolved, googleUser, guestSession, sessionRetryTick]);

  useEffect(() => {
    if (!activeBearerToken) return;
    let cancelled = false;
    let sse: EventSource | null = null;

    loadInitialData();

    const connectSse = async () => {
      let sseUrl = '/api/events';
      try {
        const ticketRes = await fetch('/api/auth/sse-ticket', {
          method: 'POST',
          headers: { Authorization: `Bearer ${activeBearerToken}` },
        });
        if (ticketRes.ok) {
          const { ticket } = (await ticketRes.json()) as { ticket?: string };
          if (ticket) sseUrl = `/api/events?ticket=${encodeURIComponent(ticket)}`;
        }
      } catch {
        // Fall back cleanly
      }
      if (cancelled) return;

      sse = new EventSource(sseUrl);
      sse.addEventListener('open', () => {
        if (!cancelled) void syncJobsFromServer();
      });
      sse.addEventListener('jobs_snapshot', (ev) => {
        try {
          if (!googleUserRef.current) {
            setJobs([]);
            return;
          }
          const snapshot = JSON.parse((ev as MessageEvent).data) as VideoJob[];
          mergeServerJobsIfLoggedIn(snapshot);
        } catch {
          // Ignore parse errors
        }
      });

      sse.addEventListener('job_updated', (ev) => {
        try {
          const updated = normalizeJobCompletionState(
            JSON.parse((ev as MessageEvent).data) as VideoJob
          );
          if (!googleUserRef.current) {
            return;
          }
          if (!isHistoryVisibleJob(updated) && !sessionJobIdsRef.current.has(updated.id)) {
            return;
          }
          hydratedServerIdsRef.current.add(updated.id);
          let accepted = true;
          setJobs((prev) => {
            const existing = prev.find((j) => j.id === updated.id);
            if (existing && shouldKeepLocalJobOverCloudSnapshot(existing, updated)) {
              accepted = false;
              return prev;
            }
            if (existing) {
              return prev.map((j) => (j.id === updated.id ? updated : j));
            }
            return sortJobsNewestFirst([updated, ...prev]);
          });
          if (accepted && !uploadingJobIdsRef.current.has(updated.id)) {
            scheduleFirestoreSync(updated, updated.status !== 'running');
          }
        } catch {
          // Ignore parse errors
        }
      });

      sse.addEventListener('job_deleted', (ev) => {
        try {
          const { id } = JSON.parse((ev as MessageEvent).data) as { id: string };
          setJobs((prev) => {
            const next = prev.filter((j) => j.id !== id);
            setActiveJobId((curr) => (curr === id ? null : curr));
            return next;
          });
        } catch {
          // Ignore parse errors
        }
      });

      sse.addEventListener('worker_status', (ev) => {
        try {
          const st = JSON.parse((ev as MessageEvent).data) as WorkerStatus;
          setWorkerStatus(st);
        } catch {
          // Ignore parse errors
        }
      });
    };

    void connectSse();

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        void syncJobsFromServer();
      }
    };
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    const workerPoll = setInterval(() => {
      fetch('/api/worker/status', { headers: authHeaders(), cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((st: WorkerStatus | null) => {
          if (!st) return;
          setWorkerStatus((prev) =>
            prev.connected === st.connected &&
            prev.gpuName === st.gpuName &&
            prev.vramTotalMb === st.vramTotalMb &&
            prev.lastSeenAt === st.lastSeenAt
              ? prev
              : st
          );
        })
        .catch(() => {});
    }, 12000);

    return () => {
      cancelled = true;
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      clearInterval(workerPoll);
      sse?.close();
    };
  }, [activeBearerToken, authHeaders, loadInitialData, mergeServerJobsIfLoggedIn, scheduleFirestoreSync, syncJobsFromServer]);

  useEffect(() => {
    if (!hasActiveOrQueuedJobs) return;
    const pollId = setInterval(() => {
      void syncJobsFromServer();
    }, 2500);
    return () => clearInterval(pollId);
  }, [hasActiveOrQueuedJobs, syncJobsFromServer]);

  const activeJob = useMemo(
    () => (googleUser ? jobs.find((j) => j.id === activeJobId) ?? null : null),
    [googleUser, jobs, activeJobId]
  );

  const draftJob = useMemo<VideoJob>(() => {
    const specs = calculateTargetSpecs({
      sourceFps: draftConfig.sourceFps,
      multiplier: draftConfig.multiplier,
      targetFps: draftConfig.targetFps,
      targetMode: draftConfig.targetMode,
      durationSec: draftConfig.durationSec,
      width: draftConfig.width,
      height: draftConfig.height,
      engine: draftConfig.engine,
      codec: draftConfig.codec,
      crf: draftConfig.crf,
      trimStartSec: draftConfig.trimStartSec,
      trimEndSec: draftConfig.trimEndSec,
    });
    const now = new Date().toISOString();
    return {
      id: DRAFT_JOB_ID,
      token: '',
      ownerId: 'guest',
      title: draftConfig.title,
      fileName: draftConfig.fileName || 'video_entrada.mp4',
      fileSizeBytes: draftConfig.fileSizeBytes ?? 0,
      hasUploadedSource: false,
      hasUploadedResult: false,
      isDemo: false,
      width: draftConfig.width,
      height: draftConfig.height,
      durationSec: draftConfig.durationSec,
      trimStartSec: draftConfig.trimStartSec,
      trimEndSec: draftConfig.trimEndSec,
      sourceFps: draftConfig.sourceFps,
      multiplier: specs.resolvedMultiplier,
      targetFps: specs.targetFps,
      targetMode: specs.resolvedMode,
      engine: draftConfig.engine,
      uhdMode: draftConfig.uhdMode,
      sceneDetection: draftConfig.sceneDetection,
      sceneThreshold: draftConfig.sceneThreshold,
      codec: draftConfig.codec,
      crf: draftConfig.crf,
      audioMode: draftConfig.audioMode,
      seamlessLoop: Boolean(draftConfig.seamlessLoop),
      chunkDurationSec: draftConfig.chunkDurationSec ?? 0,
      status: 'waiting_colab',
      stage: 'idle',
      progressPercent: 0,
      currentFrame: 0,
      totalTargetFrames: specs.outputFrames,
      processingFps: 0,
      etaSeconds: null,
      gpuName: null,
      vramUsedMb: null,
      vramTotalMb: null,
      logs: draftLogs,
      createdAt: now,
      updatedAt: now,
    };
  }, [draftConfig, draftLogs]);

  const resolvedActiveJob = useMemo(() => {
    if (!activeJob) return null;
    if (
      activeJob.sourceUrl ||
      (activeJob.hasUploadedSource && activeJob.sourceDriveFileId) ||
      !googleAccessToken ||
      driveLibraryFiles.length === 0
    ) {
      return activeJob;
    }
    const matchedSource = findMissingDriveSourceMatch({
      job: activeJob,
      driveFiles: driveLibraryFiles,
    });
    if (!matchedSource) return activeJob;
    return {
      ...activeJob,
      hasUploadedSource: true,
      storageMode: activeJob.storageMode ?? 'google_drive',
      sourceDriveFileId: matchedSource.id,
      driveFolderId: activeJob.driveFolderId ?? matchedSource.folderId,
      fileSizeBytes:
        activeJob.fileSizeBytes > 0 ? activeJob.fileSizeBytes : matchedSource.sizeBytes,
    };
  }, [activeJob, driveLibraryFiles, googleAccessToken]);

  const displayedJob = resolvedActiveJob ?? draftJob;
  const isDraftJob = !activeJob;

  const isColabActive =
    workerStatus.connected ||
    (Boolean(googleAccessToken) &&
      !colabAuthError &&
      Boolean(
        colabInspect?.connected ||
          colabInspect?.activeGpuRuntime ||
          activeJob?.status === 'running'
      ));

  const openColabModal = useCallback((tab: 'auto' | 'manual' = 'auto') => {
    setColabModalTab(tab);
    setColabModalOpen(true);
  }, []);

  const handleRetryConnection = () => {
    setError(null);
    setLoading(true);
    if (activeBearerToken) {
      void loadInitialData();
    } else {
      setSessionRetryTick((t) => t + 1);
    }
  };

  const applyUpdatedJobState = useCallback(
    (updated: VideoJob, syncCloud = true) => {
      if (!googleUserRef.current) {
        return;
      }
      hydratedServerIdsRef.current.add(updated.id);
      setJobs((prev) => {
        const exists = prev.some((j) => j.id === updated.id);
        return exists ? prev.map((j) => (j.id === updated.id ? updated : j)) : [updated, ...prev];
      });
      if (syncCloud && !uploadingJobIdsRef.current.has(updated.id)) {
        scheduleFirestoreSync(updated, true);
      }
    },
    [scheduleFirestoreSync]
  );

  const resolveCodecForDriveMatch = useCallback(
    (match: DriveInterpolatedFileMatch, fallbackCodec: OutputCodec): OutputCodec => {
      if (match.ext === 'gif') return 'gif';
      if (match.ext === 'mov') return fallbackCodec === 'prores' ? 'prores' : 'mov';
      if (match.ext === 'mp4') return fallbackCodec === 'hevc' ? 'hevc' : 'h264';
      return fallbackCodec;
    },
    []
  );

  const applyExistingInterpolatedDriveResult = useCallback(
    async (params: {
      jobId: string;
      interpolatedMatch: DriveInterpolatedFileMatch;
      sourceDriveFileId?: string;
      sourceFileName?: string;
      sourceSizeBytes?: number;
      driveFolderId?: string;
      multiplier?: number;
      title?: string;
      fallbackCodec: OutputCodec;
      importedToHistory?: boolean;
    }): Promise<VideoJob> => {
      const {
        jobId,
        interpolatedMatch,
        sourceDriveFileId,
        sourceFileName,
        sourceSizeBytes,
        driveFolderId,
        multiplier,
        title,
        fallbackCodec,
        importedToHistory,
      } = params;
      const resolvedCodec = resolveCodecForDriveMatch(interpolatedMatch, fallbackCodec);
      const jobSnapshot = jobsRef.current.find((j) => j.id === jobId);
      const baseSourceName = sourceFileName || jobSnapshot?.fileName || interpolatedMatch.name;
      const candidateTitle = title ?? jobSnapshot?.title ?? '';
      const syncedTitle =
        interpolatedMatch.parsedFps > 0 &&
        (!candidateTitle ||
          isGenericOrAutoVideoTitle(
            candidateTitle,
            baseSourceName,
            jobSnapshot?.targetFps ?? interpolatedMatch.parsedFps
          ))
          ? buildVideoTitleWithFps(baseSourceName, interpolatedMatch.parsedFps)
          : title;

      const payloadJson = JSON.stringify({
        driveFileId: interpolatedMatch.id,
        driveFolderId: interpolatedMatch.folderId ?? driveFolderId,
        fileName: interpolatedMatch.name,
        fileSizeBytes: interpolatedMatch.sizeBytes > 0 ? interpolatedMatch.sizeBytes : undefined,
        ...(sourceDriveFileId ? { sourceDriveFileId } : {}),
        ...(sourceFileName ? { sourceFileName } : {}),
        ...(typeof sourceSizeBytes === 'number' && sourceSizeBytes >= 0 ? { sourceSizeBytes } : {}),
        ...(interpolatedMatch.parsedFps > 0 ? { detectedTargetFps: interpolatedMatch.parsedFps } : {}),
        ...(multiplier ? { multiplier } : {}),
        codec: resolvedCodec,
        ...(typeof interpolatedMatch.seamlessLoop === 'boolean'
          ? { seamlessLoop: interpolatedMatch.seamlessLoop }
          : {}),
        ...(syncedTitle ? { title: syncedTitle } : {}),
        ...(typeof importedToHistory === 'boolean' ? { importedToHistory } : {}),
      });

      await ensureJobHydratedOnServer(jobId);
      let regRes = await fetch(`/api/jobs/${jobId}/drive-reuse-result`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: payloadJson,
      });
      if (regRes.status === 404) {
        hydratedServerIdsRef.current.delete(jobId);
        await ensureJobHydratedOnServer(jobId);
        regRes = await fetch(`/api/jobs/${jobId}/drive-reuse-result`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: payloadJson,
        });
      }
      if (!regRes.ok) {
        const errBody = (await regRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(
          errBody.error || 'Não foi possível carregar o vídeo interpolado do Google Drive para o site.'
        );
      }
      const updated = (await regRes.json()) as VideoJob;
      applyUpdatedJobState(updated);
      return updated;
    },
    [authHeaders, applyUpdatedJobState, ensureJobHydratedOnServer, resolveCodecForDriveMatch]
  );

  const findExistingInterpolatedJobInHistory = useCallback(
    async (params: {
      fileName: string;
      targetFps: number;
      codec: OutputCodec;
      multiplier: number;
      seamlessLoop?: boolean;
      durationSec?: number;
      trimStartSec?: number | null;
      trimEndSec?: number | null;
      sourceFps?: number;
      sourceFpsKnown?: boolean;
      allowInferBestMultiplier?: boolean;
      excludeJobId?: string;
      accessToken?: string | null;
    }): Promise<{
      interpolatedMatch: DriveInterpolatedFileMatch;
      sourceDriveFileId?: string;
      driveFolderId?: string;
      inferredMultiplier?: number;
    } | null> => {
      const wantLoop = Boolean(params.seamlessLoop);
      const expectedTotalDur =
        typeof params.durationSec === 'number' && params.durationSec > 0
          ? params.durationSec
          : typeof params.trimStartSec === 'number' || typeof params.trimEndSec === 'number'
            ? 86400
            : 0;
      const expectedTrim =
        expectedTotalDur > 0
          ? normalizeTrimRange(expectedTotalDur, params.trimStartSec, params.trimEndSec)
          : null;
      const expectedTrimTag =
        expectedTrim && expectedTrim.enabled ? formatTrimTag(expectedTrim).toLowerCase() : null;
      const cleanSource = params.fileName.trim();
      const sourceParsed = extractStemAndFpsFromFileName(cleanSource);
      const sourceStem = sourceParsed.stem.normalize('NFC').toLowerCase();
      if (!sourceStem) return null;

      const expectedExt = getOutputExtensionForCodec(params.codec);
      const fpsTolerance = Math.max(1.5, params.targetFps * 0.04);

      const candidates = jobsRef.current.filter((j) => {
        if (params.excludeJobId && j.id === params.excludeJobId) return false;
        if (!j.hasUploadedResult || !j.resultDriveFileId) return false;
        const jobSourceParsed = extractStemAndFpsFromFileName(j.fileName);
        const jobResultParsed = j.resultFileName
          ? parseInterpolatedOutputFileName(j.resultFileName)
          : null;
        const candidateSeamless = Boolean(j.seamlessLoop || jobResultParsed?.seamlessLoop);
        if (candidateSeamless !== wantLoop) return false;
        const candTrimInfo = normalizeTrimRange(j.durationSec, j.trimStartSec, j.trimEndSec);
        const candTrimTag =
          jobResultParsed?.trimTag ??
          (candTrimInfo.enabled ? formatTrimTag(candTrimInfo).toLowerCase() : null);
        if ((candTrimTag ?? null) !== (expectedTrimTag ?? null)) return false;
        const candidateStem = (jobSourceParsed.stem || jobResultParsed?.stem || '')
          .normalize('NFC')
          .toLowerCase();
        if (candidateStem !== sourceStem) return false;
        const candidateExt = jobResultParsed?.ext || getOutputExtensionForCodec(j.codec);
        return candidateExt === expectedExt;
      });

      if (candidates.length === 0) return null;

      const token = params.accessToken ?? googleAccessToken;
      const validMults = [2, 4, 8];

      const scored = candidates
        .map((c) => {
          const resultParsed = c.resultFileName
            ? extractStemAndFpsFromFileName(c.resultFileName)
            : null;
          const effectiveFps = resultParsed?.fps ?? c.targetFps;
          const diff = Math.abs(effectiveFps - params.targetFps);
          const exactHit = diff <= fpsTolerance;
          let inferredMult: number | undefined = exactHit ? params.multiplier : undefined;

          if (!exactHit && params.allowInferBestMultiplier) {
            const refSourceFps = params.sourceFpsKnown && params.sourceFps ? params.sourceFps : c.sourceFps;
            if (refSourceFps > 0) {
              for (const m of validMults) {
                const expectedM = refSourceFps * m;
                if (Math.abs(effectiveFps - expectedM) <= Math.max(1.5, expectedM * 0.15)) {
                  inferredMult = m;
                  break;
                }
              }
              if (!inferredMult) {
                const ratio = Math.round((effectiveFps / refSourceFps) * 100) / 100;
                if (ratio >= 0.25 && ratio <= 16) {
                  inferredMult = ratio;
                }
              }
            }
            if (!inferredMult && !params.sourceFpsKnown) {
              for (const m of [params.multiplier, ...validMults]) {
                const implied = effectiveFps / m;
                if (implied >= 10 && implied <= 240) {
                  inferredMult = m;
                  break;
                }
              }
            }
          }

          return { job: c, effectiveFps, exactHit, inferredMult, diff };
        })
        .filter((entry) => entry.exactHit || entry.inferredMult !== undefined)
        .sort((a, b) => {
          if (a.exactHit !== b.exactHit) return a.exactHit ? -1 : 1;
          return a.diff - b.diff;
        });

      for (const entry of scored) {
        const fid = entry.job.resultDriveFileId!;
        let verifiedFile: DriveExistingFileMatch | null = null;
        if (token) {
          verifiedFile = await checkGoogleDriveFileExists(fid, token);
          if (!verifiedFile) continue;
        }
        const fileName =
          verifiedFile?.name ||
          entry.job.resultFileName ||
          `${sourceParsed.stem}${wantLoop ? '_loop' : ''}_${entry.effectiveFps}fps.${expectedExt}`;
        const parsedOut = parseInterpolatedOutputFileName(fileName);
        return {
          interpolatedMatch: {
            id: fid,
            name: fileName,
            sizeBytes: verifiedFile?.sizeBytes ?? entry.job.resultSizeBytes ?? 0,
            mimeType: verifiedFile?.mimeType ?? 'video/mp4',
            folderId: verifiedFile?.folderId ?? entry.job.driveFolderId,
            parsedFps: parsedOut.fps ?? entry.effectiveFps,
            ext: parsedOut.ext || expectedExt,
            seamlessLoop: parsedOut.seamlessLoop || Boolean(entry.job.seamlessLoop),
          },
          sourceDriveFileId: entry.job.sourceDriveFileId,
          driveFolderId: verifiedFile?.folderId ?? entry.job.driveFolderId,
          inferredMultiplier: entry.inferredMult,
        };
      }

      return null;
    },
    [googleAccessToken]
  );

  const handleUploadSource = async (
    jobId: string,
    file: File,
    onProgress: (pct: number) => void,
    options?: UploadSourceOptions
  ): Promise<{
    job: VideoJob | null;
    reusedFromDrive: boolean;
    reusedInterpolatedFromDrive?: boolean;
    existingDriveFileName?: string;
  }> => {
    if (!googleUserRef.current) {
      throw new Error('Entre com sua conta Google antes de enviar um vídeo.');
    }
    if (file.size <= 0) {
      throw new Error(
        'Não foi possível ler o vídeo selecionado do aparelho (arquivo vazio). Tente novamente ou escolha em Arquivos.'
      );
    }
    const uploadFileName = normalizePickedVideoFileName(file.name, file.type);
    const jobSnapshot = jobsRef.current.find((j) => j.id === jobId);
    const effectiveTargetFps = options?.targetFps ?? jobSnapshot?.targetFps ?? 60;
    const effectiveCodec = options?.codec ?? jobSnapshot?.codec ?? getDefaultCodecForFileName(uploadFileName);
    const effectiveMultiplier = options?.multiplier ?? jobSnapshot?.multiplier ?? 2;
    const effectiveSeamlessLoop = options?.seamlessLoop ?? Boolean(jobSnapshot?.seamlessLoop);
    const effectiveDurationSec = options?.durationSec ?? jobSnapshot?.durationSec;
    const effectiveTrimStartSec =
      options?.trimStartSec === null ? undefined : options?.trimStartSec ?? jobSnapshot?.trimStartSec;
    const effectiveTrimEndSec =
      options?.trimEndSec === null ? undefined : options?.trimEndSec ?? jobSnapshot?.trimEndSec;
    const effectiveSourceFps = options?.sourceFps ?? jobSnapshot?.sourceFps;
    const sourceFpsKnown = options?.sourceFpsKnown ?? true;
    const allowInferBestMultiplier = options?.allowInferBestMultiplier ?? false;

    setDriveDuplicateWarning((prev) => (prev?.jobId === jobId ? null : prev));
    await ensureJobHydratedOnServer(jobId);

    if (googleAccessToken) {
      try {
        const folderId = await ensureFluxoFrameDriveFolder(googleAccessToken);
        const assets = await findExistingDriveAssetsForVideo(googleAccessToken, {
          fileName: uploadFileName,
          targetFps: effectiveTargetFps,
          codec: effectiveCodec,
          multiplier: effectiveMultiplier,
          seamlessLoop: effectiveSeamlessLoop,
          durationSec: effectiveDurationSec,
          trimStartSec: effectiveTrimStartSec,
          trimEndSec: effectiveTrimEndSec,
          sourceFps: effectiveSourceFps,
          sourceFpsKnown,
          allowInferBestMultiplier,
          folderId,
        });

        let matchedInterpolated = assets.interpolatedMatch;
        let matchedMultiplier = assets.inferredMultiplier ?? effectiveMultiplier;
        let matchedSourceId = assets.sourceMatch?.id;
        let matchedFolderId = assets.interpolatedMatch?.folderId ?? assets.sourceMatch?.folderId ?? folderId;

        if (!matchedInterpolated) {
          const historyHit = await findExistingInterpolatedJobInHistory({
            fileName: uploadFileName,
            targetFps: effectiveTargetFps,
            codec: effectiveCodec,
            multiplier: effectiveMultiplier,
            seamlessLoop: effectiveSeamlessLoop,
            durationSec: effectiveDurationSec,
            trimStartSec: effectiveTrimStartSec,
            trimEndSec: effectiveTrimEndSec,
            sourceFps: effectiveSourceFps,
            sourceFpsKnown,
            allowInferBestMultiplier,
            excludeJobId: jobId,
            accessToken: googleAccessToken,
          });
          if (historyHit) {
            matchedInterpolated = historyHit.interpolatedMatch;
            matchedMultiplier = historyHit.inferredMultiplier ?? effectiveMultiplier;
            matchedSourceId = matchedSourceId ?? historyHit.sourceDriveFileId;
            matchedFolderId = historyHit.driveFolderId ?? matchedFolderId;
          }
        }

        if (matchedInterpolated) {
          onProgress(100);
          suppressCompletionNotifyIdsRef.current.add(jobId);
          const updated = await applyExistingInterpolatedDriveResult({
            jobId,
            interpolatedMatch: matchedInterpolated,
            sourceDriveFileId: matchedSourceId,
            sourceFileName: assets.sourceMatch?.name ?? uploadFileName,
            sourceSizeBytes:
              assets.sourceMatch && assets.sourceMatch.sizeBytes > 0 ? assets.sourceMatch.sizeBytes : file.size,
            driveFolderId: matchedFolderId,
            multiplier: matchedMultiplier,
            title: options?.title,
            fallbackCodec: effectiveCodec,
          });
          void captureAndCacheFirstFrameFromFile(jobId, file);
          setDriveDuplicateWarning({
            jobId: updated.id,
            message: `Aviso: o vídeo já interpolado "${matchedInterpolated.name}" (${matchedInterpolated.parsedFps} fps) foi encontrado no seu Google Drive e carregado direto no site, sem precisar interpolar novamente.`,
          });
          return {
            job: updated,
            reusedFromDrive: true,
            reusedInterpolatedFromDrive: true,
            existingDriveFileName: matchedInterpolated.name,
          };
        }

        const driveScopeStatus = await checkGoogleDriveReadScope(googleAccessToken);

        if (assets.sourceMatch) {
          onProgress(100);
          const regRes = await fetch(`/api/jobs/${jobId}/drive-source`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({
              driveFileId: assets.sourceMatch.id,
              driveFolderId: assets.sourceMatch.folderId ?? folderId,
              fileName: assets.sourceMatch.name,
              fileSizeBytes:
                assets.sourceMatch.sizeBytes > 0 ? assets.sourceMatch.sizeBytes : file.size,
              reusedExistingDrive: true,
            }),
          });
          if (!regRes.ok) {
            const errBody = (await regRes.json().catch(() => ({}))) as { error?: string };
            throw new Error(
              errBody.error || 'Não foi possível vincular o vídeo existente do Google Drive à tarefa.'
            );
          }
          const updated = (await regRes.json()) as VideoJob;
          applyUpdatedJobState(updated);
          void captureAndCacheFirstFrameFromFile(jobId, file);
          const alternate = assets.alternateInterpolatedMatch ?? undefined;
          setDriveDuplicateWarning({
            jobId: updated.id,
            message: alternate
              ? `Aviso: o vídeo "${assets.sourceMatch.name}" já existe no Drive e encontramos a versão interpolada "${alternate.name}" (${alternate.parsedFps} fps). Você pode carregá-la direto no site ou interpolar em ${effectiveTargetFps} fps.`
              : driveScopeStatus === 'drive_file_only'
                ? `Aviso: o vídeo original "${assets.sourceMatch.name}" foi carregado do Drive, mas sua sessão Google atual só consegue listar arquivos enviados por este navegador. Se você já tem a versão interpolada no Drive, atualize a permissão abaixo.`
                : `Aviso: já existe um vídeo com o nome "${assets.sourceMatch.name}" no seu Google Drive. O FluxoFrame pegou o vídeo do Drive e carregou na tarefa automaticamente.`,
            ...(alternate
              ? {
                  alternateDriveResult: alternate,
                  alternateSourceDriveId: assets.sourceMatch.id,
                  alternateFolderId: assets.sourceMatch.folderId ?? folderId,
                }
              : driveScopeStatus === 'drive_file_only'
                ? { needsDriveScopeRefresh: true }
                : {}),
          });
          return {
            job: updated,
            reusedFromDrive: true,
            existingDriveFileName: assets.sourceMatch.name,
          };
        }

        const { fileId } = await uploadVideoToDrive({
          accessToken: googleAccessToken,
          file,
          folderId,
          fileName: uploadFileName,
          onProgress,
        });

        const regRes = await fetch(`/api/jobs/${jobId}/drive-source`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({
            driveFileId: fileId,
            driveFolderId: folderId,
            fileName: uploadFileName,
            fileSizeBytes: file.size,
          }),
        });
        if (!regRes.ok) {
          const errBody = (await regRes.json().catch(() => ({}))) as { error?: string };
          throw new Error(errBody.error || 'Não foi possível vincular o vídeo do Google Drive à tarefa.');
        }
        const updated = (await regRes.json()) as VideoJob;
        applyUpdatedJobState(updated);
        void captureAndCacheFirstFrameFromFile(jobId, file);
        if (assets.alternateInterpolatedMatch) {
          setDriveDuplicateWarning({
            jobId: updated.id,
            message: `Aviso: encontramos uma versão já interpolada "${assets.alternateInterpolatedMatch.name}" (${assets.alternateInterpolatedMatch.parsedFps} fps) no seu Google Drive. Você pode carregá-la direto no site ou interpolar este arquivo em ${effectiveTargetFps} fps.`,
            alternateDriveResult: assets.alternateInterpolatedMatch,
            alternateSourceDriveId: fileId,
            alternateFolderId: folderId,
          });
        } else if (driveScopeStatus === 'drive_file_only') {
          setDriveDuplicateWarning({
            jobId: updated.id,
            message:
              'Aviso: sua conexão Google atual permite listar apenas arquivos enviados por este navegador. Se já existe uma versão interpolada deste vídeo no seu Drive, clique abaixo para liberar a leitura completa e verificar agora.',
            needsDriveScopeRefresh: true,
          });
        }
        return { job: updated, reusedFromDrive: false };
      } catch (err) {
        if (err instanceof GoogleDriveError && err.status === 401) {
          expireGoogleOAuthTokenOnlyRef.current?.();
        } else if (err instanceof GoogleDriveError && err.status === 403) {
          setDriveDuplicateWarning({
            jobId,
            message: err.message,
            needsDriveScopeRefresh: true,
          });
        }
        throw err;
      }
    }

    const totalChunks = Math.max(1, Math.ceil(file.size / UPLOAD_CHUNK_BYTES));
    let uploadedBytes = 0;
    let finalJob: VideoJob | null = null;

    for (let idx = 0; idx < totalChunks; idx++) {
      const start = idx * UPLOAD_CHUNK_BYTES;
      const end = Math.min(file.size, start + UPLOAD_CHUNK_BYTES);
      const blob = file.slice(start, end);

      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/api/jobs/${jobId}/source/chunk?index=${idx}&total=${totalChunks}`);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('X-Filename', encodeURIComponent(uploadFileName));
        if (activeBearerToken) {
          xhr.setRequestHeader('Authorization', `Bearer ${activeBearerToken}`);
        }

        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable && file.size > 0) {
            const totalLoaded = uploadedBytes + ev.loaded;
            onProgress(Math.min(100, Math.round((totalLoaded / file.size) * 100)));
          }
        };

        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            uploadedBytes += blob.size;
            if (idx === totalChunks - 1) {
              try {
                const updated = JSON.parse(xhr.responseText) as VideoJob;
                finalJob = updated;
                applyUpdatedJobState(updated);
              } catch {
                // SSE will also update
              }
            }
            resolve();
          } else {
            reject(new Error(`Falha ao enviar parte ${idx + 1}/${totalChunks} do vídeo.`));
          }
        };

        xhr.onerror = () => reject(new Error('Erro de rede ao enviar vídeo em partes.'));
        xhr.send(blob);
      });
    }
    void captureAndCacheFirstFrameFromFile(jobId, file);
    return { job: finalJob, reusedFromDrive: false };
  };

  const handleCreateJob = async (payload: CreateJobPayload, file: File | null) => {
    const uid = googleUserRef.current?.uid;
    if (!uid) {
      throw new Error('Entre com sua conta Google antes de criar um vídeo.');
    }
    if (file && file.size <= 0) {
      throw new Error(
        'Não foi possível ler o vídeo selecionado do aparelho (arquivo vazio). Tente novamente ou escolha em Arquivos.'
      );
    }
    const res = await fetch('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error || 'Não foi possível criar a tarefa.');
    }
    const created = (await res.json()) as VideoJob;
    recentlyCreatedIdsRef.current.set(created.id, Date.now());
    sessionJobIdsRef.current.add(created.id);
    hydratedServerIdsRef.current.add(created.id);
    if (file) {
      uploadingJobIdsRef.current.add(created.id);
    }
    setJobs((prev) => {
      if (prev.some((j) => j.id === created.id)) return prev;
      return [created, ...prev];
    });
    setActiveJobId(created.id);

    try {
      if (file) {
        const outcome = await handleUploadSource(created.id, file, () => {}, {
          targetFps: created.targetFps,
          codec: created.codec,
          multiplier: created.multiplier,
          seamlessLoop: Boolean(created.seamlessLoop),
          durationSec: created.durationSec,
          trimStartSec: created.trimStartSec ?? null,
          trimEndSec: created.trimEndSec ?? null,
          sourceFps: created.sourceFps,
          sourceFpsKnown: true,
          title: created.title,
          allowInferBestMultiplier: true,
        });
        uploadingJobIdsRef.current.delete(created.id);
        const latestJob = jobsRef.current.find((j) => j.id === created.id) ?? outcome.job;
        if (latestJob && isHistoryVisibleJob(latestJob)) {
          scheduleFirestoreSync(latestJob, true);
        }
      }
    } catch (err) {
      uploadingJobIdsRef.current.delete(created.id);
      if (file) {
        recentlyCreatedIdsRef.current.delete(created.id);
        sessionJobIdsRef.current.delete(created.id);
        setJobs((prev) => prev.filter((j) => j.id !== created.id));
        setActiveJobId((curr) => (curr === created.id ? null : curr));
        void fetch(`/api/jobs/${created.id}`, {
          method: 'DELETE',
          headers: authHeaders(),
        }).catch(() => {});
      }
      throw err;
    }
  };

  const handleCreateAndUpload = async (
    payload: CreateJobPayload,
    file: File,
    onProgress: (pct: number) => void,
    options?: UploadSourceOptions
  ) => {
    const uid = googleUserRef.current?.uid;
    if (!uid) {
      throw new Error('Entre com sua conta Google antes de enviar e interpolar vídeos.');
    }
    if (file.size <= 0) {
      throw new Error(
        'Não foi possível ler o vídeo selecionado do aparelho (arquivo vazio). Tente novamente ou escolha em Arquivos.'
      );
    }
    const res = await fetch('/api/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errBody.error || 'Não foi possível criar a tarefa.');
    }
    const created = (await res.json()) as VideoJob;
    recentlyCreatedIdsRef.current.set(created.id, Date.now());
    sessionJobIdsRef.current.add(created.id);
    hydratedServerIdsRef.current.add(created.id);
    uploadingJobIdsRef.current.add(created.id);
    setJobs((prev) => {
      if (prev.some((j) => j.id === created.id)) return prev;
      return [created, ...prev];
    });
    setActiveJobId(created.id);
    setDraftConfig(DEFAULT_DRAFT_CONFIG);
    setDraftLogs([]);

    try {
      const outcome = await handleUploadSource(created.id, file, onProgress, options);
      uploadingJobIdsRef.current.delete(created.id);
      const latestJob = jobsRef.current.find((j) => j.id === created.id) ?? outcome.job;
      if (latestJob && isHistoryVisibleJob(latestJob)) {
        scheduleFirestoreSync(latestJob, true);
      }
      return outcome;
    } catch (err) {
      uploadingJobIdsRef.current.delete(created.id);
      recentlyCreatedIdsRef.current.delete(created.id);
      sessionJobIdsRef.current.delete(created.id);
      setJobs((prev) => prev.filter((j) => j.id !== created.id));
      setActiveJobId((curr) => (curr === created.id ? null : curr));
      void fetch(`/api/jobs/${created.id}`, {
        method: 'DELETE',
        headers: authHeaders(),
      }).catch(() => {});
      appendErrorToLogs(null, err, { context: 'Falha no upload', syncCloud: false });
      throw err;
    }
  };

  const handleSaveConfig = async (
    jobId: string,
    patch: Omit<Partial<CreateJobPayload>, 'trimStartSec' | 'trimEndSec'> & {
      trimStartSec?: number | null;
      trimEndSec?: number | null;
      clearResult?: boolean;
    }
  ) => {
    if (jobId === DRAFT_JOB_ID) {
      setDraftConfig((prev) => ({
        ...prev,
        ...patch,
        trimStartSec:
          patch.trimStartSec === null
            ? undefined
            : patch.trimStartSec !== undefined
              ? patch.trimStartSec
              : prev.trimStartSec,
        trimEndSec:
          patch.trimEndSec === null
            ? undefined
            : patch.trimEndSec !== undefined
              ? patch.trimEndSec
              : prev.trimEndSec,
      }));
      return;
    }
    try {
      await ensureJobHydratedOnServer(jobId);
      const sendPatch = () =>
        fetch(`/api/jobs/${jobId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify(patch),
        });
      let res = await sendPatch();
      if (res.status === 404) {
        hydratedServerIdsRef.current.delete(jobId);
        await ensureJobHydratedOnServer(jobId);
        res = await sendPatch();
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || 'Não foi possível atualizar as configurações do vídeo.');
      }
      const updated = (await res.json()) as VideoJob;
      applyUpdatedJobState(updated);
    } catch (err) {
      appendErrorToLogs(jobId, err, { context: 'Falha ao salvar configuração', syncCloud: false });
      throw err;
    }
  };

  const performDeleteJob = async (targetJob: VideoJob, alsoDeleteFromDrive: boolean) => {
    setDeletingDriveJob(true);
    setDeleteDriveError(null);
    const pendingSyncTimer = firestoreSyncTimersRef.current.get(targetJob.id);
    if (pendingSyncTimer) {
      clearTimeout(pendingSyncTimer);
      firestoreSyncTimersRef.current.delete(targetJob.id);
    }
    try {
      if (alsoDeleteFromDrive && googleAccessToken) {
        const driveIds = Array.from(
          new Set([targetJob.sourceDriveFileId, targetJob.resultDriveFileId].filter(Boolean) as string[])
        );
        for (const fid of driveIds) {
          await deleteDriveFile(fid, googleAccessToken);
        }
        if (driveIds.length > 0) {
          const removedSet = new Set(driveIds);
          setDriveLibraryFiles((prev) => prev.filter((f) => !removedSet.has(f.id)));
          for (const fid of driveIds) {
            void deleteCachedJobThumbnail(`drive_${fid}`);
          }
        }
      }

      const res = await fetch(`/api/jobs/${targetJob.id}`, {
        method: 'DELETE',
        headers: {
          ...authHeaders(),
          ...(targetJob.token ? { 'X-Job-Token': targetJob.token } : {}),
        },
      });
      // 404 means the job is already absent on this ephemeral server instance;
      // still proceed to remove it from Firestore and local history.
      if (!res.ok && res.status !== 404) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || 'Não foi possível excluir a tarefa.');
      }

      if (googleUserRef.current) {
        await deleteJobFromFirestore(googleUserRef.current.uid, targetJob.id);
      }

      sessionJobIdsRef.current.delete(targetJob.id);
      syncedCloudIdsRef.current.delete(targetJob.id);
      hydratedServerIdsRef.current.delete(targetJob.id);
      recentlyCreatedIdsRef.current.delete(targetJob.id);
      void deleteCachedJobThumbnail(targetJob.id);
      setJobs((prev) => {
        const next = prev.filter((j) => j.id !== targetJob.id);
        if (activeJobId === targetJob.id) {
          const nextHistory = next.filter(isHistoryVisibleJob);
          setActiveJobId(nextHistory[0]?.id ?? null);
        }
        return next;
      });
      setPendingDeleteDriveJob(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao excluir tarefa do histórico.';
      if (pendingDeleteDriveJob || alsoDeleteFromDrive || targetJob.sourceDriveFileId || targetJob.resultDriveFileId) {
        setDeleteDriveError(msg);
      } else {
        appendErrorToLogs(targetJob.id, msg, { context: 'Falha ao excluir do histórico', syncCloud: false });
      }
    } finally {
      setDeletingDriveJob(false);
    }
  };

  const handleDeleteJob = async (jobId: string) => {
    const targetJob = jobs.find((j) => j.id === jobId);
    if (!targetJob) return;
    if (targetJob.sourceDriveFileId || targetJob.resultDriveFileId) {
      setDeleteDriveError(null);
      setPendingDeleteDriveJob(targetJob);
      return;
    }
    await performDeleteJob(targetJob, false);
  };

  const handleSimulate = async (jobId: string) => {
    if (!googleUserRef.current) return;
    await ensureJobHydratedOnServer(jobId);
    await fetch(`/api/jobs/${jobId}/simulate`, {
      method: 'POST',
      headers: authHeaders(),
    });
  };

  const handleInspectColab = useCallback(
    async (tokenOverride?: string) => {
      const tokenToUse = tokenOverride ?? googleAccessToken;
      if (!tokenToUse) return;
      setColabAuthBusy(true);
      setColabAuthError(null);
      const ctrl = new AbortController();
      const timeoutId = setTimeout(() => ctrl.abort(), 12000);
      try {
        const res = await fetch('/api/colab/inspect', {
          method: 'POST',
          headers: colabHeaders(tokenToUse),
          signal: ctrl.signal,
        });
        const data = (await res.json().catch(() => ({}))) as ColabInspectResult & { error?: string };
        if (!res.ok) {
          if (res.status === 401) {
            expireGoogleOAuthTokenOnlyRef.current?.();
          }
          throw new Error(data.error || 'Não foi possível verificar sua conta Google Colab.');
        }
        setColabInspect(data);
      } catch (err) {
        const isAbort = err instanceof DOMException && err.name === 'AbortError';
        const msg = isAbort
          ? 'Tempo esgotado ao consultar GPUs do Google Colab.'
          : err instanceof Error
            ? err.message
            : 'Erro ao consultar GPUs do Google Colab.';
        setColabAuthError(msg);
        appendErrorToLogsRef.current(activeJobIdRef.current, msg, {
          context: 'Google Colab',
          syncCloud: false,
        });
      } finally {
        clearTimeout(timeoutId);
        setColabAuthBusy(false);
      }
    },
    [colabHeaders, googleAccessToken]
  );

  handleInspectColabRef.current = handleInspectColab;

  const handleSilentInspectColab = useCallback(async () => {
    try {
      const workerRes = await fetch('/api/worker/status', {
        headers: authHeaders(),
        cache: 'no-store',
      });
      if (workerRes.ok) {
        const st = (await workerRes.json()) as WorkerStatus;
        setWorkerStatus(st);
      }
    } catch {
      // Silent background worker status poll
    }

    if (!googleAccessToken) return;
    try {
      const res = await fetch('/api/colab/inspect', {
        method: 'POST',
        headers: colabHeaders(googleAccessToken),
      });
      if (res.status === 401) {
        expireGoogleOAuthTokenOnlyRef.current?.();
        return;
      }
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as ColabInspectResult | null;
      if (data) {
        setColabInspect(data);
        setColabAuthError(null);
      }
    } catch {
      // Silent background sync inside modal
    }
  }, [authHeaders, colabHeaders, googleAccessToken]);

  const handleCancelGoogleConnect = useCallback(() => {
    googleConnectAttemptRef.current += 1;
    cancelGoogleColabSignIn();
    setColabAuthBusy(false);
    setColabAuthError(null);
  }, []);

  const handleGoogleConnect = async (
    loginHintEmail?: string,
    forceConsent = false
  ): Promise<string | null> => {
    const attemptId = ++googleConnectAttemptRef.current;
    setColabAuthBusy(true);
    setColabAuthError(null);
    try {
      const hint = typeof loginHintEmail === 'string' ? loginHintEmail : googleUser?.email;
      const { user: gUser, accessToken, idToken, expiresAt } = await googleColabSignIn({
        loginHintEmail: hint,
        forceConsent,
      });
      if (attemptId !== googleConnectAttemptRef.current) {
        return null;
      }
      autoDriveCheckRef.current.clear();
      setGoogleUser(gUser);
      setGoogleAccessToken(accessToken);
      setGoogleLoginExpiresAt(expiresAt);
      void syncGoogleServerSession(idToken, accessToken, {
        uid: gUser.uid,
        email: gUser.email,
      });
      void handleInspectColab(accessToken);
      return accessToken;
    } catch (err) {
      if (attemptId !== googleConnectAttemptRef.current || isGoogleAuthCancellationError(err)) {
        setColabAuthError(null);
        return null;
      }
      const msg = formatGoogleAuthErrorMessage(err);
      setColabAuthError(msg);
      appendErrorToLogs(activeJobIdRef.current, msg, { context: 'Login Google / Colab', syncCloud: false });
      return null;
    } finally {
      if (attemptId === googleConnectAttemptRef.current) {
        setColabAuthBusy(false);
      }
    }
  };

  const handleGoogleDisconnect = async () => {
    setColabAuthBusy(true);
    setColabAuthError(null);
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'X-Requested-With': 'FluxoFrame', ...authHeaders() },
      }).catch(() => {});
      await googleColabSignOut();
      setGoogleUser(null);
      setGoogleAccessToken(null);
      setGoogleLoginExpiresAt(null);
      setJobs([]);
      setDraftLogs([]);
      setActiveJobId(null);
      sessionJobIdsRef.current.clear();
      syncedCloudIdsRef.current.clear();
      cleanedCloudIdsRef.current.clear();
      recentlyCreatedIdsRef.current.clear();
      hydratedServerIdsRef.current.clear();
      sessionColabStartedIdsRef.current.clear();
      sessionColabStartedAtRef.current.clear();
      excludedReconcileDriveIdsRef.current.clear();
      autoDriveCheckRef.current.clear();
      autoDriveInFlightIdsRef.current.clear();
      observedJobStatesRef.current.clear();
      suppressCompletionNotifyIdsRef.current.clear();
      for (const timer of firestoreSyncTimersRef.current.values()) {
        clearTimeout(timer);
      }
      firestoreSyncTimersRef.current.clear();
      setColabInspect(null);
      setColabGpuDetails(null);
      setInspectGpuError(null);
      setDriveLibraryFiles([]);
      setDriveLibraryError(null);
      setDriveLibraryScopeLimited(false);
      driveLibraryLastFetchedRef.current = 0;
      setGuestSession(null);
      setSessionRetryTick((t) => t + 1);
    } catch (err) {
      setColabAuthError(err instanceof Error ? err.message : 'Falha ao desconectar conta Google.');
    } finally {
      setColabAuthBusy(false);
    }
  };

  handleGoogleDisconnectRef.current = handleGoogleDisconnect;

  const handleInspectActiveGpu = async (runtimeName?: string) => {
    if (!googleAccessToken) return;
    setInspectingGpuHardware(true);
    setInspectGpuError(null);
    try {
      const res = await fetch('/api/colab/gpu-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...colabHeaders() },
        body: JSON.stringify(runtimeName ? { runtimeName } : {}),
      });
      const data = (await res.json().catch(() => ({}))) as ColabGpuHardwareDetails & {
        error?: string;
      };
      if (!res.ok) {
        if (res.status === 401) {
          expireGoogleOAuthTokenOnlyRef.current?.();
        }
        throw new Error(data.error || 'Não foi possível inspecionar a GPU ativa no Google Colab.');
      }
      setColabGpuDetails(data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao consultar hardware da GPU no Colab.';
      setInspectGpuError(msg);
      appendErrorToLogs(activeJobIdRef.current, msg, { context: 'Inspeção de GPU', syncCloud: false });
    } finally {
      setInspectingGpuHardware(false);
    }
  };

  const handleProvisionColabRuntime = async () => {
    if (!googleAccessToken) return;
    setColabAuthBusy(true);
    setColabAuthError(null);
    setInspectGpuError(null);
    try {
      const res = await fetch('/api/colab/provision', {
        method: 'POST',
        headers: colabHeaders(),
      });
      const data = (await res.json().catch(() => ({}))) as {
        runtime?: ColabRuntimeInfo;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Não foi possível ativar uma GPU no Google Colab.');
      }
      await handleInspectColab();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao ativar GPU do Colab.';
      setColabAuthError(msg);
      appendErrorToLogs(activeJobIdRef.current, msg, { context: 'Ativação de GPU Colab', syncCloud: false });
    } finally {
      setColabAuthBusy(false);
    }
  };

  const handleDeleteColabRuntime = async (runtimeName: string) => {
    if (!googleAccessToken) return;
    setColabAuthBusy(true);
    setColabAuthError(null);
    try {
      const res = await fetch('/api/colab/runtime', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', ...colabHeaders() },
        body: JSON.stringify({ runtimeName }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Não foi possível encerrar o runtime do Google Colab.');
      }
      setColabGpuDetails((prev) => (prev?.runtimeName === runtimeName ? null : prev));
      setInspectGpuError(null);
      await handleInspectColab();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Erro ao encerrar runtime.';
      setColabAuthError(msg);
      appendErrorToLogs(activeJobIdRef.current, msg, { context: 'Encerramento de runtime Colab', syncCloud: false });
    } finally {
      setColabAuthBusy(false);
    }
  };

  const handleAddExtraColabUrl = (url: string) => {
    setExtraColabUrls((prev) => (prev.includes(url) ? prev : [...prev, url]));
  };

  const handleQueueForWorker = async (jobId: string) => {
    let addedSessionLock = false;
    try {
      if (!googleUserRef.current) {
        throw new Error('Entre com sua conta Google antes de iniciar a interpolação.');
      }
      setDriveDuplicateWarning((prev) => (prev?.jobId === jobId ? null : prev));
      await ensureJobHydratedOnServer(jobId);

      let jobSnapshot = jobsRef.current.find((j) => j.id === jobId);
      const isReinterpolate = Boolean(
        jobSnapshot && (jobSnapshot.hasUploadedResult || isJobEffectivelyCompleted(jobSnapshot))
      );
      if (isReinterpolate && jobSnapshot?.resultDriveFileId) {
        const excluded = excludedReconcileDriveIdsRef.current.get(jobId) ?? new Set<string>();
        excluded.add(jobSnapshot.resultDriveFileId);
        excludedReconcileDriveIdsRef.current.set(jobId, excluded);
      }

      if (
        jobSnapshot &&
        (!jobSnapshot.hasUploadedSource || !jobSnapshot.sourceDriveFileId) &&
        !jobSnapshot.sourceUrl &&
        driveLibraryFiles.length > 0
      ) {
        const recoveredSource = findMissingDriveSourceMatch({
          job: jobSnapshot,
          driveFiles: driveLibraryFiles,
        });
        if (recoveredSource) {
          const linkRes = await fetch(`/api/jobs/${jobId}/drive-source`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({
              driveFileId: recoveredSource.id,
              driveFolderId: recoveredSource.folderId ?? jobSnapshot.driveFolderId,
              fileName: recoveredSource.name || jobSnapshot.fileName,
              fileSizeBytes:
                recoveredSource.sizeBytes > 0 ? recoveredSource.sizeBytes : jobSnapshot.fileSizeBytes,
              reusedExistingDrive: true,
              importedToHistory: jobSnapshot.importedToHistory,
            }),
          });
          if (linkRes.ok) {
            const linkedJob = (await linkRes.json()) as VideoJob;
            applyUpdatedJobState(linkedJob);
            jobSnapshot = linkedJob;
          }
        }
      }

      if (googleAccessToken && jobSnapshot && !isReinterpolate) {
        try {
          const folderId =
            jobSnapshot.driveFolderId || (await ensureFluxoFrameDriveFolder(googleAccessToken));
          const assets = await findExistingDriveAssetsForVideo(googleAccessToken, {
            fileName: jobSnapshot.fileName,
            targetFps: jobSnapshot.targetFps,
            codec: jobSnapshot.codec,
            multiplier: jobSnapshot.multiplier,
            seamlessLoop: Boolean(jobSnapshot.seamlessLoop),
            durationSec: jobSnapshot.durationSec,
            trimStartSec: jobSnapshot.trimStartSec,
            trimEndSec: jobSnapshot.trimEndSec,
            sourceFps: jobSnapshot.sourceFps,
            sourceFpsKnown: true,
            allowInferBestMultiplier: false,
            folderId,
          });
          let matchedInterpolated = assets.interpolatedMatch;
          let matchedSourceId = jobSnapshot.sourceDriveFileId ?? assets.sourceMatch?.id;
          let matchedFolderId =
            assets.interpolatedMatch?.folderId ?? jobSnapshot.driveFolderId ?? folderId;

          if (!matchedInterpolated) {
            const historyHit = await findExistingInterpolatedJobInHistory({
              fileName: jobSnapshot.fileName,
              targetFps: jobSnapshot.targetFps,
              codec: jobSnapshot.codec,
              multiplier: jobSnapshot.multiplier,
              seamlessLoop: Boolean(jobSnapshot.seamlessLoop),
              durationSec: jobSnapshot.durationSec,
              trimStartSec: jobSnapshot.trimStartSec,
              trimEndSec: jobSnapshot.trimEndSec,
              sourceFps: jobSnapshot.sourceFps,
              sourceFpsKnown: true,
              allowInferBestMultiplier: false,
              excludeJobId: jobId,
              accessToken: googleAccessToken,
            });
            if (historyHit) {
              matchedInterpolated = historyHit.interpolatedMatch;
              matchedSourceId = matchedSourceId ?? historyHit.sourceDriveFileId;
              matchedFolderId = historyHit.driveFolderId ?? matchedFolderId;
            }
          }

          if (matchedInterpolated) {
            suppressCompletionNotifyIdsRef.current.add(jobId);
            const updated = await applyExistingInterpolatedDriveResult({
              jobId,
              interpolatedMatch: matchedInterpolated,
              sourceDriveFileId: matchedSourceId,
              sourceFileName: jobSnapshot.fileName,
              sourceSizeBytes: jobSnapshot.fileSizeBytes,
              driveFolderId: matchedFolderId,
              multiplier: jobSnapshot.multiplier,
              fallbackCodec: jobSnapshot.codec,
            });
            setDriveDuplicateWarning({
              jobId: updated.id,
              message: `Aviso: o vídeo já interpolado "${matchedInterpolated.name}" (${matchedInterpolated.parsedFps} fps) foi encontrado no seu Google Drive e carregado direto no site, sem precisar interpolar novamente.`,
            });
            return;
          }
        } catch (driveCheckErr) {
          if (driveCheckErr instanceof GoogleDriveError && driveCheckErr.status === 401) {
            expireGoogleOAuthTokenOnlyRef.current?.();
            throw driveCheckErr;
          }
          // Non-fatal pre-check error (including 403 / drive_file_only or alternate FPS); proceed to Colab
        }
      }

      // Mark locally started BEFORE issuing the request so incoming SSE updates cannot race into auto-reconcile.
      sessionColabStartedIdsRef.current.add(jobId);
      sessionColabStartedAtRef.current.set(jobId, Date.now());
      suppressCompletionNotifyIdsRef.current.delete(jobId);
      observedJobStatesRef.current.set(jobId, 'in_progress');
      addedSessionLock = true;
      if (jobSnapshot) {
        autoDriveCheckRef.current.delete(buildAutoDriveReconcileKey(jobSnapshot));
      }

      if (googleAccessToken && !workerStatus.connected) {
        const customPublicUrl = extraColabUrls.find((u) => !isEphemeralPreviewUrl(u));
        const runColab = () =>
          fetch('/api/colab/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...colabHeaders() },
            body: JSON.stringify({
              jobId,
              ...(customPublicUrl ? { publicUrl: customPublicUrl } : {}),
            }),
          });
        let res = await runColab();
        if (res.status === 404) {
          hydratedServerIdsRef.current.delete(jobId);
          await ensureJobHydratedOnServer(jobId);
          res = await runColab();
        }
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(
            errBody.error || 'Não foi possível iniciar o processamento automático no Google Colab.'
          );
        }
        const updated = (await res.json()) as VideoJob;
        autoDriveCheckRef.current.delete(buildAutoDriveReconcileKey(updated));
        applyUpdatedJobState(updated);
        return;
      }

      const queueColab = () =>
        fetch(`/api/jobs/${jobId}/queue`, {
          method: 'POST',
          headers: authHeaders(),
        });
      let res = await queueColab();
      if (res.status === 404) {
        hydratedServerIdsRef.current.delete(jobId);
        await ensureJobHydratedOnServer(jobId);
        res = await queueColab();
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || 'Não foi possível enviar a tarefa para o Colab.');
      }
      const updated = (await res.json()) as VideoJob;
      autoDriveCheckRef.current.delete(buildAutoDriveReconcileKey(updated));
      applyUpdatedJobState(updated);
    } catch (err) {
      if (addedSessionLock) {
        sessionColabStartedIdsRef.current.delete(jobId);
        sessionColabStartedAtRef.current.delete(jobId);
      }
      appendErrorToLogs(jobId, err, { context: 'Falha ao iniciar no Colab', syncCloud: false });
      throw err;
    }
  };

  const handleCancel = async (jobId: string) => {
    try {
      await ensureJobHydratedOnServer(jobId);
      let res = await fetch(`/api/jobs/${jobId}/cancel`, {
        method: 'POST',
        headers: authHeaders(),
      });
      if (res.status === 404) {
        hydratedServerIdsRef.current.delete(jobId);
        await ensureJobHydratedOnServer(jobId);
        res = await fetch(`/api/jobs/${jobId}/cancel`, {
          method: 'POST',
          headers: authHeaders(),
        });
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || 'Não foi possível cancelar a interpolação.');
      }
      const updated = (await res.json()) as VideoJob;
      applyUpdatedJobState(updated);
    } catch (err) {
      appendErrorToLogs(jobId, err, { context: 'Falha ao cancelar', syncCloud: false });
      throw err;
    }
  };

  const handleReset = async (jobId: string) => {
    setDriveDuplicateWarning((prev) => (prev?.jobId === jobId ? null : prev));
    await ensureJobHydratedOnServer(jobId);
    let res = await fetch(`/api/jobs/${jobId}/reset`, {
      method: 'POST',
      headers: authHeaders(),
    });
    if (res.status === 404) {
      hydratedServerIdsRef.current.delete(jobId);
      await ensureJobHydratedOnServer(jobId);
      res = await fetch(`/api/jobs/${jobId}/reset`, {
        method: 'POST',
        headers: authHeaders(),
      });
    }
    if (res.ok) {
      const updated = (await res.json()) as VideoJob;
      applyUpdatedJobState(updated);
    }
  };

  const recheckDriveAssetsForJob = useCallback(
    async (
      jobId: string,
      tokenOverride?: string | null,
      opts?: { silentIfNone?: boolean }
    ): Promise<boolean> => {
      const tokenToUse = tokenOverride ?? googleAccessToken;
      const targetJob = jobsRef.current.find((j) => j.id === jobId);
      if (!tokenToUse || !targetJob || targetJob.hasUploadedResult || !targetJob.fileName.trim()) {
        return false;
      }
      if (autoDriveInFlightIdsRef.current.has(jobId)) {
        return false;
      }
      autoDriveInFlightIdsRef.current.add(jobId);

      try {
        await ensureJobHydratedOnServer(jobId);
        let folderId = targetJob.driveFolderId;
        if (!folderId) {
          try {
            folderId = await ensureFluxoFrameDriveFolder(tokenToUse);
          } catch (folderErr) {
            if (folderErr instanceof GoogleDriveError && folderErr.status === 401) {
              expireGoogleOAuthTokenOnlyRef.current?.();
              return false;
            }
            if (folderErr instanceof GoogleDriveError && folderErr.status === 403) {
              setDriveDuplicateWarning({
                jobId: targetJob.id,
                message:
                  'Sua conexão Google atual não tem permissão para listar os vídeos no seu Drive. Atualize a permissão abaixo para carregar o vídeo já interpolado.',
                needsDriveScopeRefresh: true,
              });
              return false;
            }
            throw folderErr;
          }
        }

        const assets = await findExistingDriveAssetsForVideo(tokenToUse, {
          fileName: targetJob.fileName,
          targetFps: targetJob.targetFps,
          codec: targetJob.codec,
          multiplier: targetJob.multiplier,
          seamlessLoop: Boolean(targetJob.seamlessLoop),
          durationSec: targetJob.durationSec,
          trimStartSec: targetJob.trimStartSec,
          trimEndSec: targetJob.trimEndSec,
          sourceFps: targetJob.sourceFps,
          sourceFpsKnown: true,
          allowInferBestMultiplier: false,
          folderId,
        });

        const runStartedAtMs = opts?.silentIfNone
          ? sessionColabStartedAtRef.current.get(targetJob.id)
          : undefined;
        const excludedDriveIds = opts?.silentIfNone
          ? excludedReconcileDriveIdsRef.current.get(targetJob.id)
          : undefined;

        const isFreshMatch = (
          candidate: Pick<DriveInterpolatedFileMatch, 'id' | 'createdTime' | 'modifiedTime'> | null
        ): candidate is DriveInterpolatedFileMatch =>
          Boolean(
            candidate &&
              isDriveMatchFreshForActiveRun({
                match: candidate,
                runStartedAtMs,
                excludedDriveIds,
              })
          );

        const requireNonEmpty = opts?.silentIfNone === true && targetJob.status === 'running';
        let matchedInterpolated =
          assets.interpolatedMatch &&
          (!requireNonEmpty || assets.interpolatedMatch.sizeBytes > 0) &&
          isFreshMatch(assets.interpolatedMatch)
            ? assets.interpolatedMatch
            : null;
        let matchedMultiplier = assets.inferredMultiplier ?? targetJob.multiplier;
        let matchedSourceId = targetJob.sourceDriveFileId ?? assets.sourceMatch?.id;
        let matchedFolderId = matchedInterpolated?.folderId ?? targetJob.driveFolderId ?? folderId;

        if (!matchedInterpolated && opts?.silentIfNone === true && targetJob.status === 'running') {
          const alternateCandidates =
            assets.alternateMatches ??
            (assets.alternateInterpolatedMatch ? [assets.alternateInterpolatedMatch] : []);
          const compatibleAlternate = alternateCandidates.find(
            (candidate) =>
              isTimestampCompatibleAlternateMatch(targetJob, candidate) && isFreshMatch(candidate)
          );
          if (compatibleAlternate) {
            matchedInterpolated = compatibleAlternate;
            matchedMultiplier =
              inferMultiplierForTargetFps({
                parsedFps: compatibleAlternate.parsedFps,
                sourceFps: targetJob.sourceFps,
                fallbackMultiplier: targetJob.multiplier,
              }) ?? targetJob.multiplier;
            matchedFolderId =
              compatibleAlternate.folderId ?? targetJob.driveFolderId ?? folderId;
          }
        }

        if (!matchedInterpolated) {
          const historyHit = await findExistingInterpolatedJobInHistory({
            fileName: targetJob.fileName,
            targetFps: targetJob.targetFps,
            codec: targetJob.codec,
            multiplier: targetJob.multiplier,
            seamlessLoop: Boolean(targetJob.seamlessLoop),
            durationSec: targetJob.durationSec,
            trimStartSec: targetJob.trimStartSec,
            trimEndSec: targetJob.trimEndSec,
            sourceFps: targetJob.sourceFps,
            sourceFpsKnown: true,
            allowInferBestMultiplier: false,
            excludeJobId: targetJob.id,
            accessToken: tokenToUse,
          });
          if (historyHit && isFreshMatch(historyHit.interpolatedMatch)) {
            matchedInterpolated = historyHit.interpolatedMatch;
            matchedMultiplier = historyHit.inferredMultiplier ?? matchedMultiplier;
            matchedSourceId = matchedSourceId ?? historyHit.sourceDriveFileId;
            matchedFolderId = historyHit.driveFolderId ?? matchedFolderId;
          }
        }

        const latestSnapshot = jobsRef.current.find((j) => j.id === targetJob.id);
        if (
          !latestSnapshot ||
          isJobEffectivelyCompleted(latestSnapshot) ||
          latestSnapshot.targetFps !== targetJob.targetFps ||
          latestSnapshot.codec !== targetJob.codec ||
          latestSnapshot.multiplier !== targetJob.multiplier ||
          Boolean(latestSnapshot.seamlessLoop) !== Boolean(targetJob.seamlessLoop) ||
          latestSnapshot.trimStartSec !== targetJob.trimStartSec ||
          latestSnapshot.trimEndSec !== targetJob.trimEndSec
        ) {
          return false;
        }

        if (matchedInterpolated) {
          if (!sessionColabStartedIdsRef.current.has(targetJob.id)) {
            suppressCompletionNotifyIdsRef.current.add(targetJob.id);
          }
          await applyExistingInterpolatedDriveResult({
            jobId: targetJob.id,
            interpolatedMatch: matchedInterpolated,
            sourceDriveFileId: matchedSourceId,
            sourceFileName: targetJob.fileName,
            sourceSizeBytes: targetJob.fileSizeBytes,
            driveFolderId: matchedFolderId,
            multiplier: matchedMultiplier,
            fallbackCodec: targetJob.codec,
          });
          if (!opts?.silentIfNone || targetJob.id === activeJobIdRef.current) {
            setDriveDuplicateWarning({
              jobId: targetJob.id,
              message: `Aviso: o vídeo já interpolado "${matchedInterpolated.name}" (${matchedInterpolated.parsedFps} fps) foi encontrado no seu Google Drive e carregado direto na saída do site.`,
            });
          }
          return true;
        }

        const alt = assets.alternateInterpolatedMatch;
        if (!opts?.silentIfNone && alt && (!requireNonEmpty || alt.sizeBytes > 0)) {
          setDriveDuplicateWarning({
            jobId: targetJob.id,
            message: `Ainda não encontramos a versão em ${targetJob.targetFps} fps no seu Google Drive, mas existe "${alt.name}" (${alt.parsedFps} fps). Você pode carregá-la ou aguardar o Colab concluir.`,
            alternateDriveResult: alt,
            alternateSourceDriveId: matchedSourceId,
            alternateFolderId: alt.folderId ?? matchedFolderId,
          });
          return false;
        }

        const driveScopeStatus = await checkGoogleDriveReadScope(tokenToUse);
        if (driveScopeStatus === 'drive_file_only') {
          if (!opts?.silentIfNone) {
            setDriveDuplicateWarning({
              jobId: targetJob.id,
              message:
                'Sua conexão Google atual permite listar apenas arquivos enviados por este navegador. Se a versão interpolada já está no seu Drive, clique abaixo para liberar a leitura completa e verificar.',
              needsDriveScopeRefresh: true,
            });
          }
          return false;
        }

        if (!opts?.silentIfNone) {
          setDriveDuplicateWarning({
            jobId: targetJob.id,
            message:
              'Nenhuma versão já interpolada para este vídeo foi encontrada no seu Google Drive ainda.',
          });
        }
        return false;
      } catch (err) {
        if (err instanceof GoogleDriveError && err.status === 401) {
          expireGoogleOAuthTokenOnlyRef.current?.();
          return false;
        }
        if (err instanceof GoogleDriveError && err.status === 403) {
          if (!opts?.silentIfNone || targetJob.id === activeJobIdRef.current) {
            setDriveDuplicateWarning({
              jobId: targetJob.id,
              message:
                'Sua conexão Google atual não tem permissão para listar os vídeos no seu Drive. Atualize a permissão abaixo para carregar o vídeo já interpolado.',
              needsDriveScopeRefresh: true,
            });
          }
          return false;
        }
        if (!opts?.silentIfNone) {
          appendErrorToLogs(targetJob.id, err, {
            context: 'Falha ao verificar vídeo no Google Drive',
            syncCloud: false,
          });
        }
        return false;
      } finally {
        autoDriveInFlightIdsRef.current.delete(jobId);
      }
    },
    [
      appendErrorToLogs,
      applyExistingInterpolatedDriveResult,
      ensureJobHydratedOnServer,
      findExistingInterpolatedJobInHistory,
      googleAccessToken,
    ]
  );

  // Fast batch reconcile of ALL non-completed jobs (including stuck 2% cards in Histórico) from loaded Drive library cache
  useEffect(() => {
    if (restoringGoogleOAuth || !googleAccessToken || driveLibraryFiles.length === 0) return;

    const isPreviewHost = isEphemeralPreviewUrl(window.location.origin);
    const eligibleMatches: Array<{ job: VideoJob; hit: NonNullable<ReturnType<typeof findInterpolatedMatchFromDriveCache>> }> = [];

    for (const job of jobs) {
      if (autoDriveInFlightIdsRef.current.has(job.id)) continue;
      const runningLocallyInSession = sessionColabStartedIdsRef.current.has(job.id);
      if (
        !shouldAutoReconcileJobFromDrive({
          job,
          workerConnected: workerStatus.connected,
          runningLocallyInSession,
          isPreviewHost,
        })
      ) {
        continue;
      }
      const hit = findInterpolatedMatchFromDriveCache({
        job,
        driveFiles: driveLibraryFiles,
        allowTimestampFallback: job.status === 'running',
        runStartedAtMs: sessionColabStartedAtRef.current.get(job.id),
        excludedDriveIds: excludedReconcileDriveIdsRef.current.get(job.id),
      });
      if (hit) {
        eligibleMatches.push({ job, hit });
      }
    }

    if (eligibleMatches.length === 0) return;

    let cancelled = false;
    void (async () => {
      for (const { job, hit } of eligibleMatches) {
        if (cancelled) break;
        if (autoDriveInFlightIdsRef.current.has(job.id)) continue;
        const latest = jobsRef.current.find((j) => j.id === job.id);
        if (!latest || isJobEffectivelyCompleted(latest)) continue;

        autoDriveInFlightIdsRef.current.add(job.id);
        try {
          if (!sessionColabStartedIdsRef.current.has(job.id)) {
            suppressCompletionNotifyIdsRef.current.add(job.id);
          }
          await applyExistingInterpolatedDriveResult({
            jobId: job.id,
            interpolatedMatch: hit.interpolatedMatch,
            sourceDriveFileId: latest.sourceDriveFileId ?? hit.sourceMatch?.id,
            sourceFileName: latest.fileName,
            sourceSizeBytes: latest.fileSizeBytes,
            driveFolderId: hit.folderId ?? latest.driveFolderId,
            multiplier: hit.inferredMultiplier,
            fallbackCodec: latest.codec,
          });
          if (!cancelled && job.id === activeJobIdRef.current) {
            setDriveDuplicateWarning({
              jobId: job.id,
              message: `Aviso: o vídeo já interpolado "${hit.interpolatedMatch.name}" (${hit.interpolatedMatch.parsedFps} fps) foi encontrado no seu Google Drive e carregado direto na saída do site.`,
            });
          }
        } catch {
          // Fallback full Drive API reconcile below handles any edge cases
        } finally {
          autoDriveInFlightIdsRef.current.delete(job.id);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    applyExistingInterpolatedDriveResult,
    driveLibraryFiles,
    googleAccessToken,
    jobs,
    restoringGoogleOAuth,
    workerStatus.connected,
  ]);

  // Self-heal non-completed jobs whose original Drive source link was missing or lost
  useEffect(() => {
    if (restoringGoogleOAuth || !googleAccessToken || driveLibraryFiles.length === 0 || jobs.length === 0) {
      return;
    }

    const toHeal: Array<{ job: VideoJob; match: NonNullable<ReturnType<typeof findMissingDriveSourceMatch>> }> = [];
    for (const job of jobs) {
      if (job.isDemo || isJobEffectivelyCompleted(job) || job.status === 'running') continue;
      if (uploadingJobIdsRef.current.has(job.id) || autoDriveInFlightIdsRef.current.has(job.id)) continue;
      if (job.sourceUrl || (job.hasUploadedSource && job.sourceDriveFileId)) continue;
      const match = findMissingDriveSourceMatch({ job, driveFiles: driveLibraryFiles });
      if (!match) continue;
      const attemptKey = `${job.id}|${match.id}`;
      if (autoDriveSourceHealRef.current.has(attemptKey)) continue;
      autoDriveSourceHealRef.current.add(attemptKey);
      toHeal.push({ job, match });
    }

    if (toHeal.length === 0) return;

    let cancelled = false;
    void (async () => {
      for (const { job, match } of toHeal) {
        if (cancelled) break;
        if (autoDriveInFlightIdsRef.current.has(job.id)) continue;
        const latest = jobsRef.current.find((j) => j.id === job.id);
        if (
          !latest ||
          isJobEffectivelyCompleted(latest) ||
          latest.status === 'running' ||
          latest.sourceUrl ||
          (latest.hasUploadedSource && latest.sourceDriveFileId)
        ) {
          continue;
        }
        autoDriveInFlightIdsRef.current.add(job.id);
        try {
          await ensureJobHydratedOnServer(job.id);
          const sendLink = () =>
            fetch(`/api/jobs/${job.id}/drive-source`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeaders() },
              body: JSON.stringify({
                driveFileId: match.id,
                driveFolderId: match.folderId ?? latest.driveFolderId,
                fileName: match.name || latest.fileName,
                fileSizeBytes: match.sizeBytes > 0 ? match.sizeBytes : latest.fileSizeBytes,
                reusedExistingDrive: true,
                onlyIfMissingSource: true,
                importedToHistory: latest.importedToHistory,
              }),
            });
          let res = await sendLink();
          if (res.status === 404) {
            hydratedServerIdsRef.current.delete(job.id);
            await ensureJobHydratedOnServer(job.id);
            res = await sendLink();
          }
          if (res.ok && !cancelled) {
            const updated = (await res.json()) as VideoJob;
            applyUpdatedJobState(updated);
          }
        } catch {
          // Non-critical self-heal; user can still re-upload or retry manually
        } finally {
          autoDriveInFlightIdsRef.current.delete(job.id);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    applyUpdatedJobState,
    authHeaders,
    driveLibraryFiles,
    ensureJobHydratedOnServer,
    googleAccessToken,
    jobs,
    restoringGoogleOAuth,
  ]);

  // Automatically reconcile all eligible non-completed jobs (active + stuck 2% jobs in Histórico) with Drive API
  const hasRunningJobs = useMemo(
    () => jobs.some((j) => j.status === 'running' && !isJobEffectivelyCompleted(j)),
    [jobs]
  );

  useEffect(() => {
    if (restoringGoogleOAuth || !googleAccessToken || jobs.length === 0) return;

    const isPreviewHost = isEphemeralPreviewUrl(window.location.origin);
    let cancelled = false;

    const runBatchCheck = async () => {
      const snapshot = [...jobsRef.current];
      const activeId = activeJobIdRef.current;
      snapshot.sort((a, b) => {
        if (a.id === activeId && b.id !== activeId) return -1;
        if (b.id === activeId && a.id !== activeId) return 1;
        if (a.status === 'running' && b.status !== 'running') return -1;
        if (b.status === 'running' && a.status !== 'running') return 1;
        return 0;
      });

      const candidates: VideoJob[] = [];
      const now = Date.now();
      for (const candidate of snapshot) {
        if (autoDriveInFlightIdsRef.current.has(candidate.id)) continue;
        const runningLocallyInSession = sessionColabStartedIdsRef.current.has(candidate.id);
        if (
          !shouldAutoReconcileJobFromDrive({
            job: candidate,
            nowMs: now,
            workerConnected: workerStatus.connected,
            runningLocallyInSession,
            isPreviewHost,
          })
        ) {
          continue;
        }
        const key = buildAutoDriveReconcileKey(candidate);
        const cooldownMs = candidate.status === 'running' ? PREVIEW_RUNNING_RECONCILE_MS : 120_000;
        const lastCheckedAt = autoDriveCheckRef.current.get(key) ?? 0;
        if (now - lastCheckedAt < cooldownMs) continue;
        autoDriveCheckRef.current.set(key, now);
        candidates.push(candidate);
      }

      for (const candidate of candidates) {
        if (cancelled) break;
        await recheckDriveAssetsForJob(candidate.id, googleAccessToken, { silentIfNone: true });
      }
    };

    void runBatchCheck();
    if (hasRunningJobs) {
      const timer = setInterval(() => {
        void runBatchCheck();
      }, PREVIEW_RUNNING_RECONCILE_MS);
      return () => {
        cancelled = true;
        clearInterval(timer);
      };
    }
    return () => {
      cancelled = true;
    };
  }, [
    activeJobId,
    googleAccessToken,
    hasRunningJobs,
    jobs.length,
    recheckDriveAssetsForJob,
    restoringGoogleOAuth,
    workerStatus.connected,
  ]);

  const handleGoogleConnectRef = useRef<(() => Promise<void>) | null>(null);
  handleGoogleConnectRef.current = async () => {
    await handleGoogleConnect();
  };
  const handleGoogleConnectStable = useCallback(
    () => (handleGoogleConnectRef.current ? handleGoogleConnectRef.current() : Promise.resolve()),
    []
  );

  const handleReportError = useCallback(
    (msg: string, jobId?: string) => {
      appendErrorToLogs(jobId ?? activeJobIdRef.current, msg, { syncCloud: false });
    },
    [appendErrorToLogs]
  );

  const handleOpenColabAutoOrTab = useCallback(
    (tab?: 'auto' | 'manual') => {
      openColabModal(tab ?? 'auto');
    },
    [openColabModal]
  );

  const refreshDriveLibrary = useCallback(
    async (force = false, tokenOverride?: string | null) => {
      const tokenToUse = tokenOverride ?? googleAccessToken;
      if (!tokenToUse || !googleUserRef.current) return;
      if (!force && Date.now() - driveLibraryLastFetchedRef.current < 30_000) {
        return;
      }
      setDriveLibraryLoading(true);
      setDriveLibraryError(null);
      try {
        const res = await listFluxoFrameDriveVideos(tokenToUse);
        setDriveLibraryFiles(res.files);
        setDriveLibraryScopeLimited(res.scopeStatus === 'drive_file_only');
        driveLibraryLastFetchedRef.current = Date.now();
      } catch (err) {
        if (err instanceof GoogleDriveError && err.status === 401) {
          expireGoogleOAuthTokenOnlyRef.current?.();
          return;
        }
        if (err instanceof GoogleDriveError && err.status === 403) {
          setDriveLibraryScopeLimited(true);
          setDriveLibraryError(
            'Sua conexão Google atual não tem permissão para listar os arquivos do Google Drive.'
          );
          return;
        }
        setDriveLibraryError(
          err instanceof Error
            ? err.message
            : 'Não foi possível listar os vídeos da pasta FluxoFrame no Google Drive.'
        );
      } finally {
        setDriveLibraryLoading(false);
      }
    },
    [googleAccessToken]
  );

  useEffect(() => {
    if (restoringGoogleOAuth || !googleUser || !googleAccessToken) return;
    if (routePath === '/biblioteca' || driveLibraryLastFetchedRef.current === 0) {
      void refreshDriveLibrary(false, googleAccessToken);
    }
  }, [googleUser, googleAccessToken, restoringGoogleOAuth, routePath, refreshDriveLibrary]);

  const libraryCount = useMemo(
    () => (googleUser ? buildLibraryCatalog({ jobs, driveFiles: driveLibraryFiles }).length : 0),
    [googleUser, jobs, driveLibraryFiles]
  );

  const syncImportedJobThumbnail = useCallback(
    async (jobId: string, item: LibraryVideoItem) => {
      try {
        const existingJobThumb = await getCachedJobThumbnailBlob(jobId);
        if (existingJobThumb) return;
        const candidateKeys = [
          item.driveFileId ? `drive_${item.driveFileId}` : null,
          item.linkedSourceDriveFileId ? `drive_${item.linkedSourceDriveFileId}` : null,
          item.id,
          item.jobId ?? null,
        ].filter((k): k is string => Boolean(k));
        for (const key of candidateKeys) {
          const blob = await getCachedJobThumbnailBlob(key);
          if (blob) {
            await saveJobThumbnailBlob(jobId, blob);
            return;
          }
        }
      } catch {
        // Non-critical thumbnail cache copy; JobSidebar will resolve fallback
      }
    },
    []
  );

  const handleImportLibraryItemToHistory = useCallback(
    async (item: LibraryVideoItem): Promise<VideoJob> => {
      const alreadyVisible = findHistoryJobForLibraryItem(item, jobsRef.current);
      if (alreadyVisible) {
        void syncImportedJobThumbnail(alreadyVisible.id, item);
        return alreadyVisible;
      }

      if (!googleUserRef.current) {
        throw new Error('Entre com sua conta Google antes de importar vídeos para o Histórico.');
      }

      const existingHiddenJob = item.jobId
        ? jobsRef.current.find((j) => j.id === item.jobId)
        : undefined;

      if (
        existingHiddenJob &&
        (item.kind === 'interpolated' || !existingHiddenJob.hasUploadedResult || !item.driveFileId)
      ) {
        await ensureJobHydratedOnServer(existingHiddenJob.id);
        const needsDriveSourceLink =
          item.kind === 'uploaded' &&
          Boolean(item.driveFileId) &&
          (!existingHiddenJob.hasUploadedSource || !existingHiddenJob.sourceDriveFileId);

        if (needsDriveSourceLink && item.driveFileId) {
          const sendDriveLink = () =>
            fetch(`/api/jobs/${existingHiddenJob.id}/drive-source`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...authHeaders() },
              body: JSON.stringify({
                driveFileId: item.driveFileId,
                driveFolderId: item.driveFolderId ?? existingHiddenJob.driveFolderId,
                fileName: item.fileName,
                fileSizeBytes: item.sizeBytes,
                reusedExistingDrive: true,
                importedToHistory: true,
              }),
            });
          let linkRes = await sendDriveLink();
          if (linkRes.status === 404) {
            hydratedServerIdsRef.current.delete(existingHiddenJob.id);
            await ensureJobHydratedOnServer(existingHiddenJob.id);
            linkRes = await sendDriveLink();
          }
          if (!linkRes.ok) {
            const errBody = (await linkRes.json().catch(() => ({}))) as { error?: string };
            throw new Error(
              errBody.error || 'Não foi possível vincular o vídeo do Google Drive ao Histórico.'
            );
          }
          const updated = (await linkRes.json()) as VideoJob;
          applyUpdatedJobState(updated);
          void syncImportedJobThumbnail(updated.id, item);
          return updated;
        }

        const sendPatch = () =>
          fetch(`/api/jobs/${existingHiddenJob.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({ importedToHistory: true }),
          });
        let patchRes = await sendPatch();
        if (patchRes.status === 404) {
          hydratedServerIdsRef.current.delete(existingHiddenJob.id);
          await ensureJobHydratedOnServer(existingHiddenJob.id);
          patchRes = await sendPatch();
        }
        if (!patchRes.ok) {
          const errBody = (await patchRes.json().catch(() => ({}))) as { error?: string };
          throw new Error(errBody.error || 'Não foi possível importar este vídeo para o Histórico.');
        }
        const updated = (await patchRes.json()) as VideoJob;
        applyUpdatedJobState(updated);
        void syncImportedJobThumbnail(updated.id, item);
        return updated;
      }

      if (!item.driveFileId) {
        throw new Error('Não foi possível localizar o arquivo deste vídeo para importar no Histórico.');
      }

      const inferredCodec = inferOutputCodecFromFileName(item.fileName);
      const sourceName =
        item.kind === 'interpolated'
          ? item.linkedSourceFileName || item.fileName
          : item.fileName;
      const inferredSourceFps =
        item.sourceFps && item.sourceFps > 0
          ? item.sourceFps
          : item.kind === 'interpolated' && item.fps && item.fps > 45
            ? Math.round((item.fps / 2) * 100) / 100
            : item.kind === 'uploaded' && item.fps && item.fps > 0
              ? item.fps
              : 30;
      const multiplier: number = item.multiplier ?? 2;

      // Defer importedToHistory until the Drive source/result link succeeds so SSE/Firestore
      // never persists an incomplete `hasUploadedSource: false` shell.
      const createPayload: CreateJobPayload = {
        ...DEFAULT_DRAFT_CONFIG,
        title: item.title,
        fileName: sourceName,
        fileSizeBytes: item.linkedSourceSizeBytes ?? item.sizeBytes ?? 0,
        width: item.width && item.width >= 128 ? item.width : DEFAULT_DRAFT_CONFIG.width,
        height: item.height && item.height >= 128 ? item.height : DEFAULT_DRAFT_CONFIG.height,
        durationSec:
          item.durationSec && item.durationSec > 0
            ? item.durationSec
            : DEFAULT_DRAFT_CONFIG.durationSec,
        sourceFps: inferredSourceFps,
        multiplier,
        codec: inferredCodec,
        seamlessLoop: Boolean(item.seamlessLoop),
      };

      const res = await fetch('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(createPayload),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error || 'Não foi possível importar este vídeo para o Histórico.');
      }
      const created = (await res.json()) as VideoJob;
      recentlyCreatedIdsRef.current.set(created.id, Date.now());
      sessionJobIdsRef.current.add(created.id);
      hydratedServerIdsRef.current.add(created.id);

      try {
        let finalJob: VideoJob;
        if (item.kind === 'interpolated') {
          const parsedOut = parseInterpolatedOutputFileName(item.fileName);
          suppressCompletionNotifyIdsRef.current.add(created.id);
          finalJob = await applyExistingInterpolatedDriveResult({
            jobId: created.id,
            interpolatedMatch: {
              id: item.driveFileId,
              name: item.fileName,
              sizeBytes: item.sizeBytes,
              mimeType: item.mimeType,
              folderId: item.driveFolderId,
              parsedFps: parsedOut.fps ?? item.fps ?? 60,
              ext: parsedOut.ext || getOutputExtensionForCodec(inferredCodec),
              seamlessLoop: parsedOut.seamlessLoop,
            },
            sourceDriveFileId: item.linkedSourceDriveFileId,
            sourceFileName: sourceName,
            sourceSizeBytes: item.linkedSourceSizeBytes ?? item.sizeBytes,
            driveFolderId: item.driveFolderId,
            multiplier,
            title: item.title,
            fallbackCodec: inferredCodec,
            importedToHistory: true,
          });
        } else {
          const regRes = await fetch(`/api/jobs/${created.id}/drive-source`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({
              driveFileId: item.driveFileId,
              driveFolderId: item.driveFolderId,
              fileName: item.fileName,
              fileSizeBytes: item.sizeBytes,
              reusedExistingDrive: true,
              importedToHistory: true,
            }),
          });
          if (!regRes.ok) {
            const errBody = (await regRes.json().catch(() => ({}))) as { error?: string };
            throw new Error(
              errBody.error || 'Não foi possível vincular o vídeo do Google Drive ao Histórico.'
            );
          }
          finalJob = (await regRes.json()) as VideoJob;
          applyUpdatedJobState(finalJob);
        }
        void syncImportedJobThumbnail(finalJob.id, item);
        return finalJob;
      } catch (err) {
        recentlyCreatedIdsRef.current.delete(created.id);
        sessionJobIdsRef.current.delete(created.id);
        void fetch(`/api/jobs/${created.id}`, {
          method: 'DELETE',
          headers: authHeaders(),
        }).catch(() => {});
        throw err;
      }
    },
    [
      applyExistingInterpolatedDriveResult,
      applyUpdatedJobState,
      authHeaders,
      ensureJobHydratedOnServer,
      syncImportedJobThumbnail,
    ]
  );

  const handleImportAllLibraryToHistory = useCallback(
    async (
      items: LibraryVideoItem[],
      onProgress?: (done: number, total: number) => void
    ): Promise<{ importedJobs: number; coveredItems: number }> => {
      const missing = getLibraryItemsMissingFromHistory(items, jobsRef.current);
      if (missing.length === 0) {
        return { importedJobs: 0, coveredItems: 0 };
      }
      let importedJobs = 0;
      const total = missing.length;
      for (let idx = 0; idx < total; idx += 1) {
        const candidate = missing[idx];
        const alreadyCovered = findHistoryJobForLibraryItem(candidate, jobsRef.current);
        if (!alreadyCovered) {
          await handleImportLibraryItemToHistory(candidate);
          importedJobs += 1;
        }
        onProgress?.(idx + 1, total);
      }
      const remaining = getLibraryItemsMissingFromHistory(items, jobsRef.current);
      return {
        importedJobs,
        coveredItems: Math.max(importedJobs, missing.length - remaining.length),
      };
    },
    [handleImportLibraryItemToHistory]
  );

  const handleOpenLibraryItemInStudio = useCallback(
    async (item: LibraryVideoItem) => {
      const existingJob = item.jobId
        ? jobsRef.current.find((j) => j.id === item.jobId)
        : undefined;
      const existingNeedsSourceLink = Boolean(
        existingJob &&
          item.kind === 'uploaded' &&
          item.driveFileId &&
          (!existingJob.hasUploadedSource || !existingJob.sourceDriveFileId)
      );
      if (
        existingJob &&
        !existingNeedsSourceLink &&
        (item.kind === 'interpolated' || !existingJob.hasUploadedResult || !item.driveFileId)
      ) {
        setActiveJobId(existingJob.id);
        navigateTo('/');
        return;
      }
      const imported = await handleImportLibraryItemToHistory(item);
      setActiveJobId(imported.id);
      navigateTo('/');
    },
    [handleImportLibraryItemToHistory, navigateTo]
  );

  const handleDeleteLibraryItem = useCallback(
    async (item: LibraryVideoItem, alsoDeleteFromDrive: boolean) => {
      if (alsoDeleteFromDrive) {
        if (!item.driveFileId) {
          throw new Error('Este vídeo não possui arquivo vinculado no Google Drive.');
        }
        if (!googleAccessToken) {
          throw new Error('Conecte sua conta Google para excluir arquivos do Google Drive.');
        }
        await deleteDriveFile(item.driveFileId, googleAccessToken);
        const deletedDriveId = item.driveFileId;
        setDriveLibraryFiles((prev) => prev.filter((f) => f.id !== deletedDriveId));
        void deleteCachedJobThumbnail(`drive_${deletedDriveId}`);
      }

      const affectedJobs = jobsRef.current.filter((job) => {
        if (item.kind === 'uploaded') {
          return (
            (item.driveFileId && job.sourceDriveFileId === item.driveFileId) ||
            (item.serverUrl && job.sourceUrl === item.serverUrl) ||
            (!item.driveFileId && !item.serverUrl && job.id === item.jobId)
          );
        }
        return (
          (item.driveFileId && job.resultDriveFileId === item.driveFileId) ||
          (item.serverUrl && job.resultUrl === item.serverUrl) ||
          (!item.driveFileId && !item.serverUrl && job.id === item.jobId)
        );
      });

      if (item.jobId && !affectedJobs.some((j) => j.id === item.jobId)) {
        const direct = jobsRef.current.find((j) => j.id === item.jobId);
        if (direct) {
          const matchesKindField =
            item.kind === 'uploaded'
              ? !item.driveFileId || direct.sourceDriveFileId === item.driveFileId
              : !item.driveFileId || direct.resultDriveFileId === item.driveFileId;
          if (matchesKindField) {
            affectedJobs.push(direct);
          }
        }
      }

      for (const job of affectedJobs) {
        const pendingSyncTimer = firestoreSyncTimersRef.current.get(job.id);
        if (pendingSyncTimer) {
          clearTimeout(pendingSyncTimer);
          firestoreSyncTimersRef.current.delete(job.id);
        }

        const keepsCounterpart =
          item.kind === 'interpolated'
            ? Boolean(job.hasUploadedSource && (job.sourceDriveFileId || job.sourceUrl))
            : Boolean(job.hasUploadedResult && (job.resultDriveFileId || job.resultUrl));

        if (keepsCounterpart) {
          await ensureJobHydratedOnServer(job.id);
          const patchBody = item.kind === 'interpolated' ? { clearResult: true } : { clearSource: true };
          const sendPatch = () =>
            fetch(`/api/jobs/${job.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', ...authHeaders() },
              body: JSON.stringify(patchBody),
            });
          let patchRes = await sendPatch();
          if (patchRes.status === 404) {
            hydratedServerIdsRef.current.delete(job.id);
            await ensureJobHydratedOnServer(job.id);
            patchRes = await sendPatch();
          }
          if (!patchRes.ok) {
            const errBody = (await patchRes.json().catch(() => ({}))) as { error?: string };
            throw new Error(
              errBody.error || 'Não foi possível atualizar a tarefa após excluir o vídeo.'
            );
          }
          const updated = (await patchRes.json()) as VideoJob;
          applyUpdatedJobState(updated);
        } else {
          const delRes = await fetch(`/api/jobs/${job.id}`, {
            method: 'DELETE',
            headers: {
              ...authHeaders(),
              ...(job.token ? { 'X-Job-Token': job.token } : {}),
            },
          });
          if (!delRes.ok && delRes.status !== 404) {
            const errBody = (await delRes.json().catch(() => ({}))) as { error?: string };
            throw new Error(errBody.error || 'Não foi possível excluir a tarefa da Biblioteca.');
          }
          if (googleUserRef.current) {
            await deleteJobFromFirestore(googleUserRef.current.uid, job.id);
          }
          sessionJobIdsRef.current.delete(job.id);
          syncedCloudIdsRef.current.delete(job.id);
          hydratedServerIdsRef.current.delete(job.id);
          recentlyCreatedIdsRef.current.delete(job.id);
          void deleteCachedJobThumbnail(job.id);
          setJobs((prev) => {
            const next = prev.filter((j) => j.id !== job.id);
            setActiveJobId((curr) => {
              if (curr !== job.id) return curr;
              const nextHistory = next.filter(isHistoryVisibleJob);
              return nextHistory[0]?.id ?? null;
            });
            return next;
          });
        }
      }
    },
    [applyUpdatedJobState, authHeaders, ensureJobHydratedOnServer, googleAccessToken]
  );

  if (routePath === '/privacidade') {
    return <LegalPage mode="privacy" onNavigate={navigateTo} />;
  }

  if (routePath === '/termos') {
    return <LegalPage mode="terms" onNavigate={navigateTo} />;
  }

  const activeSidebarRoute: '/' | '/biblioteca' = routePath === '/biblioteca' ? '/biblioteca' : '/';

  return (
    <div className="flex h-screen overflow-hidden bg-[#050712] text-slate-100">
      <JobSidebar
        jobs={googleUser ? jobs.filter(isHistoryVisibleJob) : []}
        activeJobId={activeJobId}
        activeRoute={activeSidebarRoute}
        libraryCount={libraryCount}
        isLoggedIn={Boolean(googleUser)}
        authResolved={authResolved}
        googleAccessToken={googleAccessToken}
        colabBusy={colabAuthBusy}
        colabError={colabAuthError}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        onNavigateStudio={() => navigateTo('/')}
        onNavigateLibrary={() => navigateTo('/biblioteca')}
        onSelectJob={(jobId) => {
          setActiveJobId(jobId);
          navigateTo('/');
        }}
        onDeleteJob={handleDeleteJob}
        onOpenNewModal={() => {
          setNewModalOpen(true);
          navigateTo('/');
        }}
        onGoogleConnect={() => void handleGoogleConnect()}
        onCancelGoogleConnect={handleCancelGoogleConnect}
      />

      <div className="relative flex min-w-0 flex-1 flex-col studio-ambient-bg overflow-hidden">
        <header className="relative z-30 flex h-16 items-center justify-between gap-8 border-b border-indigo-300/[0.1] bg-[#070A18]/95 px-4 sm:px-8 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Abrir menu lateral"
              className="rounded-lg p-1.5 text-slate-300 transition-colors hover:bg-white/[0.08] hover:text-white lg:hidden shrink-0"
            >
              <Menu className="h-5 w-5" />
            </button>

            <nav aria-label="Localização" className="flex items-center gap-2.5 text-xs text-slate-400 min-w-0">
              <button
                type="button"
                onClick={() => {
                  setActiveJobId(null);
                  navigateTo('/');
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300/[0.16] bg-indigo-500/10 px-2.5 py-1.5 font-medium text-indigo-200 transition-colors hover:border-indigo-400/50 hover:bg-indigo-500/20 hover:text-white whitespace-nowrap shrink-0"
              >
                <Home className="h-3.5 w-3.5 text-indigo-300" aria-hidden="true" />
                Início
              </button>
              <span className="hidden sm:inline text-slate-600" aria-hidden="true">/</span>
              <span className="hidden sm:inline-flex items-center gap-1.5 truncate font-medium text-slate-100">
                <Sparkles className="h-3.5 w-3.5 text-sky-400 shrink-0" aria-hidden="true" />
                <span className="truncate">
                  {routePath === '/biblioteca'
                    ? 'Biblioteca'
                    : isDraftJob
                      ? 'Fluxo Frame'
                      : displayedJob.title}
                </span>
              </span>
            </nav>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            {googleUser && (
              <div className="hidden md:inline-flex items-center overflow-hidden rounded-xl border border-indigo-300/[0.16] bg-[#0B1022]/90">
                <button
                  type="button"
                  data-testid="header-google-user-badge"
                  onClick={() => openColabModal('auto')}
                  title={`Logado como ${googleUser.email}${
                    googleAccessToken && googleLoginExpiresAt
                      ? ` · Drive e Colab ativos até ${new Date(googleLoginExpiresAt).toLocaleTimeString('pt-BR', {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}`
                      : !googleAccessToken && !restoringGoogleOAuth
                        ? ' · clique para reconectar Drive e Colab'
                        : ''
                  }`}
                  className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.04] hover:text-white whitespace-nowrap shrink-0"
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      googleAccessToken || restoringGoogleOAuth ? 'bg-emerald-400' : 'bg-amber-400'
                    }`}
                    aria-hidden="true"
                  />
                  <span className="max-w-[160px] truncate">{googleUser.name.split(' ')[0]}</span>
                </button>
                <button
                  type="button"
                  data-testid="header-logout-btn"
                  disabled={colabAuthBusy}
                  onClick={() => void handleGoogleDisconnect()}
                  title="Sair da conta Google"
                  aria-label="Sair da conta Google"
                  className="inline-flex items-center gap-1 border-l border-indigo-300/[0.14] px-2.5 py-1.5 text-[11px] font-medium text-slate-400 transition-colors hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <LogOut className="h-3 w-3" aria-hidden="true" />
                  Sair
                </button>
              </div>
            )}

            <NotificationBellMenu
              preferences={notifPrefs}
              onChangePreferences={updateNotificationPrefs}
              onTestNotification={() =>
                notifyJobCompleted(
                  displayedJob,
                  { isTest: true }
                )
              }
            />

            <button
              type="button"
              data-testid="colab-header-status-btn"
              onClick={() => openColabModal('auto')}
              className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-xs font-semibold transition-all whitespace-nowrap shrink-0 ${
                isColabActive
                  ? 'border-emerald-400/45 bg-emerald-950/45 text-emerald-300 shadow-[0_0_20px_-6px_rgba(16,185,129,0.55)] hover:border-emerald-300/70'
                  : 'border-rose-500/55 bg-rose-600/20 text-rose-200 shadow-[0_0_20px_-6px_rgba(244,63,94,0.5)] hover:border-rose-400/80 hover:bg-rose-600/30 hover:text-white'
              }`}
            >
              {isColabActive ? (
                <Radio className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5 text-rose-400" />
              )}
              {!isColabActive
                ? 'Desconectado do Colab'
                : workerStatus.connected
                  ? `Colab: ${workerStatus.gpuName || 'Conectado'}`
                  : colabInspect?.activeGpuRuntime
                    ? `Colab Auto: ${colabInspect.activeGpuRuntime.accelerator || 'GPU'}`
                    : googleUser
                      ? `Colab Auto (${googleUser.name.split(' ')[0]})`
                      : 'Colab Conectado'}
            </button>
          </div>
        </header>

        <main className="relative z-10 flex-1 overflow-y-auto px-4 py-7 sm:px-8">
          <div className="mx-auto max-w-6xl">
            {routePath === '/biblioteca' ? (
              <LibraryPage
                jobs={jobs}
                driveFiles={driveLibraryFiles}
                driveLoading={driveLibraryLoading}
                driveError={driveLibraryError}
                driveScopeLimited={driveLibraryScopeLimited}
                isLoggedIn={Boolean(googleUser)}
                authResolved={authResolved}
                googleAccessToken={googleAccessToken}
                restoringGoogleOAuth={restoringGoogleOAuth}
                colabBusy={colabAuthBusy}
                onRefreshDrive={async () => {
                  await refreshDriveLibrary(true);
                }}
                onUpgradeDriveScope={async () => {
                  const freshToken = await handleGoogleConnect(googleUser?.email, true);
                  if (freshToken) {
                    await refreshDriveLibrary(true, freshToken);
                  }
                }}
                onGoogleConnect={() => void handleGoogleConnect()}
                onOpenNewModal={() => {
                  setNewModalOpen(true);
                  navigateTo('/');
                }}
                onOpenInStudio={handleOpenLibraryItemInStudio}
                onImportToHistory={handleImportLibraryItemToHistory}
                onImportAllToHistory={handleImportAllLibraryToHistory}
                onOpenHistoryJob={(jobId) => {
                  setActiveJobId(jobId);
                  navigateTo('/');
                }}
                onDeleteItem={handleDeleteLibraryItem}
              />
            ) : loading ? (
              <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
                <div className="space-y-6 xl:col-span-7">
                  <div className="h-60 rounded-2xl studio-surface animate-pulse" />
                  <div className="h-52 rounded-2xl studio-surface animate-pulse" />
                </div>
                <div className="h-96 rounded-2xl studio-surface animate-pulse xl:col-span-5" />
              </div>
            ) : error ? (
              <div className="rounded-2xl border border-rose-500/35 studio-surface p-8 text-center">
                <AlertCircle className="mx-auto h-7 w-7 text-rose-400" />
                <h1 className="mt-3 font-display text-base font-semibold text-white">
                  Erro ao carregar painel
                </h1>
                <p className="mt-1 text-sm text-slate-400">{error}</p>
                <button
                  type="button"
                  onClick={handleRetryConnection}
                  className="btn-indigo-glow mt-4 rounded-xl px-4 py-2 text-xs font-semibold text-white"
                >
                  Tentar novamente
                </button>
              </div>
            ) : (
              <div className="space-y-6">
                {/* Active Job Status Header (hidden on fresh draft screen) */}
                {!isDraftJob && (
                  <div className="flex flex-col gap-4 pb-1 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex items-start gap-3.5 min-w-0">
                      <div
                        aria-hidden="true"
                        className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-indigo-400/35 bg-gradient-to-br from-violet-500/25 via-indigo-500/20 to-sky-500/20 text-indigo-300 shadow-[0_0_24px_-4px_rgba(99,102,241,0.55)]"
                      >
                        <Sparkles className="h-5 w-5" />
                      </div>
                      <div className="min-w-0">
                        <h1 className="truncate font-display text-2xl sm:text-[28px] font-bold tracking-tight leading-tight text-white">
                          {displayedJob.title}
                        </h1>
                        <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400 tabular-nums">
                          <span>
                            {displayedJob.sourceFps} → {displayedJob.targetFps} fps ({formatMultiplierLabel(displayedJob.multiplier)})
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{displayedJob.engine}</span>
                          <span aria-hidden="true">·</span>
                          <span>{displayedJob.codec.toUpperCase()}</span>
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center shrink-0">
                      {(() => {
                        const headerEffectiveStatus = isJobEffectivelyCompleted(displayedJob)
                          ? 'completed'
                          : displayedJob.status;
                        return (
                          <span className="inline-flex items-center gap-2 rounded-xl border border-indigo-300/[0.15] bg-[#0B1022]/90 px-3.5 py-2 text-xs font-semibold shadow-sm whitespace-nowrap">
                            {headerEffectiveStatus === 'running' && (
                              <span className="inline-flex items-center gap-1.5 text-sky-300">
                                <span className="h-2 w-2 rounded-full bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.8)]" aria-hidden="true" />
                                Processando ({displayedJob.progressPercent.toFixed(0)}%)
                              </span>
                            )}
                            {headerEffectiveStatus === 'completed' && (
                              <span className="inline-flex items-center gap-1.5 text-emerald-400">
                                <CheckCircle2 className="h-4 w-4" />
                                {getStatusLabel(headerEffectiveStatus)}
                              </span>
                            )}
                            {headerEffectiveStatus === 'waiting_colab' && (
                              <span className="inline-flex items-center gap-1.5 text-amber-300">
                                <Clock className="h-4 w-4" />
                                {displayedJob.queuedForWorker ? 'Na fila do Colab' : getStatusLabel(headerEffectiveStatus)}
                              </span>
                            )}
                            {headerEffectiveStatus === 'error' && (
                              <span className="inline-flex items-center gap-1.5 text-rose-400">
                                <AlertCircle className="h-4 w-4" />
                                {getStatusLabel(headerEffectiveStatus)}
                              </span>
                            )}
                          </span>
                        );
                      })()}
                    </div>
                  </div>
                )}

                <SimplePipelineView
                  job={displayedJob}
                  isDraft={isDraftJob}
                  isColabActive={isColabActive}
                  workerStatus={workerStatus}
                  googleUser={googleUser}
                  googleAccessToken={googleAccessToken}
                  googleLoginExpiresAt={googleLoginExpiresAt}
                  restoringGoogleOAuth={restoringGoogleOAuth}
                  colabBusy={colabAuthBusy}
                  colabError={colabAuthError}
                  externalDriveDuplicateNotice={
                    driveDuplicateWarning?.jobId === displayedJob.id
                      ? driveDuplicateWarning.message
                      : null
                  }
                  externalDriveDuplicateActionLabel={
                    driveDuplicateWarning?.jobId === displayedJob.id
                      ? driveDuplicateWarning.alternateDriveResult
                        ? `Carregar vídeo interpolado (${driveDuplicateWarning.alternateDriveResult.parsedFps} fps)`
                        : driveDuplicateWarning.needsDriveScopeRefresh
                          ? 'Atualizar permissão do Drive e verificar'
                          : null
                      : null
                  }
                  onExecuteExternalDriveDuplicateAction={
                    driveDuplicateWarning?.jobId === displayedJob.id &&
                    (driveDuplicateWarning.alternateDriveResult ||
                      driveDuplicateWarning.needsDriveScopeRefresh)
                      ? async () => {
                          const warningSnapshot = driveDuplicateWarning;
                          if (!warningSnapshot) return;
                          if (warningSnapshot.alternateDriveResult) {
                            const alt = warningSnapshot.alternateDriveResult;
                            const inferredAltMultiplier = inferMultiplierForTargetFps({
                              parsedFps: alt.parsedFps,
                              sourceFps: displayedJob.sourceFps,
                              fallbackMultiplier: displayedJob.multiplier,
                            });
                            suppressCompletionNotifyIdsRef.current.add(displayedJob.id);
                            await applyExistingInterpolatedDriveResult({
                              jobId: displayedJob.id,
                              interpolatedMatch: alt,
                              sourceDriveFileId:
                                displayedJob.sourceDriveFileId ?? warningSnapshot.alternateSourceDriveId,
                              driveFolderId:
                                alt.folderId ?? displayedJob.driveFolderId ?? warningSnapshot.alternateFolderId,
                              multiplier: inferredAltMultiplier,
                              fallbackCodec: displayedJob.codec,
                            });
                            setDriveDuplicateWarning({
                              jobId: displayedJob.id,
                              message: `Aviso: o vídeo já interpolado "${alt.name}" (${alt.parsedFps} fps) foi carregado direto do seu Google Drive para a saída do site.`,
                            });
                            return;
                          }
                          if (warningSnapshot.needsDriveScopeRefresh) {
                            const freshToken = await handleGoogleConnect(googleUser?.email, true);
                            if (freshToken) {
                              await recheckDriveAssetsForJob(displayedJob.id, freshToken, {
                                silentIfNone: false,
                              });
                            }
                          }
                        }
                      : undefined
                  }
                  onDismissExternalDriveDuplicateNotice={() => setDriveDuplicateWarning(null)}
                  onRecheckDrive={
                    googleAccessToken
                      ? async (jobId) => {
                          await recheckDriveAssetsForJob(jobId, googleAccessToken, {
                            silentIfNone: false,
                          });
                        }
                      : undefined
                  }
                  onGoogleConnect={handleGoogleConnectStable}
                  onCancelGoogleConnect={handleCancelGoogleConnect}
                  onDismissColabError={() => setColabAuthError(null)}
                  onUploadSource={handleUploadSource}
                  onCreateAndUpload={handleCreateAndUpload}
                  onSaveConfig={handleSaveConfig}
                  onQueueForWorker={handleQueueForWorker}
                  onCancel={handleCancel}
                  onSimulate={handleSimulate}
                  onReset={handleReset}
                  onReportError={handleReportError}
                  onOpenColabModal={handleOpenColabAutoOrTab}
                />
              </div>
            )}
            <footer className="mt-10 flex flex-wrap items-center justify-between gap-3 border-t border-indigo-300/[0.1] pt-4 text-xs text-slate-500">
              <span>FluxoFrame · Interpolação de vídeos com Google Colab e Google Drive</span>
              <div className="flex items-center gap-4">
                <a
                  href="/privacidade"
                  onClick={(e) => {
                    e.preventDefault();
                    navigateTo('/privacidade');
                  }}
                  className="text-slate-400 transition-colors hover:text-sky-300"
                >
                  Política de Privacidade
                </a>
                <a
                  href="/termos"
                  onClick={(e) => {
                    e.preventDefault();
                    navigateTo('/termos');
                  }}
                  className="text-slate-400 transition-colors hover:text-sky-300"
                >
                  Termos de Uso
                </a>
              </div>
            </footer>
          </div>
        </main>
      </div>

      <NewJobModal
        open={newModalOpen}
        onClose={() => setNewModalOpen(false)}
        onCreate={handleCreateJob}
      />

      <ColabConnectModal
        open={colabModalOpen}
        initialTab={colabModalTab}
        isColabActive={isColabActive}
        onClose={() => setColabModalOpen(false)}
        publicBaseUrl={publicBaseUrl}
        knownBaseUrls={knownBaseUrls}
        extraUrls={extraColabUrls}
        onAddExtraUrl={handleAddExtraColabUrl}
        workerStatus={workerStatus}
        workerToken={effectiveWorkerToken}
        activeJob={activeJob}
        googleUser={googleUser}
        googleLoginExpiresAt={googleLoginExpiresAt}
        hasGoogleAccessToken={Boolean(googleAccessToken)}
        colabInspect={colabInspect}
        colabGpuDetails={colabGpuDetails}
        inspectingGpuHardware={inspectingGpuHardware}
        inspectGpuError={inspectGpuError}
        colabBusy={colabAuthBusy}
        colabError={colabAuthError}
        onGoogleConnect={handleGoogleConnectStable}
        onCancelGoogleConnect={handleCancelGoogleConnect}
        onGoogleDisconnect={handleGoogleDisconnect}
        onInspectColab={() => handleInspectColab()}
        onInspectActiveGpu={handleInspectActiveGpu}
        onSilentInspectColab={handleSilentInspectColab}
        onProvisionRuntime={handleProvisionColabRuntime}
        onDeleteRuntime={handleDeleteColabRuntime}
      />

      {pendingDeleteDriveJob && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="drive-delete-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
        >
          <div className="w-full max-w-md rounded-2xl border border-indigo-300/[0.18] bg-[#0B1022] p-6 shadow-2xl">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-rose-400/35 bg-rose-500/15 text-rose-300">
                <Trash2 className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <h2 id="drive-delete-title" className="font-display text-base font-semibold text-white">
                  Excluir tarefa vinculada ao Google Drive
                </h2>
                <p className="mt-1 text-xs leading-relaxed text-slate-300">
                  Esta tarefa possui arquivo(s) armazenado(s) na pasta <strong className="text-white">FluxoFrame</strong> do seu Google Drive:
                </p>
              </div>
            </div>

            <ul className="mt-4 space-y-1.5 rounded-xl border border-indigo-300/[0.1] bg-[#070B1A] p-3 text-xs text-slate-300">
              {pendingDeleteDriveJob.sourceDriveFileId && (
                <li className="truncate">
                  • Entrada: <span className="font-medium text-white">{pendingDeleteDriveJob.fileName}</span>
                </li>
              )}
              {pendingDeleteDriveJob.resultDriveFileId && (
                <li className="truncate">
                  • Saída interpolada:{' '}
                  <span className="font-medium text-emerald-300">
                    {pendingDeleteDriveJob.resultFileName || `${pendingDeleteDriveJob.title} (${pendingDeleteDriveJob.targetFps} fps)`}
                  </span>
                </li>
              )}
            </ul>

            {deleteDriveError && (
              <p className="mt-3 text-xs font-medium text-rose-400">{deleteDriveError}</p>
            )}

            <div className="mt-5 flex flex-col gap-2">
              {googleAccessToken && (
                <button
                  type="button"
                  disabled={deletingDriveJob}
                  onClick={() => void performDeleteJob(pendingDeleteDriveJob, true)}
                  className="btn-danger-glow w-full rounded-xl px-4 py-2.5 text-xs font-semibold text-white transition-all disabled:opacity-50"
                >
                  {deletingDriveJob ? 'Excluindo...' : 'Excluir do histórico e do Google Drive'}
                </button>
              )}
              <button
                type="button"
                disabled={deletingDriveJob}
                onClick={() => void performDeleteJob(pendingDeleteDriveJob, false)}
                className="w-full rounded-xl border border-indigo-300/[0.18] bg-[#121933] px-4 py-2.5 text-xs font-semibold text-slate-200 transition-colors hover:border-sky-400/60 hover:text-white disabled:opacity-50"
              >
                Remover só do histórico (manter arquivos no Drive)
              </button>
              <button
                type="button"
                disabled={deletingDriveJob}
                onClick={() => {
                  setPendingDeleteDriveJob(null);
                  setDeleteDriveError(null);
                }}
                className="w-full rounded-xl px-4 py-2 text-xs font-medium text-slate-400 transition-colors hover:text-white disabled:opacity-50"
              >
                Cancelar
              </button>
            </div>
          </div>
        </div>
      )}

      <NotificationToastStack
        toasts={completionToasts}
        onOpenJob={(jobId) => {
          setActiveJobId(jobId);
          navigateTo('/');
        }}
        onDismiss={dismissCompletionToast}
      />
    </div>
  );
}
