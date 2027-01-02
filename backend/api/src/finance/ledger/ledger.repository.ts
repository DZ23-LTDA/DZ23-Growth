import { and, asc, eq, inArray, sql } from 'drizzle-orm';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { businessToday } from '../../../../shared/src/finance.js';
import { readCompanyTimeZone } from '../../companies/business-time-zone.js';

import {
  finAllocations,
  finDocumentAttachments,
  finDocuments,
  finInstallments,
  finLedgerEntries,
  finRenegotiationItems,
  finRenegotiations,
  finSettlements,
  finTransfers,
} from './ledger.schema.js';
import {
  assertLateFactAmount,
  FINANCE_LEDGER_ERRORS,
  FinanceLedgerError,
  competenceRange,
  isLedgerUuid,
  normalizeTitleFilter,
  openCentsOf,
  overdueCutoff,
  searchNormalize,
  validateAllocations,
  validateAttachment,
  validateDocumentPatch,
  validateEntry,
  validateInstallmentPatch,
  validateNewDocument,
  validateRenegotiation,
  validateSettlement,
  validateTransfer,
} from './ledger.types.js';

import type { SQL } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinAttachmentDbRow, FinDocumentDbRow, FinInstallmentDbRow, FinLedgerEntryDbRow, FinSettlementDbRow, FinTransferDbRow } from './ledger.schema.js';
import type {
  AttachmentRow,
  DocumentAggregate,
  DocumentPatch,
  DocumentRow,
  EntryFilter,
  FinanceLedgerErrorCode,
  FinanceScope,
  IdempotencyKind,
  InstallmentPatch,
  InstallmentRow,
  LateFactRef,
  LedgerEntryRow,
  NewAllocation,
  NewAttachment,
  NewDocument,
  NewInstallment,
  NewLateFact,
  StoredLateFact,
  NewLedgerEntry,
  NewRenegotiation,
  NewRenegotiationItem,
  NewSettlement,
  NewTransfer,
  RenegotiationRow,
  SettlementRow,
  SettlementSource,
  TitleFilter,
  TitleList,
  TitleRow,
  TitleVisibility,
  TransferListFilter,
  TransferListRow,
  TransferRow,
} from './ledger.types.js';
import type { FinanceOrigin } from '../../../../shared/src/finance.js';

/**
 * F3-B2: repositório de títulos e razão. Roda na transação de quem chama (já no escopo da empresa:
 * `withTenantScope`); toda leitura filtra pela empresa e o RLS confere de novo. Confere os dados antes de
 * gravar (erro claro, com código) e o banco confere outra vez (gatilhos, únicos, FK compostas e a soma
 * do rateio/parcelas no COMMIT). Recusa do banco vira `FinanceLedgerError` com o mesmo código.
 * Quem decide regra de negócio (juros, travas por origem, escopo do ator, razão de cada operação) é o
 * serviço (B3); aqui ficam as invariantes que nunca podem quebrar.
 */
export interface FinanceLedgerRepository<Tx = DatabaseTransaction> {
  /** Documento, rateio e parcelas; soma e tipo conferidos aqui e no banco (conferência adiada forçada no fim). */
  insertDocument(tx: Tx, scope: FinanceScope, doc: NewDocument, allocations: NewAllocation[], installments: NewInstallment[]): Promise<void>;
  /** `SELECT … FOR UPDATE` das parcelas da empresa, na ordem do id (evita impasse entre duas baixas). */
  lockInstallments(tx: Tx, scope: FinanceScope, ids: string[]): Promise<InstallmentRow[]>;
  /**
   * FIX-F6-RISCO: trava os TÍTULOS (na ordem do id) para a conta que depende do título inteiro: rateio acumulado, situação
   * do título, "sem baixa". Ordem de travas do financeiro: parcelas → títulos → contas. Quem chama relê o título depois.
   */
  lockDocuments(tx: Tx, scope: FinanceScope, ids: readonly string[]): Promise<void>;
  /** F3-FIX6: as mesmas parcelas SEM trava (telas e conferências de leitura não seguram a linha de quem baixa). */
  readInstallments(tx: Tx, scope: FinanceScope, ids: string[]): Promise<InstallmentRow[]>;
  /** Baixa ou estorno; o banco recalcula o pago e a situação da parcela na mesma transação. */
  insertSettlement(tx: Tx, scope: FinanceScope, row: NewSettlement): Promise<void>;
  insertEntries(tx: Tx, scope: FinanceScope, rows: NewLedgerEntry[]): Promise<void>;
  insertTransfer(tx: Tx, scope: FinanceScope, row: NewTransfer): Promise<void>;
  insertRenegotiation(tx: Tx, scope: FinanceScope, row: NewRenegotiation, items: NewRenegotiationItem[]): Promise<void>;
  insertAttachment(tx: Tx, scope: FinanceScope, row: NewAttachment): Promise<void>;
  /** `true` se apagou (anexo desta empresa). */
  deleteAttachment(tx: Tx, scope: FinanceScope, id: string): Promise<boolean>;
  /** Documento com rateio, parcelas, baixas e anexos; `null` se não for desta empresa. */
  findDocument(tx: Tx, scope: FinanceScope, id: string): Promise<DocumentAggregate | null>;
  /** Os mesmos dados de `findDocument` para vários títulos, com o mesmo número de consultas que um só. Chave: id em minúsculas. */
  findDocuments(tx: Tx, scope: FinanceScope, ids: readonly string[]): Promise<Map<string, DocumentAggregate>>;
  findSettlement(tx: Tx, scope: FinanceScope, id: string): Promise<SettlementRow | null>;
  /**
   * F3-FIX16 (M2): a baixa está ligada a uma conciliação ATIVA (linha do extrato conciliada, sem desfazer)? Opcional:
   * repositório sem conciliação → nunca (o banco confere de novo no estorno: SETTLEMENT_RECONCILED).
   */
  settlementReconciled?(tx: Tx, scope: FinanceScope, settlementId: string): Promise<boolean>;
  /** F4-H4: baixas (e estornos) de uma fonte e referência (as retenções e a devolução de uma nota), na ordem de gravação. */
  listSettlementsBySource(tx: Tx, scope: FinanceScope, source: SettlementSource, sourceRef: string): Promise<SettlementRow[]>;
  /** F4-H4: títulos desta empresa de uma das origens com esta referência (ex.: a venda de uma nota), mais antigo primeiro. */
  findDocumentsByOrigin(tx: Tx, scope: FinanceScope, origins: readonly FinanceOrigin[], originRef: string): Promise<string[]>;
  findTransfer(tx: Tx, scope: FinanceScope, id: string): Promise<TransferRow | null>;
  /** F3-FIX2: renegociação desta empresa com as parcelas originais (replay da chave); `null` se não for dela. */
  findRenegotiation(tx: Tx, scope: FinanceScope, id: string): Promise<RenegotiationRow | null>;
  findByIdempotencyKey(tx: Tx, scope: FinanceScope, kind: IdempotencyKind, key: string): Promise<string | null>;
  /** Chave de envio → id do título, para várias chaves de uma vez (só as que existem nesta empresa). */
  findDocumentsByIdempotencyKey(tx: Tx, scope: FinanceScope, keys: readonly string[]): Promise<Map<string, string>>;
  listTitles(tx: Tx, scope: FinanceScope, filter: TitleFilter, visibility: TitleVisibility): Promise<TitleList>;
  listEntries(tx: Tx, scope: FinanceScope, filter: EntryFilter): Promise<LedgerEntryRow[]>;
  /** F3-FIX11: transferências originais (mais nova primeiro), com o estorno; as duas pontas no escopo de contas. */
  listTransfers(tx: Tx, scope: FinanceScope, filter: TransferListFilter): Promise<{ items: TransferListRow[]; total: number }>;
  updateInstallment(tx: Tx, scope: FinanceScope, id: string, patch: InstallmentPatch): Promise<void>;
  updateDocument(tx: Tx, scope: FinanceScope, id: string, patch: DocumentPatch): Promise<void>;
  /**
   * R27 DIN-1: até que dia o financeiro está fechado (`null` = nada). Quem lê para gravar segura o fechamento até o fim da transação.
   */
  closedThrough(tx: Tx, scope: FinanceScope): Promise<string | null>;
  /** R27 DIN-1: pendência do fato de mês fechado; a repetição do mesmo fato não cria outra. */
  insertLateFact(tx: Tx, scope: FinanceScope, fact: NewLateFact): Promise<void>;
  findLateFact(tx: Tx, scope: FinanceScope, ref: LateFactRef): Promise<StoredLateFact | null>;
  /** `false` se não há pendência aberta deste fato. */
  resolveLateFact(tx: Tx, scope: FinanceScope, ref: LateFactRef, input: { resolvedBy: string; note: string }): Promise<boolean>;
  /** A pendência da linha do extrato volta para a lista. `false` se a linha não tem pendência resolvida. */
  reopenStatementLine(tx: Tx, scope: FinanceScope, lineId: string): Promise<boolean>;
}

/** Uma pendência por fato e tipo. */
export const lateFactId = (scope: FinanceScope, fact: LateFactRef) =>
  deterministicUuid('dz23:fin-late-fact:v1', [scope.tenantId, scope.companyId, fact.subjectKind, fact.subjectId.toLowerCase(),
    ...(fact.kind === undefined || fact.kind === 'fato_atrasado' ? [] : [fact.kind])]);

// ---- Recusa do banco → erro do domínio ------------------------------------------------------------

type PgErrorLike = { code?: string; constraint?: string; hint?: string; detail?: string; message?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const UNIQUE_ERRORS: Record<string, FinanceLedgerErrorCode> = {
  fin_documents_origin_key: 'FINANCE_DUPLICATE_SOURCE',
  fin_documents_renegotiation_key: 'FINANCE_DUPLICATE_SOURCE',
  fin_settlements_source_key: 'FINANCE_DUPLICATE_SOURCE',
  fin_documents_idempotency_key: 'FINANCE_IDEMPOTENCY_CONFLICT',
  fin_settlements_idempotency_key: 'FINANCE_IDEMPOTENCY_CONFLICT',
  fin_transfers_idempotency_key: 'FINANCE_IDEMPOTENCY_CONFLICT',
  fin_renegotiations_idempotency_key: 'FINANCE_IDEMPOTENCY_CONFLICT',
  fin_settlements_reversal_of_key: 'SETTLEMENT_ALREADY_REVERSED',
  fin_ledger_entries_reversal_of_key: 'FINANCE_ENTRY_ALREADY_REVERSED',
  fin_transfers_reversal_of_key: 'FINANCE_TRANSFER_ALREADY_REVERSED',
  fin_renegotiation_items_installment_key: 'FINANCE_INSTALLMENT_ALREADY_RENEGOTIATED',
};

/** Recusa do banco (corrida, gravação fora do repositório ou conferência adiada) → `FinanceLedgerError`. */
export function translateFinanceLedgerError(error: unknown): unknown {
  if (error instanceof FinanceLedgerError) return error;
  const failure = pgError(error);
  if (!failure) return error;
  const hinted = failure.hint?.startsWith('DZ23_') ? failure.hint.slice('DZ23_'.length) : undefined;
  // F3-FIX16: a trava do pagamento agendado diz o número do lote no DETAIL (texto do próprio banco, em pt-BR).
  if (hinted === 'INSTALLMENT_IN_SCHEDULED_PAYMENT' && typeof failure.detail === 'string' && /^Esta parcela está [^\n]{10,200}$/u.test(failure.detail)) {
    return new FinanceLedgerError('INSTALLMENT_IN_SCHEDULED_PAYMENT', failure.detail);
  }
  // R27 DIN-1: a trava do mês diz no DETAIL até que dia está fechado (texto do próprio banco).
  if (hinted === 'FINANCE_PERIOD_CLOSED' && typeof failure.detail === 'string' && /^O financeiro está fechado até [^\n]{10,200}$/u.test(failure.detail)) {
    return new FinanceLedgerError('FINANCE_PERIOD_CLOSED', failure.detail);
  }
  if (hinted && hinted in FINANCE_LEDGER_ERRORS) return new FinanceLedgerError(hinted as FinanceLedgerErrorCode);
  if (failure.code === '23505') return new FinanceLedgerError(UNIQUE_ERRORS[failure.constraint ?? ''] ?? 'FINANCE_DUPLICATE_SOURCE');
  if (failure.code === '23503') return new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
  if (failure.code === '23514' || failure.code === '23502' || failure.code === '22P02' || failure.code === '22007' || failure.code === '22008') {
    return new FinanceLedgerError('FINANCE_LEDGER_INVALID');
  }
  return error;
}

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw translateFinanceLedgerError(error);
  }
}

// ---- Linhas -------------------------------------------------------------------------------------

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
const isoOrNull = (value: Date | string | null) => (value === null ? null : iso(value));
const lower = (id: string) => id.toLowerCase();

function toDocument(row: FinDocumentDbRow): DocumentRow {
  return { id: row.id, direction: row.direction, partyId: row.partyId, description: row.description, documentNumber: row.documentNumber,
    competenceDate: row.competenceDate, origin: row.origin, originRef: row.originRef, totalCents: row.totalCents, installmentsCount: row.installmentsCount,
    fineBp: row.fineBp, interestMonthlyBp: row.interestMonthlyBp, status: row.status, renegotiationId: row.renegotiationId, ownerId: row.ownerId,
    notes: row.notes, idempotencyKey: row.idempotencyKey, legacySource: row.legacySource, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
    createdBy: row.createdBy, updatedBy: row.updatedBy };
}

function toInstallment(row: FinInstallmentDbRow): InstallmentRow {
  return { id: row.id, documentId: row.documentId, number: row.number, dueDate: row.dueDate, amountCents: row.amountCents,
    discountCents: row.discountCents, discountUntil: row.discountUntil, status: row.status, paidCents: row.paidCents,
    openCents: openCentsOf(row), expectedBankAccountId: row.expectedBankAccountId, paymentMethod: row.paymentMethod, ownerId: row.ownerId,
    dunningPaused: row.dunningPaused, cancelledAt: isoOrNull(row.cancelledAt), cancelReason: row.cancelReason, legacySource: row.legacySource,
    createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt), createdBy: row.createdBy, updatedBy: row.updatedBy };
}

function toSettlement(row: FinSettlementDbRow): SettlementRow {
  return { id: row.id, installmentId: row.installmentId, kind: row.kind, reversalOf: row.reversalOf, paidOn: row.paidOn, bankAccountId: row.bankAccountId,
    principalCents: row.principalCents, fineCents: row.fineCents, interestCents: row.interestCents, discountCents: row.discountCents,
    totalCents: row.totalCents, method: row.method, source: row.source, sourceRef: row.sourceRef, idempotencyKey: row.idempotencyKey, reason: row.reason,
    createdAt: iso(row.createdAt), createdBy: row.createdBy, ownFineCents: row.ownFineCents ?? null, ownInterestCents: row.ownInterestCents ?? null,
    chargesRoundingRule: row.chargesRoundingRule ?? null };
}

function toTransfer(row: FinTransferDbRow): TransferRow {
  return { id: row.id, fromAccountId: row.fromAccountId, toAccountId: row.toAccountId, amountCents: row.amountCents, transferDate: row.transferDate,
    description: row.description, reversalOf: row.reversalOf, reason: row.reason, idempotencyKey: row.idempotencyKey, createdAt: iso(row.createdAt),
    createdBy: row.createdBy };
}

function toEntry(row: FinLedgerEntryDbRow): LedgerEntryRow {
  return { id: row.id, basis: row.basis, entryDate: row.entryDate, competence: row.competence, amountCents: row.amountCents, categoryId: row.categoryId,
    costCenterId: row.costCenterId, bankAccountId: row.bankAccountId, partyId: row.partyId, documentId: row.documentId, installmentId: row.installmentId,
    settlementId: row.settlementId, transferId: row.transferId, reversalOf: row.reversalOf, sourceKind: row.sourceKind, description: row.description,
    createdAt: iso(row.createdAt), createdBy: row.createdBy };
}

function toAttachment(row: FinAttachmentDbRow): AttachmentRow {
  return { id: row.id, documentId: row.documentId, storageKey: row.storageKey, fileName: row.fileName, mime: row.mime, sizeBytes: row.sizeBytes,
    createdAt: iso(row.createdAt), createdBy: row.createdBy };
}

/** Lista de uuids já conferidos → literal de array do Postgres (`{a,b}`). */
const uuidArray = (ids: readonly string[]) => `{${ids.map(lower).join(',')}}`;
/** Texto de busca com `%`, `_` e `\` escapados para LIKE. */
const likePattern = (value: string) => `%${searchNormalize(value).replace(/[\\%_]/gu, (char) => `\\${char}`)}%`;

type TitleDbRow = {
  installment_id: string; document_id: string; direction: TitleRow['direction']; number: number; installments_count: number; party_id: string | null;
  party_name: string | null; description: string; document_number: string | null; competence_date: string; due_date: string; amount_cents: string;
  discount_cents: string; discount_until: string | null; paid_cents: string; status: TitleRow['status']; origin: TitleRow['origin']; origin_ref: string | null;
  document_status: TitleRow['documentStatus']; owner_id: string; expected_bank_account_id: string | null; payment_method: TitleRow['paymentMethod'];
  dunning_paused: boolean; category_ids: string[]; cost_center_ids: string[]; document_created_at: string; paid_on: string | null;
};

export class DrizzleFinanceLedgerRepository implements FinanceLedgerRepository<DatabaseTransaction> {
  /** F4-H5 (F3 B1): fuso de negócio da empresa (o "hoje" do Início). */
  businessTimeZone(tx: DatabaseTransaction, scope: FinanceScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async insertDocument(tx: DatabaseTransaction, scope: FinanceScope, doc: NewDocument, allocations: NewAllocation[], installments: NewInstallment[]): Promise<void> {
    validateNewDocument(doc, allocations, installments);
    const base = { tenantId: scope.tenantId, companyId: scope.companyId };
    await guarded(async () => {
      await tx.insert(finDocuments).values({ ...base, id: doc.id, direction: doc.direction, partyId: doc.partyId, description: doc.description,
        documentNumber: doc.documentNumber, competenceDate: doc.competenceDate, origin: doc.origin, originRef: doc.originRef, totalCents: doc.totalCents,
        installmentsCount: doc.installmentsCount, fineBp: doc.fineBp, interestMonthlyBp: doc.interestMonthlyBp, status: doc.status ?? 'ativo',
        renegotiationId: doc.renegotiationId, ownerId: doc.ownerId, notes: doc.notes, idempotencyKey: doc.idempotencyKey,
        legacySource: doc.legacySource ?? null, createdBy: doc.createdBy, updatedBy: doc.createdBy });
      await tx.insert(finAllocations).values(allocations.map((allocation) => ({ ...base, documentId: doc.id, line: allocation.line,
        categoryId: allocation.categoryId, costCenterId: allocation.costCenterId, amountCents: allocation.amountCents, createdBy: doc.createdBy })));
      await tx.insert(finInstallments).values(installments.map((installment) => ({ ...base, id: installment.id, documentId: doc.id,
        number: installment.number, dueDate: installment.dueDate, amountCents: installment.amountCents, discountCents: installment.discountCents ?? 0,
        discountUntil: installment.discountUntil ?? null, expectedBankAccountId: installment.expectedBankAccountId ?? null,
        paymentMethod: installment.paymentMethod ?? null, ownerId: installment.ownerId, legacySource: installment.legacySource ?? null,
        createdBy: installment.createdBy, updatedBy: installment.createdBy })));
      await this.checkBalanceNow(tx);
    });
  }

  /** Antecipa a conferência adiada (soma e tipo do rateio, soma das parcelas) para o erro sair aqui, com código. */
  private async checkBalanceNow(tx: DatabaseTransaction): Promise<void> {
    await tx.execute(sql`SET CONSTRAINTS public.trg_fin_documents_balance, public.trg_fin_allocations_balance, public.trg_fin_installments_balance IMMEDIATE`);
    await tx.execute(sql`SET CONSTRAINTS public.trg_fin_documents_balance, public.trg_fin_allocations_balance, public.trg_fin_installments_balance DEFERRED`);
  }

  async lockInstallments(tx: DatabaseTransaction, scope: FinanceScope, ids: string[]): Promise<InstallmentRow[]> {
    return this.selectInstallments(tx, scope, ids, true);
  }

  async lockDocuments(tx: DatabaseTransaction, scope: FinanceScope, ids: readonly string[]): Promise<void> {
    const wanted = [...new Set(ids.filter(isLedgerUuid).map(lower))];
    if (wanted.length === 0) return;
    // NO KEY UPDATE: espera outra escrita do título, mas não a chave estrangeira de quem só o referencia.
    await tx.select({ id: finDocuments.id }).from(finDocuments).where(and(
      eq(finDocuments.tenantId, scope.tenantId), eq(finDocuments.companyId, scope.companyId), inArray(finDocuments.id, wanted),
    )).orderBy(asc(finDocuments.id)).for('no key update');
  }

  async readInstallments(tx: DatabaseTransaction, scope: FinanceScope, ids: string[]): Promise<InstallmentRow[]> {
    return this.selectInstallments(tx, scope, ids, false);
  }

  private async selectInstallments(tx: DatabaseTransaction, scope: FinanceScope, ids: string[], lock: boolean): Promise<InstallmentRow[]> {
    const wanted = [...new Set(ids.filter(isLedgerUuid).map(lower))];
    if (wanted.length === 0) return [];
    const query = tx.select().from(finInstallments).where(and(
      eq(finInstallments.tenantId, scope.tenantId), eq(finInstallments.companyId, scope.companyId), inArray(finInstallments.id, wanted),
    )).orderBy(asc(finInstallments.id));
    const rows = lock ? await query.for('update') : await query;
    return rows.map(toInstallment);
  }

  async insertSettlement(tx: DatabaseTransaction, scope: FinanceScope, row: NewSettlement): Promise<void> {
    validateSettlement(row);
    await guarded(() => tx.insert(finSettlements).values({ ...row, tenantId: scope.tenantId, companyId: scope.companyId }));
  }

  async insertEntries(tx: DatabaseTransaction, scope: FinanceScope, rows: NewLedgerEntry[]): Promise<void> {
    rows.forEach(validateEntry);
    if (rows.length === 0) return;
    await guarded(() => tx.insert(finLedgerEntries).values(rows.map((row) => ({ ...row, tenantId: scope.tenantId, companyId: scope.companyId }))));
  }

  async insertTransfer(tx: DatabaseTransaction, scope: FinanceScope, row: NewTransfer): Promise<void> {
    validateTransfer(row);
    await guarded(() => tx.insert(finTransfers).values({ ...row, tenantId: scope.tenantId, companyId: scope.companyId }));
  }

  async insertRenegotiation(tx: DatabaseTransaction, scope: FinanceScope, row: NewRenegotiation, items: NewRenegotiationItem[]): Promise<void> {
    validateRenegotiation(row, items);
    const base = { tenantId: scope.tenantId, companyId: scope.companyId };
    await guarded(async () => {
      await tx.insert(finRenegotiations).values({ ...row, ...base });
      await tx.insert(finRenegotiationItems).values(items.map((item) => ({ ...base, renegotiationId: row.id, installmentId: item.installmentId,
        openCents: item.openCents, createdBy: row.createdBy })));
    });
  }

  async insertAttachment(tx: DatabaseTransaction, scope: FinanceScope, row: NewAttachment): Promise<void> {
    validateAttachment(row);
    await guarded(() => tx.insert(finDocumentAttachments).values({ ...row, tenantId: scope.tenantId, companyId: scope.companyId }));
  }

  async deleteAttachment(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<boolean> {
    if (!isLedgerUuid(id)) return false;
    const deleted = await tx.delete(finDocumentAttachments).where(and(
      eq(finDocumentAttachments.tenantId, scope.tenantId), eq(finDocumentAttachments.companyId, scope.companyId), eq(finDocumentAttachments.id, id),
    )).returning({ id: finDocumentAttachments.id });
    return deleted.length > 0;
  }

  async findDocument(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<DocumentAggregate | null> {
    return (await this.findDocuments(tx, scope, [id])).get(lower(String(id))) ?? null;
  }

  async findDocuments(tx: DatabaseTransaction, scope: FinanceScope, ids: readonly string[]): Promise<Map<string, DocumentAggregate>> {
    const found = new Map<string, DocumentAggregate>();
    const wanted = [...new Set(ids.filter(isLedgerUuid).map(lower))];
    if (wanted.length === 0) return found;
    const documents = await tx.select().from(finDocuments).where(and(
      eq(finDocuments.tenantId, scope.tenantId), eq(finDocuments.companyId, scope.companyId), inArray(finDocuments.id, wanted),
    ));
    if (documents.length === 0) return found;
    const known = documents.map((document) => document.id);
    const allocations = await tx.select().from(finAllocations).where(and(
      eq(finAllocations.tenantId, scope.tenantId), eq(finAllocations.companyId, scope.companyId), inArray(finAllocations.documentId, known),
    )).orderBy(asc(finAllocations.line));
    const installments = await tx.select().from(finInstallments).where(and(
      eq(finInstallments.tenantId, scope.tenantId), eq(finInstallments.companyId, scope.companyId), inArray(finInstallments.documentId, known),
    )).orderBy(asc(finInstallments.number));
    const settlements = installments.length === 0 ? [] : await tx.select().from(finSettlements).where(and(
      eq(finSettlements.tenantId, scope.tenantId), eq(finSettlements.companyId, scope.companyId),
      inArray(finSettlements.installmentId, installments.map((installment) => installment.id)),
    )).orderBy(asc(finSettlements.createdAt), asc(finSettlements.id));
    const attachments = await tx.select().from(finDocumentAttachments).where(and(
      eq(finDocumentAttachments.tenantId, scope.tenantId), eq(finDocumentAttachments.companyId, scope.companyId), inArray(finDocumentAttachments.documentId, known),
    )).orderBy(asc(finDocumentAttachments.createdAt), asc(finDocumentAttachments.id));
    const documentOf = new Map<string, string>();
    for (const document of documents) found.set(document.id, { document: toDocument(document), allocations: [], installments: [], settlements: [], attachments: [] });
    for (const row of allocations) {
      found.get(row.documentId)!.allocations.push({ documentId: row.documentId, line: row.line, categoryId: row.categoryId, costCenterId: row.costCenterId, amountCents: row.amountCents });
    }
    for (const row of installments) {
      documentOf.set(row.id, row.documentId);
      found.get(row.documentId)!.installments.push(toInstallment(row));
    }
    for (const row of settlements) found.get(documentOf.get(row.installmentId)!)!.settlements.push(toSettlement(row));
    for (const row of attachments) found.get(row.documentId)!.attachments.push(toAttachment(row));
    return found;
  }

  async findSettlement(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<SettlementRow | null> {
    if (!isLedgerUuid(id)) return null;
    const [row] = await tx.select().from(finSettlements).where(and(
      eq(finSettlements.tenantId, scope.tenantId), eq(finSettlements.companyId, scope.companyId), eq(finSettlements.id, id),
    )).limit(1);
    return row ? toSettlement(row) : null;
  }

  async listSettlementsBySource(tx: DatabaseTransaction, scope: FinanceScope, source: SettlementSource, sourceRef: string): Promise<SettlementRow[]> {
    const rows = await tx.select().from(finSettlements).where(and(
      eq(finSettlements.tenantId, scope.tenantId), eq(finSettlements.companyId, scope.companyId), eq(finSettlements.source, source), eq(finSettlements.sourceRef, sourceRef),
    )).orderBy(asc(finSettlements.createdAt), asc(finSettlements.id));
    return rows.map(toSettlement);
  }

  async findDocumentsByOrigin(tx: DatabaseTransaction, scope: FinanceScope, origins: readonly FinanceOrigin[], originRef: string): Promise<string[]> {
    if (origins.length === 0) return [];
    const rows = await tx.select({ id: finDocuments.id }).from(finDocuments).where(and(
      eq(finDocuments.tenantId, scope.tenantId), eq(finDocuments.companyId, scope.companyId), inArray(finDocuments.origin, [...origins]), eq(finDocuments.originRef, originRef),
    )).orderBy(asc(finDocuments.createdAt), asc(finDocuments.id));
    return rows.map((row) => row.id);
  }

  async settlementReconciled(tx: DatabaseTransaction, scope: FinanceScope, settlementId: string): Promise<boolean> {
    if (!isLedgerUuid(settlementId)) return false;
    const result = await tx.execute(sql`
      SELECT 1 FROM public.fin_reconciliation_items AS i
        JOIN public.fin_reconciliations AS r ON r.tenant_id = i.tenant_id AND r.company_id = i.company_id AND r.id = i.reconciliation_id
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.settlement_id = ${settlementId.toLowerCase()}::uuid
         AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_undos AS u
                          WHERE u.tenant_id = r.tenant_id AND u.company_id = r.company_id AND u.reconciliation_id = r.id)
       LIMIT 1`);
    return result.rows.length > 0;
  }

  async findTransfer(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<TransferRow | null> {
    if (!isLedgerUuid(id)) return null;
    const [row] = await tx.select().from(finTransfers).where(and(
      eq(finTransfers.tenantId, scope.tenantId), eq(finTransfers.companyId, scope.companyId), eq(finTransfers.id, id),
    )).limit(1);
    return row ? toTransfer(row) : null;
  }

  async listTransfers(tx: DatabaseTransaction, scope: FinanceScope, filter: TransferListFilter): Promise<{ items: TransferListRow[]; total: number }> {
    const conditions = [sql`t.tenant_id = ${scope.tenantId}`, sql`t.company_id = ${scope.companyId}`, sql`t.reversal_of IS NULL`];
    if (filter.accountIds !== 'all') {
      const ids = `{${filter.accountIds.filter(isLedgerUuid).map((id) => id.toLowerCase()).join(',')}}`;
      conditions.push(sql`t.from_account_id = ANY (${ids}::uuid[]) AND t.to_account_id = ANY (${ids}::uuid[])`);
    }
    if (filter.bankAccountId !== undefined) {
      if (!isLedgerUuid(filter.bankAccountId)) return { items: [], total: 0 };
      conditions.push(sql`(t.from_account_id = ${filter.bankAccountId}::uuid OR t.to_account_id = ${filter.bankAccountId}::uuid)`);
    }
    if (filter.from !== undefined) conditions.push(sql`t.transfer_date >= ${filter.from}::date`);
    if (filter.to !== undefined) conditions.push(sql`t.transfer_date <= ${filter.to}::date`);
    if (filter.status === 'ativa') conditions.push(sql`r.id IS NULL`);
    if (filter.status === 'desfeita') conditions.push(sql`r.id IS NOT NULL`);
    const from = sql`public.fin_transfers AS t
      LEFT JOIN public.fin_transfers AS r ON r.tenant_id = t.tenant_id AND r.company_id = t.company_id AND r.reversal_of = t.id`;
    const where = sql.join(conditions, sql` AND `);
    const [count] = (await tx.execute(sql`SELECT pg_catalog.count(*)::text AS total FROM ${from} WHERE ${where}`)).rows as Array<{ total: string }>;
    const rows = (await tx.execute(sql`
      SELECT t.id::text AS id, t.from_account_id::text AS from_account_id, t.to_account_id::text AS to_account_id, t.amount_cents::text AS amount_cents,
             t.transfer_date::text AS transfer_date, t.description, t.reason, t.idempotency_key, t.created_at, t.created_by,
             r.id::text AS r_id, r.transfer_date::text AS r_date, r.description AS r_description, r.reason AS r_reason, r.idempotency_key AS r_key,
             r.created_at AS r_created_at, r.created_by AS r_created_by, r.amount_cents::text AS r_amount
        FROM ${from}
       WHERE ${where}
       ORDER BY t.transfer_date DESC, t.created_at DESC, t.id DESC
       LIMIT ${filter.pageSize} OFFSET ${(filter.page - 1) * filter.pageSize}
    `)).rows as Array<Record<string, string | Date | null>>;
    const at = (value: string | Date | null | undefined) => (value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString());
    return {
      total: Number(count?.total ?? 0),
      items: rows.map((row) => ({
        id: String(row.id), fromAccountId: String(row.from_account_id), toAccountId: String(row.to_account_id), amountCents: Number(row.amount_cents),
        transferDate: String(row.transfer_date), description: String(row.description), reversalOf: null, reason: row.reason === null ? null : String(row.reason),
        idempotencyKey: row.idempotency_key === null ? null : String(row.idempotency_key), createdAt: at(row.created_at), createdBy: String(row.created_by),
        reversal: row.r_id === null ? null : {
          id: String(row.r_id), fromAccountId: String(row.to_account_id), toAccountId: String(row.from_account_id), amountCents: Number(row.r_amount),
          transferDate: String(row.r_date), description: String(row.r_description), reversalOf: String(row.id), reason: row.r_reason === null ? null : String(row.r_reason),
          idempotencyKey: row.r_key === null ? null : String(row.r_key), createdAt: at(row.r_created_at), createdBy: String(row.r_created_by),
        },
      })),
    };
  }

  async findRenegotiation(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<RenegotiationRow | null> {
    if (!isLedgerUuid(id)) return null;
    const [row] = await tx.select({ id: finRenegotiations.id, adjustmentCents: finRenegotiations.adjustmentCents }).from(finRenegotiations).where(and(
      eq(finRenegotiations.tenantId, scope.tenantId), eq(finRenegotiations.companyId, scope.companyId), eq(finRenegotiations.id, id.toLowerCase()),
    )).limit(1);
    if (!row) return null;
    const items = await tx.select({ installmentId: finRenegotiationItems.installmentId }).from(finRenegotiationItems).where(and(
      eq(finRenegotiationItems.tenantId, scope.tenantId), eq(finRenegotiationItems.companyId, scope.companyId), eq(finRenegotiationItems.renegotiationId, row.id),
    ));
    return { id: row.id, adjustmentCents: Number(row.adjustmentCents), installmentIds: items.map((item) => item.installmentId.toLowerCase()).sort() };
  }

  async findByIdempotencyKey(tx: DatabaseTransaction, scope: FinanceScope, kind: IdempotencyKind, key: string): Promise<string | null> {
    if (typeof key !== 'string' || key.length === 0) return null;
    const table = { document: finDocuments, settlement: finSettlements, transfer: finTransfers, renegotiation: finRenegotiations }[kind];
    if (!table) throw new FinanceLedgerError('FINANCE_LEDGER_INVALID', 'Tipo de operação desconhecido para a chave de idempotência.');
    const [row] = await tx.select({ id: table.id }).from(table).where(and(
      eq(table.tenantId, scope.tenantId), eq(table.companyId, scope.companyId), eq(table.idempotencyKey, key),
    )).limit(1);
    return row?.id ?? null;
  }

  async findDocumentsByIdempotencyKey(tx: DatabaseTransaction, scope: FinanceScope, keys: readonly string[]): Promise<Map<string, string>> {
    if (keys.length === 0) return new Map();
    const rows = await tx.select({ id: finDocuments.id, key: finDocuments.idempotencyKey }).from(finDocuments).where(and(
      eq(finDocuments.tenantId, scope.tenantId), eq(finDocuments.companyId, scope.companyId), inArray(finDocuments.idempotencyKey, [...new Set(keys)]),
    ));
    return new Map(rows.flatMap((row) => (row.key === null ? [] : [[row.key, row.id] as const])));
  }

  async listTitles(tx: DatabaseTransaction, scope: FinanceScope, filter: TitleFilter, visibility: TitleVisibility): Promise<TitleList> {
    const { page, pageSize } = normalizeTitleFilter(filter);
    // F3-FUSO: sem "hoje" do serviço, o da empresa (fuso dela), nunca o do servidor.
    const cutoff = overdueCutoff(filter.today ?? businessToday(new Date(), await readCompanyTimeZone(tx, scope)));
    const where = titleConditions(scope, filter, visibility, cutoff);
    const from = sql`public.fin_installments AS i
      JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id`;
    const open = sql`CASE WHEN i.status IN ('aberta', 'parcial') THEN i.amount_cents - i.paid_cents ELSE 0 END`;
    const totals = (await tx.execute(sql`
      SELECT pg_catalog.count(*)::text AS total,
             COALESCE(pg_catalog.sum(i.amount_cents), 0)::text AS amount,
             COALESCE(pg_catalog.sum(i.paid_cents), 0)::text AS paid,
             COALESCE(pg_catalog.sum(${open}), 0)::text AS open,
             COALESCE(pg_catalog.sum(CASE WHEN i.due_date <= ${cutoff}::date THEN ${open} ELSE 0 END), 0)::text AS overdue
        FROM ${from}
       WHERE ${where}
    `)).rows[0] as { total: string; amount: string; paid: string; open: string; overdue: string };
    const rows = (await tx.execute(sql`
      SELECT i.id AS installment_id, i.document_id, d.direction, i.number, d.installments_count, d.party_id, party.name AS party_name,
             d.description, d.document_number, d.competence_date::text AS competence_date, i.due_date::text AS due_date,
             i.amount_cents::text AS amount_cents, i.discount_cents::text AS discount_cents, i.discount_until::text AS discount_until,
             i.paid_cents::text AS paid_cents, i.status, d.origin, d.origin_ref, d.status AS document_status, i.owner_id,
             i.expected_bank_account_id, i.payment_method, i.dunning_paused,
             ARRAY(SELECT DISTINCT a.category_id::text FROM public.fin_allocations AS a
                    WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id ORDER BY 1) AS category_ids,
             ARRAY(SELECT DISTINCT a.cost_center_id::text FROM public.fin_allocations AS a
                    WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id AND a.cost_center_id IS NOT NULL ORDER BY 1) AS cost_center_ids,
             pg_catalog.to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS document_created_at,
             -- F3-FIX12: na mesma consulta da página (sem N+1): a última baixa que não foi estornada, só da parcela quitada.
             CASE WHEN i.status = 'paga' THEN (
               SELECT pg_catalog.max(s.paid_on)::text FROM public.fin_settlements AS s
                WHERE s.tenant_id = i.tenant_id AND s.company_id = i.company_id AND s.installment_id = i.id AND s.kind = 'baixa'
                  AND NOT EXISTS (SELECT 1 FROM public.fin_settlements AS r
                                   WHERE r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.kind = 'estorno' AND r.reversal_of = s.id)
             ) END AS paid_on
        FROM ${from}
        LEFT JOIN public.parties AS party ON party.tenant_id = d.tenant_id AND party.company_id = d.company_id AND party.id = d.party_id
       WHERE ${where}
       ORDER BY i.due_date, d.created_at, d.id, i.number
       LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
    `)).rows as TitleDbRow[];
    return {
      items: rows.map((row) => {
        const item: TitleRow = {
          installmentId: row.installment_id, documentId: row.document_id, direction: row.direction, number: row.number, installmentsCount: row.installments_count,
          partyId: row.party_id, partyName: row.party_name, description: row.description, documentNumber: row.document_number, competenceDate: row.competence_date,
          dueDate: row.due_date, amountCents: Number(row.amount_cents), discountCents: Number(row.discount_cents), discountUntil: row.discount_until,
          paidCents: Number(row.paid_cents), openCents: 0, status: row.status, overdue: false, origin: row.origin, originRef: row.origin_ref,
          documentStatus: row.document_status, ownerId: row.owner_id, expectedBankAccountId: row.expected_bank_account_id, paymentMethod: row.payment_method,
          dunningPaused: row.dunning_paused, categoryIds: [...row.category_ids].sort(), costCenterIds: [...row.cost_center_ids].sort(),
          paidOn: row.paid_on ?? null, documentCreatedAt: iso(row.document_created_at),
        };
        item.openCents = openCentsOf(item);
        item.overdue = item.openCents > 0 && item.dueDate <= cutoff;
        return item;
      }),
      total: Number(totals.total),
      sums: { amountCents: Number(totals.amount), paidCents: Number(totals.paid), openCents: Number(totals.open), overdueCents: Number(totals.overdue) },
    };
  }

  /**
   * F6-FIX-PERF: em aberto e vencido de `listTitles`, sem a página de títulos. Só parcela aberta ou parcial tem valor em aberto, então
   * o banco lê só essas; as condições de quem vê são as mesmas (`titleConditions`).
   */
  async openSums(tx: DatabaseTransaction, scope: FinanceScope, filter: Pick<TitleFilter, 'direction' | 'today'>, visibility: TitleVisibility): Promise<{ openCents: number; overdueCents: number }> {
    const cutoff = overdueCutoff(filter.today ?? businessToday(new Date(), await readCompanyTimeZone(tx, scope)));
    const sums = (await tx.execute(sql`
      SELECT COALESCE(pg_catalog.sum(i.amount_cents - i.paid_cents), 0)::text AS open,
             COALESCE(pg_catalog.sum(i.amount_cents - i.paid_cents) FILTER (WHERE i.due_date <= ${cutoff}::date), 0)::text AS overdue
        FROM public.fin_installments AS i
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
       WHERE i.status IN ('aberta', 'parcial') AND ${titleConditions(scope, filter, visibility, cutoff)}
    `)).rows[0] as { open: string; overdue: string };
    return { openCents: Number(sums.open), overdueCents: Number(sums.overdue) };
  }

  async listEntries(tx: DatabaseTransaction, scope: FinanceScope, filter: EntryFilter): Promise<LedgerEntryRow[]> {
    const conditions: Array<SQL | undefined> = [eq(finLedgerEntries.tenantId, scope.tenantId), eq(finLedgerEntries.companyId, scope.companyId)];
    if (filter.ids !== undefined) {
      const ids = filter.ids.filter(isLedgerUuid).map(lower);
      if (ids.length === 0) return [];
      conditions.push(inArray(finLedgerEntries.id, ids));
    }
    for (const [column, value] of [[finLedgerEntries.documentId, filter.documentId], [finLedgerEntries.installmentId, filter.installmentId],
      [finLedgerEntries.settlementId, filter.settlementId], [finLedgerEntries.transferId, filter.transferId]] as const) {
      if (value === undefined) continue;
      if (!isLedgerUuid(value)) return [];
      conditions.push(eq(column, value));
    }
    const rows = await tx.select().from(finLedgerEntries).where(and(...conditions))
      .orderBy(asc(finLedgerEntries.entryDate), asc(finLedgerEntries.createdAt), asc(finLedgerEntries.amountCents), asc(finLedgerEntries.id));
    return rows.map(toEntry);
  }

  async updateInstallment(tx: DatabaseTransaction, scope: FinanceScope, id: string, patch: InstallmentPatch): Promise<void> {
    validateInstallmentPatch(patch);
    if (!isLedgerUuid(id)) throw new FinanceLedgerError('FINANCE_INSTALLMENT_NOT_FOUND');
    const values: PgUpdateSetSource<typeof finInstallments> = { updatedBy: patch.updatedBy };
    if (patch.dueDate !== undefined) values.dueDate = patch.dueDate;
    if (patch.discountCents !== undefined) values.discountCents = patch.discountCents;
    if (patch.discountUntil !== undefined) values.discountUntil = patch.discountUntil;
    if (patch.expectedBankAccountId !== undefined) values.expectedBankAccountId = patch.expectedBankAccountId;
    if (patch.paymentMethod !== undefined) values.paymentMethod = patch.paymentMethod;
    if (patch.ownerId !== undefined) values.ownerId = patch.ownerId;
    if (patch.dunningPaused !== undefined) values.dunningPaused = patch.dunningPaused;
    if (patch.status !== undefined) values.status = patch.status;
    if (patch.status === 'cancelada') {
      values.cancelledAt = sql`pg_catalog.now()`;
      values.cancelReason = patch.cancelReason ?? null;
    }
    const updated = await guarded(() => tx.update(finInstallments).set(values).where(and(
      eq(finInstallments.tenantId, scope.tenantId), eq(finInstallments.companyId, scope.companyId), eq(finInstallments.id, id),
    )).returning({ id: finInstallments.id }));
    if (updated.length === 0) throw new FinanceLedgerError('FINANCE_INSTALLMENT_NOT_FOUND');
  }

  async updateDocument(tx: DatabaseTransaction, scope: FinanceScope, id: string, patch: DocumentPatch): Promise<void> {
    validateDocumentPatch(patch);
    if (!isLedgerUuid(id)) throw new FinanceLedgerError('FINANCE_DOCUMENT_NOT_FOUND');
    const values: Partial<typeof finDocuments.$inferInsert> = { updatedBy: patch.updatedBy };
    for (const field of ['partyId', 'description', 'documentNumber', 'competenceDate', 'notes', 'fineBp', 'interestMonthlyBp', 'status', 'ownerId'] as const) {
      if (patch[field] !== undefined) (values as Record<string, unknown>)[field] = patch[field];
    }
    await guarded(async () => {
      const updated = await tx.update(finDocuments).set(values).where(and(
        eq(finDocuments.tenantId, scope.tenantId), eq(finDocuments.companyId, scope.companyId), eq(finDocuments.id, id),
      )).returning({ totalCents: finDocuments.totalCents, createdBy: finDocuments.createdBy });
      const document = updated[0];
      if (!document) throw new FinanceLedgerError('FINANCE_DOCUMENT_NOT_FOUND');
      if (patch.allocations !== undefined) {
        validateAllocations(patch.allocations, document.totalCents);
        await tx.delete(finAllocations).where(and(
          eq(finAllocations.tenantId, scope.tenantId), eq(finAllocations.companyId, scope.companyId), eq(finAllocations.documentId, id),
        ));
        await tx.insert(finAllocations).values(patch.allocations.map((allocation) => ({ tenantId: scope.tenantId, companyId: scope.companyId,
          documentId: id, line: allocation.line, categoryId: allocation.categoryId, costCenterId: allocation.costCenterId,
          amountCents: allocation.amountCents, createdBy: patch.updatedBy })));
        await this.checkBalanceNow(tx);
      }
    });
  }

  async closedThrough(tx: DatabaseTransaction, scope: FinanceScope): Promise<string | null> {
    const result = await tx.execute(sql`SELECT dz23_private.fin_period_closed_through(${scope.tenantId}, ${scope.companyId})::text AS day`);
    return (result.rows[0] as { day: string | null } | undefined)?.day ?? null;
  }

  async insertLateFact(tx: DatabaseTransaction, scope: FinanceScope, fact: NewLateFact): Promise<void> {
    assertLateFactAmount(fact);
    await guarded(() => tx.execute(sql`INSERT INTO public.fin_late_facts
        (id, tenant_id, company_id, kind, source, subject_kind, subject_id, document_id, fact_date, posted_on, direction, amount_cents, owner_id, created_by)
      VALUES (${lateFactId(scope, fact)}::uuid, ${scope.tenantId}, ${scope.companyId}, ${fact.kind ?? 'fato_atrasado'}, ${fact.source}, ${fact.subjectKind}, ${fact.subjectId}::uuid,
        ${fact.documentId}::uuid, ${fact.factDate}::date, ${fact.postedOn}::date, ${fact.direction}, ${fact.amountCents}, ${fact.ownerId}, ${fact.createdBy})
      ON CONFLICT ON CONSTRAINT fin_late_facts_subject_key DO NOTHING`));
  }

  async findLateFact(tx: DatabaseTransaction, scope: FinanceScope, ref: LateFactRef): Promise<StoredLateFact | null> {
    const result = await tx.execute(sql`SELECT f.fact_date::text AS fact_date, f.posted_on::text AS posted_on, f.amount_cents::text AS amount_cents, f.status
      FROM public.fin_late_facts AS f WHERE ${lateFactMatch(scope, ref)}`);
    const row = result.rows[0] as { fact_date: string; posted_on: string | null; amount_cents: string; status: StoredLateFact['status'] } | undefined;
    return row ? { factDate: row.fact_date, postedOn: row.posted_on, amountCents: Number(row.amount_cents), status: row.status } : null;
  }

  async resolveLateFact(tx: DatabaseTransaction, scope: FinanceScope, ref: LateFactRef, input: { resolvedBy: string; note: string }): Promise<boolean> {
    const result = await guarded(() => tx.execute(sql`UPDATE public.fin_late_facts AS f SET status = 'resolvida', resolved_by = ${input.resolvedBy},
        resolved_at = pg_catalog.now(), resolution_note = ${input.note}
      WHERE ${lateFactMatch(scope, ref)} AND f.status = 'aberta' RETURNING f.id`));
    return result.rows.length === 1;
  }

  async reopenStatementLine(tx: DatabaseTransaction, scope: FinanceScope, lineId: string): Promise<boolean> {
    const result = await guarded(() => tx.execute(sql`UPDATE public.fin_late_facts AS f SET status = 'aberta', resolved_by = NULL, resolved_at = NULL, resolution_note = NULL
      WHERE ${lateFactMatch(scope, { subjectKind: 'linha_extrato', subjectId: lineId })} AND f.status = 'resolvida' RETURNING f.id`));
    return result.rows.length === 1;
  }
}

const lateFactMatch = (scope: FinanceScope, ref: LateFactRef): SQL => sql`f.tenant_id = ${scope.tenantId} AND f.company_id = ${scope.companyId}
  AND f.kind = ${ref.kind ?? 'fato_atrasado'} AND f.subject_kind = ${ref.subjectKind} AND f.subject_id = ${ref.subjectId}::uuid`;

function titleConditions(scope: FinanceScope, filter: TitleFilter, visibility: TitleVisibility, cutoff: string): SQL {
  const conditions: SQL[] = [sql`i.tenant_id = ${scope.tenantId}`, sql`i.company_id = ${scope.companyId}`];
  const allocationExists = (column: SQL, value: string) => sql`EXISTS (SELECT 1 FROM public.fin_allocations AS a
    WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id AND ${column} = ${value}::uuid)`;
  if (filter.direction) conditions.push(sql`d.direction = ${filter.direction}`);
  if (filter.status === 'vencida') conditions.push(sql`i.status IN ('aberta', 'parcial') AND i.due_date <= ${cutoff}::date`);
  else if (filter.status) conditions.push(sql`i.status = ${filter.status}`);
  if (filter.dueFrom) conditions.push(sql`i.due_date >= ${filter.dueFrom}::date`);
  if (filter.dueTo) conditions.push(sql`i.due_date <= ${filter.dueTo}::date`);
  if (filter.competence) {
    const range = competenceRange(filter.competence);
    conditions.push(sql`d.competence_date BETWEEN ${range.from}::date AND ${range.to}::date`);
  }
  if (filter.partyId) conditions.push(sql`d.party_id = ${filter.partyId}::uuid`);
  if (filter.partyIds) conditions.push(sql`d.party_id = ANY (pg_catalog.string_to_array(${filter.partyIds.join(',')}, ',')::uuid[])`);
  if (filter.openCents) {
    conditions.push(sql`i.status IN ('aberta', 'parcial') AND i.amount_cents - i.paid_cents = ANY (pg_catalog.string_to_array(${filter.openCents.join(',')}, ',')::bigint[])`);
  }
  if (filter.categoryId) conditions.push(allocationExists(sql`a.category_id`, filter.categoryId));
  if (filter.costCenterId) conditions.push(allocationExists(sql`a.cost_center_id`, filter.costCenterId));
  if (filter.bankAccountId) {
    conditions.push(sql`(i.expected_bank_account_id = ${filter.bankAccountId}::uuid OR EXISTS (SELECT 1 FROM public.fin_settlements AS s
      WHERE s.tenant_id = i.tenant_id AND s.company_id = i.company_id AND s.installment_id = i.id AND s.kind = 'baixa'
        AND s.bank_account_id = ${filter.bankAccountId}::uuid))`);
  }
  if (filter.origin) conditions.push(sql`d.origin = ${filter.origin}`);
  if (filter.documentId) conditions.push(sql`i.document_id = ${filter.documentId}::uuid`);
  if (filter.q !== undefined && searchNormalize(filter.q).length > 0) {
    conditions.push(sql`COALESCE(d.search_text, '') LIKE ${likePattern(filter.q)} ESCAPE '\\'`);
  }
  if (visibility.ownerId !== undefined) conditions.push(sql`i.owner_id = ${visibility.ownerId}`);
  if (visibility.costCenterIds !== 'all') {
    const ids = visibility.costCenterIds.filter(isLedgerUuid);
    conditions.push(sql`NOT EXISTS (SELECT 1 FROM public.fin_allocations AS a
      WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id
        AND (a.cost_center_id IS NULL OR NOT (a.cost_center_id = ANY (${uuidArray(ids)}::uuid[]))))`);
  }
  if (visibility.bankAccountIds !== 'all') {
    const ids = visibility.bankAccountIds.filter(isLedgerUuid);
    conditions.push(sql`(i.expected_bank_account_id IS NULL OR i.expected_bank_account_id = ANY (${uuidArray(ids)}::uuid[]))`);
  }
  return sql.join(conditions, sql` AND `);
}
