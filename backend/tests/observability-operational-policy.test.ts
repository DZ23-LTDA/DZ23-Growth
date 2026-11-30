import { describe, expect, it } from 'vitest';

import { evaluateTechnicalObservabilityPolicy } from '../api/src/observability/index.js';

import type { ObservabilityMetricsSnapshot } from '../api/src/observability/index.js';

const evaluatedAt = new Date('2026-08-15T12:00:00.000Z');

function snapshot(overrides: Partial<ObservabilityMetricsSnapshot> = {}): ObservabilityMetricsSnapshot {
  return {
    tenantId: 'tenant-hidden', companyId: 'company-hidden', id: 'snapshot-1', source: 'prometheus',
    services: [], queues: [], jobs: [], observedAt: new Date('2026-08-15T11:59:00.000Z'),
    ingestedAt: new Date('2026-08-15T11:59:05.000Z'), ingestedBy: 'platform-owner', requestId: 'request-1',
    ...overrides,
  };
}

describe('technical observability policy', () => {
  it('returns explicit conservative targets and not_configured when service data is absent', () => {
    const input = snapshot({ services: [{ id: 'api', name: 'API', category: 'integration', status: 'operational', uptime30d: null, latencyMs: null, lastCheckAt: null }] });

    const result = evaluateTechnicalObservabilityPolicy(input, evaluatedAt);

    expect(result).toMatchObject({
      provenance: 'technical_policy', externalNotificationConfigured: false, freshness: 'fresh', ageSeconds: 60,
      targets: { maxSnapshotAgeSeconds: 900, minServiceAvailability30dPercent: 99.5, maxServiceLatencyMs: 2_000, maxQueueFailedCount: 0 },
      objectives: [
        { key: 'service:api:availability_30d_percent', status: 'not_configured', observedValue: null },
        { key: 'service:api:latency_ms', status: 'not_configured', observedValue: null },
      ],
      signals: [],
    });
    expect(input.services[0]?.uptime30d).toBeNull();
  });

  it('emits stable actionable signals for stale, service, queue and job conditions', () => {
    const result = evaluateTechnicalObservabilityPolicy(snapshot({
      observedAt: new Date('2026-08-15T11:40:00.000Z'),
      services: [
        { id: 'api', name: 'API', category: 'integration', status: 'down', uptime30d: 98, latencyMs: 5_000, lastCheckAt: evaluatedAt },
        { id: 'worker', name: 'Worker', category: 'worker', status: 'degraded', uptime30d: 99.9, latencyMs: 100, lastCheckAt: evaluatedAt },
      ],
      queues: [{ id: 'outbound', name: 'Outbound', pending: 2, processing: 1, failed: 3, rate: 1 }],
      jobs: [
        { id: 'job-failed', service: 'whatsapp', action: 'send', status: 'failed', durationMs: 50, createdAt: evaluatedAt },
        { id: 'job-retrying', service: 'billing', action: 'reconcile', status: 'retrying', durationMs: 60, createdAt: evaluatedAt },
      ],
    }), evaluatedAt);

    expect(result.freshness).toBe('stale');
    expect(result.signals.map(({ key, action }) => [key, action.code])).toEqual([
      ['telemetry:snapshot:stale', 'refresh_metrics_ingestion'],
      ['service:api:down', 'restore_service'],
      ['service:worker:degraded', 'investigate_service'],
      ['queue:outbound:failed', 'drain_failed_queue'],
      ['job:job-failed:failed', 'retry_or_escalate_job'],
      ['job:job-retrying:retrying', 'inspect_job_retry'],
    ]);
    expect(result.objectives).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'service:api:availability_30d_percent', status: 'breached' }),
      expect.objectContaining({ key: 'service:api:latency_ms', status: 'breached' }),
      expect.objectContaining({ key: 'service:worker:availability_30d_percent', status: 'met' }),
      expect.objectContaining({ key: 'queue:outbound:failed_count', status: 'breached' }),
    ]));
  });

  it('is tenant agnostic and never returns scope, ingestion actor or job error content', () => {
    const result = evaluateTechnicalObservabilityPolicy(snapshot({
      jobs: [{ id: 'job-1', service: 'billing', action: 'charge', status: 'failed', durationMs: 1, createdAt: evaluatedAt, error: 'private provider detail' }],
    }), evaluatedAt);
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain('tenant-hidden');
    expect(serialized).not.toContain('company-hidden');
    expect(serialized).not.toContain('platform-owner');
    expect(serialized).not.toContain('private provider detail');
  });
});
