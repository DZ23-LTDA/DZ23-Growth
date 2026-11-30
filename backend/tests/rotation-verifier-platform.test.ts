import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { ObservabilityRotationVerifier } from '../api/src/security/rotation-verifier/observability-rotation-verifier.adapter.js';
import { QdrantRotationVerifier } from '../api/src/security/rotation-verifier/qdrant-rotation-verifier.adapter.js';
import { RotationVerifierRegistry } from '../api/src/security/rotation-verifier/rotation-verifier.registry.js';

const context = {
  runIdHash: createHash('sha256').update('run').digest('hex'),
  expectedVersionHash: createHash('sha256').update('version').digest('hex'),
  expectedSourceCommit: 'abcdef1',
  attestedAt: new Date('2026-08-10T12:00:00.000Z'),
  checkedAt: new Date('2026-08-10T12:05:00.000Z'),
  timeoutMs: 2_000,
};

describe('platform rotation verifiers', () => {
  it('verifies the private Grafana management token without treating public ingest keys as secrets', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ id: 1, name: 'DZ23' }));
    const verifier = new ObservabilityRotationVerifier({ grafanaUrl: 'https://grafana.example.com', grafanaToken: 'grafana-private-token-value' }, fetcher);
    const registry = new RotationVerifierRegistry();
    registry.register(verifier);

    await expect(verifier.verify(context)).resolves.toMatchObject({
      status: 'verified', code: 'OBSERVABILITY_CREDENTIALS_VERIFIED', componentKeys: ['GRAFANA_API_TOKEN'],
    });
    expect(registry.resolve('observability')).toEqual([verifier]);
    expect(fetcher).toHaveBeenCalledWith(new URL('https://grafana.example.com/api/org'), expect.objectContaining({
      method: 'GET', redirect: 'error', headers: expect.objectContaining({ authorization: 'Bearer grafana-private-token-value' }),
    }));
  });

  it('verifies the Qdrant API key against the bounded collections endpoint', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ result: { collections: [] }, status: 'ok' }));
    const verifier = new QdrantRotationVerifier('qdrant-private-api-key-value', 'http://qdrant:6333', fetcher);
    const registry = new RotationVerifierRegistry();
    registry.register(verifier);

    await expect(verifier.verify(context)).resolves.toMatchObject({
      status: 'verified', code: 'QDRANT_API_KEY_VERIFIED', componentKeys: ['QDRANT_API_KEY'],
    });
    expect(registry.resolve('qdrant')).toEqual([verifier]);
    expect(fetcher).toHaveBeenCalledWith(new URL('http://qdrant:6333/collections'), expect.objectContaining({
      method: 'GET', redirect: 'error', headers: expect.objectContaining({ 'api-key': 'qdrant-private-api-key-value' }),
    }));
    expect(JSON.stringify(await verifier.verify(context))).not.toContain('qdrant-private-api-key-value');
  });

  it('rejects unsafe Qdrant endpoints and fails closed for an invalid key', async () => {
    expect(() => new QdrantRotationVerifier('qdrant-private-api-key-value', 'http://qdrant.example.com:6333'))
      .toThrow('QDRANT_URL_INVALID');
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ status: 'forbidden' }, { status: 403 }));
    const verifier = new QdrantRotationVerifier('qdrant-private-api-key-value', 'https://qdrant.example.com', fetcher);
    await expect(verifier.verify(context)).resolves.toMatchObject({ status: 'failed', code: 'QDRANT_PROVIDER_FAILED' });
  });

  it('rejects insecure Grafana endpoints', () => {
    expect(() => new ObservabilityRotationVerifier({ grafanaUrl: 'http://grafana.example.com', grafanaToken: 'grafana-private-token-value' }))
      .toThrow('GRAFANA_URL_INVALID');
  });
});
