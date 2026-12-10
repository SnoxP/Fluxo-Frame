export const OAUTH_SESSION_TTL_MS = 55 * 60 * 1000;

export function isGoogleSessionActive(
  expiresAtMs: number | null | undefined,
  nowMs = Date.now()
): boolean {
  return typeof expiresAtMs === 'number' && Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

export function getRemainingGoogleSessionMs(
  expiresAtMs: number | null | undefined,
  nowMs = Date.now()
): number {
  if (!isGoogleSessionActive(expiresAtMs, nowMs)) return 0;
  return Math.max(0, (expiresAtMs as number) - nowMs);
}

export function isGoogleAuthCancellationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return typeof err === 'string' && /cancel|popup[-_\s]*closed|access_denied/i.test(err);
  }
  const rec = err as { code?: unknown; name?: unknown; message?: unknown; isCancelled?: unknown };
  if (rec.isCancelled === true || rec.name === 'GoogleSignInCancelledError') {
    return true;
  }
  const code = typeof rec.code === 'string' ? rec.code : '';
  if (
    code === 'auth/popup-closed-by-user' ||
    code === 'auth/cancelled-popup-request' ||
    code === 'auth/user-cancelled'
  ) {
    return true;
  }
  const message = typeof rec.message === 'string' ? rec.message : '';
  return /popup[-_\s]*closed|cancelled[-_\s]*popup|user[-_\s]*cancel|access_denied|login com o google cancelado/i.test(
    message
  );
}

export function formatGoogleAuthErrorMessage(err: unknown): string {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code)
      : '';
  if (isGoogleAuthCancellationError(err)) {
    return 'Login com o Google cancelado.';
  }
  if (code === 'auth/popup-blocked') {
    return 'O navegador bloqueou o popup do Google. Permita popups para este site e tente novamente.';
  }
  if (code === 'auth/unauthorized-domain') {
    return 'Este domínio ainda não está autorizado nas configurações de autenticação do projeto.';
  }
  if (code === 'auth/network-request-failed') {
    return 'Falha de rede ao conectar com o Google. Verifique sua conexão e tente novamente.';
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message;
  }
  return 'Falha ao conectar com a conta Google.';
}

export function buildGoogleOAuthCustomParameters(opts?: {
  loginHintEmail?: string;
  forceConsent?: boolean;
}): Record<string, string> {
  const hint = opts?.loginHintEmail?.trim() || '';
  if (opts?.forceConsent) {
    return {
      ...(hint ? { login_hint: hint } : {}),
      prompt: 'consent',
      include_granted_scopes: 'true',
    };
  }
  if (hint) {
    return {
      login_hint: hint,
    };
  }
  return {
    prompt: 'select_account',
  };
}

