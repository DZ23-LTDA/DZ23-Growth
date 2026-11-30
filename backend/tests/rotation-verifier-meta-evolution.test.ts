import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { EvolutionRotationVerifier } from '../api/src/security/rotation-verifier/evolution-rotation-verifier.adapter.js';
import { MetaWhatsAppRotationVerifier } from '../api/src/security/rotation-verifier/meta-whatsapp-rotation-verifier.adapter.js';
import { rotationScopeFingerprintHmac } from '../api/src/security/rotation-attestations/rotation-attestation.fingerprint.js';
import { assertEvolutionRotationAttestationBinding } from '../scripts/rotation-verifier-evolution-run.js';
import { assertMetaWhatsAppRotationAttestationBinding } from '../scripts/rotation-verifier-meta-whatsapp-run.js';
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

const evidenceClient = {
  query: vi.fn(async (_sql: string, values?: unknown[]) => ({
    rows: ((values?.[1] as string[] | undefined) ?? []).map((credentialKey) => ({
      credential_key: credentialKey,
      authentication_method: credentialKey.includes('VERIFY') ? 'challenge_token' : 'hmac_sha256',
      payload_hash: createHash('sha256').update(`payload:${credentialKey}`).digest('hex'),
      request_id_hash: createHash('sha256').update(`request:${credentialKey}`).digest('hex'),
      verified_at: new Date('2026-08-09T12:03:00.000Z'),
    })),
  })),
};

describe('Meta WhatsApp rotation verifier', () => {
  const env = {
    META_APP_SECRET: 'meta-app-secret',
    WHATSAPP_APP_SECRET: 'whatsapp-app-secret',
    WHATSAPP_ACCESS_TOKEN: 'whatsapp-access-token',
    WHATSAPP_VERIFY_TOKEN: 'whatsapp-verify-token',
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_BUSINESS_ACCOUNT_ID: '9876543210',
    WHATSAPP_API_VERSION: 'v23.0',
  };

  it('requires the live Graph account and post-attestation webhook evidence for every secret', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) => String(url).includes('/subscribed_apps')
      ? Response.json({ data: [{ id: 'app-1' }] })
      : Response.json({ id: env.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: '+5561999999999', verified_name: 'DZ23' }));
    const verifier = new MetaWhatsAppRotationVerifier(env, evidenceClient, fetcher);

    await expect(verifier.verify(context)).resolves.toMatchObject({
      status: 'verified',
      code: 'META_WHATSAPP_API_AND_WEBHOOKS_VERIFIED',
      componentKeys: ['META_APP_SECRET', 'WHATSAPP_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_VERIFY_TOKEN'],
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(evidenceClient.query).toHaveBeenCalledWith(expect.stringContaining('provider_webhook_evidence'), [
      'meta-whatsapp',
      ['META_APP_SECRET', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN'],
      context.attestedAt.toISOString(),
      context.checkedAt.toISOString(),
    ]);
  });

  it('fails closed if webhook evidence is missing', async () => {
    const verifier = new MetaWhatsAppRotationVerifier(env, { query: async () => ({ rows: [] }) }, vi.fn<typeof fetch>(async (url) => String(url).includes('/subscribed_apps')
      ? Response.json({ data: [{ id: 'app-1' }] })
      : Response.json({ id: env.WHATSAPP_PHONE_NUMBER_ID, display_phone_number: '+5561999999999' })));
    await expect(verifier.verify(context)).resolves.toMatchObject({ status: 'failed', code: 'META_WHATSAPP_PROVIDER_FAILED' });
  });

  it('binds the signed receipt to the current Meta manifest', () => {
    const bindingEnv = { ...env, SECRET_ROTATION_FINGERPRINT_KEY: 'dedicated-fingerprint-key-at-least-32-bytes' };
    const rule = secretRotationScopeRules.find((candidate) => candidate.scope === 'meta-whatsapp')!;
    const record = {
      scope: 'meta-whatsapp',
      secretFingerprintHmac: rotationScopeFingerprintHmac(bindingEnv.SECRET_ROTATION_FINGERPRINT_KEY, 'meta-whatsapp', rule.envKeys, bindingEnv),
      componentManifest: ['META_APP_SECRET', 'WHATSAPP_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_VERIFY_TOKEN'],
    } as RotationAttestationRecord;
    expect(() => assertMetaWhatsAppRotationAttestationBinding(record, bindingEnv)).not.toThrow();
    expect(() => assertMetaWhatsAppRotationAttestationBinding({ ...record, componentManifest: ['WHATSAPP_ACCESS_TOKEN'] }, bindingEnv))
      .toThrow('ROTATION_VERIFIER_COMPONENT_MANIFEST_MISMATCH');
  });
});

describe('Evolution rotation verifier', () => {
  const env = {
    EVOLUTION_API_URL: 'https://evolution.example.com',
    EVOLUTION_API_KEY: 'evolution-api-key',
    EVOLUTION_WEBHOOK_SECRET: 'evolution-webhook-secret',
    EVOLUTION_INSTANCE_DEFAULT: 'dz23-default',
  };

  it('verifies the API key without mutation and requires a fresh authenticated webhook', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([{ instanceName: 'dz23-default', state: 'close' }]));
    const verifier = new EvolutionRotationVerifier(env, evidenceClient, fetcher);
    await expect(verifier.verify(context)).resolves.toMatchObject({
      status: 'verified', code: 'EVOLUTION_API_AND_WEBHOOK_VERIFIED', componentKeys: ['EVOLUTION_API_KEY', 'EVOLUTION_WEBHOOK_SECRET'],
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', redirect: 'error' });
  });

  it('fails closed when the configured instance does not exist', async () => {
    const verifier = new EvolutionRotationVerifier(env, evidenceClient, vi.fn<typeof fetch>(async () => Response.json([])));
    await expect(verifier.verify(context)).resolves.toMatchObject({ status: 'failed', code: 'EVOLUTION_PROVIDER_FAILED' });
  });

  it('permits the exact allowlisted internal Coolify origin and rejects other HTTP targets', async () => {
    const internalEnv = {
      ...env,
      EVOLUTION_API_URL: 'http://api-g6x5z9h39pwde4y0phywbu9t:8080',
      ROTATION_VERIFIER_EVOLUTION_INTERNAL_ORIGIN: 'http://api-g6x5z9h39pwde4y0phywbu9t:8080',
    };
    const fetcher = vi.fn<typeof fetch>(async () => Response.json([{ instanceName: 'dz23-default' }]));
    await expect(new EvolutionRotationVerifier(internalEnv, evidenceClient, fetcher).verify(context)).resolves.toMatchObject({ status: 'verified' });
    expect(() => new EvolutionRotationVerifier({ ...internalEnv, ROTATION_VERIFIER_EVOLUTION_INTERNAL_ORIGIN: 'http://different-service:8080' }, evidenceClient, fetcher))
      .toThrow('EVOLUTION_INTERNAL_ORIGIN_NOT_ALLOWLISTED');
  });

  it('binds the signed receipt to the current Evolution manifest', () => {
    const bindingEnv = { ...env, SECRET_ROTATION_FINGERPRINT_KEY: 'dedicated-fingerprint-key-at-least-32-bytes' };
    const rule = secretRotationScopeRules.find((candidate) => candidate.scope === 'evolution')!;
    const record = {
      scope: 'evolution',
      secretFingerprintHmac: rotationScopeFingerprintHmac(bindingEnv.SECRET_ROTATION_FINGERPRINT_KEY, 'evolution', rule.envKeys, bindingEnv),
      componentManifest: ['EVOLUTION_API_KEY', 'EVOLUTION_WEBHOOK_SECRET'],
    } as RotationAttestationRecord;
    expect(() => assertEvolutionRotationAttestationBinding(record, bindingEnv)).not.toThrow();
    expect(() => assertEvolutionRotationAttestationBinding({ ...record, componentManifest: ['EVOLUTION_API_KEY'] }, bindingEnv))
      .toThrow('ROTATION_VERIFIER_COMPONENT_MANIFEST_MISMATCH');
  });
});
