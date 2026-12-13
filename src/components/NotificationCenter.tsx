import React, { useEffect, useRef, useState } from 'react';
import { Bell, BellOff, CheckCircle2, Play, Volume2, X } from 'lucide-react';
import {
  type NotificationPreferences,
  getBrowserNotificationPermission,
  requestBrowserNotificationPermission,
} from '../utils/notifications';

export interface CompletionToastItem {
  id: string;
  jobId: string;
  title: string;
  summary: string;
  isTest?: boolean;
}

interface NotificationBellMenuProps {
  preferences: NotificationPreferences;
  onChangePreferences: (next: NotificationPreferences) => void;
  onTestNotification: () => void;
}

export const NotificationBellMenu: React.FC<NotificationBellMenuProps> = ({
  preferences,
  onChangePreferences,
  onTestNotification,
}) => {
  const [open, setOpen] = useState(false);
  const [browserPerm, setBrowserPerm] = useState<NotificationPermission | 'unsupported'>(() =>
    getBrowserNotificationPermission()
  );
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setBrowserPerm(getBrowserNotificationPermission());

    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="notification-settings-btn"
        aria-expanded={open}
        aria-label="Configurar notificações de conclusão"
        title={preferences.enabled ? 'Notificações ao concluir: ativadas' : 'Notificações ao concluir: pausadas'}
        onClick={() => setOpen((v) => !v)}
        className={`relative inline-flex h-8 w-8 items-center justify-center rounded-xl border transition-colors ${
          preferences.enabled
            ? 'border-indigo-300/[0.16] bg-[#0B1126] text-sky-300 hover:border-sky-400/60 hover:text-white'
            : 'border-indigo-300/[0.12] bg-[#0B1126] text-slate-400 hover:border-indigo-300/30 hover:text-slate-200'
        }`}
      >
        {preferences.enabled ? <Bell className="h-3.5 w-3.5" /> : <BellOff className="h-3.5 w-3.5" />}
        {preferences.enabled && (
          <span
            aria-hidden="true"
            className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.9)]"
          />
        )}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Preferências de notificação"
          data-testid="notification-settings-popover"
          className="fixed inset-x-4 top-[4.25rem] z-50 rounded-2xl border border-indigo-300/[0.22] bg-[#090F22] p-4 shadow-[0_20px_50px_-10px_rgba(0,0,0,0.85)] sm:inset-x-auto sm:absolute sm:right-0 sm:top-10 sm:w-72"
        >
          <div className="flex items-center justify-between gap-2 border-b border-indigo-300/[0.1] pb-2.5">
            <span className="font-display text-xs font-semibold text-white">
              Alertas de conclusão
            </span>
            <span
              className={`font-mono text-[10px] font-medium ${
                preferences.enabled ? 'text-emerald-300' : 'text-slate-400'
              }`}
            >
              {preferences.enabled ? 'Ativado' : 'Pausado'}
            </span>
          </div>

          <div className="mt-3 space-y-3 text-xs">
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-slate-200">Avisar quando terminar</span>
              <input
                type="checkbox"
                data-testid="notif-toggle-enabled"
                checked={preferences.enabled}
                onChange={(e) =>
                  onChangePreferences({
                    ...preferences,
                    enabled: e.target.checked,
                  })
                }
                className="h-4 w-4 accent-sky-400 cursor-pointer"
              />
            </label>

            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="inline-flex items-center gap-1.5 text-slate-200">
                <Volume2 className="h-3.5 w-3.5 text-sky-400" aria-hidden="true" />
                Tocar som suave
              </span>
              <input
                type="checkbox"
                data-testid="notif-toggle-sound"
                disabled={!preferences.enabled}
                checked={preferences.soundEnabled}
                onChange={(e) =>
                  onChangePreferences({
                    ...preferences,
                    soundEnabled: e.target.checked,
                  })
                }
                className="h-4 w-4 accent-sky-400 cursor-pointer disabled:opacity-40"
              />
            </label>

            <div className="border-t border-indigo-300/[0.08] pt-2.5 space-y-2">
              <label className="flex items-center justify-between gap-3 cursor-pointer">
                <span className="text-slate-200">Notificação do navegador</span>
                <input
                  type="checkbox"
                  data-testid="notif-toggle-browser"
                  disabled={!preferences.enabled || browserPerm === 'unsupported'}
                  checked={preferences.browserNotificationsEnabled}
                  onChange={(e) =>
                    onChangePreferences({
                      ...preferences,
                      browserNotificationsEnabled: e.target.checked,
                    })
                  }
                  className="h-4 w-4 accent-sky-400 cursor-pointer disabled:opacity-40"
                />
              </label>

              {browserPerm === 'default' && preferences.enabled && preferences.browserNotificationsEnabled && (
                <button
                  type="button"
                  data-testid="request-browser-notif-btn"
                  onClick={() => {
                    void requestBrowserNotificationPermission().then((perm) => {
                      setBrowserPerm(perm);
                    });
                  }}
                  className="w-full rounded-lg border border-sky-400/35 bg-sky-500/12 px-2.5 py-1.5 text-[11px] font-semibold text-sky-200 transition-colors hover:bg-sky-500/20 hover:text-white"
                >
                  Permitir alertas em segundo plano
                </button>
              )}

              {browserPerm === 'granted' && (
                <p className="text-[11px] text-emerald-300">
                  Permissão concedida no navegador.
                </p>
              )}
              {browserPerm === 'denied' && (
                <p className="text-[11px] text-amber-300 leading-snug">
                  Notificações bloqueadas nas permissões deste site no navegador.
                </p>
              )}
              {browserPerm === 'unsupported' && (
                <p className="text-[11px] text-slate-400">
                  Este navegador não suporta notificações de área de trabalho.
                </p>
              )}
            </div>

            <div className="border-t border-indigo-300/[0.08] pt-2.5 flex justify-end">
              <button
                type="button"
                data-testid="test-completion-notification-btn"
                onClick={() => {
                  onTestNotification();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300/[0.16] bg-[#0B1126] px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 transition-colors hover:border-sky-400/60 hover:text-white"
              >
                <Play className="h-3 w-3 text-sky-400" />
                Testar alerta
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

interface NotificationToastStackProps {
  toasts: CompletionToastItem[];
  onOpenJob: (jobId: string) => void;
  onDismiss: (toastId: string) => void;
}

export const NotificationToastStack: React.FC<NotificationToastStackProps> = ({
  toasts,
  onOpenJob,
  onDismiss,
}) => {
  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-[calc(100vw-2rem)] max-w-sm flex-col gap-2.5"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role="status"
          data-testid="completion-toast"
          className="pointer-events-auto studio-surface rounded-2xl border border-emerald-400/40 bg-[#0A1024]/95 p-4 shadow-[0_14px_40px_-10px_rgba(16,185,129,0.5)]"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5 min-w-0">
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-emerald-400/35 bg-emerald-500/15 text-emerald-300">
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="font-display text-xs font-semibold text-emerald-300">
                  {toast.isTest ? 'Alerta de conclusão ativado' : 'Interpolação concluída'}
                </p>
                <p className="mt-0.5 truncate text-sm font-semibold text-white">
                  {toast.title}
                </p>
                <p className="mt-0.5 font-mono text-[11px] text-slate-300 tabular-nums">
                  {toast.summary}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              aria-label="Fechar notificação"
              className="rounded-md p-1 text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white shrink-0"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {!toast.isTest && (
            <div className="mt-3 flex items-center justify-end gap-2 border-t border-indigo-300/[0.08] pt-2.5">
              <button
                type="button"
                onClick={() => {
                  onOpenJob(toast.jobId);
                  onDismiss(toast.id);
                }}
                className="btn-emerald-glow rounded-lg px-3 py-1.5 text-[11px] font-semibold text-white transition-all"
              >
                Abrir saída
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
};
