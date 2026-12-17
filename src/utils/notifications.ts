import type { VideoJob } from '../types/interpolation';
import { isJobEffectivelyCompleted } from './firestoreDocHelpers';
import { formatTrimTimestamp, normalizeTrimRange } from './interpolation';

export type JobObservedNotifyState = 'in_progress' | 'completed' | 'other';

export function classifyJobNotifyState(
  job: Pick<
    VideoJob,
    'status' | 'stage' | 'hasUploadedResult' | 'resultDriveFileId' | 'resultUrl' | 'queuedForWorker'
  >
): JobObservedNotifyState {
  if (isJobEffectivelyCompleted(job)) {
    return 'completed';
  }
  if (job.status === 'running' || Boolean(job.queuedForWorker)) {
    return 'in_progress';
  }
  return 'other';
}

/**
 * Pure opt-in completion detector: only returns jobs that genuinely transitioned
 * from an active/in-progress state during the current live session into `completed`.
 *
 * Jobs that arrive already completed on login, Firestore/server hydration, SSE
 * snapshots, Library imports, or background Drive reconciliation NEVER trigger
 * notification sounds or popups.
 */
export function evaluateCompletionNotifications<
  T extends Pick<
    VideoJob,
    'id' | 'status' | 'stage' | 'hasUploadedResult' | 'resultDriveFileId' | 'resultUrl' | 'queuedForWorker'
  >,
>(params: {
  jobs: readonly T[];
  observedStates: Map<string, JobObservedNotifyState>;
  suppressedIds: Set<string>;
  sessionStartedIds: ReadonlySet<string>;
}): T[] {
  const { jobs, observedStates, suppressedIds, sessionStartedIds } = params;
  const toNotify: T[] = [];

  for (const job of jobs) {
    const nextState = classifyJobNotifyState(job);
    const prevState = observedStates.get(job.id);
    observedStates.set(job.id, nextState);

    if (nextState === 'completed') {
      const wasSuppressed = suppressedIds.delete(job.id);
      if (wasSuppressed) {
        continue;
      }
      if (prevState === 'in_progress') {
        toNotify.push(job);
      } else if (prevState === 'other' && sessionStartedIds.has(job.id)) {
        toNotify.push(job);
      }
    } else if (nextState === 'other') {
      suppressedIds.delete(job.id);
    }
  }

  return toNotify;
}

export interface NotificationPreferences {
  enabled: boolean;
  soundEnabled: boolean;
  browserNotificationsEnabled: boolean;
}

const NOTIFICATION_PREFS_STORAGE_KEY = 'fluxoframe_notifications_v1';

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  enabled: true,
  soundEnabled: true,
  browserNotificationsEnabled: true,
};

export function loadNotificationPreferences(): NotificationPreferences {
  if (typeof window === 'undefined') {
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }
  try {
    const raw = window.localStorage.getItem(NOTIFICATION_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_NOTIFICATION_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<NotificationPreferences>;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : true,
      soundEnabled: typeof parsed.soundEnabled === 'boolean' ? parsed.soundEnabled : true,
      browserNotificationsEnabled:
        typeof parsed.browserNotificationsEnabled === 'boolean'
          ? parsed.browserNotificationsEnabled
          : true,
    };
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }
}

export function saveNotificationPreferences(prefs: NotificationPreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(NOTIFICATION_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

export function getBrowserNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    return 'unsupported';
  }
  return Notification.permission;
}

export async function requestBrowserNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    return 'unsupported';
  }
  try {
    if (Notification.permission === 'granted' || Notification.permission === 'denied') {
      return Notification.permission;
    }
    return await Notification.requestPermission();
  } catch {
    return getBrowserNotificationPermission();
  }
}

const CHIME_COOLDOWN_MS = 1200;
let lastChimePlayedAtMs = 0;

export function playCompletionChime(options?: { force?: boolean }): boolean {
  if (typeof window === 'undefined') return false;
  const nowMs = Date.now();
  if (!options?.force && nowMs - lastChimePlayedAtMs < CHIME_COOLDOWN_MS) {
    return false;
  }
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return false;
  try {
    lastChimePlayedAtMs = nowMs;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = [
      { freq: 587.33, start: 0, dur: 0.18 }, // D5
      { freq: 880, start: 0.11, dur: 0.34 }, // A5
    ];

    for (const n of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      gain.gain.setValueAtTime(0.0001, now + n.start);
      gain.gain.exponentialRampToValueAtTime(0.09, now + n.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }

    window.setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 900);
    return true;
  } catch {
    return false;
  }
}

export function formatCompletionSummary(
  job: Pick<VideoJob, 'targetFps' | 'codec' | 'durationSec' | 'trimStartSec' | 'trimEndSec'>
): string {
  const trim = normalizeTrimRange(job.durationSec, job.trimStartSec, job.trimEndSec);
  const trimSuffix = trim.enabled
    ? ` · corte ${formatTrimTimestamp(trim.startSec)}–${formatTrimTimestamp(trim.endSec)}`
    : '';
  return `${job.targetFps} fps · ${job.codec.toUpperCase()}${trimSuffix}`;
}

export function showBrowserCompletionNotification(
  job: Pick<VideoJob, 'id' | 'title' | 'targetFps' | 'codec' | 'durationSec' | 'trimStartSec' | 'trimEndSec'>,
  onClick?: () => void
): boolean {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') {
    return false;
  }
  if (Notification.permission !== 'granted') {
    return false;
  }
  try {
    const note = new Notification('Interpolação concluída — FluxoFrame', {
      body: `${job.title} (${formatCompletionSummary(job)}) está pronto para assistir e baixar.`,
      tag: `fluxoframe-completed-${job.id}`,
    });
    note.onclick = () => {
      try {
        window.focus();
      } catch {
        // Ignore focus restriction
      }
      onClick?.();
      note.close();
    };
    return true;
  } catch {
    return false;
  }
}
