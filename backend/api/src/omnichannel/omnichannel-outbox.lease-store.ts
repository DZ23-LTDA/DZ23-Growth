import type { InboxScope } from '../inbox/index.js';
import { OMNICHANNEL_OUTBOX_MAX_ATTEMPTS } from './omnichannel.repository.js';
import type { ChannelOutboxLease, ChannelOutboxRecord } from './omnichannel.repository.js';
import type { OmnichannelOutboxLeaseStore } from './omnichannel-outbox.worker.js';

/**
 * Fila do omnichannel vista pelo papel `dz23_omnichannel_worker` (F0-D8).
 *
 * O papel não tem privilégio em tabela: tudo passa pelas funções SECURITY DEFINER da
 * migração 20261128130000 (`claim_omnichannel_outbox`, `complete_omnichannel_outbox` e
 * `omnichannel_outbox_backlog`). Esta classe só traduz o contrato do
 * `OmnichannelOutboxWorker` para essas chamadas.
 *
 * Escopo: `ALL_TENANTS_OUTBOX_SCOPE` (inquilino e empresa vazios) drena a fila de todos;
 * um escopo preenchido grava dz23.tenant_id/dz23.company_id na transação e as funções
 * só enxergam linhas desse par.
 *
 * Limites do contrato das funções: o máximo de tentativas (5), o backoff e o relógio são do
 * banco.
 *
 * F0-D8b (migração 20261128140000): com `effects` incluindo `outbound_send` a reclamação usa
 * a versão de três argumentos; sem isso, a de dois (só `inbound_received`). A falha passa por
 * fail_omnichannel_outbox, com o código estável e `permanent` (dead_letter direto), e o envio
 * conclui por complete_omnichannel_outbox_sent com o provider_message_id que a API gravou.
 *
 * F0-D8c (migração 20261128160000, DEC-52): fail_omnichannel_outbox nunca devolve à fila uma
 * linha com envio iniciado (vira incerta), e release_omnichannel_outbox devolve sem gastar
 * tentativa quando a rota interna recusou o pedido por configuração.
 */
export type SqlQueryResult<Row> = { rows: Row[] };
export type SqlQueryable = { query<Row = Record<string, unknown>>(text: string, values?: unknown[]): Promise<SqlQueryResult<Row>> };
export type SqlPoolClient = SqlQueryable & { release(): void };
export type SqlPool = SqlQueryable & { connect(): Promise<SqlPoolClient> };

export const ALL_TENANTS_OUTBOX_SCOPE: InboxScope = Object.freeze({ tenantId: '', companyId: '' });

export type OmnichannelOutboxBacklog = { backlog: number; oldestPendingSeconds: number; deadLetter: number };
export type OmnichannelOutboxEffect = ChannelOutboxRecord['effect'];

type ClaimRow = {
  id: string; tenant_id: string; company_id: string; message_id: string; effect: ChannelOutboxRecord['effect'];
  status: string; attempts: number; next_attempt_at: Date | string; lease_owner: string; lease_token: string;
  lease_expires_at: Date | string; correlation_id: string;
};
type CompleteRow = {
  id: string; tenant_id: string; company_id: string; message_id: string; effect: ChannelOutboxRecord['effect'];
  status: ChannelOutboxRecord['status']; attempts: number; next_attempt_at: Date | string; correlation_id: string; reason_code: string | null;
};

const CLAIM_SQL = 'SELECT * FROM public.claim_omnichannel_outbox($1::integer, $2::integer)';
const CLAIM_EFFECTS_SQL = 'SELECT * FROM public.claim_omnichannel_outbox($1::integer, $2::integer, $3::text[])';
const COMPLETE_SQL = 'SELECT * FROM public.complete_omnichannel_outbox($1::uuid, $2::uuid, $3::text)';
const COMPLETE_SENT_SQL = 'SELECT * FROM public.complete_omnichannel_outbox_sent($1::uuid, $2::uuid, $3::text)';
const FAIL_SQL = 'SELECT * FROM public.fail_omnichannel_outbox($1::uuid, $2::uuid, $3::text, $4::boolean)';
const BACKLOG_SQL = 'SELECT * FROM public.omnichannel_outbox_backlog()';
const RELEASE_SQL = 'SELECT * FROM public.release_omnichannel_outbox($1::uuid, $2::uuid, $3::text)';
const SETTLE_EXHAUSTED_SQL = 'SELECT public.settle_exhausted_omnichannel_outbox($1::integer, $2::text[]) AS settled';

/** F0-B7: as funções SQL usam o máximo fixo; outro valor seria ignorado em silêncio. */
function assertFixedMaxAttempts(maxAttempts: number | undefined): void {
  if (maxAttempts !== undefined && maxAttempts !== OMNICHANNEL_OUTBOX_MAX_ATTEMPTS) throw new Error('OMNICHANNEL_OUTBOX_MAX_ATTEMPTS_FIXED');
}

export class FunctionOmnichannelOutboxLeaseStore implements OmnichannelOutboxLeaseStore {
  private readonly effects: readonly OmnichannelOutboxEffect[];

  constructor(private readonly pool: SqlPool, options: { effects?: readonly OmnichannelOutboxEffect[] } = {}) {
    // F0-D8c: lista vazia é engano de configuração, não "só inbound".
    if (options.effects !== undefined && options.effects.length === 0) throw new Error('OMNICHANNEL_OUTBOX_EFFECTS_REQUIRED');
    this.effects = options.effects ?? ['inbound_received'];
  }

  async claimOutbox(input: Parameters<OmnichannelOutboxLeaseStore['claimOutbox']>[0]): Promise<ChannelOutboxLease[]> {
    assertFixedMaxAttempts(input.maxAttempts);
    // F0-D8e: o pedido pode restringir os efeitos (pausa da rota interna = só inbound_received).
    const effects = input.effects ? this.effects.filter((effect) => input.effects!.includes(effect)) : [...this.effects];
    if (effects.length === 0) return [];
    const withSend = effects.includes('outbound_send');
    const { rows } = await this.inScope(input.scope, (client) => withSend
      ? client.query<ClaimRow>(CLAIM_EFFECTS_SQL, [input.limit, input.leaseMs, effects])
      : client.query<ClaimRow>(CLAIM_SQL, [input.limit, input.leaseMs]));
    return rows.filter((row) => row.status === 'processing').map((row) => ({
      tenantId: row.tenant_id, companyId: row.company_id, id: row.id, messageId: row.message_id, effect: row.effect,
      status: 'processing' as const, attempts: row.attempts, nextAttemptAt: new Date(row.next_attempt_at),
      leaseOwner: row.lease_owner, leaseToken: row.lease_token, leaseExpiresAt: new Date(row.lease_expires_at),
      correlationId: row.correlation_id,
    }));
  }

  async completeOutbox(input: Parameters<OmnichannelOutboxLeaseStore['completeOutbox']>[0]): Promise<boolean> {
    return (await this.complete(input.scope, input.id, input.leaseToken, 'completed'))?.status === 'completed';
  }

  async renewOutbox(input: Parameters<OmnichannelOutboxLeaseStore['renewOutbox']>[0]): Promise<boolean> {
    return (await this.complete(input.scope, input.id, input.leaseToken, 'processing'))?.status === 'processing';
  }

  async completeSentOutbox(input: { scope: InboxScope; id: string; leaseToken: string; providerMessageId: string; now: Date }): Promise<boolean> {
    const { rows } = await this.inScope(input.scope, (client) => client.query<CompleteRow>(COMPLETE_SENT_SQL, [input.id, input.leaseToken, input.providerMessageId]));
    return rows[0]?.status === 'completed';
  }

  async failClaimedOutbox(input: Parameters<OmnichannelOutboxLeaseStore['failClaimedOutbox']>[0]): Promise<ChannelOutboxRecord | undefined> {
    const { rows } = await this.inScope(input.scope, (client) => client.query<CompleteRow>(FAIL_SQL, [input.id, input.leaseToken, input.reasonCode, input.permanent === true]));
    const row = rows[0];
    if (!row || (row.status !== 'pending' && row.status !== 'dead_letter')) return undefined;
    return {
      tenantId: row.tenant_id, companyId: row.company_id, id: row.id, messageId: row.message_id, effect: row.effect,
      status: row.status, attempts: row.attempts, nextAttemptAt: new Date(row.next_attempt_at), correlationId: row.correlation_id,
      ...(row.reason_code ? { reasonCode: row.reason_code } : {}),
    };
  }

  /** F0-D8c (migração 20261128160000): erro de configuração da rota; volta sem gastar tentativa. */
  async releaseClaimedOutbox(input: { scope: InboxScope; id: string; leaseToken: string; reasonCode: string; now: Date }): Promise<boolean> {
    const { rows } = await this.inScope(input.scope, (client) => client.query<CompleteRow>(RELEASE_SQL, [input.id, input.leaseToken, input.reasonCode]));
    return rows[0]?.status === 'pending';
  }

  /**
   * F0-D8f (migração 20261128230000): liquida leases esgotados sem reclamar, durante a pausa da
   * rota interna. Só efeitos que esta loja processa; o máximo de tentativas é o do banco (5).
   */
  async settleExhaustedOutbox(input: { scope: InboxScope; limit: number; maxAttempts: number; now: Date; effects: readonly OmnichannelOutboxEffect[] }): Promise<number> {
    assertFixedMaxAttempts(input.maxAttempts);
    const effects = this.effects.filter((effect) => input.effects.includes(effect));
    if (effects.length === 0) return 0;
    const { rows } = await this.inScope(input.scope, (client) => client.query<{ settled: number | string | null }>(SETTLE_EXHAUSTED_SQL, [input.limit, effects]));
    return Number(rows[0]?.settled ?? 0);
  }

  async backlog(scope: InboxScope = ALL_TENANTS_OUTBOX_SCOPE): Promise<OmnichannelOutboxBacklog> {
    const { rows } = await this.inScope(scope, (client) => client.query<{ backlog: string | number; oldest_pending_seconds: string | number; dead_letter?: string | number }>(BACKLOG_SQL));
    const row = rows[0];
    return { backlog: Number(row?.backlog ?? 0), oldestPendingSeconds: Number(row?.oldest_pending_seconds ?? 0), deadLetter: Number(row?.dead_letter ?? 0) };
  }

  private async complete(scope: InboxScope, id: string, leaseToken: string, status: 'completed' | 'processing') {
    const { rows } = await this.inScope(scope, (client) => client.query<CompleteRow>(COMPLETE_SQL, [id, leaseToken, status]));
    return rows[0];
  }

  private async inScope<T>(scope: InboxScope, work: (client: SqlQueryable) => Promise<T>): Promise<T> {
    const tenantId = scope.tenantId.trim();
    const companyId = scope.companyId.trim();
    if (!tenantId && !companyId) return work(this.pool);
    if (!tenantId || !companyId) throw new Error('OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
