import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';

import { verifyGoogleIdToken } from '../api/src/auth/google/google-id-token.verifier.js';

let privateKey: CryptoKey;
let keySet: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const keys = await generateKeyPair('RS256', { extractable: true });
  privateKey = keys.privateKey;
  const jwk = await exportJWK(keys.publicKey);
  keySet = createLocalJWKSet({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] });
});

async function token(overrides: Record<string, unknown> = {}) {
  return new SignJWT({
    email: 'pessoa@example.com',
    email_verified: true,
    name: 'Pessoa Teste',
    ...overrides,
  }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setSubject('google-subject-1')
    .setIssuer('https://accounts.google.com')
    .setAudience('dz23-client')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey);
}

describe('Google ID token verifier', () => {
  it('accepts only a signed token with the expected audience and verified email', async () => {
    await expect(verifyGoogleIdToken(await token(), 'dz23-client', keySet)).resolves.toMatchObject({
      subject: 'google-subject-1', email: 'pessoa@example.com', name: 'Pessoa Teste',
    });
  });

  it('rejects an unverified email', async () => {
    await expect(verifyGoogleIdToken(await token({ email_verified: false }), 'dz23-client', keySet))
      .rejects.toMatchObject({ code: 'GOOGLE_IDENTITY_UNVERIFIED' });
  });

  it('rejects a token issued for another OAuth client', async () => {
    await expect(verifyGoogleIdToken(await token(), 'other-client', keySet))
      .rejects.toMatchObject({ code: 'GOOGLE_TOKEN_INVALID' });
  });
});
