import { sql } from 'drizzle-orm';

import { recordAuditMaybeInForeignTransaction } from '../audit-trail/index.js';
import { LOW_WATER_MARGIN_MS, openTransactions, readAuditFacts, readStockFacts } from './audit-event-source.js';
import { WEBHOOK_MAX_ATTEMPTS, nextAttemptAt, webhookEventName } from './event-catalog.js';
import { registeredWebhook } from './legacy-webhooks.import.js';

import type { AuditRequest, AuditSink } from '../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { FactCursor, FactPage } from './audit-event-source.js';
import type { WebhookArea, WebhookFact } from './event-catalog.js';
import type { RegisteredWebhook } from './legacy-webhooks.import.js';

export interface WebhookScope { tenantId: string; companyId: string }
export type WebhookEndpointStatus = 'ativo' | 'pausado' | 'desativado';
export type WebhookDeliveryState = 'pendente' | 'enviando' | 'entregue' | 'nao_entregue' | 'cancelada';

export interface WebhookEndpointState {
  id: string;
  status: WebhookEndpointStatus;
  importedAt: Date;
  consecutiveFailures: number;
  failingSince: Date | null;
  lastSuccessAt: Date | null;
  pausedAt: Date | null;
  pauseCode: string | null;
}
export type WebhookDestination = RegisteredWebhook & { state: WebhookEndpointState };
/** O destino e as áreas que o responsável por ele vê agora. */
export type WebhookAudience = WebhookDestination & { areas: ReadonlySet<WebhookArea> };

export interface WebhookDeliveryItem {
  id: string;
  eventId: string;
  endpointId: string;
  eventName: string;
  recordId: string;
  state: WebhookDeliveryState;
  attempts: number;
  nextAttemptAt: Date | null;
  status: number | null;
  errorCode: string | null;
  occurredAt: Date;
  deliveredAt: Date | null;
  createdAt: Date;
}
export interface ClaimedDelivery {
  id: string;
  token: string;
  attempt: number;
  eventId: string;
  eventName: string;
  recordId: string;
  area: WebhookArea;
  occurredAt: Date;
  webhook: RegisteredWebhook;
}
export type DeliveryOutcome =
  | { kind: 'entregue'; status: number }
  | { kind: 'falhou'; status: number | null; code: string }
  | { kind: 'cancelada'; code: string }
  /** Não chegou a sair: não gasta tentativa. */
  | { kind: 'adiada'; code: string };

export interface WebhookDeliveryRepository {
  /** Lê o cadastro e acerta o andamento de cada destino (importa os que ainda não têm). */
  destinations(scope: WebhookScope, now: Date): Promise<WebhookDestination[]>;
  /** Fatos da janela → um evento por origem e uma entrega por destino. Repetir não duplica. `advance: false` não anda a janela. `now`: relógio do processo, o mesmo da vez. */
  capture(scope: WebhookScope, audience: readonly WebhookAudience[], options: { advance: boolean; now: Date }): Promise<{ created: number }>;
  /** Pega a vez da próxima entrega vencida, no máximo uma por destino ao mesmo tempo. */
  claim(scope: WebhookScope, now: Date): Promise<ClaimedDelivery | null>;
  /** Grava o resultado só se a vez ainda é desta chamada. */
  complete(scope: WebhookScope, claim: Pick<ClaimedDelivery, 'id' | 'token'>, outcome: DeliveryOutcome, now: Date): Promise<{ applied: boolean; paused: boolean }>;
  pause(scope: WebhookScope, endpointId: string, code: string, now: Date): Promise<boolean>;
  resume(scope: WebhookScope, endpointId: string, now: Date): Promise<boolean>;
  resend(scope: WebhookScope, deliveryId: string, now: Date): Promise<'ok' | 'estado' | 'nao_encontrada'>;
  list(scope: WebhookScope, filter: { state?: WebhookDeliveryState; endpointId?: string; limit?: number }): Promise<WebhookDeliveryItem[]>;
  endpoints(scope: WebhookScope): Promise<WebhookEndpointState[]>;
}

export const WEBHOOK_PAUSE_FAILING = 'WEBHOOK_DESTINATION_FAILING';
export const WEBHOOK_PAUSE_NO_ACCESS = 'WEBHOOK_RESPONSIBLE_WITHOUT_ACCESS';
/** A vez dura o maior tempo de envio (30 s) e uma folga para gravar. */
export const WEBHOOK_LEASE_MS = 60_000;
const PAUSE_AFTER_FAILURES = 20;
const PAUSE_AFTER_MS = 3_600_000;
const RETRY_LATER_MS = 60_000;

/** Pausa: 20 falhas seguidas ao longo de pelo menos 1 hora, ou uma entrega que esgotou as tentativas sem nenhum sucesso no caminho. */
export function shouldPause(failures: number, failingSince: Date | null, exhausted: boolean, now: Date): boolean {
  if (!failingSince) return false;
  const failingFor = now.getTime() - failingSince.getTime();
  return (failures >= PAUSE_AFTER_FAILURES && failingFor >= PAUSE_AFTER_MS) || (exhausted && failures >= WEBHOOK_MAX_ATTEMPTS);
}

/** O novo estado da entrega depois de um resultado (a mesma conta no Postgres e na memória). */
export function deliveryAfter(attempts: number, outcome: DeliveryOutcome, now: Date) {
  if (outcome.kind === 'entregue') return { state: 'entregue' as const, attempts, nextAttemptAt: null, status: outcome.status, code: null, deliveredAt: now };
  if (outcome.kind === 'cancelada') return { state: 'cancelada' as const, attempts, nextAttemptAt: null, status: null, code: outcome.code, deliveredAt: null };
  if (outcome.kind === 'adiada') return { state: 'pendente' as const, attempts: Math.max(attempts - 1, 0), nextAttemptAt: new Date(now.getTime() + RETRY_LATER_MS), status: null, code: outcome.code, deliveredAt: null };
  const next = nextAttemptAt(attempts, now);
  return { state: next ? 'pendente' as const : 'nao_entregue' as const, attempts, nextAttemptAt: next, status: outcome.status, code: outcome.code, deliveredAt: null };
}

/** Os pares fato × destino que devem existir: tipo escolhido, área visível para o responsável e fato posterior à escolha. */
export function plannedDeliveries(facts: readonly WebhookFact[], audience: readonly WebhookAudience[]): Array<{ fact: WebhookFact; endpointId: string; name: string }> {
  return facts.flatMap((fact) => audience.flatMap((destination) => {
    const name = destination.state.status === 'desativado' || !destination.areas.has(fact.area) ? null : webhookEventName(destination.events, fact.type);
    if (!name || fact.occurredAt.getTime() < subscribedSince(destination, name)) return [];
    return [{ fact, endpointId: destination.id, name }];
  }));
}

function subscribedSince(destination: WebhookDestination, name: string): number {
  const chosen = destination.subscribedAt[name];
  return chosen ? Date.parse(chosen) : destination.state.importedAt.getTime();
}

const rowsOf = (result: unknown): Array<Record<string, unknown>> => (result as { rows: Array<Record<string, unknown>> }).rows;
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const date = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(String(value)));
const required = (value: unknown): Date => date(value) ?? new Date(0);
const iso = (column: string) => sql.raw(`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const list = (values: readonly string[]) => sql.join(values.map((value) => sql`${value}`), sql`, `);

const ENDPOINT_COLUMNS = sql`e.id::text AS id, e.status, ${iso('e.imported_at')} AS imported_at, e.consecutive_failures, ${iso('e.failing_since')} AS failing_since,
  ${iso('e.last_success_at')} AS last_success_at, ${iso('e.paused_at')} AS paused_at, e.pause_code`;
const endpointState = (row: Record<string, unknown>): WebhookEndpointState => ({
  id: String(row.id), status: row.status as WebhookEndpointStatus, importedAt: required(row.imported_at), consecutiveFailures: Number(row.consecutive_failures),
  failingSince: date(row.failing_since), lastSuccessAt: date(row.last_success_at), pausedAt: date(row.paused_at), pauseCode: text(row.pause_code),
});

export interface PostgresWebhookDeliveryDeps {
  database: Pick<DatabaseService, 'withTenantScope'>;
  /** Obrigatória para quem pausa (o processo); o portal só lê, reenvia e retoma. */
  audit: AuditSink | undefined;
  auditRequest: AuditRequest;
}

export class PostgresWebhookDeliveryRepository implements WebhookDeliveryRepository {
  constructor(private readonly deps: PostgresWebhookDeliveryDeps) {}

  private inScope<T>(scope: WebhookScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.deps.database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, work);
  }

  private async registered(tx: DatabaseTransaction, scope: WebhookScope, id?: string): Promise<RegisteredWebhook[]> {
    const rows = rowsOf(await tx.execute(sql`
      SELECT w.id::text AS id, w.created_by, ${iso('w.created_at')} AS created_at, w.data FROM public.workspace_records AS w
       WHERE w.tenant_id = ${scope.tenantId} AND w.company_id = ${scope.companyId} AND w.resource = 'modules' AND (w.data ->> 'recordType') = 'developer_webhook' AND w.deleted_at IS NULL
         ${id === undefined ? sql`` : sql`AND w.id = ${id}::uuid`}
       ORDER BY w.id`));
    return rows.map((row) => registeredWebhook({ id: String(row.id), createdBy: text(row.created_by), createdAt: required(row.created_at), data: Object.fromEntries(Object.entries(row.data ?? {})) }))
      .filter((webhook) => webhook !== null);
  }

  destinations(scope: WebhookScope, now: Date): Promise<WebhookDestination[]> {
    return this.inScope(scope, async (tx) => {
      const webhooks = await this.registered(tx, scope);
      const states = async () => new Map(rowsOf(await tx.execute(sql`SELECT ${ENDPOINT_COLUMNS} FROM public.webhook_endpoints AS e WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId}`))
        .map((row) => [String(row.id), endpointState(row)]));
      let known = await states();
      const missing = webhooks.filter((webhook) => !known.has(webhook.id));
      const on = new Set(webhooks.filter((webhook) => webhook.active).map((webhook) => webhook.id));
      const turnOn = [...known.values()].filter((state) => state.status === 'desativado' && on.has(state.id)).map((state) => state.id).sort();
      const turnOff = [...known.values()].filter((state) => state.status !== 'desativado' && !on.has(state.id)).map((state) => state.id).sort();
      for (const webhook of missing) {
        await tx.execute(sql`INSERT INTO public.webhook_endpoints (id, tenant_id, company_id, status, imported_at)
          VALUES (${webhook.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${webhook.active ? 'ativo' : 'desativado'}, ${now.toISOString()}::timestamptz) ON CONFLICT DO NOTHING`);
      }
      for (const id of turnOn) await this.setStatus(tx, scope, id, 'ativo', null, now);
      for (const id of turnOff) {
        await this.setStatus(tx, scope, id, 'desativado', null, now);
        await tx.execute(sql`UPDATE public.webhook_deliveries SET state = 'cancelada', next_attempt_at = NULL, last_error_code = 'WEBHOOK_DESTINATION_OFF', updated_at = ${now.toISOString()}::timestamptz
          WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND endpoint_id = ${id}::uuid AND state = 'pendente'`);
      }
      if (missing.length + turnOn.length + turnOff.length > 0) known = await states();
      return webhooks.flatMap((webhook) => {
        const state = known.get(webhook.id);
        return state ? [{ ...webhook, state }] : [];
      });
    });
  }

  private async setStatus(tx: DatabaseTransaction, scope: WebhookScope, id: string, status: WebhookEndpointStatus, code: string | null, now: Date): Promise<void> {
    await tx.execute(sql`UPDATE public.webhook_endpoints
        SET status = ${status}, pause_code = ${code}, paused_at = ${code === null ? null : now.toISOString()}::timestamptz, updated_at = ${now.toISOString()}::timestamptz
            ${code === null ? sql`, consecutive_failures = 0, failing_since = NULL` : sql``}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid`);
  }

  async capture(scope: WebhookScope, audience: readonly WebhookAudience[], options: { advance: boolean; now: Date }): Promise<{ created: number }> {
    const earliest = Math.min(...audience.flatMap((destination) => destination.events.map((name) => subscribedSince(destination, name))));
    const since = Number.isFinite(earliest) ? new Date(earliest).toISOString() : null;
    // 1. A marca vem ANTES da leitura: o que estava aberto nela pode aparecer depois; o que já tinha terminado, a leitura abaixo enxerga.
    const mark = await this.inScope(scope, async (tx) => {
      await tx.execute(sql`INSERT INTO public.webhook_capture_state (tenant_id, company_id, low_water)
        VALUES (${scope.tenantId}, ${scope.companyId}, LEAST(pg_catalog.clock_timestamp(), ${since}::timestamptz)) ON CONFLICT DO NOTHING`);
      const [state] = rowsOf(await tx.execute(sql`SELECT GREATEST(low_water, ${since}::timestamptz)::text AS from_at, (mark_at - pg_catalog.make_interval(secs => ${LOW_WATER_MARGIN_MS / 1_000}))::text AS reached, mark_transactions
        FROM public.webhook_capture_state WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`));
      const open = await openTransactions(tx);
      const waiting = Array.isArray(state?.mark_transactions) ? state.mark_transactions.map(String) : null;
      return { from: String(state?.from_at), reached: waiting && !waiting.some((id) => open.transactions.includes(id)) ? text(state?.reached) : null, first: waiting === null, open };
    });
    // 2. Janela inteira, uma transação curta por página.
    let created = 0;
    if (Number.isFinite(earliest)) {
      for (const read of [readAuditFacts, readStockFacts]) {
        let cursor: FactCursor | null = null;
        do {
          const page: FactPage = await this.inScope(scope, async (tx) => {
            const found = await read(tx, scope, mark.from, cursor);
            created += await this.store(tx, scope, plannedDeliveries(found.facts, audience), options.now);
            return found;
          });
          cursor = page.next;
        } while (cursor);
      }
    }
    // 3. Só agora, com tudo gravado, a janela pode andar.
    if (options.advance && (mark.first || mark.reached !== null)) {
      await this.inScope(scope, (tx) => tx.execute(sql`UPDATE public.webhook_capture_state
          SET low_water = GREATEST(low_water, ${mark.reached}::timestamptz), mark_at = ${mark.open.at}::timestamptz,
              mark_transactions = ARRAY(SELECT pg_catalog.jsonb_array_elements_text(${JSON.stringify(mark.open.transactions)}::jsonb)), updated_at = pg_catalog.clock_timestamp()
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`));
    }
    return { created };
  }

  private async store(tx: DatabaseTransaction, scope: WebhookScope, planned: ReturnType<typeof plannedDeliveries>, now: Date): Promise<number> {
    if (planned.length === 0) return 0;
    const facts = [...new Map(planned.map(({ fact }) => [`${fact.sourceKind}:${fact.sourceId}`, fact])).values()]
      .sort((left, right) => `${left.sourceKind}:${left.sourceId}`.localeCompare(`${right.sourceKind}:${right.sourceId}`));
    await tx.execute(sql`INSERT INTO public.webhook_outbound_events (tenant_id, company_id, source_kind, source_id, type, area, record_id, occurred_at)
      VALUES ${sql.join(facts.map((fact) => sql`(${scope.tenantId}, ${scope.companyId}, ${fact.sourceKind}, ${fact.sourceId}, ${fact.type}, ${fact.area}, ${fact.recordId}, ${fact.occurredAt.toISOString()}::timestamptz)`), sql`, `)}
      ON CONFLICT DO NOTHING`);
    // Comando à parte: o que outro processo acabou de gravar já aparece aqui.
    const ids = new Map(rowsOf(await tx.execute(sql`SELECT id::text AS id, source_kind, source_id FROM public.webhook_outbound_events
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND source_id IN (${list(facts.map((fact) => fact.sourceId))})`))
      .map((row) => [`${String(row.source_kind)}:${String(row.source_id)}`, String(row.id)]));
    const pairs = planned.map(({ fact, endpointId, name }) => ({ eventId: ids.get(`${fact.sourceKind}:${fact.sourceId}`), endpointId, name }))
      .sort((left, right) => `${left.eventId}:${left.endpointId}`.localeCompare(`${right.eventId}:${right.endpointId}`));
    // Nasce vencida pelo relógio de quem pega a vez: com o do banco, um processo atrasado só a pegaria numa rodada seguinte.
    let created = 0;
    for (let index = 0; index < pairs.length; index += 500) {
      const values = pairs.slice(index, index + 500).map((pair) => sql`(${scope.tenantId}, ${scope.companyId}, ${pair.eventId}::uuid, ${pair.endpointId}::uuid, ${pair.name}, 'pendente', ${now.toISOString()}::timestamptz)`);
      created += rowsOf(await tx.execute(sql`INSERT INTO public.webhook_deliveries (tenant_id, company_id, event_id, endpoint_id, event_name, state, next_attempt_at)
        VALUES ${sql.join(values, sql`, `)} ON CONFLICT DO NOTHING RETURNING 1 AS n`)).length;
    }
    return created;
  }

  claim(scope: WebhookScope, now: Date): Promise<ClaimedDelivery | null> {
    const at = now.toISOString();
    return this.inScope(scope, async (tx) => {
      // Quem morreu no meio: a tentativa conta (o destino pode ter recebido) e a entrega volta para a fila, ou acaba se era a última.
      await tx.execute(sql`UPDATE public.webhook_deliveries AS d
          SET state = CASE WHEN d.attempts >= ${WEBHOOK_MAX_ATTEMPTS} THEN 'nao_entregue' ELSE 'pendente' END, next_attempt_at = CASE WHEN d.attempts >= ${WEBHOOK_MAX_ATTEMPTS} THEN NULL ELSE ${at}::timestamptz END,
              lease_token = NULL, lease_until = NULL, last_error_code = 'WEBHOOK_ATTEMPT_INTERRUPTED', updated_at = ${at}::timestamptz
        WHERE d.id IN (SELECT x.id FROM public.webhook_deliveries AS x WHERE x.tenant_id = ${scope.tenantId} AND x.company_id = ${scope.companyId} AND x.state = 'enviando' AND x.lease_until < ${at}::timestamptz
                        ORDER BY x.id FOR UPDATE SKIP LOCKED)`);
      const skipped: string[] = [];
      for (;;) {
        const [endpoint] = rowsOf(await tx.execute(sql`
          SELECT e.id::text AS id FROM public.webhook_endpoints AS e
           WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.status = 'ativo' ${skipped.length === 0 ? sql`` : sql`AND e.id::text NOT IN (${list(skipped)})`}
             AND EXISTS (SELECT 1 FROM public.webhook_deliveries AS d WHERE d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.endpoint_id = e.id AND d.state = 'pendente' AND d.next_attempt_at <= ${at}::timestamptz)
             AND NOT EXISTS (SELECT 1 FROM public.webhook_deliveries AS d WHERE d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.endpoint_id = e.id AND d.state = 'enviando')
           ORDER BY e.last_claimed_at NULLS FIRST, e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`));
        if (!endpoint) return null;
        const endpointId = String(endpoint.id);
        // Com o destino travado, confere de novo: outro processo pode ter pegado a vez entre a leitura e a trava.
        const [delivery] = rowsOf(await tx.execute(sql`
          UPDATE public.webhook_deliveries AS d
             SET state = 'enviando', attempts = d.attempts + 1, next_attempt_at = NULL, lease_token = pg_catalog.gen_random_uuid(),
                 lease_until = ${new Date(now.getTime() + WEBHOOK_LEASE_MS).toISOString()}::timestamptz, updated_at = ${at}::timestamptz
           WHERE d.id = (SELECT x.id FROM public.webhook_deliveries AS x WHERE x.tenant_id = ${scope.tenantId} AND x.company_id = ${scope.companyId} AND x.endpoint_id = ${endpointId}::uuid
                            AND x.state = 'pendente' AND x.next_attempt_at <= ${at}::timestamptz ORDER BY x.next_attempt_at, x.created_at, x.id LIMIT 1 FOR UPDATE)
             AND NOT EXISTS (SELECT 1 FROM public.webhook_deliveries AS b WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.endpoint_id = ${endpointId}::uuid AND b.state = 'enviando')
          RETURNING d.id::text AS id, d.lease_token::text AS token, d.attempts, d.event_id::text AS event_id, d.event_name`));
        if (!delivery) {
          skipped.push(endpointId);
          continue;
        }
        await tx.execute(sql`UPDATE public.webhook_endpoints SET last_claimed_at = ${at}::timestamptz WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${endpointId}::uuid`);
        const [event] = rowsOf(await tx.execute(sql`SELECT record_id, area, ${iso('occurred_at')} AS occurred_at FROM public.webhook_outbound_events
          WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${String(delivery.event_id)}::uuid`));
        const [webhook] = await this.registered(tx, scope, endpointId);
        if (!event || !webhook?.active) {
          await tx.execute(sql`UPDATE public.webhook_deliveries SET state = 'cancelada', attempts = attempts - 1, lease_token = NULL, lease_until = NULL, last_error_code = 'WEBHOOK_DESTINATION_OFF', updated_at = ${at}::timestamptz
            WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${String(delivery.id)}::uuid`);
          continue;
        }
        return { id: String(delivery.id), token: String(delivery.token), attempt: Number(delivery.attempts), eventId: String(delivery.event_id), eventName: String(delivery.event_name),
          recordId: String(event.record_id), area: event.area as WebhookArea, occurredAt: required(event.occurred_at), webhook };
      }
    });
  }

  complete(scope: WebhookScope, claim: Pick<ClaimedDelivery, 'id' | 'token'>, outcome: DeliveryOutcome, now: Date): Promise<{ applied: boolean; paused: boolean }> {
    const at = now.toISOString();
    return this.inScope(scope, async (tx) => {
      const own = sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
      // Mesma ordem de travas da vez: destino, depois entrega.
      const [endpoint] = rowsOf(await tx.execute(sql`SELECT ${ENDPOINT_COLUMNS} FROM public.webhook_endpoints AS e WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId}
        AND e.id = (SELECT d.endpoint_id FROM public.webhook_deliveries AS d WHERE d.tenant_id = e.tenant_id AND d.company_id = e.company_id AND d.id = ${claim.id}::uuid) FOR UPDATE OF e`));
      const [delivery] = rowsOf(await tx.execute(sql`SELECT attempts FROM public.webhook_deliveries WHERE ${own} AND id = ${claim.id}::uuid AND state = 'enviando' AND lease_token = ${claim.token}::uuid FOR UPDATE`));
      if (!endpoint || !delivery) return { applied: false, paused: false };
      const next = deliveryAfter(Number(delivery.attempts), outcome, now);
      await tx.execute(sql`UPDATE public.webhook_deliveries SET state = ${next.state}, attempts = ${next.attempts}, next_attempt_at = ${next.nextAttemptAt?.toISOString() ?? null}::timestamptz,
          lease_token = NULL, lease_until = NULL, last_status = ${next.status}, last_error_code = ${next.code}, delivered_at = ${next.deliveredAt?.toISOString() ?? null}::timestamptz, updated_at = ${at}::timestamptz
        WHERE ${own} AND id = ${claim.id}::uuid`);
      const state = endpointState(endpoint);
      if (outcome.kind === 'entregue') {
        await tx.execute(sql`UPDATE public.webhook_endpoints SET consecutive_failures = 0, failing_since = NULL, last_success_at = ${at}::timestamptz, updated_at = ${at}::timestamptz WHERE ${own} AND id = ${state.id}::uuid`);
      }
      if (outcome.kind !== 'falhou') return { applied: true, paused: false };
      const failures = state.consecutiveFailures + 1;
      const since = state.failingSince ?? now;
      await tx.execute(sql`UPDATE public.webhook_endpoints SET consecutive_failures = ${failures}, failing_since = ${since.toISOString()}::timestamptz, updated_at = ${at}::timestamptz WHERE ${own} AND id = ${state.id}::uuid`);
      if (state.status !== 'ativo' || !shouldPause(failures, since, next.state === 'nao_entregue', now)) return { applied: true, paused: false };
      await this.pauseIn(tx, scope, state.id, WEBHOOK_PAUSE_FAILING, now);
      return { applied: true, paused: true };
    });
  }

  private async pauseIn(tx: DatabaseTransaction, scope: WebhookScope, id: string, code: string, now: Date): Promise<void> {
    if (!this.deps.audit) throw new Error('WEBHOOK_AUDIT_REQUIRED');
    await this.setStatus(tx, scope, id, 'pausado', code, now);
    await recordAuditMaybeInForeignTransaction(this.deps.audit, this.deps.auditRequest, {
      action: 'developer.webhook.paused', resource: 'modules', recordId: id, scope, actorKind: 'system', actorId: 'sistema:webhooks',
      summary: code === WEBHOOK_PAUSE_FAILING ? 'Destino de webhook pausado: as entregas falharam seguidas vezes. Corrija o destino e retome.'
        : 'Destino de webhook pausado: quem respondia por ele não tem mais acesso à empresa. Outra pessoa precisa retomar.',
      before: { status: 'ativo' }, after: { status: 'pausado', code },
    }, tx);
  }

  pause(scope: WebhookScope, endpointId: string, code: string, now: Date): Promise<boolean> {
    return this.inScope(scope, async (tx) => {
      if (!(await this.lockWithStatus(tx, scope, endpointId, 'ativo'))) return false;
      await this.pauseIn(tx, scope, endpointId, code, now);
      return true;
    });
  }

  resume(scope: WebhookScope, endpointId: string, now: Date): Promise<boolean> {
    return this.inScope(scope, async (tx) => {
      if (!(await this.lockWithStatus(tx, scope, endpointId, 'pausado'))) return false;
      await this.setStatus(tx, scope, endpointId, 'ativo', null, now);
      await tx.execute(sql`UPDATE public.webhook_deliveries SET next_attempt_at = ${now.toISOString()}::timestamptz, updated_at = ${now.toISOString()}::timestamptz
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND endpoint_id = ${endpointId}::uuid AND state = 'pendente'`);
      return true;
    });
  }

  private async lockWithStatus(tx: DatabaseTransaction, scope: WebhookScope, id: string, status: WebhookEndpointStatus): Promise<boolean> {
    return rowsOf(await tx.execute(sql`SELECT 1 AS n FROM public.webhook_endpoints WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = ${status} FOR UPDATE`)).length === 1;
  }

  resend(scope: WebhookScope, deliveryId: string, now: Date): Promise<'ok' | 'estado' | 'nao_encontrada'> {
    return this.inScope(scope, async (tx) => {
      const [row] = rowsOf(await tx.execute(sql`SELECT state FROM public.webhook_deliveries WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${deliveryId}::uuid FOR UPDATE`));
      if (!row) return 'nao_encontrada';
      if (row.state !== 'nao_entregue') return 'estado';
      await tx.execute(sql`UPDATE public.webhook_deliveries SET state = 'pendente', attempts = 0, next_attempt_at = ${now.toISOString()}::timestamptz, updated_at = ${now.toISOString()}::timestamptz
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${deliveryId}::uuid`);
      return 'ok';
    });
  }

  list(scope: WebhookScope, filter: { state?: WebhookDeliveryState; endpointId?: string; limit?: number }): Promise<WebhookDeliveryItem[]> {
    return this.inScope(scope, async (tx) => rowsOf(await tx.execute(sql`
      SELECT d.id::text AS id, d.event_id::text AS event_id, d.endpoint_id::text AS endpoint_id, d.event_name, e.record_id, d.state, d.attempts, ${iso('d.next_attempt_at')} AS next_attempt_at,
             d.last_status, d.last_error_code, ${iso('e.occurred_at')} AS occurred_at, ${iso('d.delivered_at')} AS delivered_at, ${iso('d.created_at')} AS created_at
        FROM public.webhook_deliveries AS d JOIN public.webhook_outbound_events AS e ON e.tenant_id = d.tenant_id AND e.company_id = d.company_id AND e.id = d.event_id
       WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId}
         ${filter.state === undefined ? sql`` : sql`AND d.state = ${filter.state}`} ${filter.endpointId === undefined ? sql`` : sql`AND d.endpoint_id = ${filter.endpointId}::uuid`}
       ORDER BY d.created_at DESC, d.id LIMIT ${filter.limit ?? 100}`)).map((row) => ({
      id: String(row.id), eventId: String(row.event_id), endpointId: String(row.endpoint_id), eventName: String(row.event_name), recordId: String(row.record_id), state: row.state as WebhookDeliveryState,
      attempts: Number(row.attempts), nextAttemptAt: date(row.next_attempt_at), status: row.last_status === null ? null : Number(row.last_status), errorCode: text(row.last_error_code),
      occurredAt: required(row.occurred_at), deliveredAt: date(row.delivered_at), createdAt: required(row.created_at),
    })));
  }

  endpoints(scope: WebhookScope): Promise<WebhookEndpointState[]> {
    return this.inScope(scope, async (tx) => rowsOf(await tx.execute(sql`SELECT ${ENDPOINT_COLUMNS} FROM public.webhook_endpoints AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} ORDER BY e.id`)).map(endpointState));
  }
}

/** Empresas com destino cadastrado ou entrega aberta (só ids; papel dz23_scheduler). */
export function postgresWebhookCompanies(client: Pick<DatabaseTransaction, 'execute'>): () => Promise<WebhookScope[]> {
  return async () => rowsOf(await client.execute(sql`SELECT tenant_id, company_id FROM dz23_private.webhook_worker_companies() ORDER BY 1, 2`))
    .map((row) => ({ tenantId: String(row.tenant_id), companyId: String(row.company_id) }));
}

export async function purgeWebhooks(database: Pick<DatabaseService, 'withTenantScope'>, scope: WebhookScope, days: number, limit = 1_000): Promise<{ deliveries: number; events: number }> {
  const [row] = await database.withTenantScope(scope, async (tx) => rowsOf(await tx.execute(sql`SELECT deliveries, events FROM dz23_private.webhook_purge(${scope.tenantId}, ${scope.companyId}, ${days}::integer, ${limit}::integer)`)));
  return { deliveries: Number(row?.deliveries ?? 0), events: Number(row?.events ?? 0) };
}
