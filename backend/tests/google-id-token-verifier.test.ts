import { createLocalJWKSet, errors, exportJWK, generateKeyPair, SignJWT } from 'jose';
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

async function token(overrides: Record<string, unknown> = {}, options: { issuer?: string; expiration?: string; key?: CryptoKey } = {}) {
  return new SignJWT({
    email: 'pessoa@example.com',
    email_verified: true,
    name: 'Pessoa Teste',
    ...overrides,
  }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setSubject('google-subject-1')
    .setIssuer(options.issuer ?? 'https://accounts.google.com')
    .setAudience('dz23-client')
    .setIssuedAt()
    .setExpirationTime(options.expiration ?? '5m')
    .sign(options.key ?? privateKey);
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

  it('rejects another issuer, an expired token and a signature from another key', async () => {
    const { privateKey: anotherKey } = await generateKeyPair('RS256');
    for (const options of [{ issuer: 'https://login.example.com' }, { expiration: '-1m' }, { key: anotherKey }]) {
      await expect(verifyGoogleIdToken(await token({}, options), 'dz23-client', keySet))
        .rejects.toMatchObject({ code: 'GOOGLE_TOKEN_INVALID' });
    }
  });

  it('SEG-13: sem conseguir buscar as chaves do Google, o erro não vira token inválido', async () => {
    for (const failure of [new TypeError('fetch failed'), new errors.JWKSTimeout(), new errors.JOSEError('Expected 200 OK from the JSON Web Key Set HTTP response')]) {
      await expect(verifyGoogleIdToken(await token(), 'dz23-client', async () => { throw failure; })).rejects.toBe(failure);
    }
    await expect(verifyGoogleIdToken(await token(), 'dz23-client', async () => { throw new errors.JWKSNoMatchingKey(); })).rejects.toMatchObject({ code: 'GOOGLE_TOKEN_INVALID' });
    await expect(verifyGoogleIdToken('texto-qualquer', 'dz23-client', keySet)).rejects.toMatchObject({ code: 'GOOGLE_TOKEN_INVALID' });
  });

  it('rejects a token whose email confirmation is missing or is not the boolean true', async () => {
    for (const value of [undefined, 'true', 1]) {
      await expect(verifyGoogleIdToken(await token({ email_verified: value }), 'dz23-client', keySet))
        .rejects.toMatchObject({ code: 'GOOGLE_IDENTITY_UNVERIFIED' });
    }
  });
});
