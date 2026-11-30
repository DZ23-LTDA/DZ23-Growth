import type {
  ObservabilityMetricsSnapshot,
  TechnicalObservabilityObjective,
  TechnicalObservabilityPolicyEvaluation,
  TechnicalObservabilitySignal,
  TechnicalObservabilityTargets,
} from './observability.types.js';

export const TECHNICAL_OBSERVABILITY_TARGETS: Readonly<TechnicalObservabilityTargets> = Object.freeze({
  maxSnapshotAgeSeconds: 900,
  minServiceAvailability30dPercent: 99.5,
  maxServiceLatencyMs: 2_000,
  maxQueueFailedCount: 0,
});

export function evaluateTechnicalObservabilityPolicy(
  snapshot: ObservabilityMetricsSnapshot,
  evaluatedAt: Date,
  targets: Readonly<TechnicalObservabilityTargets> = TECHNICAL_OBSERVABILITY_TARGETS,
): TechnicalObservabilityPolicyEvaluation {
  const ageSeconds = Math.max(0, Math.floor((evaluatedAt.getTime() - snapshot.observedAt.getTime()) / 1_000));
  const objectives: TechnicalObservabilityObjective[] = [];
  const signals: TechnicalObservabilitySignal[] = [];

  if (ageSeconds > targets.maxSnapshotAgeSeconds) {
    signals.push(signal(
      'telemetry:snapshot:stale', 'warning', 'telemetry', 'snapshot', 'snapshot_stale', ageSeconds,
      'refresh_metrics_ingestion', 'Verifique o coletor e atualize a ingestao de metricas.',
    ));
  }

  for (const service of snapshot.services) {
    objectives.push(objective(
      `service:${service.id}:availability_30d_percent`, 'service', service.id, 'availability_30d_percent',
      service.uptime30d, targets.minServiceAvailability30dPercent, 'gte',
    ));
    objectives.push(objective(
      `service:${service.id}:latency_ms`, 'service', service.id, 'latency_ms',
      service.latencyMs, targets.maxServiceLatencyMs, 'lte',
    ));

    if (service.status === 'down') {
      signals.push(signal(
        `service:${service.id}:down`, 'critical', 'service', service.id, 'service_down', service.status,
        'restore_service', 'Restaure o servico e confirme o health check antes de encerrar o alerta.',
      ));
    } else if (service.status === 'degraded') {
      signals.push(signal(
        `service:${service.id}:degraded`, 'warning', 'service', service.id, 'service_degraded', service.status,
        'investigate_service', 'Investigue latencia, erros e saturacao do servico.',
      ));
    }
  }

  for (const queue of snapshot.queues) {
    objectives.push(objective(
      `queue:${queue.id}:failed_count`, 'queue', queue.id, 'failed_count',
      queue.failed, targets.maxQueueFailedCount, 'lte',
    ));
    if (queue.failed > targets.maxQueueFailedCount) {
      signals.push(signal(
        `queue:${queue.id}:failed`, 'critical', 'queue', queue.id, 'queue_failed', queue.failed,
        'drain_failed_queue', 'Inspecione a causa, reprocesse com idempotencia e reduza a fila de falhas.',
      ));
    }
  }

  for (const job of snapshot.jobs) {
    if (job.status === 'failed') {
      signals.push(signal(
        `job:${job.id}:failed`, 'critical', 'job', job.id, 'job_failed', job.status,
        'retry_or_escalate_job', 'Confirme a causa e reexecute com seguranca ou escale ao responsavel.',
      ));
    } else if (job.status === 'retrying') {
      signals.push(signal(
        `job:${job.id}:retrying`, 'warning', 'job', job.id, 'job_retrying', job.status,
        'inspect_job_retry', 'Verifique tentativas, backoff e risco de esgotamento de retries.',
      ));
    }
  }

  return {
    provenance: 'technical_policy',
    externalNotificationConfigured: false,
    evaluatedAt: new Date(evaluatedAt),
    freshness: ageSeconds <= targets.maxSnapshotAgeSeconds ? 'fresh' : 'stale',
    ageSeconds,
    targets: { ...targets },
    objectives,
    signals,
  };
}

function objective(
  key: string,
  resourceType: TechnicalObservabilityObjective['resourceType'],
  resourceId: string,
  metric: TechnicalObservabilityObjective['metric'],
  observedValue: number | null,
  targetValue: number,
  comparator: TechnicalObservabilityObjective['comparator'],
): TechnicalObservabilityObjective {
  const status = observedValue === null
    ? 'not_configured'
    : comparator === 'gte'
      ? observedValue >= targetValue ? 'met' : 'breached'
      : observedValue <= targetValue ? 'met' : 'breached';
  return { key, resourceType, resourceId, metric, status, observedValue, targetValue, comparator };
}

function signal(
  key: string,
  severity: TechnicalObservabilitySignal['severity'],
  resourceType: TechnicalObservabilitySignal['resourceType'],
  resourceId: string,
  condition: TechnicalObservabilitySignal['condition'],
  observedValue: TechnicalObservabilitySignal['observedValue'],
  actionCode: TechnicalObservabilitySignal['action']['code'],
  description: string,
): TechnicalObservabilitySignal {
  return { key, severity, resourceType, resourceId, condition, observedValue, action: { code: actionCode, description } };
}
