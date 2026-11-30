import { describe, expect, it, vi } from 'vitest';

import { InMemoryObservabilityRepository, ObservabilityIntegrationService } from '../api/src/observability/index.js';

const secret = 'observability-test-secret-at-least-32-bytes-long';
const scopeA = { tenantId: 'tenant-a', companyId: 'company-a' };
const scopeB = { tenantId: 'tenant-b', companyId: 'company-b' };

describe('ObservabilityIntegrationService', () => {
  it('validates, encrypts and audits a scoped integration without exposing plaintext', async () => {
    const repository = new InMemoryObservabilityRepository();
    const validator = vi.fn(async () => undefined);
    const service = new ObservabilityIntegrationService(repository, secret, validator, () => new Date('2026-07-26T12:00:00.000Z'));

    const created = await service.create({ scope: scopeA, actorId: 'user-a', requestId: 'request-1', provider: 'grafana', label: 'Grafana', endpoint: 'https://grafana.example.com/api/health', apiKey: 'super-secret-key' });

    expect(validator).toHaveBeenCalledOnce();
    expect(created.credentialEnvelope?.ciphertext).not.toContain('super-secret-key');
    expect(JSON.stringify(created)).not.toContain('super-secret-key');
    expect(repository.integrationAudit).toEqual([expect.objectContaining({ action: 'integration.saved', outcome: 'success', tenantId: scopeA.tenantId, companyId: scopeA.companyId })]);
  });

  it('keeps company B from reading, changing or removing company A integration and audits denials', async () => {
    const repository = new InMemoryObservabilityRepository();
    const service = new ObservabilityIntegrationService(repository, secret, async () => undefined);
    const created = await service.create({ scope: scopeA, actorId: 'user-a', requestId: 'request-1', provider: 'custom', label: 'Status', endpoint: 'https://status.example.com/health' });

    await expect(service.list(scopeB)).resolves.toEqual([]);
    await expect(service.setEnabled({ scope: scopeB, id: created.id, enabled: false, actorId: 'user-b', requestId: 'request-2' })).rejects.toMatchObject({ code: 'OBSERVABILITY_INTEGRATION_NOT_FOUND', statusCode: 404 });
    await expect(service.remove({ scope: scopeB, id: created.id, actorId: 'user-b', requestId: 'request-3' })).rejects.toMatchObject({ code: 'OBSERVABILITY_INTEGRATION_NOT_FOUND', statusCode: 404 });
    expect(repository.integrationAudit.filter((event) => event.outcome === 'rejected')).toHaveLength(2);
    await expect(service.list(scopeA)).resolves.toHaveLength(1);
  });

  it('revalidates on enable and supports audited disable and removal', async () => {
    const repository = new InMemoryObservabilityRepository();
    const validator = vi.fn(async () => undefined);
    const service = new ObservabilityIntegrationService(repository, secret, validator);
    const created = await service.create({ scope: scopeA, actorId: 'user-a', requestId: 'request-1', provider: 'prometheus', label: 'Prometheus', endpoint: 'https://metrics.example.com/api/v1/query', apiKey: 'prometheus-secret' });

    await service.setEnabled({ scope: scopeA, id: created.id, enabled: false, actorId: 'user-a', requestId: 'request-2' });
    const enabled = await service.setEnabled({ scope: scopeA, id: created.id, enabled: true, actorId: 'user-a', requestId: 'request-3' });
    expect(enabled.enabled).toBe(true);
    expect(validator).toHaveBeenCalledTimes(2);
    expect(validator.mock.calls[1]?.[0]).toMatchObject({ apiKey: 'prometheus-secret' });
    await service.remove({ scope: scopeA, id: created.id, actorId: 'user-a', requestId: 'request-4' });
    await expect(service.list(scopeA)).resolves.toEqual([]);
    expect(repository.integrationAudit.map((event) => event.action)).toEqual(['integration.saved', 'integration.disabled', 'integration.enabled', 'integration.removed']);
  });

  it('rejects unsafe endpoints and records the denied validation', async () => {
    const repository = new InMemoryObservabilityRepository();
    const service = new ObservabilityIntegrationService(repository, secret, async () => undefined);
    await expect(service.create({ scope: scopeA, actorId: 'user-a', requestId: 'request-1', provider: 'custom', label: 'Unsafe', endpoint: 'http://127.0.0.1/status' })).rejects.toMatchObject({ code: 'INTEGRATION_BASE_URL_UNSAFE' });
    expect(repository.integrations).toHaveLength(0);
  });
});
