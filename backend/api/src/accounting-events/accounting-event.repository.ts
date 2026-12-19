import { sql } from 'drizzle-orm';

import {
  ACCOUNTING_EVENT_TYPES,
  ACCOUNTING_REVERSAL_TARGETS,
  AccountingEventError,
  accountingFactKey,
  accountingPayloadSha256,
  validateAccountingEvent,
} from './accounting-event.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { AccountingEvent, AccountingEventPayload, AccountingEventType, AccountingScope, AccountingSourceDomain } from './accounting-event.js';

/**
 * F3-AE: gravação e leitura do log `accounting_events` (outbox na mesma transação do fato).
 *
 * - `record`: `INSERT … ON CONFLICT DO NOTHING` pela chave de origem (empresa, domínio, id do fato). Se o
 *   evento já existe, confere que é o MESMO fato (payload sem correlação e autor); diferente → erro
 *   `ACCOUNTING_EVENT_CONFLICT` (falha fechada: é bug, o fato inteiro é desfeito).
 * - `list`: leitura mínima para a F8 — por empresa, opcionalmente por competência e tipo, paginada pelo
 *   cursor `seq` (ordem de gravação). Sem rota pública (ADR-0003 §5: rota de leitura fica para a F8).
 */

export type AccountingEventRecordResult = { inserted: boolean; id: string };

export interface AccountingEventSink<Tx> {
  record(tx: Tx, event: AccountingEventPayload): Promise<AccountingEventRecordResult>;
  /** O evento do fato, se já gravado (para ligar um estorno ao original). */
  findBySource(tx: Tx, scope: AccountingScope, domain: AccountingSourceDomain, sourceEventId: string): Promise<AccountingEvent | null>;
}

export type AccountingEventListFilter = {
  competence?: string;
  types?: readonly AccountingEventType[];
  /**
   * Cursor: só eventos com `seq` maior (texto de um bigint). Consumidor que GUARDA o cursor não pode andar além do limite seguro
   * (`event-cursor.ts`, FIX-O17): um `seq` menor de transação ainda aberta aparece depois de um maior.
   */
  afterSeq?: string;
  /** 1 a 500 (padrão 100). */
  limit?: number;
};

export type AccountingEventPage = { items: AccountingEvent[]; nextAfterSeq: string | null };

export interface AccountingEventReader<Tx> {
  list(tx: Tx, scope: AccountingScope, filter?: AccountingEventListFilter): Promise<AccountingEventPage>;
  findBySource(tx: Tx, scope: AccountingScope, domain: AccountingSourceDomain, sourceEventId: string): Promise<AccountingEvent | null>;
}

const MAX_PAGE = 500;
const DEFAULT_PAGE = 100;

function pageSize(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_PAGE;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', `Página: de 1 a ${MAX_PAGE} eventos.`);
  return limit;
}

function cursorOf(afterSeq: string | undefined): bigint {
  if (afterSeq === undefined) return 0n;
  if (typeof afterSeq !== 'string' || !/^\d{1,19}$/u.test(afterSeq)) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Cursor: número inteiro (seq).');
  return BigInt(afterSeq);
}

function typesFilter(types: readonly AccountingEventType[] | undefined): string | null {
  if (!types || types.length === 0) return null;
  if (types.length > ACCOUNTING_EVENT_TYPES.length || types.some((type) => !(ACCOUNTING_EVENT_TYPES as readonly string[]).includes(type))) {
    throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Tipos: só os do catálogo.');
  }
  return `{${types.join(',')}}`;
}

function competenceFilter(competence: string | undefined): string | null {
  if (competence === undefined) return null;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(competence)) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Competência: AAAA-MM.');
  return competence;
}

const conflict = () => new AccountingEventError('ACCOUNTING_EVENT_CONFLICT',
  'Evento contábil repetido com conteúdo diferente para o mesmo fato: a operação foi desfeita. Avise o suporte (é defeito, não dado do usuário).');

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type EventRow = { seq: string; payload: AccountingEventPayload; recorded_at: string | Date; payload_sha256: string };

function fromRow(row: EventRow): AccountingEvent {
  const recordedAt = row.recorded_at instanceof Date ? row.recorded_at.toISOString() : new Date(row.recorded_at).toISOString();
  return { ...row.payload, seq: String(row.seq), recordedAt, payloadSha256: row.payload_sha256 };
}

export class PostgresAccountingEventRepository implements AccountingEventSink<DatabaseTransaction>, AccountingEventReader<DatabaseTransaction> {
  async record(tx: DatabaseTransaction, event: AccountingEventPayload): Promise<AccountingEventRecordResult> {
    validateAccountingEvent(event);
    const sha = accountingPayloadSha256(event);
    const inserted = await tx.execute(sql`
      INSERT INTO public.accounting_events (id, tenant_id, company_id, establishment_id, event_type, type_version, schema_version, occurred_on, competence,
                                            timezone, source_domain, source_entity, source_entity_id, source_event_id, direction, currency, total_cents,
                                            payload, payload_sha256, reversal_of, correlation_id, causation_id, actor_id, actor_kind, created_by)
      VALUES (${event.id}::uuid, ${event.tenantId}, ${event.companyId}, ${event.establishmentId}, ${event.type}, ${event.typeVersion}, ${event.schemaVersion},
              ${event.occurredOn}::date, ${event.competence}, ${event.timezone}, ${event.source.domain}, ${event.source.entity}, ${event.source.entityId},
              ${event.source.eventId}, ${event.direction}, ${event.currency}, ${event.totalCents}, ${JSON.stringify(event)}::jsonb, ${sha},
              ${event.reversalOf}::uuid, ${event.correlation.correlationId}, ${event.correlation.causationId}, ${event.audit.actorId}, ${event.audit.actorKind},
              ${event.audit.actorId})
      ON CONFLICT ON CONSTRAINT accounting_events_source_key DO NOTHING
      RETURNING id::text AS id
    `);
    if (inserted.rows.length > 0) return { inserted: true, id: event.id };
    const existing = await this.findBySource(tx, event, event.source.domain, event.source.eventId);
    if (!existing || existing.id !== event.id || accountingFactKey(existing) !== accountingFactKey(event)) throw conflict();
    return { inserted: false, id: existing.id };
  }

  async list(tx: DatabaseTransaction, scope: AccountingScope, filter: AccountingEventListFilter = {}): Promise<AccountingEventPage> {
    const limit = pageSize(filter.limit);
    const after = cursorOf(filter.afterSeq);
    const competence = competenceFilter(filter.competence);
    const types = typesFilter(filter.types);
    const result = await tx.execute(sql`
      SELECT e.seq::text AS seq, e.payload, e.recorded_at, e.payload_sha256
        FROM public.accounting_events AS e
       WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.seq > ${after.toString()}::bigint
         AND (${competence}::text IS NULL OR e.competence = ${competence}::text)
         AND (${types}::text[] IS NULL OR e.event_type = ANY (${types}::text[]))
       ORDER BY e.seq
       LIMIT ${limit + 1}
    `);
    const rows = (result.rows as EventRow[]).map(fromRow);
    const items = rows.slice(0, limit);
    return { items, nextAfterSeq: rows.length > limit ? items[items.length - 1]!.seq : null };
  }

  async findBySource(tx: DatabaseTransaction, scope: AccountingScope, domain: AccountingSourceDomain, sourceEventId: string): Promise<AccountingEvent | null> {
    const result = await tx.execute(sql`
      SELECT e.seq::text AS seq, e.payload, e.recorded_at, e.payload_sha256
        FROM public.accounting_events AS e
       WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.source_domain = ${domain} AND e.source_event_id = ${sourceEventId}
       LIMIT 1
    `);
    const row = result.rows[0] as EventRow | undefined;
    return row ? fromRow(row) : null;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Memória (app de teste): as mesmas regras de unicidade, imutabilidade e conferência
 * ---------------------------------------------------------------------------------------------- */

export class InMemoryAccountingEventStore implements AccountingEventSink<unknown>, AccountingEventReader<unknown> {
  private readonly events: AccountingEvent[] = [];
  private seq = 0n;

  constructor(private readonly now: () => Date = () => new Date()) {}

  async record(_tx: unknown, event: AccountingEventPayload): Promise<AccountingEventRecordResult> {
    validateAccountingEvent(event);
    const existing = this.events.find((row) => row.tenantId === event.tenantId && row.companyId === event.companyId && row.source.domain === event.source.domain
      && row.source.eventId === event.source.eventId);
    if (existing) {
      if (existing.id !== event.id || accountingFactKey(existing) !== accountingFactKey(event)) throw conflict();
      return { inserted: false, id: existing.id };
    }
    if (event.reversalOf !== null) {
      const original = this.events.find((row) => row.id === event.reversalOf && row.tenantId === event.tenantId && row.companyId === event.companyId);
      if (!original) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Estorno de evento que não existe nesta empresa.');
      if (original.reversalOf !== null) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Estorno não se estorna.');
      // F4-H3: o original precisa ser do tipo que este estorno desfaz (o gatilho do banco confere igual).
      if (!(ACCOUNTING_REVERSAL_TARGETS[event.type] ?? []).includes(original.type)) {
        throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', `Estorno ${event.type} não desfaz evento do tipo ${original.type}.`);
      }
      // F5-H1: um estorno por evento, menos no estoque — a operação do estoque se estorna em partes (um movimento de cada vez; o
      // razão garante um estorno por movimento). O banco faz igual (índice accounting_events_one_reversal_key, 20261213001100).
      if (event.source.domain !== 'inventory' && this.events.some((row) => row.reversalOf === event.reversalOf)) {
        throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Evento já estornado.');
      }
    }
    this.seq += 1n;
    const stored: AccountingEvent = Object.freeze({ ...structuredClone(event), seq: this.seq.toString(), recordedAt: this.now().toISOString(),
      payloadSha256: accountingPayloadSha256(event) });
    this.events.push(stored);
    return { inserted: true, id: event.id };
  }

  async list(_tx: unknown, scope: AccountingScope, filter: AccountingEventListFilter = {}): Promise<AccountingEventPage> {
    const limit = pageSize(filter.limit);
    const after = cursorOf(filter.afterSeq);
    const competence = competenceFilter(filter.competence);
    typesFilter(filter.types);
    const rows = this.events.filter((row) => row.tenantId === scope.tenantId && row.companyId === scope.companyId && BigInt(row.seq) > after
      && (competence === null || row.competence === competence) && (!filter.types?.length || filter.types.includes(row.type)));
    const items = rows.slice(0, limit).map((row) => structuredClone(row));
    return { items, nextAfterSeq: rows.length > limit ? items[items.length - 1]!.seq : null };
  }

  async findBySource(_tx: unknown, scope: AccountingScope, domain: AccountingSourceDomain, sourceEventId: string): Promise<AccountingEvent | null> {
    const row = this.events.find((event) => event.tenantId === scope.tenantId && event.companyId === scope.companyId && event.source.domain === domain
      && event.source.eventId === sourceEventId);
    return row ? structuredClone(row) : null;
  }

  /** Todos os eventos da empresa, na ordem (para os testes). */
  all(scope: AccountingScope): AccountingEvent[] {
    return this.events.filter((row) => row.tenantId === scope.tenantId && row.companyId === scope.companyId).map((row) => structuredClone(row));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Destino automático pela transação
 * ---------------------------------------------------------------------------------------------- */

function isDatabaseTransaction(tx: unknown): tx is DatabaseTransaction {
  return typeof tx === 'object' && tx !== null && typeof (tx as { execute?: unknown }).execute === 'function';
}

/**
 * Destino padrão quando quem monta o serviço não escolheu um: transação do Postgres → tabela
 * `accounting_events` (sempre; nenhum fato real fica sem evento); qualquer outra (app de teste em memória)
 * → um log em memória desta instância.
 */
export class AutoAccountingEventSink implements AccountingEventSink<unknown> {
  readonly postgres = new PostgresAccountingEventRepository();
  readonly memory: InMemoryAccountingEventStore;

  constructor(now?: () => Date) {
    this.memory = new InMemoryAccountingEventStore(now);
  }

  record(tx: unknown, event: AccountingEventPayload): Promise<AccountingEventRecordResult> {
    return isDatabaseTransaction(tx) ? this.postgres.record(tx, event) : this.memory.record(tx, event);
  }

  findBySource(tx: unknown, scope: AccountingScope, domain: AccountingSourceDomain, sourceEventId: string): Promise<AccountingEvent | null> {
    return isDatabaseTransaction(tx) ? this.postgres.findBySource(tx, scope, domain, sourceEventId) : this.memory.findBySource(tx, scope, domain, sourceEventId);
  }
}
