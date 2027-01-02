import { randomUUID } from 'node:crypto';

import { ObservabilityError } from './observability.types.js';

import type { ObservabilityRepository } from './observability.repository.js';
import type { IncidentSeverity, ObservabilityIncident, ObservabilityScope } from './observability.types.js';
import type { RowWindow } from '../core/list-page.js';

export class ObservabilityService {
  constructor(private readonly repository: ObservabilityRepository, private readonly now: () => Date = () => new Date()) {}

  async listIncidents(scope: ObservabilityScope, window?: RowWindow): Promise<ObservabilityIncident[]> {
    validateScope(scope);
    return this.repository.listIncidents(scope, window);
  }

  async openIncident(input: {
    scope: ObservabilityScope;
    actorId: string;
    requestId: string;
    service: string;
    severity: IncidentSeverity;
    message: string;
    source: string;
  }): Promise<ObservabilityIncident> {
    validateScope(input.scope);
    const now = this.now();
    const incident: ObservabilityIncident = {
      ...input.scope,
      id: randomUUID(),
      service: required(input.service, 'service', 120),
      severity: input.severity,
      message: required(input.message, 'message', 2_000),
      source: required(input.source, 'source', 120),
      status: 'open',
      openedAt: now,
      openedBy: required(input.actorId, 'actorId', 160),
    };
    return this.repository.openIncident({
      incident,
      audit: {
        ...input.scope,
        id: randomUUID(),
        incidentId: incident.id,
        actorId: incident.openedBy,
        action: 'incident.opened',
        outcome: 'success',
        requestId: required(input.requestId, 'requestId', 160),
        occurredAt: now,
      },
    });
  }

  async resolveIncident(input: {
    scope: ObservabilityScope;
    incidentId: string;
    actorId: string;
    requestId: string;
  }): Promise<ObservabilityIncident> {
    validateScope(input.scope);
    const incident = await this.repository.resolveIncident({
      scope: input.scope,
      incidentId: required(input.incidentId, 'incidentId', 160),
      actorId: required(input.actorId, 'actorId', 160),
      resolvedAt: this.now(),
      auditId: randomUUID(),
      requestId: required(input.requestId, 'requestId', 160),
    });
    if (!incident) throw new ObservabilityError('OBSERVABILITY_INCIDENT_NOT_FOUND', 'Incident was not found.', 404);
    return incident;
  }
}

function validateScope(scope: ObservabilityScope): void {
  required(scope.tenantId, 'tenantId', 160);
  required(scope.companyId, 'companyId', 160);
}

function required(value: string, field: string, max: number): string {
  const normalized = value.trim();
  if (!normalized || normalized.length > max) throw new ObservabilityError('OBSERVABILITY_INPUT_INVALID', `${field} is invalid.`, 400);
  return normalized;
}
