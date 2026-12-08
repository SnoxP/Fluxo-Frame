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
