import { sql } from 'drizzle-orm';

import type { DatabaseClient } from '../../database/connection/client.js';
import type { BillingEventRecord, InMemoryBillingRepository } from '../repositories/index.js';
import type { BillingSubscription } from '../billing.types.js';

/**
 * F0-D6e (item 4 das auditorias da D6d): reconciliação manual do checkout autenticado
 * quando a Stripe desiste de reenviar.
 *
 * No checkout autenticado, se a leitura da assinatura na Stripe falha, o webhook grava
 * 'subscription_snapshot_failed' e responde 503; a Stripe reenvia por até 3 dias. Se
 * desistir, a empresa pagou e ficou sem assinatura local. Aqui sai a lista das falhas cuja
 * última ocorrência tem mais de `olderThanHours` e que continuam sem assinatura local com o
 * mesmo id Stripe. Só ids, datas e contagem: nada de payload nem mensagem de erro.
 */
export type SnapshotFailure = {
  tenantId: string;
  companyId: string;
  stripeSubscriptionId: string;
  firstFailedAt: string;
  lastFailedAt: string;
  failures: number;
};

export interface SnapshotFailureSource {
  list(input: { olderThan: Date; limit: number }): Promise<SnapshotFailure[]>;
}

export const DEFAULT_SNAPSHOT_FAILURE_WINDOW_HOURS = 24;

export async function findStaleSnapshotFailures(
  source: SnapshotFailureSource,
  input: { olderThanHours?: number; limit?: number; now?: Date } = {},
): Promise<SnapshotFailure[]> {
  const hours = input.olderThanHours ?? DEFAULT_SNAPSHOT_FAILURE_WINDOW_HOURS;
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 90) throw new Error('BILLING_RECONCILE_WINDOW_INVALID');
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('BILLING_RECONCILE_LIMIT_INVALID');
  const now = input.now ?? new Date();
  return source.list({ olderThan: new Date(now.getTime() - hours * 60 * 60 * 1000), limit });
}

/** Postgres: função SECURITY DEFINER executável só por dz23_scheduler (migração 20261128200000). */
export function databaseSnapshotFailureSource(schedulerClient: DatabaseClient): SnapshotFailureSource {
  return {
    async list({ olderThan, limit }) {
      const result = await schedulerClient.execute(sql`
        SELECT tenant_id, company_id, stripe_subscription_id, first_failed_at, last_failed_at, failures
        FROM dz23_private.list_billing_snapshot_failures_without_subscription(${olderThan.toISOString()}::timestamptz, ${limit}::integer)
      `);
      return (result.rows as Array<Record<string, unknown>>).map((row) => ({
        tenantId: String(row.tenant_id),
        companyId: String(row.company_id),
        stripeSubscriptionId: String(row.stripe_subscription_id),
        firstFailedAt: new Date(row.first_failed_at as string | Date).toISOString(),
        lastFailedAt: new Date(row.last_failed_at as string | Date).toISOString(),
        failures: Number(row.failures),
      }));
    },
  };
}

/** Memória (testes e ambiente sem banco): a mesma regra da função do Postgres. */
export function inMemorySnapshotFailureSource(repository: InMemoryBillingRepository): SnapshotFailureSource {
  const internals = repository as unknown as {
    events: Map<string, BillingEventRecord>;
    subscriptions: Map<string, BillingSubscription>;
  };
  return {
    async list({ olderThan, limit }) {
      const known = new Set([...internals.subscriptions.values()]
        .filter((subscription) => !subscription.deletedAt && subscription.stripeSubscriptionId)
        .map((subscription) => subscription.stripeSubscriptionId));
      const groups = new Map<string, SnapshotFailure>();
      for (const event of internals.events.values()) {
        const stripeSubscriptionId = typeof event.metadata.stripeSubscriptionId === 'string' ? event.metadata.stripeSubscriptionId : undefined;
        if (event.eventType !== 'subscription_snapshot_failed' || !event.companyId || !stripeSubscriptionId || known.has(stripeSubscriptionId)) continue;
        const key = [event.tenantId, event.companyId, stripeSubscriptionId].join('|');
        const current = groups.get(key);
        groups.set(key, current
          ? {
            ...current,
            firstFailedAt: event.createdAt < current.firstFailedAt ? event.createdAt : current.firstFailedAt,
            lastFailedAt: event.createdAt > current.lastFailedAt ? event.createdAt : current.lastFailedAt,
            failures: current.failures + 1,
          }
          : { tenantId: event.tenantId, companyId: event.companyId, stripeSubscriptionId, firstFailedAt: event.createdAt, lastFailedAt: event.createdAt, failures: 1 });
      }
      return [...groups.values()]
        .filter((group) => Date.parse(group.lastFailedAt) < olderThan.getTime())
        .sort((left, right) => left.lastFailedAt.localeCompare(right.lastFailedAt))
        .slice(0, limit);
    },
  };
}
