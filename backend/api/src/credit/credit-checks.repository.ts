import { and, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { boolean, integer, numeric, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { toCents } from '../../../shared/src/money.js';
import { parties } from '../parties/parties.schema.js';
import { inMemoryQueue } from '../database/transaction/in-memory-queue.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { InMemoryPartiesStore, PartyCreditStatus, PartyDocument, PartyRole, PartyScope } from '../parties/index.js';
import type { CreditProviderId, CreditRecommendation, CreditReport, CreditRiskBand } from './credit-check.port.js';

/**
 * F2-B5: tabela `credit_checks` (migração 20261202001000_f2_consultas_de_credito.sql) e a unidade de
 * trabalho da consulta de crédito (Postgres e memória com o mesmo contrato).
 *
 * Guarda só o RESUMO do relatório (sem o JSON bruto do provedor — LGPD: mínimo necessário) e a base
 * legal (proteção do crédito, LGPD art. 7º, X). O app só lê e insere: consulta feita não muda.
 */
export const creditChecks = pgTable('credit_checks', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  partyId: uuid('party_id').notNull(),
  provider: text('provider').$type<CreditProviderId>().notNull(),
  protocol: text('protocol').notNull(),
  checkedAt: timestamp('checked_at', { withTimezone: true }).notNull(),
  score: integer('score'),
  riskBand: text('risk_band').$type<CreditRiskBand>().notNull(),
  negativeCount: integer('negative_count').notNull(),
  negativeTotal: numeric('negative_total', { precision: 14, scale: 2 }).notNull(),
  protestCount: integer('protest_count').notNull(),
  protestTotal: numeric('protest_total', { precision: 14, scale: 2 }).notNull(),
  lawsuitCount: integer('lawsuit_count'),
  bankruptcy: boolean('bankruptcy'),
  recommendation: text('recommendation').$type<CreditRecommendation>().notNull(),
  legalBasis: text('legal_basis').notNull(),
  requestedBy: text('requested_by').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by').notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const CREDIT_LEGAL_BASIS = 'protecao_credito_lgpd_art7_x';

/** Consulta gravada, como a API devolve (dinheiro em centavos). */
export interface CreditCheck {
  id: string;
  partyId: string;
  provider: CreditProviderId;
  protocol: string;
  checkedAt: string;
  score: number | null;
  riskBand: CreditRiskBand;
  negativeRecords: { count: number; totalCents: number };
  protests: { count: number; totalCents: number };
  lawsuits: { count: number } | null;
  bankruptcy: boolean | null;
  recommendation: CreditRecommendation;
  legalBasis: string;
  requestedBy: string;
  createdAt: string;
}

export type NewCreditCheck = { id: string; partyId: string; report: CreditReport; requestedBy: string; idempotencyKey: string; createdAt: Date };

/** O mínimo da pessoa que a consulta precisa: decidir o acesso e mandar o documento ao provedor. */
export interface CreditParty {
  id: string;
  name: string;
  roles: PartyRole[];
  ownerId: string;
  document: PartyDocument | null;
  anonymized: boolean;
}

export interface CreditChecksStore<Tx = unknown> {
  /** Transação no escopo da empresa (RLS); o que falhar dentro desfaz tudo, auditoria junto. */
  transaction<T>(scope: PartyScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /**
   * Decide numa transação e age depois dela. `queue` põe na fila quem pedir o mesmo assunto da empresa, até a ação acabar: é o que impede a
   * segunda cobrança enquanto o provedor responde.
   */
  transactionThen<C, T>(scope: PartyScope, decide: (tx: Tx, queue: (subject: string) => Promise<void>) => Promise<C>, act: (decision: C) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Leitura fora de transação (pré-checagem de acesso da rota). */
  getParty(scope: PartyScope, partyId: string): Promise<CreditParty | null>;
  /** Trava a pessoa (FOR UPDATE): consultas da mesma pessoa entram em fila (uma cobrança por vez). */
  lockParty(tx: Tx, scope: PartyScope, partyId: string): Promise<CreditParty | null>;
  setPartyCreditStatus(tx: Tx, scope: PartyScope, partyId: string, status: Exclude<PartyCreditStatus, 'sem_consulta'>, actorId: string): Promise<void>;
  findById(tx: Tx, scope: PartyScope, id: string): Promise<CreditCheck | null>;
  /**
   * F2-FIX1: a consulta gravada com esta chave na empresa (inclusive de outra pessoa), ANTES de chamar
   * o provedor. No Postgres trava a chave (advisory lock da transação): pedidos simultâneos com a mesma
   * chave para pessoas diferentes entram em fila e só um chega ao provedor.
   */
  findByIdempotencyKey(tx: Tx, scope: PartyScope, idempotencyKey: string): Promise<CreditCheck | null>;
  /** A consulta mais nova da pessoa feita a partir de `since`. */
  latestSince(tx: Tx, scope: PartyScope, partyId: string, since: Date): Promise<CreditCheck | null>;
  insert(tx: Tx, scope: PartyScope, check: NewCreditCheck): Promise<CreditCheck>;
  list(scope: PartyScope, partyId: string, limit: number): Promise<CreditCheck[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function centsToNumeric(cents: number): string {
  if (!Number.isSafeInteger(cents) || cents < 0) throw new Error('CREDIT_CENTS_INVALID');
  return `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

function fromNew(check: NewCreditCheck): CreditCheck {
  const { report } = check;
  return {
    id: check.id,
    partyId: check.partyId,
    provider: report.provider,
    protocol: report.protocol,
    checkedAt: new Date(report.checkedAt).toISOString(),
    score: report.score,
    riskBand: report.riskBand,
    negativeRecords: { ...report.negativeRecords },
    protests: { ...report.protests },
    lawsuits: report.lawsuits ? { ...report.lawsuits } : null,
    bankruptcy: report.bankruptcy,
    recommendation: report.recommendation,
    legalBasis: CREDIT_LEGAL_BASIS,
    requestedBy: check.requestedBy,
    createdAt: check.createdAt.toISOString(),
  };
}

type CreditCheckRow = typeof creditChecks.$inferSelect;

function fromRow(row: CreditCheckRow): CreditCheck {
  return {
    id: row.id,
    partyId: row.partyId,
    provider: row.provider,
    protocol: row.protocol,
    checkedAt: row.checkedAt.toISOString(),
    score: row.score,
    riskBand: row.riskBand,
    negativeRecords: { count: row.negativeCount, totalCents: toCents(row.negativeTotal) },
    protests: { count: row.protestCount, totalCents: toCents(row.protestTotal) },
    lawsuits: row.lawsuitCount === null ? null : { count: row.lawsuitCount },
    bankruptcy: row.bankruptcy,
    recommendation: row.recommendation,
    legalBasis: row.legalBasis,
    requestedBy: row.requestedBy,
    createdAt: row.createdAt.toISOString(),
  };
}

const byScope = (scope: PartyScope) => and(eq(creditChecks.tenantId, scope.tenantId), eq(creditChecks.companyId, scope.companyId));

/* ------------------------------------------------------------------------------------------------
 * Postgres (dz23_app, RLS por empresa)
 * ---------------------------------------------------------------------------------------------- */

export function drizzleCreditChecksStore(database: DatabaseService): CreditChecksStore<DatabaseTransaction> {
  const readParty = async (tx: DatabaseTransaction, scope: PartyScope, partyId: string, lock: boolean): Promise<CreditParty | null> => {
    if (!UUID.test(partyId)) return null;
    const query = tx.select({
      id: parties.id,
      name: parties.name,
      roles: parties.roles,
      ownerId: parties.ownerId,
      documentKind: parties.documentKind,
      documentValue: parties.documentValue,
      anonymizedAt: parties.anonymizedAt,
    }).from(parties).where(and(
      eq(parties.tenantId, scope.tenantId),
      eq(parties.companyId, scope.companyId),
      eq(parties.id, partyId),
      isNull(parties.deletedAt),
    ));
    const [row] = lock ? await query.for('update') : await query;
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      roles: row.roles,
      ownerId: row.ownerId,
      document: row.documentKind && row.documentValue ? { kind: row.documentKind, value: row.documentValue } : null,
      anonymized: row.anonymizedAt !== null,
    };
  };

  return {
    transaction: (scope, work) => database.withTenantScope(scope, work),
    transactionThen: (scope, decide, act) => database.withTenantScopeThen(scope,
      (tx, hold) => decide(tx, (subject) => hold(`credit-check:${scope.tenantId}:${scope.companyId}:${subject}`, 'exclusive')), act),
    auditTransaction: (tx) => tx,
    getParty: (scope, partyId) => database.withTenantScope(scope, (tx) => readParty(tx, scope, partyId, false)),
    lockParty: (tx, scope, partyId) => readParty(tx, scope, partyId, true),
    async setPartyCreditStatus(tx, scope, partyId, status, actorId) {
      const updated = await tx.update(parties)
        .set({ creditStatus: status, updatedBy: actorId, updatedAt: sql`pg_catalog.now()` })
        .where(and(eq(parties.tenantId, scope.tenantId), eq(parties.companyId, scope.companyId), eq(parties.id, partyId), isNull(parties.deletedAt)))
        .returning({ id: parties.id });
      if (updated.length !== 1) throw new Error('CREDIT_PARTY_UPDATE_FAILED');
    },
    async findById(tx, scope, id) {
      if (!UUID.test(id)) return null;
      const [row] = await tx.select().from(creditChecks).where(and(byScope(scope), eq(creditChecks.id, id)));
      return row ? fromRow(row) : null;
    },
    async findByIdempotencyKey(tx, scope, idempotencyKey) {
      await tx.execute(sql`
        SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`credit-checks:${scope.tenantId}:${scope.companyId}:${idempotencyKey}`}, 0))
      `);
      const [row] = await tx.select().from(creditChecks).where(and(byScope(scope), eq(creditChecks.idempotencyKey, idempotencyKey)));
      return row ? fromRow(row) : null;
    },
    async latestSince(tx, scope, partyId, since) {
      const [row] = await tx.select().from(creditChecks)
        .where(and(byScope(scope), eq(creditChecks.partyId, partyId), isNull(creditChecks.deletedAt), gte(creditChecks.createdAt, since)))
        .orderBy(desc(creditChecks.createdAt), desc(creditChecks.id))
        .limit(1);
      return row ? fromRow(row) : null;
    },
    async insert(tx, scope, check) {
      const { report } = check;
      const [row] = await tx.insert(creditChecks).values({
        id: check.id,
        tenantId: scope.tenantId,
        companyId: scope.companyId,
        partyId: check.partyId,
        provider: report.provider,
        protocol: report.protocol,
        checkedAt: new Date(report.checkedAt),
        score: report.score,
        riskBand: report.riskBand,
        negativeCount: report.negativeRecords.count,
        negativeTotal: centsToNumeric(report.negativeRecords.totalCents),
        protestCount: report.protests.count,
        protestTotal: centsToNumeric(report.protests.totalCents),
        lawsuitCount: report.lawsuits ? report.lawsuits.count : null,
        bankruptcy: report.bankruptcy,
        recommendation: report.recommendation,
        legalBasis: CREDIT_LEGAL_BASIS,
        requestedBy: check.requestedBy,
        idempotencyKey: check.idempotencyKey,
        createdAt: check.createdAt,
        updatedAt: check.createdAt,
        createdBy: check.requestedBy,
        updatedBy: check.requestedBy,
      }).returning();
      return fromRow(row!);
    },
    list: (scope, partyId, limit) => database.withTenantScope(scope, async (tx) => {
      if (!UUID.test(partyId)) return [];
      const rows = await tx.select().from(creditChecks)
        .where(and(byScope(scope), eq(creditChecks.partyId, partyId), isNull(creditChecks.deletedAt)))
        .orderBy(desc(creditChecks.createdAt), desc(creditChecks.id))
        .limit(limit);
      return rows.map(fromRow);
    }),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (app de teste e desenvolvimento sem banco), sobre o repositório de pessoas em memória
 * ---------------------------------------------------------------------------------------------- */

export type InMemoryCreditChecksStore = CreditChecksStore<unknown> & {
  /** Todas as consultas gravadas (asserção de teste: nada gravado / uma cobrança só). */
  checks(): CreditCheck[];
};

type StoredCheck = { scope: PartyScope; idempotencyKey: string; check: CreditCheck };

export function inMemoryCreditChecksStore(partiesStore: InMemoryPartiesStore): InMemoryCreditChecksStore {
  let rows: StoredCheck[] = [];
  const inTurn = inMemoryQueue();
  const inScope = (row: StoredCheck, scope: PartyScope) => row.scope.tenantId === scope.tenantId && row.scope.companyId === scope.companyId;
  const toCreditParty = async (scope: PartyScope, partyId: string): Promise<CreditParty | null> => {
    const party = await partiesStore.repository.get(scope, partyId);
    if (!party) return null;
    return {
      id: party.id,
      name: party.name,
      roles: [...party.roles],
      ownerId: party.ownerId,
      document: party.document ? { ...party.document } : null,
      anonymized: party.anonymizedAt !== undefined,
    };
  };
  const newestFirst = (a: StoredCheck, b: StoredCheck) => b.check.createdAt.localeCompare(a.check.createdAt) || b.check.id.localeCompare(a.check.id);

  return {
    // A transação de pessoas em memória roda em série (como a fila da trava) e desfaz as pessoas;
    // as consultas desfazem pelo retrato tirado na entrada.
    transaction: (_scope, work) => partiesStore.transaction(_scope, async (tx) => {
      const snapshot = rows.map((row) => structuredClone(row));
      try {
        return await work(tx);
      } catch (error) {
        rows = snapshot;
        throw error;
      }
    }),
    transactionThen: (_scope, decide, act) => inTurn(async (queue) => act(await decide(undefined, queue))),
    auditTransaction: () => undefined,
    getParty: (scope, partyId) => toCreditParty(scope, partyId),
    lockParty: (_tx, scope, partyId) => toCreditParty(scope, partyId),
    async setPartyCreditStatus(tx, scope, partyId, status, actorId) {
      await partiesStore.repository.update(tx, scope, partyId, { creditStatus: status }, actorId);
    },
    async findById(_tx, scope, id) {
      const row = rows.find((item) => inScope(item, scope) && item.check.id === id);
      return row ? structuredClone(row.check) : null;
    },
    async findByIdempotencyKey(_tx, scope, idempotencyKey) {
      const row = rows.find((item) => inScope(item, scope) && item.idempotencyKey === idempotencyKey);
      return row ? structuredClone(row.check) : null;
    },
    async latestSince(_tx, scope, partyId, since) {
      const row = rows
        .filter((item) => inScope(item, scope) && item.check.partyId === partyId && Date.parse(item.check.createdAt) >= since.getTime())
        .sort(newestFirst)[0];
      return row ? structuredClone(row.check) : null;
    },
    async insert(_tx, scope, check) {
      if (rows.some((item) => item.check.id === check.id || (inScope(item, scope) && item.idempotencyKey === check.idempotencyKey))) {
        throw new Error('CREDIT_CHECK_DUPLICATE');
      }
      const stored = fromNew(check);
      rows.push({ scope: { ...scope }, idempotencyKey: check.idempotencyKey, check: stored });
      return structuredClone(stored);
    },
    async list(scope, partyId, limit) {
      return rows.filter((item) => inScope(item, scope) && item.check.partyId === partyId).sort(newestFirst).slice(0, limit).map((row) => structuredClone(row.check));
    },
    checks: () => rows.map((row) => structuredClone(row.check)),
  };
}
