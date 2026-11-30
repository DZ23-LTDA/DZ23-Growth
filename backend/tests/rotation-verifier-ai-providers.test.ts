import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { AiProvidersRotationVerifier, aiProviderSecretKeys } from '../api/src/security/rotation-verifier/ai-providers-rotation-verifier.adapter.js';
import { assertAiProvidersRotationAttestationBinding } from '../scripts/rotation-verifier-ai-providers-run.js';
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

describe('AI providers rotation verifier', () => {
  it('rotates the DeepSeek and Ollama Cloud keys of the platform (D22)', () => {
    expect([...aiProviderSecretKeys]).toEqual(['DEEPSEEK_API_KEY', 'OLLAMA_API_KEY']);
    const rule = secretRotationScopeRules.find((item) => item.scope === 'ai-providers');
    expect(rule?.envKeys).toEqual(['DEEPSEEK_API_KEY', 'OLLAMA_API_KEY']);
    // O OLLAMA_API_KEY é variável da plataforma (Ollama Cloud), não vem da conexão da empresa.
    expect(rule?.description).not.toMatch(/company integration/i);
  });

  it('probes Ollama Cloud with a bounded, non-redirecting request and never puts the key in the URL', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ models: [{ name: 'ok' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const verifier = new AiProvidersRotationVerifier({ OLLAMA_API_KEY: 'ollama-cloud-valid-key' }, fetcher);

    const result = await verifier.verify(context);

    expect(result.status).toBe('verified');
    expect(result.componentKeys).toEqual(['OLLAMA_API_KEY']);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe('https://ollama.com/api/tags');
    expect(String(url)).not.toContain('valid-key');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', signal: expect.any(AbortSignal) });
    expect(init?.headers).toMatchObject({ authorization: 'Bearer ollama-cloud-valid-key' });
    expect(JSON.stringify(result)).not.toContain('ollama-cloud-valid-key');
  });

  it('probes DeepSeek with a bounded, non-redirecting request and never puts the key in the URL', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: [{ id: 'ok' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const verifier = new AiProvidersRotationVerifier({ DEEPSEEK_API_KEY: 'deepseek-valid-key' }, fetcher);

    const result = await verifier.verify(context);

    expect(result.status).toBe('verified');
    expect(result.componentKeys).toEqual(['DEEPSEEK_API_KEY']);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe('https://api.deepseek.com/models');
    expect(String(url)).not.toContain('valid-key');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', signal: expect.any(AbortSignal) });
    expect(init?.headers).toMatchObject({ authorization: 'Bearer deepseek-valid-key' });
    expect(JSON.stringify(result)).not.toContain('deepseek-valid-key');
  });

  it('ignores keys of providers removed from the v1 and requires a DeepSeek or Ollama Cloud key', () => {
    expect(() => new AiProvidersRotationVerifier({ OTHER_PROVIDER_API_KEY: 'other-valid-key-0001' }, vi.fn<typeof fetch>()))
      .toThrow('AI_PROVIDER_CREDENTIALS_REQUIRED');
  });

  it('fails closed when DeepSeek rejects its credential', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: 'unauthorized' }, { status: 401 }));
    const verifier = new AiProvidersRotationVerifier({ DEEPSEEK_API_KEY: 'deepseek-invalid-key' }, fetcher);

    await expect(verifier.verify(context)).resolves.toMatchObject({ status: 'failed', code: 'AI_PROVIDERS_RUNTIME_FAILED' });
  });

  it('binds the attestation to the current fingerprint and complete component manifest', () => {
    const env = {
      SECRET_ROTATION_FINGERPRINT_KEY: 'dedicated-fingerprint-key-at-least-32-bytes',
      DEEPSEEK_API_KEY: 'deepseek-valid-key',
    };
    const rule = secretRotationScopeRules.find((candidate) => candidate.scope === 'ai-providers')!;
    const record = {
      scope: 'ai-providers',
      secretFingerprintHmac: rotationScopeFingerprintHmac(env.SECRET_ROTATION_FINGERPRINT_KEY, 'ai-providers', rule.envKeys, env),
      componentManifest: ['DEEPSEEK_API_KEY'],
    } as RotationAttestationRecord;

    expect(() => assertAiProvidersRotationAttestationBinding(record, env)).not.toThrow();
    expect(() => assertAiProvidersRotationAttestationBinding({ ...record, componentManifest: [] }, env))
      .toThrow('ROTATION_VERIFIER_COMPONENT_MANIFEST_MISMATCH');
    expect(() => assertAiProvidersRotationAttestationBinding(record, { ...env, DEEPSEEK_API_KEY: 'rotated-deepseek-key' }))
      .toThrow('ROTATION_VERIFIER_SECRET_VERSION_MISMATCH');
  });
});
