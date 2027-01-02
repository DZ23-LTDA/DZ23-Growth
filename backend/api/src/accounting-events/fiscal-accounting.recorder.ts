import { sql } from 'drizzle-orm';

import { DEFAULT_BUSINESS_TIME_ZONE, businessDateOf, isBusinessTimeZone } from '../../../shared/src/business-date.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { cancellationDate, reversalDate } from '../finance/period-lock/reversal-date.js';
import { AccountingEventError } from './accounting-event.js';
import { AutoAccountingEventSink } from './accounting-event.repository.js';
import {
  dateOfInstant,
  fiscalAccountingFactId,
  fiscalCancellationAccountingEvent,
  fiscalDocumentAccountingEvent,
  fiscalModelHasAccountingEvent,
  fiscalReceivedAccountingEvent,
  fiscalTaxLinesFromSnapshot,
} from './fiscal.events.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { CancellationDateRule, ReversalDateRule } from '../finance/period-lock/reversal-date.js';
import type { AccountingEventPayload, AccountingScope } from './accounting-event.js';
import type { AccountingEventSink } from './accounting-event.repository.js';
import type { FiscalAccountingActor, FiscalDocumentFact, FiscalReceivedFact } from './fiscal.events.js';

/**
 * F4-H3: a porta que o fiscal chama NA MESMA transação em que o fato acontece (o evento e o fato andam juntos: se o
 * evento falhar, o fato é desfeito e a reconsulta tenta de novo).
 *
 *   - `onDocumentAuthorized`: a nota passou a `autorizada` (envio ou reconsulta da D4/E5) — a devolução também (E4);
 *   - `onDocumentCancelled`: a nota passou a `cancelada` com a prova do evento (E1, pedido ou reconsulta);
 *   - `onReceivedRegistered`: o XML completo da recebida foi guardado (F1).
 *
 * Repetir o fato não grava outro evento (o id do fato é estável; o log confere que é o mesmo fato). Nota cancelada sem o
 * evento da autorização (autorizada antes desta porta ser ligada) grava primeiro a autorização pelo snapshot — o mesmo
 * evento que teria sido gravado — e depois o estorno.
 */

export type FiscalAccountingRecordResult = { recorded: boolean; eventId: string | null };

/** `titleDates`: competência dos títulos da venda da nota, informada por quem conhece o financeiro (R-DIN-06). */
export type FiscalCancelledDocument = FiscalDocumentFact & { cancelledAt?: string | null; titleDates?: readonly string[] };

export interface FiscalAccountingPort {
  onDocumentAuthorized(tx: unknown, scope: AccountingScope, document: FiscalDocumentFact, actor: FiscalAccountingActor): Promise<FiscalAccountingRecordResult>;
  onDocumentCancelled(tx: unknown, scope: AccountingScope, document: FiscalCancelledDocument, actor: FiscalAccountingActor):
    Promise<FiscalAccountingRecordResult>;
  onReceivedRegistered(tx: unknown, scope: AccountingScope, received: FiscalReceivedFact, actor: FiscalAccountingActor): Promise<FiscalAccountingRecordResult>;
}

/** Snapshot do cálculo da nota (`TaxCalculationRepository.get`, C1). */
export interface FiscalCalculationReader<Tx> {
  get(tx: Tx, scope: AccountingScope, id: string): Promise<{ result: unknown } | null>;
}

/** Fuso do estabelecimento (ADR-0005): o evento leva o fuso de quem emitiu/recebeu a nota. */
export interface EstablishmentTimeZoneReader<Tx> {
  of(tx: Tx, scope: AccountingScope, establishmentId: string): Promise<string>;
}

export interface FiscalAccountingRecorderDeps<Tx> {
  calculations: FiscalCalculationReader<Tx>;
  /** Padrão: transação do Postgres → `accounting_events`; outra (app de teste) → log em memória. */
  events?: AccountingEventSink<unknown>;
  /** Padrão: transação do Postgres → `company_establishments.time_zone`; outra → o fuso padrão. */
  timeZones?: EstablishmentTimeZoneReader<Tx>;
  /** R27 DIN-1: até que dia o financeiro está fechado e o fuso da empresa. Padrão: no Postgres, a trava do mês; outra → nada fechado. */
  periods?: FinancePeriodReader<Tx>;
  now?: () => Date;
  /** Só os testes trocam; a regra que vale está em `REVERSAL_DATE_RULE`. */
  reversalDateRule?: ReversalDateRule;
  /** Só os testes trocam; a regra que vale está em `CANCELLATION_DATE_RULE`. */
  cancellationDateRule?: CancellationDateRule;
}

export interface FinancePeriodReader<Tx> {
  read(tx: Tx, scope: AccountingScope): Promise<{ closedThrough: string | null; timeZone: string }>;
}

const NONE: FiscalAccountingRecordResult = { recorded: false, eventId: null };

function isDatabaseTransaction(tx: unknown): tx is DatabaseTransaction {
  return typeof tx === 'object' && tx !== null && typeof (tx as { execute?: unknown }).execute === 'function';
}

/** Fuso do estabelecimento no Postgres (RLS da empresa da transação). */
export const postgresEstablishmentTimeZones: EstablishmentTimeZoneReader<DatabaseTransaction> = {
  async of(tx, scope, establishmentId) {
    const result = await tx.execute(sql`
      SELECT e.time_zone FROM public.company_establishments AS e
       WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.id = ${establishmentId}::uuid
    `);
    const zone = (result.rows[0] as { time_zone?: unknown } | undefined)?.time_zone;
    if (!isBusinessTimeZone(zone)) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Estabelecimento da nota sem fuso conhecido nesta empresa.');
    return zone;
  },
};

const autoTimeZones: EstablishmentTimeZoneReader<unknown> = {
  of: (tx, scope, establishmentId) => (isDatabaseTransaction(tx) ? postgresEstablishmentTimeZones.of(tx, scope, establishmentId) : Promise.resolve(DEFAULT_BUSINESS_TIME_ZONE)),
};

const autoPeriods: FinancePeriodReader<unknown> = {
  async read(tx, scope) {
    if (!isDatabaseTransaction(tx)) return { closedThrough: null, timeZone: DEFAULT_BUSINESS_TIME_ZONE };
    const result = await tx.execute(sql`SELECT dz23_private.fin_period_closed_through(${scope.tenantId}, ${scope.companyId})::text AS day`);
    return { closedThrough: (result.rows[0] as { day: string | null } | undefined)?.day ?? null, timeZone: await readCompanyTimeZone(tx, scope) };
  },
};

export class FiscalAccountingRecorder<Tx = unknown> implements FiscalAccountingPort {
  private readonly events: AccountingEventSink<unknown>;
  private readonly timeZones: EstablishmentTimeZoneReader<Tx>;
  private readonly periods: FinancePeriodReader<Tx>;

  constructor(private readonly deps: FiscalAccountingRecorderDeps<Tx>) {
    this.events = deps.events ?? new AutoAccountingEventSink();
    this.timeZones = deps.timeZones ?? (autoTimeZones as EstablishmentTimeZoneReader<Tx>);
    this.periods = deps.periods ?? (autoPeriods as FinancePeriodReader<Tx>);
  }

  async onDocumentAuthorized(tx: Tx, scope: AccountingScope, document: FiscalDocumentFact, actor: FiscalAccountingActor): Promise<FiscalAccountingRecordResult> {
    if (!fiscalModelHasAccountingEvent(document.type)) return NONE;
    const existing = await this.events.findBySource(tx, scope, 'fiscal', fiscalAccountingFactId.authorization(document.id));
    if (existing) return { recorded: false, eventId: existing.id };
    const event = await this.authorizationEvent(tx, scope, document, actor);
    return this.record(tx, event);
  }

  async onDocumentCancelled(tx: Tx, scope: AccountingScope, document: FiscalCancelledDocument, actor: FiscalAccountingActor):
    Promise<FiscalAccountingRecordResult> {
    if (!fiscalModelHasAccountingEvent(document.type)) return NONE;
    const existing = await this.events.findBySource(tx, scope, 'fiscal', fiscalAccountingFactId.cancellation(document.id));
    if (existing) return { recorded: false, eventId: existing.id };
    if (typeof document.cancelledAt !== 'string') throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Nota cancelada sem o instante do registro do cancelamento.');
    let original: AccountingEventPayload | null = await this.events.findBySource(tx, scope, 'fiscal', fiscalAccountingFactId.authorization(document.id));
    if (!original) {
      original = await this.authorizationEvent(tx, scope, document, actor);
      await this.record(tx, original);
    }
    const timeZone = await this.timeZones.of(tx, scope, document.establishmentId);
    const reversedOn = original.type === 'fiscal.document.returned'
      ? await this.reversedOn(tx, scope, original.occurredOn, dateOfInstant(document.cancelledAt, timeZone, 'Registro do cancelamento'))
      : await this.cancelledOn(tx, scope, original.occurredOn, document.titleDates ?? []);
    return this.record(tx, fiscalCancellationAccountingEvent(scope, { document, original, cancelledAt: document.cancelledAt, timeZone, actor, reversedOn }));
  }

  async onReceivedRegistered(tx: Tx, scope: AccountingScope, received: FiscalReceivedFact, actor: FiscalAccountingActor): Promise<FiscalAccountingRecordResult> {
    if (!fiscalModelHasAccountingEvent(received.model)) return NONE;
    const timeZone = await this.timeZones.of(tx, scope, received.establishmentId);
    const event = fiscalReceivedAccountingEvent(scope, { received, timeZone, actor });
    return event ? this.record(tx, event) : NONE;
  }

  /** R-DIN-06: a nota de venda cancelada sai da contabilidade pela mesma regra de data da parcela cancelada no financeiro. */
  private async cancelledOn(tx: Tx, scope: AccountingScope, originalDate: string, titleDates: readonly string[]): Promise<string> {
    const { closedThrough, timeZone } = await this.periods.read(tx, scope);
    return cancellationDate({ originalDate, titleDates, closedThrough, today: businessDateOf(this.deps.now?.() ?? new Date(), timeZone),
      ...(this.deps.cancellationDateRule ? { rule: this.deps.cancellationDateRule } : {}) });
  }

  /** R27 DIN-1: a devolução cancelada sai da contabilidade no mesmo dia em que o financeiro desfaz o efeito dela. */
  private async reversedOn(tx: Tx, scope: AccountingScope, originalDate: string, happenedOn: string): Promise<string> {
    const { closedThrough, timeZone } = await this.periods.read(tx, scope);
    return reversalDate({ originalDate, happenedOn, closedThrough, today: businessDateOf(this.deps.now?.() ?? new Date(), timeZone),
      ...(this.deps.reversalDateRule ? { rule: this.deps.reversalDateRule } : {}) });
  }

  /** O evento da autorização a partir do snapshot do cálculo gravado na nota (nunca recalculado). */
  private async authorizationEvent(tx: Tx, scope: AccountingScope, document: FiscalDocumentFact, actor: FiscalAccountingActor): Promise<AccountingEventPayload> {
    const snapshot = await this.deps.calculations.get(tx, scope, document.calculationId);
    if (!snapshot) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Snapshot do cálculo da nota não encontrado nesta empresa.');
    const timeZone = await this.timeZones.of(tx, scope, document.establishmentId);
    const event = fiscalDocumentAccountingEvent(scope, { document, taxLines: fiscalTaxLinesFromSnapshot(snapshot.result), timeZone, actor });
    if (!event) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Modelo sem evento contábil.');
    return event;
  }

  private async record(tx: Tx, event: AccountingEventPayload): Promise<FiscalAccountingRecordResult> {
    const result = await this.events.record(tx, event);
    return { recorded: result.inserted, eventId: result.id };
  }
}
