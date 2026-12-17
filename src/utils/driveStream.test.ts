import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildContentDispositionAttachment,
  buildDriveStreamUrl,
  isValidDriveFileId,
  resolveSafeMediaContentType,
  sanitizeDownloadFilename,
  sanitizeHttpRangeHeader,
} from './driveStreamHelpers';
import {
  clearDriveStreamAuthContext,
  ensureDriveStreamTicket,
  invalidateDriveStreamTicket,
  probeDriveStreamError,
  resolveDriveStreamUrl,
  setDriveStreamAuthContext,
} from './driveStream';

test('isValidDriveFileId accepts standard Google Drive IDs and rejects traversal or injection', () => {
  assert.equal(isValidDriveFileId('1AbCdEfGhIjKlMnOpQrStUvWxYz_012345'), true);
  assert.equal(isValidDriveFileId('12345678'), true);
  assert.equal(isValidDriveFileId('short'), false);
  assert.equal(isValidDriveFileId('../etc/passwd'), false);
  assert.equal(isValidDriveFileId('1AbCdEfGh?alt=media'), false);
  assert.equal(isValidDriveFileId('1AbCdEfGh/../../evil'), false);
  assert.equal(isValidDriveFileId(''), false);
  assert.equal(isValidDriveFileId(null), false);
});

test('sanitizeHttpRangeHeader accepts valid byte ranges and rejects malformed or injected headers', () => {
  assert.equal(sanitizeHttpRangeHeader('bytes=0-1023'), 'bytes=0-1023');
  assert.equal(sanitizeHttpRangeHeader('bytes=0-'), 'bytes=0-');
  assert.equal(sanitizeHttpRangeHeader('bytes=-500'), 'bytes=-500');
  assert.equal(sanitizeHttpRangeHeader(' bytes=0-100, 200-300 '), 'bytes=0-100, 200-300');

  assert.equal(sanitizeHttpRangeHeader(''), null);
  assert.equal(sanitizeHttpRangeHeader('bytes=-'), null);
  assert.equal(sanitizeHttpRangeHeader('items=0-10'), null);
  assert.equal(sanitizeHttpRangeHeader('bytes=0-10\r\nX-Injected: 1'), null);
  assert.equal(sanitizeHttpRangeHeader('bytes=abc-def'), null);
  assert.equal(sanitizeHttpRangeHeader(`bytes=0-${'9'.repeat(130)}`), null);
});

test('resolveSafeMediaContentType strictly enforces media allowlist and blocks active content', () => {
  assert.equal(resolveSafeMediaContentType('video/mp4; charset=binary'), 'video/mp4');
  assert.equal(resolveSafeMediaContentType('video/webm'), 'video/webm');
  assert.equal(resolveSafeMediaContentType('image/gif'), 'image/gif');
  assert.equal(
    resolveSafeMediaContentType('application/octet-stream', 'video/quicktime'),
    'video/quicktime'
  );
  // Active content types must never be echoed back
  assert.equal(resolveSafeMediaContentType('text/html', 'video/mp4'), 'video/mp4');
  assert.equal(resolveSafeMediaContentType('image/svg+xml'), 'video/mp4');
  assert.equal(resolveSafeMediaContentType('application/javascript', 'text/html'), 'video/mp4');
});

test('sanitizeDownloadFilename and buildContentDispositionAttachment block header injection and traversal', () => {
  assert.equal(sanitizeDownloadFilename('clip_60fps.mp4'), 'clip_60fps.mp4');
  assert.equal(
    sanitizeDownloadFilename('evil.mp4"\r\nSet-Cookie: a=1'),
    'evil.mp4_Set-Cookie_ a=1'
  );
  assert.equal(sanitizeDownloadFilename('../../secret/video.mp4'), 'secret_video.mp4');
  assert.equal(sanitizeDownloadFilename('...'), 'video.mp4');

  const disposition = buildContentDispositionAttachment('meu vídeo "final"\r\n60fps.mp4');
  assert.equal(disposition.includes('\r'), false);
  assert.equal(disposition.includes('\n'), false);
  assert.ok(disposition.startsWith('attachment; filename="'));
  assert.ok(disposition.includes("filename*=UTF-8''"));
});

test('buildDriveStreamUrl builds same-origin streaming URLs without embedding OAuth tokens', () => {
  const playUrl = buildDriveStreamUrl('1DriveFileIdExample_12345', {
    ticket: 'signed_ticket_abc',
    mimeType: 'video/mp4',
  });
  assert.equal(
    playUrl,
    '/api/drive/stream/1DriveFileIdExample_12345?ticket=signed_ticket_abc&mime=video%2Fmp4'
  );

  const dlUrl = buildDriveStreamUrl('1DriveFileIdExample_12345', {
    ticket: 'signed_ticket_abc',
    mimeType: 'video/quicktime',
    download: true,
    fileName: 'clip 60fps.mov',
  });
  assert.ok(dlUrl.includes('download=1'));
  assert.ok(dlUrl.includes('filename=clip+60fps.mov'));
  // Unsafe mime hints are dropped
  const safeMimeUrl = buildDriveStreamUrl('1DriveFileIdExample_12345', {
    ticket: 't1',
    mimeType: 'text/html',
  });
  assert.equal(safeMimeUrl.includes('text%2Fhtml'), false);
});

test('ensureDriveStreamTicket caches, deduplicates concurrent calls, and supports forceRefresh', async () => {
  clearDriveStreamAuthContext();
  let calls = 0;
  let capturedHeaders: Record<string, string> = {};

  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    capturedHeaders = (init?.headers as Record<string, string>) || {};
    return new Response(
      JSON.stringify({
        ticket: `ticket_${calls}`,
        expiresAt: Date.now() + 30 * 60 * 1000,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  setDriveStreamAuthContext({
    appSessionToken: 'app_sess_1',
    googleAccessToken: 'ya29.fake_google_oauth_token_value',
  });

  const [t1, t2] = await Promise.all([
    ensureDriveStreamTicket('ya29.fake_google_oauth_token_value', { fetchImpl: mockFetch }),
    ensureDriveStreamTicket('ya29.fake_google_oauth_token_value', { fetchImpl: mockFetch }),
  ]);

  assert.equal(calls, 1);
  assert.equal(t1, 'ticket_1');
  assert.equal(t2, 'ticket_1');
  assert.equal(capturedHeaders['X-Requested-With'], 'FluxoFrame');
  assert.equal(capturedHeaders['X-App-Session'], 'app_sess_1');
  assert.equal(capturedHeaders.Authorization, 'Bearer ya29.fake_google_oauth_token_value');

  // Cached hit avoids another network call
  const streamUrl = await resolveDriveStreamUrl(
    '1DriveFileIdExample_99999',
    'ya29.fake_google_oauth_token_value',
    { mimeType: 'video/mp4', fetchImpl: mockFetch }
  );
  assert.equal(calls, 1);
  assert.equal(streamUrl.includes('ya29.fake_google_oauth_token_value'), false);
  assert.ok(streamUrl.includes('ticket=ticket_1'));

  // Force refresh obtains a fresh ticket
  invalidateDriveStreamTicket();
  const t3 = await ensureDriveStreamTicket('ya29.fake_google_oauth_token_value', {
    forceRefresh: true,
    fetchImpl: mockFetch,
  });
  assert.equal(calls, 2);
  assert.equal(t3, 'ticket_2');

  clearDriveStreamAuthContext();
});

test('probeDriveStreamError classifies 401/404/network responses using lightweight HEAD requests', async () => {
  let methodUsed = '';
  const mock401 = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    methodUsed = init?.method || '';
    return new Response(null, { status: 401 });
  }) as typeof fetch;

  const res401 = await probeDriveStreamError('/api/drive/stream/12345678?ticket=t', mock401);
  assert.equal(methodUsed, 'HEAD');
  assert.equal(res401.authExpired, true);
  assert.equal(res401.status, 401);

  const mock404 = (async () => new Response(null, { status: 404 })) as typeof fetch;
  const res404 = await probeDriveStreamError('/api/drive/stream/12345678?ticket=t', mock404);
  assert.equal(res404.authExpired, false);
  assert.equal(res404.status, 404);
});
