import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { OAuthRotationVerifier } from '../api/src/security/rotation-verifier/oauth-rotation-verifier.adapter.js';
import { assertOAuthRotationAttestationBinding } from '../scripts/rotation-verifier-oauth-run.js';
import { rotationScopeFingerprintHmac } from '../api/src/security/rotation-attestations/rotation-attestation.fingerprint.js';
import { secretRotationScopeRules } from '../scripts/secret-rotation-check.js';

import type { RotationAttestationRecord } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';

const context = {
  runIdHash: createHash('sha256').update('run').digest('hex'),
  expectedVersionHash: createHash('sha256').update('version').digest('hex'),
  expectedSourceCommit: 'abcdef1',
  attestedAt: new Date('2026-08-09T12:00:00.000Z'),
  checkedAt: new Date('2026-08-09T12:05:00.000Z'),
  timeoutMs: 2_000,
};

const env = {
  GOOGLE_CLIENT_ID: 'google-client-id.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'google-client-secret',
  GOOGLE_REDIRECT_URI: 'https://app.dz23.com.br/settings/integrations/oauth/callback',
};

describe('OAuth rotation verifier', () => {
  it('proves the Google Workspace client secret through an authenticated invalid-grant response', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const verifier = new OAuthRotationVerifier(env, fetcher);

    await expect(verifier.verify(context)).resolves.toMatchObject({
      status: 'verified',
      code: 'OAUTH_CLIENT_CREDENTIALS_VERIFIED',
      componentKeys: ['GOOGLE_CLIENT_SECRET'],
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    for (const [url, init] of fetcher.mock.calls) {
      expect(String(url)).toBe('https://oauth2.googleapis.com/token');
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', signal: expect.any(AbortSignal) });
      expect(String(init?.body)).toContain('grant_type=authorization_code');
      expect(String(url)).not.toContain('client-secret');
    }
  });

  it('fails closed for invalid client authentication', async () => {
    const verifier = new OAuthRotationVerifier(env, vi.fn<typeof fetch>(async () => Response.json({ error: 'invalid_client' }, { status: 401 })));
    await expect(verifier.verify(context)).resolves.toMatchObject({ status: 'failed', code: 'OAUTH_PROVIDERS_FAILED' });
  });

  it('binds the receipt to the current OAuth credential manifest', () => {
    const attestationEnv = {
      SECRET_ROTATION_FINGERPRINT_KEY: 'dedicated-fingerprint-key-at-least-32-bytes',
      GOOGLE_CLIENT_SECRET: env.GOOGLE_CLIENT_SECRET,
    };
    const rule = secretRotationScopeRules.find((candidate) => candidate.scope === 'oauth')!;
    const record = {
      scope: 'oauth',
      secretFingerprintHmac: rotationScopeFingerprintHmac(attestationEnv.SECRET_ROTATION_FINGERPRINT_KEY, 'oauth', rule.envKeys, attestationEnv),
      componentManifest: ['GOOGLE_CLIENT_SECRET'],
    } as RotationAttestationRecord;

    expect(() => assertOAuthRotationAttestationBinding(record, attestationEnv)).not.toThrow();
    expect(() => assertOAuthRotationAttestationBinding({ ...record, componentManifest: [] }, attestationEnv))
      .toThrow('ROTATION_VERIFIER_COMPONENT_MANIFEST_MISMATCH');
    expect(() => assertOAuthRotationAttestationBinding(record, { ...attestationEnv, GOOGLE_CLIENT_SECRET: 'rotated-google-secret' }))
      .toThrow('ROTATION_VERIFIER_SECRET_VERSION_MISMATCH');
  });
});
