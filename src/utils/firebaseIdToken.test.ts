import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { deriveGoogleOwnerId, verifyFirebaseIdToken } from './firebaseIdToken';

function signTestJwt(
  payload: Record<string, unknown>,
  privateKeyPem: string,
  kid = 'key_test_1',
  alg = 'RS256'
): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg, kid })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${headerB64}.${payloadB64}`);
  signer.end();
  const sigB64 = signer.sign(privateKeyPem).toString('base64url');
  return `${headerB64}.${payloadB64}.${sigB64}`;
}

test('verifyFirebaseIdToken accepts valid RS256 signed JWT and rejects mismatched audience/expired tokens', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const nowSec = Math.floor(Date.now() / 1000);
  const projectId = 'gen-lang-client-0994562923';
  const validJwt = signTestJwt(
    {
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'uid_pedro_123',
      email: 'pedronobreneto27@gmail.com',
      name: 'Pedro Nobre',
      iat: nowSec - 10,
      exp: nowSec + 3600,
      auth_time: nowSec - 10,
    },
    privateKey
  );

  const fetchCerts = async () => ({
    certs: { key_test_1: publicKey },
    ttlMs: 60_000,
  });

  const claims = await verifyFirebaseIdToken(validJwt, projectId, {
    fetchCerts,
    nowMs: nowSec * 1000,
  });
  assert.equal(claims.uid, 'uid_pedro_123');
  assert.equal(claims.email, 'pedronobreneto27@gmail.com');
  assert.equal(claims.name, 'Pedro Nobre');

  await assert.rejects(
    () =>
      verifyFirebaseIdToken(validJwt, 'wrong-project', {
        fetchCerts,
        nowMs: nowSec * 1000,
      }),
    /Projeto do token Firebase/
  );

  await assert.rejects(
    () =>
      verifyFirebaseIdToken(validJwt, projectId, {
        fetchCerts,
        nowMs: (nowSec + 4000) * 1000,
      }),
    /expirado/
  );

  const tampered = validJwt.slice(0, -4) + 'AAAA';
  await assert.rejects(
    () =>
      verifyFirebaseIdToken(tampered, projectId, {
        fetchCerts,
        nowMs: nowSec * 1000,
      }),
    /Assinatura/
  );
});

test('deriveGoogleOwnerId generates deterministic google_ owner IDs', () => {
  const a = deriveGoogleOwnerId('uid_pedro_123');
  const b = deriveGoogleOwnerId('uid_pedro_123');
  const c = deriveGoogleOwnerId('uid_outro_456');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^google_[a-f0-9]{16}$/);
});
