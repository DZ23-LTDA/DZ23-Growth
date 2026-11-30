import { randomUUID } from 'node:crypto';

import { ObservabilityError } from './observability.types.js';
import type { ObservabilityRepository } from './observability.repository.js';
import type { ObservabilityMetricsSnapshot, ObservabilityScope } from './observability.types.js';

export class ObservabilityMetricsService {
  constructor(private readonly repository: ObservabilityRepository, private readonly now: () => Date = () => new Date()) {}

  latest(scope: ObservabilityScope) { return this.repository.latestMetrics(scope); }

  ingest(input: Omit<ObservabilityMetricsSnapshot, 'id' | 'ingestedAt'>): Promise<ObservabilityMetricsSnapshot> {
    if (!input.tenantId.trim() || !input.companyId.trim()) throw new ObservabilityError('OBSERVABILITY_SCOPE_INVALID', 'Observability scope is invalid.', 400);
    if (input.observedAt.getTime() > this.now().getTime() + 300_000) throw new ObservabilityError('OBSERVABILITY_TIMESTAMP_INVALID', 'Observed timestamp is in the future.', 400);
    return this.repository.saveMetrics({ ...input, id: randomUUID(), ingestedAt: this.now() });
  }
}
