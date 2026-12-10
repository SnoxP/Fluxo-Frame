import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OAUTH_SESSION_TTL_MS,
  buildGoogleOAuthCustomParameters,
  getRemainingGoogleSessionMs,
  isGoogleSessionActive,
} from './googleAuthHelpers';

test('OAUTH_SESSION_TTL_MS matches 55-minute Google OAuth session lifetime', () => {
  assert.equal(OAUTH_SESSION_TTL_MS, 55 * 60 * 1000);
});

test('isGoogleSessionActive validates active vs expired/missing expiration timestamps', () => {
  const now = 1_700_000_000_000;
  assert.equal(isGoogleSessionActive(now + 10_000, now), true);
  assert.equal(isGoogleSessionActive(now, now), false);
  assert.equal(isGoogleSessionActive(now - 1, now), false);
  assert.equal(isGoogleSessionActive(null, now), false);
  assert.equal(isGoogleSessionActive(undefined, now), false);
  assert.equal(isGoogleSessionActive(Number.NaN, now), false);
});

test('getRemainingGoogleSessionMs clamps cleanly to zero when expired', () => {
  const now = 1_700_000_000_000;
  assert.equal(getRemainingGoogleSessionMs(now + 45_000, now), 45_000);
  assert.equal(getRemainingGoogleSessionMs(now - 5_000, now), 0);
  assert.equal(getRemainingGoogleSessionMs(null, now), 0);
});

test('buildGoogleOAuthCustomParameters forces consent screen when refreshing Drive permissions', () => {
  assert.deepEqual(buildGoogleOAuthCustomParameters(), { prompt: 'select_account' });
  assert.deepEqual(buildGoogleOAuthCustomParameters({ loginHintEmail: 'user@example.com' }), {
    login_hint: 'user@example.com',
  });
  assert.deepEqual(
    buildGoogleOAuthCustomParameters({
      loginHintEmail: 'user@example.com',
      forceConsent: true,
    }),
    {
      login_hint: 'user@example.com',
      prompt: 'consent',
      include_granted_scopes: 'true',
    }
  );
});

