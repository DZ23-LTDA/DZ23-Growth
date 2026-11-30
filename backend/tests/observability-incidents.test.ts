import { describe, expect, it } from 'vitest';

import { InMemoryObservabilityRepository, ObservabilityError, ObservabilityService } from '../api/src/observability/index.js';

const now = new Date('2026-07-25T21:00:00.000Z');

describe('observability incident lifecycle', () => {
  it('opens and resolves an incident with an audit event for every write', async () => {
    const repository = new InMemoryObservabilityRepository();
    const service = new ObservabilityService(repository, () => now);
    const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
    const incident = await service.openIncident({
      scope, actorId: 'operator-a', requestId: 'request-open', service: 'api', severity: 'critical', message: 'API unavailable', source: 'manual',
    });
    const resolved = await service.resolveIncident({ scope, incidentId: incident.id, actorId: 'operator-a', requestId: 'request-resolve' });

    expect(resolved).toMatchObject({ status: 'resolved', resolvedBy: 'operator-a', resolvedAt: now });
    expect((await repository.listAudit(scope)).map((event) => event.action)).toEqual(['incident.opened', 'incident.resolved']);
  });

  it('prevents tenant or company B from reading or resolving company A incident', async () => {
    const repository = new InMemoryObservabilityRepository();
    const service = new ObservabilityService(repository, () => now);
    const scopeA = { tenantId: 'tenant-a', companyId: 'company-a' };
    const scopeB = { tenantId: 'tenant-b', companyId: 'company-b' };
    const incident = await service.openIncident({
      scope: scopeA, actorId: 'operator-a', requestId: 'request-open', service: 'worker', severity: 'warning', message: 'Queue delayed', source: 'monitor',
    });

    expect(await service.listIncidents(scopeB)).toEqual([]);
    await expect(service.resolveIncident({ scope: scopeB, incidentId: incident.id, actorId: 'operator-b', requestId: 'request-b' }))
      .rejects.toBeInstanceOf(ObservabilityError);
    expect((await service.listIncidents(scopeA))[0]).toMatchObject({ status: 'open' });
    expect(await repository.listAudit(scopeB)).toEqual([]);
  });

  it('makes repeated resolution idempotent without duplicating audit writes', async () => {
    const repository = new InMemoryObservabilityRepository();
    const service = new ObservabilityService(repository, () => now);
    const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
    const incident = await service.openIncident({
      scope, actorId: 'operator-a', requestId: 'request-open', service: 'database', severity: 'info', message: 'Maintenance completed', source: 'manual',
    });
    await service.resolveIncident({ scope, incidentId: incident.id, actorId: 'operator-a', requestId: 'request-resolve-1' });
    await service.resolveIncident({ scope, incidentId: incident.id, actorId: 'operator-a', requestId: 'request-resolve-2' });

    expect((await repository.listAudit(scope)).filter((event) => event.action === 'incident.resolved')).toHaveLength(1);
  });
});
