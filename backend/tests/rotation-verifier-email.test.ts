import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { EmailRotationVerifier } from '../api/src/security/rotation-verifier/email-rotation-verifier.adapter.js';
import { assertEmailRotationAttestationBinding } from '../scripts/rotation-verifier-email-run.js';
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

describe('email rotation verifier', () => {
  it('validates Resend without sending and authenticates SMTP without a message', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ name: 'missing_required_field', statusCode: 422 }, { status: 422 }));
    const smtpVerifier = vi.fn(async () => ({ peerIdentity: 'smtp.resend.com:resend' }));
    const verifier = new EmailRotationVerifier({
      resendApiKey: 'resend-valid-key',
      smtpHost: 'smtp.resend.com',
      smtpUsername: 'resend',
      smtpPassword: 'smtp-valid-password',
    }, smtpVerifier, fetcher);

    await expect(verifier.verify(context)).resolves.toMatchObject({
      status: 'verified',
      code: 'EMAIL_API_AND_SMTP_VERIFIED',
      componentKeys: ['RESEND_API_KEY', 'SMTP_PASSWORD'],
    });
    expect(fetcher).toHaveBeenCalledWith('https://api.resend.com/emails', expect.objectContaining({
      method: 'POST', body: '{}', redirect: 'error', signal: expect.any(AbortSignal),
    }));
    expect(smtpVerifier).toHaveBeenCalledWith(expect.objectContaining({
      host: 'smtp.resend.com', username: 'resend', password: 'smtp-valid-password', signal: expect.any(AbortSignal),
    }));
  });

  it('fails closed when the API key is rejected', async () => {
    const verifier = new EmailRotationVerifier(
      { resendApiKey: 'resend-invalid-key' },
      vi.fn(async () => ({ peerIdentity: 'unused' })),
      vi.fn<typeof fetch>(async () => Response.json({ name: 'invalid_api_key', statusCode: 403 }, { status: 403 })),
    );
    await expect(verifier.verify(context)).resolves.toMatchObject({ status: 'failed', code: 'EMAIL_PROVIDER_FAILED' });
  });

  it('binds the receipt to the complete current e-mail manifest', () => {
    const env = {
      SECRET_ROTATION_FINGERPRINT_KEY: 'dedicated-fingerprint-key-at-least-32-bytes',
      RESEND_API_KEY: 'resend-valid-key',
      SMTP_PASSWORD: 'smtp-valid-password',
    };
    const rule = secretRotationScopeRules.find((candidate) => candidate.scope === 'email')!;
    const record = {
      scope: 'email',
      secretFingerprintHmac: rotationScopeFingerprintHmac(env.SECRET_ROTATION_FINGERPRINT_KEY, 'email', rule.envKeys, env),
      componentManifest: ['RESEND_API_KEY', 'SMTP_PASSWORD'],
    } as RotationAttestationRecord;

    expect(() => assertEmailRotationAttestationBinding(record, env)).not.toThrow();
    expect(() => assertEmailRotationAttestationBinding({ ...record, componentManifest: ['RESEND_API_KEY'] }, env))
      .toThrow('ROTATION_VERIFIER_COMPONENT_MANIFEST_MISMATCH');
  });
});
