import { LOCKED_ORIGINS, businessToday } from '../../../../shared/src/finance.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';

import { lateFactId } from './ledger.repository.js';
import {
  assertLateFactAmount,
  FinanceLedgerError,
  UNIQUE_SETTLEMENT_SOURCES,
  competenceRange,
  derivedStatus,
  isLedgerUuid,
  normalizeTitleFilter,
  openCentsOf,
  overdueCutoff,
  periodClosedError,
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

import type { FinanceOrigin } from '../../../../shared/src/finance.js';
import type { FinanceLedgerRepository } from './ledger.repository.js';
import type {
  SettlementSource,
  AllocationRow,
  AttachmentRow,
  DocumentAggregate,
  DocumentPatch,
  DocumentRow,
  EntryFilter,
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
  TitleFilter,
  TitleList,
  TitleRow,
  TitleVisibility,
  TransferListFilter,
  TransferListRow,
  TransferRow,
} from './ledger.types.js';
import type { LateFact } from '../period-lock/period-lock.types.js';
import type { FinanceSetupRepository } from '../setup/setup.repository.js';

type Stored<T> = T & { seq: number };

type Store = {
  documents: Map<string, Stored<DocumentRow> & { searchText: string }>;
  allocations: Map<string, AllocationRow[]>;
  installments: Map<string, InstallmentRow>;
  settlements: Map<string, Stored<SettlementRow>>;
  entries: Map<string, Stored<LedgerEntryRow>>;
  transfers: Map<string, TransferRow>;
  renegotiations: Map<string, NewRenegotiation>;
  renegotiatedInstallments: Map<string, string>;
  attachments: Map<string, Stored<AttachmentRow>>;
  closedThrough: string | null;
  lateFacts: LateFact[];
};

/**
 * F3-B2: títulos e razão em memória (app de teste e testes de unidade), com as MESMAS regras e a MESMA
 * ordem de recusa do repositório do Postgres (`helpers/finance-ledger-contract.ts` roda nos dois). A
 * transação é ignorada: cada operação confere tudo antes de gravar (o efeito do COMMIT que falha).
 * Categorias, centros e contas vêm do repositório de cadastros (B1) quando informado; pessoas não são
 * conferidas (no banco, a FK composta para `parties` confere). Devolve sempre cópias.
 */
export class InMemoryFinanceLedgerRepository implements FinanceLedgerRepository<unknown> {
  /** F4-H5 (F3 B1): fuso de negócio da empresa (o dos cadastros em memória; sem eles, America/Sao_Paulo). */
  businessTimeZone(_tx: unknown, scope: FinanceScope): Promise<string> {
    return businessTimeZoneOf(this.options.setup, undefined, scope);
  }

  private readonly companies = new Map<string, Store>();
  private sequence = 0;

  constructor(private readonly options: { setup?: FinanceSetupRepository<unknown>; now?: () => Date } = {}) {}

  private store(scope: FinanceScope): Store {
    const key = `${scope.tenantId}\u0000${scope.companyId}`;
    let store = this.companies.get(key);
    if (!store) {
      store = { documents: new Map(), allocations: new Map(), installments: new Map(), settlements: new Map(), entries: new Map(), transfers: new Map(),
        renegotiations: new Map(), renegotiatedInstallments: new Map(), attachments: new Map(), closedThrough: null, lateFacts: [] };
      this.companies.set(key, store);
    }
    return store;
  }

  // ---- R27 DIN-1: mês fechado (a mesma recusa dos gatilhos do banco) ----------------------------------

  async closedThrough(_tx: unknown, scope: FinanceScope): Promise<string | null> {
    return this.store(scope).closedThrough;
  }

  /** Só o repositório da trava em memória muda (no banco, o gatilho do histórico). */
  setClosedThrough(scope: FinanceScope, day: string | null): void {
    this.store(scope).closedThrough = day;
  }

  lateFacts(scope: FinanceScope): LateFact[] {
    return this.store(scope).lateFacts;
  }

  async insertLateFact(_tx: unknown, scope: FinanceScope, fact: NewLateFact): Promise<void> {
    assertLateFactAmount(fact);
    const store = this.store(scope);
    const id = lateFactId(scope, fact);
    if (store.lateFacts.some((row) => row.id === id)) return;
    const { createdBy: _createdBy, ...rest } = fact;
    store.lateFacts.push({ ...rest, id, kind: fact.kind ?? 'fato_atrasado', description: fact.documentId ? store.documents.get(fact.documentId.toLowerCase())?.description ?? null : null,
      status: 'aberta', resolvedBy: null, resolvedAt: null, resolutionNote: null, createdAt: this.stamp() });
  }

  async findLateFact(_tx: unknown, scope: FinanceScope, ref: LateFactRef): Promise<StoredLateFact | null> {
    const id = lateFactId(scope, ref);
    const fact = this.store(scope).lateFacts.find((row) => row.id === id);
    return fact ? { factDate: fact.factDate, postedOn: fact.postedOn, amountCents: fact.amountCents, status: fact.status } : null;
  }

  async resolveLateFact(_tx: unknown, scope: FinanceScope, ref: LateFactRef, input: { resolvedBy: string; note: string }): Promise<boolean> {
    const id = lateFactId(scope, ref);
    const store = this.store(scope);
    const index = store.lateFacts.findIndex((row) => row.id === id && row.status === 'aberta');
    if (index < 0) return false;
    store.lateFacts[index] = { ...store.lateFacts[index]!, status: 'resolvida', resolvedBy: input.resolvedBy, resolvedAt: this.stamp(), resolutionNote: input.note };
    return true;
  }

  async reopenStatementLine(_tx: unknown, scope: FinanceScope, lineId: string): Promise<boolean> {
    const id = lateFactId(scope, { subjectKind: 'linha_extrato', subjectId: lineId });
    const store = this.store(scope);
    const index = store.lateFacts.findIndex((row) => row.id === id && row.status === 'resolvida');
    if (index < 0) return false;
    store.lateFacts[index] = { ...store.lateFacts[index]!, status: 'aberta', resolvedBy: null, resolvedAt: null, resolutionNote: null };
    return true;
  }

  private assertOpenPeriod(store: Store, day: string): void {
    if (store.closedThrough !== null && day <= store.closedThrough) throw periodClosedError(store.closedThrough);
  }

  private stamp(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  private next(): number {
    this.sequence += 1;
    return this.sequence;
  }

  // ---- Cadastros da B1 (quando houver) ------------------------------------------------------------

  private async categories(scope: FinanceScope): Promise<Map<string, string> | null> {
    if (!this.options.setup) return null;
    return new Map((await this.options.setup.listCategories(null, scope)).map((category) => [category.id, category.kind]));
  }

  private async costCenters(scope: FinanceScope): Promise<Set<string> | null> {
    if (!this.options.setup) return null;
    return new Set((await this.options.setup.listCostCenters(null, scope)).map((center) => center.id));
  }

  private async accounts(scope: FinanceScope): Promise<Map<string, string> | null> {
    if (!this.options.setup) return null;
    return new Map((await this.options.setup.listBankAccounts(null, scope)).map((account) => [account.id, account.openingDate]));
  }

  private async checkAllocationRefs(scope: FinanceScope, direction: DocumentRow['direction'], allocations: readonly NewAllocation[]): Promise<void> {
    const categories = await this.categories(scope);
    const centers = await this.costCenters(scope);
    for (const allocation of allocations) {
      if (categories && !categories.has(allocation.categoryId.toLowerCase())) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
      if (centers && allocation.costCenterId && !centers.has(allocation.costCenterId.toLowerCase())) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
    }
    if (categories && allocations.some((allocation) => categories.get(allocation.categoryId.toLowerCase()) !== (direction === 'receber' ? 'receita' : 'despesa'))) {
      throw new FinanceLedgerError('FINANCE_ALLOCATION_KIND_MISMATCH');
    }
  }

  private async checkAccount(scope: FinanceScope, id: string | null | undefined): Promise<void> {
    const accounts = await this.accounts(scope);
    if (accounts && id && !accounts.has(id.toLowerCase())) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
  }

  private async openingOf(scope: FinanceScope, id: string): Promise<string | undefined> {
    return (await this.accounts(scope))?.get(id.toLowerCase());
  }

  // ---- Gravação -----------------------------------------------------------------------------------

  async insertDocument(_tx: unknown, scope: FinanceScope, doc: NewDocument, allocations: NewAllocation[], installments: NewInstallment[]): Promise<void> {
    validateNewDocument(doc, allocations, installments);
    const store = this.store(scope);
    this.assertOpenPeriod(store, doc.competenceDate);
    const all = [...this.companies.values()];
    // Mesma ordem do banco: documento (únicos e FK), rateio (FK), parcelas (únicos e FK) e, no COMMIT, o tipo da categoria.
    if (all.some((company) => company.documents.has(doc.id.toLowerCase()))) throw new FinanceLedgerError('FINANCE_DUPLICATE_SOURCE');
    const documents = [...store.documents.values()];
    if (doc.originRef && (LOCKED_ORIGINS as readonly string[]).includes(doc.origin)
      && documents.some((other) => other.origin === doc.origin && other.originRef === doc.originRef)) {
      throw new FinanceLedgerError('FINANCE_DUPLICATE_SOURCE');
    }
    if (doc.idempotencyKey && documents.some((other) => other.idempotencyKey === doc.idempotencyKey)) throw new FinanceLedgerError('FINANCE_IDEMPOTENCY_CONFLICT');
    if (doc.renegotiationId && documents.some((other) => other.renegotiationId === doc.renegotiationId?.toLowerCase())) {
      throw new FinanceLedgerError('FINANCE_DUPLICATE_SOURCE');
    }
    if (doc.renegotiationId && !store.renegotiations.has(doc.renegotiationId.toLowerCase())) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
    const categories = await this.categories(scope);
    const centers = await this.costCenters(scope);
    for (const allocation of allocations) {
      if (categories && !categories.has(allocation.categoryId.toLowerCase())) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
      if (centers && allocation.costCenterId && !centers.has(allocation.costCenterId.toLowerCase())) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
    }
    for (const installment of installments) {
      if (all.some((company) => company.installments.has(installment.id.toLowerCase()))) throw new FinanceLedgerError('FINANCE_DUPLICATE_SOURCE');
      await this.checkAccount(scope, installment.expectedBankAccountId);
    }
    await this.checkAllocationRefs(scope, doc.direction, allocations);

    const stamp = this.stamp();
    const id = doc.id.toLowerCase();
    store.documents.set(id, {
      id, direction: doc.direction, partyId: doc.partyId?.toLowerCase() ?? null, description: doc.description, documentNumber: doc.documentNumber,
      competenceDate: doc.competenceDate, origin: doc.origin, originRef: doc.originRef, totalCents: doc.totalCents, installmentsCount: doc.installmentsCount,
      fineBp: doc.fineBp, interestMonthlyBp: doc.interestMonthlyBp, status: doc.status ?? 'ativo', renegotiationId: doc.renegotiationId?.toLowerCase() ?? null,
      ownerId: doc.ownerId, notes: doc.notes, idempotencyKey: doc.idempotencyKey, legacySource: doc.legacySource ?? null, createdAt: stamp, updatedAt: stamp,
      createdBy: doc.createdBy, updatedBy: doc.createdBy, seq: this.next(), searchText: searchNormalize([doc.description, doc.documentNumber ?? ''].join(' ')),
    });
    store.allocations.set(id, allocations.map((allocation) => toAllocation(id, allocation)).sort((left, right) => left.line - right.line));
    for (const installment of installments) {
      const installmentId = installment.id.toLowerCase();
      store.installments.set(installmentId, {
        id: installmentId, documentId: id, number: installment.number, dueDate: installment.dueDate, amountCents: installment.amountCents,
        discountCents: installment.discountCents ?? 0, discountUntil: installment.discountUntil ?? null, status: 'aberta', paidCents: 0,
        openCents: installment.amountCents, expectedBankAccountId: installment.expectedBankAccountId?.toLowerCase() ?? null,
        paymentMethod: installment.paymentMethod ?? null, ownerId: installment.ownerId, dunningPaused: false, cancelledAt: null, cancelReason: null,
        legacySource: installment.legacySource ?? null, createdAt: stamp, updatedAt: stamp, createdBy: installment.createdBy, updatedBy: installment.createdBy,
      });
    }
  }

  /** Memória: as transações já rodam em série; nada a travar. */
  async lockDocuments(): Promise<void> {}

  async readInstallments(tx: unknown, scope: FinanceScope, ids: string[]): Promise<InstallmentRow[]> {
    return this.lockInstallments(tx, scope, ids);
  }

  async lockInstallments(_tx: unknown, scope: FinanceScope, ids: string[]): Promise<InstallmentRow[]> {
    const store = this.store(scope);
    return [...new Set(ids.filter(isLedgerUuid).map((id) => id.toLowerCase()))]
      .sort()
      .map((id) => store.installments.get(id))
      .filter((row): row is InstallmentRow => row !== undefined)
      .map((row) => ({ ...row }));
  }

  async insertSettlement(_tx: unknown, scope: FinanceScope, row: NewSettlement): Promise<void> {
    validateSettlement(row);
    const store = this.store(scope);
    this.assertOpenPeriod(store, row.paidOn);
    const id = row.id.toLowerCase();
    const settlements = [...store.settlements.values()];
    // Banco: únicos (id, chave, origem, estorno) → FK (parcela, conta, baixa estornada) → gatilho da baixa.
    if ([...this.companies.values()].some((company) => company.settlements.has(id))) throw new FinanceLedgerError('FINANCE_DUPLICATE_SOURCE');
    if (row.idempotencyKey && settlements.some((other) => other.idempotencyKey === row.idempotencyKey)) throw new FinanceLedgerError('FINANCE_IDEMPOTENCY_CONFLICT');
    if (row.kind === 'baixa' && row.sourceRef && (UNIQUE_SETTLEMENT_SOURCES as readonly string[]).includes(row.source)
      && settlements.some((other) => other.kind === 'baixa' && other.source === row.source && other.sourceRef === row.sourceRef)) {
      throw new FinanceLedgerError('FINANCE_DUPLICATE_SOURCE');
    }
    const reversalOf = row.reversalOf?.toLowerCase() ?? null;
    if (reversalOf && [...this.companies.values()].some((company) => [...company.settlements.values()].some((other) => other.reversalOf === reversalOf))) {
      throw new FinanceLedgerError('SETTLEMENT_ALREADY_REVERSED');
    }
    const installment = store.installments.get(row.installmentId.toLowerCase());
    if (!installment) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
    await this.checkAccount(scope, row.bankAccountId);
    const original = reversalOf ? store.settlements.get(reversalOf) : undefined;
    if (reversalOf && !original) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');

    const bankAccountId = row.bankAccountId?.toLowerCase() ?? null;
    if (row.kind === 'baixa') {
      if (installment.status !== 'aberta' && installment.status !== 'parcial') throw new FinanceLedgerError('INSTALLMENT_NOT_OPEN');
    } else {
      if (!original || original.kind !== 'baixa' || original.installmentId !== installment.id || original.bankAccountId !== bankAccountId
        || original.method !== row.method || original.principalCents !== row.principalCents || original.fineCents !== row.fineCents
        || original.interestCents !== row.interestCents || original.discountCents !== row.discountCents || original.totalCents !== row.totalCents) {
        throw new FinanceLedgerError('SETTLEMENT_REVERSAL_MISMATCH');
      }
      if (installment.status !== 'aberta' && installment.status !== 'parcial' && installment.status !== 'paga') throw new FinanceLedgerError('INSTALLMENT_STATUS_INVALID');
    }
    const opening = bankAccountId ? await this.openingOf(scope, bankAccountId) : undefined;
    if (opening && row.paidOn < opening) throw new FinanceLedgerError('FINANCE_BEFORE_OPENING');
    const paid = installment.paidCents + (row.kind === 'baixa' ? row.principalCents : -row.principalCents);
    if (paid > installment.amountCents) throw new FinanceLedgerError('SETTLEMENT_EXCEEDS_OPEN');
    if (paid < 0) throw new FinanceLedgerError('SETTLEMENT_REVERSAL_MISMATCH');

    const stamp = this.stamp();
    store.settlements.set(id, { ...row, id, installmentId: installment.id, reversalOf, bankAccountId, createdAt: stamp, seq: this.next() });
    const status = derivedStatus(installment.status, installment.amountCents, paid);
    store.installments.set(installment.id, { ...installment, paidCents: paid, status, openCents: openCentsOf({ status, amountCents: installment.amountCents, paidCents: paid }),
      updatedAt: stamp, updatedBy: row.createdBy });
  }

  async insertEntries(_tx: unknown, scope: FinanceScope, rows: NewLedgerEntry[]): Promise<void> {
    rows.forEach(validateEntry);
    const store = this.store(scope);
    const accounts = await this.accounts(scope);
    const categories = await this.categories(scope);
    const centers = await this.costCenters(scope);
    const staged = new Map<string, Stored<LedgerEntryRow>>();
    const batch = this.next();
    const stamp = this.stamp();
    const known = (id: string | null) => (id ? store.entries.get(id.toLowerCase()) ?? staged.get(id.toLowerCase()) : undefined);
    for (const row of rows) {
      const entry: Stored<LedgerEntryRow> = { ...lowerIds(row), competence: row.entryDate.slice(0, 7), createdAt: stamp, seq: batch };
      // Banco: gatilho BEFORE (abertura, espelho e mês fechado) → únicos → FK.
      this.assertOpenPeriod(store, entry.entryDate);
      const opening = entry.basis === 'caixa' && entry.bankAccountId ? accounts?.get(entry.bankAccountId) : undefined;
      if (opening && entry.entryDate < opening) throw new FinanceLedgerError('FINANCE_BEFORE_OPENING');
      const original = known(entry.reversalOf);
      if (original && (original.reversalOf !== null || original.basis !== entry.basis || original.amountCents !== -entry.amountCents
        || original.bankAccountId !== entry.bankAccountId || original.categoryId !== entry.categoryId || original.costCenterId !== entry.costCenterId
        || original.transferId !== entry.transferId)) {
        throw new FinanceLedgerError('FINANCE_ENTRY_REVERSAL_MISMATCH');
      }
      if ([...this.companies.values()].some((company) => company.entries.has(entry.id)) || staged.has(entry.id)) throw new FinanceLedgerError('FINANCE_DUPLICATE_SOURCE');
      if (entry.reversalOf && [...this.companies.values(), { entries: staged }].some((company) => [...company.entries.values()].some((other) => other.reversalOf === entry.reversalOf))) {
        throw new FinanceLedgerError('FINANCE_ENTRY_ALREADY_REVERSED');
      }
      const missing = (accounts && entry.bankAccountId && !accounts.has(entry.bankAccountId))
        || (categories && entry.categoryId && !categories.has(entry.categoryId))
        || (centers && entry.costCenterId && !centers.has(entry.costCenterId))
        || (entry.documentId && !store.documents.has(entry.documentId))
        || (entry.installmentId && !store.installments.has(entry.installmentId))
        || (entry.settlementId && !store.settlements.has(entry.settlementId))
        || (entry.transferId && !store.transfers.has(entry.transferId))
        || (entry.reversalOf && !original);
      if (missing) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
      staged.set(entry.id, entry);
    }
    for (const [id, entry] of staged) store.entries.set(id, entry);
  }

  async insertTransfer(_tx: unknown, scope: FinanceScope, row: NewTransfer): Promise<void> {
    validateTransfer(row);
    const store = this.store(scope);
    this.assertOpenPeriod(store, row.transferDate);
    const transfer: TransferRow = { ...row, id: row.id.toLowerCase(), fromAccountId: row.fromAccountId.toLowerCase(), toAccountId: row.toAccountId.toLowerCase(),
      reversalOf: row.reversalOf?.toLowerCase() ?? null, createdAt: this.stamp() };
    const accounts = await this.accounts(scope);
    for (const accountId of [transfer.fromAccountId, transfer.toAccountId]) {
      const opening = accounts?.get(accountId);
      if (opening && transfer.transferDate < opening) throw new FinanceLedgerError('FINANCE_BEFORE_OPENING');
    }
    const original = transfer.reversalOf ? store.transfers.get(transfer.reversalOf) : undefined;
    if (original && (original.reversalOf !== null || original.fromAccountId !== transfer.toAccountId || original.toAccountId !== transfer.fromAccountId
      || original.amountCents !== transfer.amountCents)) {
      throw new FinanceLedgerError('FINANCE_TRANSFER_REVERSAL_MISMATCH');
    }
    const transfers = [...this.companies.values()].flatMap((company) => [...company.transfers.values()]);
    if (transfers.some((other) => other.id === transfer.id)) throw new FinanceLedgerError('FINANCE_DUPLICATE_SOURCE');
    if (transfer.reversalOf && transfers.some((other) => other.reversalOf === transfer.reversalOf)) throw new FinanceLedgerError('FINANCE_TRANSFER_ALREADY_REVERSED');
    if (transfer.idempotencyKey && [...store.transfers.values()].some((other) => other.idempotencyKey === transfer.idempotencyKey)) {
      throw new FinanceLedgerError('FINANCE_IDEMPOTENCY_CONFLICT');
    }
    if ((accounts && (!accounts.has(transfer.fromAccountId) || !accounts.has(transfer.toAccountId))) || (transfer.reversalOf && !original)) {
      throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
    }
    store.transfers.set(transfer.id, transfer);
  }

  async insertRenegotiation(_tx: unknown, scope: FinanceScope, row: NewRenegotiation, items: NewRenegotiationItem[]): Promise<void> {
    validateRenegotiation(row, items);
    const store = this.store(scope);
    const id = row.id.toLowerCase();
    if ([...this.companies.values()].some((company) => company.renegotiations.has(id))) throw new FinanceLedgerError('FINANCE_DUPLICATE_SOURCE');
    if (row.idempotencyKey && [...store.renegotiations.values()].some((other) => other.idempotencyKey === row.idempotencyKey)) {
      throw new FinanceLedgerError('FINANCE_IDEMPOTENCY_CONFLICT');
    }
    for (const item of items) {
      const installmentId = item.installmentId.toLowerCase();
      if ([...this.companies.values()].some((company) => company.renegotiatedInstallments.has(installmentId))) {
        throw new FinanceLedgerError('FINANCE_INSTALLMENT_ALREADY_RENEGOTIATED');
      }
      if (!store.installments.has(installmentId)) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
    }
    store.renegotiations.set(id, { ...row, id });
    for (const item of items) store.renegotiatedInstallments.set(item.installmentId.toLowerCase(), id);
  }

  async insertAttachment(_tx: unknown, scope: FinanceScope, row: NewAttachment): Promise<void> {
    validateAttachment(row);
    const store = this.store(scope);
    const attachment: Stored<AttachmentRow> = { ...row, id: row.id.toLowerCase(), documentId: row.documentId.toLowerCase(), createdAt: this.stamp(), seq: this.next() };
    if ([...this.companies.values()].some((company) => company.attachments.has(attachment.id))
      || [...store.attachments.values()].some((other) => other.storageKey === attachment.storageKey)) {
      throw new FinanceLedgerError('FINANCE_DUPLICATE_SOURCE');
    }
    if (!store.documents.has(attachment.documentId)) throw new FinanceLedgerError('FINANCE_REF_NOT_FOUND');
    store.attachments.set(attachment.id, attachment);
  }

  async deleteAttachment(_tx: unknown, scope: FinanceScope, id: string): Promise<boolean> {
    return isLedgerUuid(id) && this.store(scope).attachments.delete(id.toLowerCase());
  }

  // ---- Leitura ------------------------------------------------------------------------------------

  async findDocument(_tx: unknown, scope: FinanceScope, id: string): Promise<DocumentAggregate | null> {
    if (!isLedgerUuid(id)) return null;
    const store = this.store(scope);
    const document = store.documents.get(id.toLowerCase());
    if (!document) return null;
    const installments = [...store.installments.values()].filter((row) => row.documentId === document.id).sort((left, right) => left.number - right.number);
    const ids = new Set(installments.map((row) => row.id));
    return structuredClone({
      document: stripDocument(document),
      allocations: store.allocations.get(document.id) ?? [],
      installments,
      settlements: [...store.settlements.values()].filter((row) => ids.has(row.installmentId)).sort((left, right) => left.seq - right.seq).map(strip),
      attachments: [...store.attachments.values()].filter((row) => row.documentId === document.id).sort((left, right) => left.seq - right.seq).map(strip),
    });
  }

  async findDocuments(tx: unknown, scope: FinanceScope, ids: readonly string[]): Promise<Map<string, DocumentAggregate>> {
    const found = new Map<string, DocumentAggregate>();
    for (const id of ids) {
      const aggregate = await this.findDocument(tx, scope, id);
      if (aggregate) found.set(aggregate.document.id, aggregate);
    }
    return found;
  }

  async findSettlement(_tx: unknown, scope: FinanceScope, id: string): Promise<SettlementRow | null> {
    const row = isLedgerUuid(id) ? this.store(scope).settlements.get(id.toLowerCase()) : undefined;
    return row ? structuredClone(strip(row)) : null;
  }

  async listSettlementsBySource(_tx: unknown, scope: FinanceScope, source: SettlementSource, sourceRef: string): Promise<SettlementRow[]> {
    return [...this.store(scope).settlements.values()]
      .filter((row) => row.source === source && row.sourceRef === sourceRef)
      .sort((left, right) => left.seq - right.seq)
      .map((row) => structuredClone(strip(row)));
  }

  async findDocumentsByOrigin(_tx: unknown, scope: FinanceScope, origins: readonly FinanceOrigin[], originRef: string): Promise<string[]> {
    return [...this.store(scope).documents.values()]
      .filter((row) => origins.includes(row.origin) && row.originRef === originRef)
      .sort((left, right) => left.seq - right.seq)
      .map((row) => row.id);
  }

  /**
   * F3-FIX16 (M2): quem sabe das conciliações em memória (InMemoryReconciliationRepository) liga aqui a pergunta "esta
   * baixa está conciliada?". Sem ninguém ligado → nunca.
   */
  private reconciledProbe: ((scope: FinanceScope, settlementId: string) => boolean) | null = null;

  attachReconciliationProbe(probe: (scope: FinanceScope, settlementId: string) => boolean): void {
    this.reconciledProbe = probe;
  }

  async settlementReconciled(_tx: unknown, scope: FinanceScope, settlementId: string): Promise<boolean> {
    return this.reconciledProbe !== null && isLedgerUuid(settlementId) && this.reconciledProbe(scope, settlementId.toLowerCase());
  }

  async findTransfer(_tx: unknown, scope: FinanceScope, id: string): Promise<TransferRow | null> {
    const row = isLedgerUuid(id) ? this.store(scope).transfers.get(id.toLowerCase()) : undefined;
    return row ? { ...row } : null;
  }

  async listTransfers(_tx: unknown, scope: FinanceScope, filter: TransferListFilter): Promise<{ items: TransferListRow[]; total: number }> {
    const all = [...this.store(scope).transfers.values()];
    const allowed = filter.accountIds === 'all' ? null : new Set(filter.accountIds.map((id) => id.toLowerCase()));
    const account = filter.bankAccountId?.toLowerCase();
    const rows = all.filter((row) => row.reversalOf === null).map((row) => ({ ...row, reversal: all.find((other) => other.reversalOf === row.id) ?? null }))
      .filter((row) => allowed === null || (allowed.has(row.fromAccountId.toLowerCase()) && allowed.has(row.toAccountId.toLowerCase())))
      .filter((row) => account === undefined || row.fromAccountId.toLowerCase() === account || row.toAccountId.toLowerCase() === account)
      .filter((row) => (filter.from === undefined || row.transferDate >= filter.from) && (filter.to === undefined || row.transferDate <= filter.to))
      .filter((row) => filter.status === undefined || (filter.status === 'desfeita') === (row.reversal !== null))
      .reverse() // gravada por último primeiro (desempate estável com relógio fixo; no banco, created_at e id)
      .sort((left, right) => right.transferDate.localeCompare(left.transferDate) || right.createdAt.localeCompare(left.createdAt));
    return { total: rows.length, items: rows.slice((filter.page - 1) * filter.pageSize, filter.page * filter.pageSize).map((row) => ({ ...row, reversal: row.reversal ? { ...row.reversal } : null })) };
  }

  async findRenegotiation(_tx: unknown, scope: FinanceScope, id: string): Promise<RenegotiationRow | null> {
    if (!isLedgerUuid(id)) return null;
    const store = this.store(scope);
    const row = store.renegotiations.get(id.toLowerCase());
    if (!row) return null;
    const installmentIds = [...store.renegotiatedInstallments].filter(([, renegotiationId]) => renegotiationId === row.id).map(([installmentId]) => installmentId).sort();
    return { id: row.id, adjustmentCents: row.adjustmentCents, installmentIds };
  }

  async findByIdempotencyKey(_tx: unknown, scope: FinanceScope, kind: IdempotencyKind, key: string): Promise<string | null> {
    const store = this.store(scope);
    const rows: Iterable<{ id: string; idempotencyKey: string | null }> = {
      document: store.documents.values(), settlement: store.settlements.values(), transfer: store.transfers.values(), renegotiation: store.renegotiations.values(),
    }[kind];
    if (!rows) throw new FinanceLedgerError('FINANCE_LEDGER_INVALID', 'Tipo de operação desconhecido para a chave de idempotência.');
    for (const row of rows) if (key && row.idempotencyKey === key) return row.id;
    return null;
  }

  async findDocumentsByIdempotencyKey(_tx: unknown, scope: FinanceScope, keys: readonly string[]): Promise<Map<string, string>> {
    const wanted = new Set(keys);
    return new Map([...this.store(scope).documents.values()].flatMap((row) => (row.idempotencyKey !== null && wanted.has(row.idempotencyKey) ? [[row.idempotencyKey, row.id] as const] : [])));
  }

  async listTitles(_tx: unknown, scope: FinanceScope, filter: TitleFilter, visibility: TitleVisibility): Promise<TitleList> {
    const { page, pageSize } = normalizeTitleFilter(filter);
    const cutoff = overdueCutoff(filter.today ?? businessToday(this.options.now?.(), await businessTimeZoneOf(this.options.setup, undefined, scope)));
    const store = this.store(scope);
    const range = filter.competence ? competenceRange(filter.competence) : null;
    const query = filter.q !== undefined ? searchNormalize(filter.q) : '';
    const centers = visibility.costCenterIds === 'all' ? null : new Set(visibility.costCenterIds.map((id) => id.toLowerCase()));
    const accounts = visibility.bankAccountIds === 'all' ? null : new Set(visibility.bankAccountIds.map((id) => id.toLowerCase()));
    const lowerOrNull = (value: string | undefined) => value?.toLowerCase();
    const matches = [...store.installments.values()].flatMap((installment) => {
      const document = store.documents.get(installment.documentId)!;
      const allocations = store.allocations.get(document.id) ?? [];
      const open = openCentsOf(installment);
      const checks = [
        !filter.direction || document.direction === filter.direction,
        !filter.status || (filter.status === 'vencida' ? open > 0 && installment.dueDate <= cutoff : installment.status === filter.status),
        !filter.dueFrom || installment.dueDate >= filter.dueFrom,
        !filter.dueTo || installment.dueDate <= filter.dueTo,
        !range || (document.competenceDate >= range.from && document.competenceDate <= range.to),
        !filter.partyId || document.partyId === lowerOrNull(filter.partyId),
        !filter.partyIds || (document.partyId !== null && filter.partyIds.some((id) => id.toLowerCase() === document.partyId)),
        !filter.openCents || (open > 0 && filter.openCents.includes(open)),
        !filter.categoryId || allocations.some((allocation) => allocation.categoryId === lowerOrNull(filter.categoryId)),
        !filter.costCenterId || allocations.some((allocation) => allocation.costCenterId === lowerOrNull(filter.costCenterId)),
        !filter.bankAccountId || installment.expectedBankAccountId === lowerOrNull(filter.bankAccountId)
          || [...store.settlements.values()].some((row) => row.installmentId === installment.id && row.kind === 'baixa' && row.bankAccountId === lowerOrNull(filter.bankAccountId)),
        !filter.origin || document.origin === filter.origin,
        !filter.documentId || installment.documentId === lowerOrNull(filter.documentId),
        query.length === 0 || document.searchText.includes(query),
        visibility.ownerId === undefined || installment.ownerId === visibility.ownerId,
        !centers || allocations.every((allocation) => allocation.costCenterId !== null && centers.has(allocation.costCenterId)),
        !accounts || installment.expectedBankAccountId === null || accounts.has(installment.expectedBankAccountId),
      ];
      return checks.every(Boolean) ? [{ installment, document, allocations, open }] : [];
    }).sort((left, right) => (left.installment.dueDate < right.installment.dueDate ? -1 : left.installment.dueDate > right.installment.dueDate ? 1 : 0)
      || left.document.seq - right.document.seq || left.installment.number - right.installment.number);
    const items = matches.slice((page - 1) * pageSize, page * pageSize).map(({ installment, document, allocations, open }): TitleRow => ({
      installmentId: installment.id, documentId: document.id, direction: document.direction, number: installment.number, installmentsCount: document.installmentsCount,
      partyId: document.partyId, partyName: null, description: document.description, documentNumber: document.documentNumber, competenceDate: document.competenceDate,
      dueDate: installment.dueDate, amountCents: installment.amountCents, discountCents: installment.discountCents, discountUntil: installment.discountUntil,
      paidCents: installment.paidCents, openCents: open, status: installment.status, overdue: open > 0 && installment.dueDate <= cutoff, origin: document.origin,
      originRef: document.originRef, documentStatus: document.status, ownerId: installment.ownerId, expectedBankAccountId: installment.expectedBankAccountId,
      paymentMethod: installment.paymentMethod, dunningPaused: installment.dunningPaused,
      categoryIds: [...new Set(allocations.map((allocation) => allocation.categoryId))].sort(),
      costCenterIds: [...new Set(allocations.flatMap((allocation) => (allocation.costCenterId ? [allocation.costCenterId] : [])))].sort(),
      paidOn: installment.status === 'paga' ? lastActivePaidOn(store.settlements.values(), installment.id) : null,
      documentCreatedAt: document.createdAt,
    }));
    const sum = (pick: (match: (typeof matches)[number]) => number) => matches.reduce((total, match) => total + pick(match), 0);
    return {
      items,
      total: matches.length,
      sums: {
        amountCents: sum((match) => match.installment.amountCents),
        paidCents: sum((match) => match.installment.paidCents),
        openCents: sum((match) => match.open),
        overdueCents: sum((match) => (match.installment.dueDate <= cutoff ? match.open : 0)),
      },
    };
  }

  async listEntries(_tx: unknown, scope: FinanceScope, filter: EntryFilter): Promise<LedgerEntryRow[]> {
    const ids = filter.ids === undefined ? null : new Set(filter.ids.map((id) => id.toLowerCase()));
    const same = (value: string | null, wanted: string | undefined) => wanted === undefined || value === wanted.toLowerCase();
    return [...this.store(scope).entries.values()]
      .filter((row) => (!ids || ids.has(row.id)) && same(row.documentId, filter.documentId) && same(row.installmentId, filter.installmentId)
        && same(row.settlementId, filter.settlementId) && same(row.transferId, filter.transferId))
      .sort((left, right) => (left.entryDate < right.entryDate ? -1 : left.entryDate > right.entryDate ? 1 : 0) || left.seq - right.seq
        || left.amountCents - right.amountCents || (left.id < right.id ? -1 : 1))
      .map((row) => ({ ...strip(row) }));
  }

  // ---- Alterações ---------------------------------------------------------------------------------

  async updateInstallment(_tx: unknown, scope: FinanceScope, id: string, patch: InstallmentPatch): Promise<void> {
    validateInstallmentPatch(patch);
    const store = this.store(scope);
    const current = isLedgerUuid(id) ? store.installments.get(id.toLowerCase()) : undefined;
    if (!current) throw new FinanceLedgerError('FINANCE_INSTALLMENT_NOT_FOUND');
    // Banco: gatilho BEFORE (transição de situação) → CHECK → FK da conta esperada.
    if (patch.status !== undefined && patch.status !== current.status) {
      if (!(current.status === 'aberta' || current.status === 'parcial')) throw new FinanceLedgerError('INSTALLMENT_STATUS_INVALID');
      if (patch.status === 'cancelada' && current.paidCents > 0) throw new FinanceLedgerError('INSTALLMENT_HAS_SETTLEMENTS');
    }
    const discountCents = patch.discountCents ?? current.discountCents;
    if (discountCents > current.amountCents) throw new FinanceLedgerError('FINANCE_LEDGER_INVALID');
    await this.checkAccount(scope, patch.expectedBankAccountId);
    const status = patch.status ?? current.status;
    const stamp = this.stamp();
    store.installments.set(current.id, {
      ...current,
      dueDate: patch.dueDate ?? current.dueDate,
      discountCents,
      discountUntil: patch.discountUntil !== undefined ? patch.discountUntil : current.discountUntil,
      status,
      openCents: openCentsOf({ status, amountCents: current.amountCents, paidCents: current.paidCents }),
      expectedBankAccountId: patch.expectedBankAccountId !== undefined ? patch.expectedBankAccountId?.toLowerCase() ?? null : current.expectedBankAccountId,
      paymentMethod: patch.paymentMethod !== undefined ? patch.paymentMethod : current.paymentMethod,
      ownerId: patch.ownerId ?? current.ownerId,
      dunningPaused: patch.dunningPaused ?? current.dunningPaused,
      cancelledAt: patch.status === 'cancelada' && current.status !== 'cancelada' ? stamp : current.cancelledAt,
      cancelReason: patch.status === 'cancelada' ? patch.cancelReason ?? null : current.cancelReason,
      updatedAt: stamp,
      updatedBy: patch.updatedBy,
    });
  }

  async updateDocument(_tx: unknown, scope: FinanceScope, id: string, patch: DocumentPatch): Promise<void> {
    validateDocumentPatch(patch);
    const store = this.store(scope);
    const current = isLedgerUuid(id) ? store.documents.get(id.toLowerCase()) : undefined;
    if (!current) throw new FinanceLedgerError('FINANCE_DOCUMENT_NOT_FOUND');
    if (patch.status !== undefined && patch.status !== current.status && current.status !== 'ativo') throw new FinanceLedgerError('FINANCE_DOCUMENT_STATUS_INVALID');
    const newCompetence = patch.competenceDate ?? current.competenceDate;
    if (newCompetence !== current.competenceDate || patch.allocations !== undefined) {
      this.assertOpenPeriod(store, current.competenceDate);
      this.assertOpenPeriod(store, newCompetence);
    }
    if (patch.allocations !== undefined) {
      validateAllocations(patch.allocations, current.totalCents);
      await this.checkAllocationRefs(scope, current.direction, patch.allocations);
    }
    const next = { ...current, updatedAt: this.stamp(), updatedBy: patch.updatedBy };
    if (patch.partyId !== undefined) next.partyId = patch.partyId?.toLowerCase() ?? null;
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.documentNumber !== undefined) next.documentNumber = patch.documentNumber;
    if (patch.competenceDate !== undefined) next.competenceDate = patch.competenceDate;
    if (patch.notes !== undefined) next.notes = patch.notes;
    if (patch.fineBp !== undefined) next.fineBp = patch.fineBp;
    if (patch.interestMonthlyBp !== undefined) next.interestMonthlyBp = patch.interestMonthlyBp;
    if (patch.status !== undefined) next.status = patch.status;
    if (patch.ownerId !== undefined) next.ownerId = patch.ownerId;
    next.searchText = searchNormalize([next.description, next.documentNumber ?? ''].join(' '));
    store.documents.set(current.id, next);
    if (patch.allocations !== undefined) {
      store.allocations.set(current.id, patch.allocations.map((allocation) => toAllocation(current.id, allocation)).sort((left, right) => left.line - right.line));
    }
  }
}

function toAllocation(documentId: string, allocation: NewAllocation): AllocationRow {
  return { documentId, line: allocation.line, categoryId: allocation.categoryId.toLowerCase(), costCenterId: allocation.costCenterId?.toLowerCase() ?? null,
    amountCents: allocation.amountCents };
}

function lowerIds(row: NewLedgerEntry): NewLedgerEntry {
  const lowered = (value: string | null) => value?.toLowerCase() ?? null;
  return { ...row, id: row.id.toLowerCase(), categoryId: lowered(row.categoryId), costCenterId: lowered(row.costCenterId), bankAccountId: lowered(row.bankAccountId),
    partyId: lowered(row.partyId), documentId: lowered(row.documentId), installmentId: lowered(row.installmentId), settlementId: lowered(row.settlementId),
    transferId: lowered(row.transferId), reversalOf: lowered(row.reversalOf) };
}

function strip<T extends { seq: number }>(row: T): Omit<T, 'seq'> {
  const { seq: _seq, ...rest } = row;
  return rest;
}

function stripDocument(row: Stored<DocumentRow> & { searchText: string }): DocumentRow {
  const { seq: _seq, searchText: _searchText, ...rest } = row;
  return rest;
}

/** F3-FIX12: a última `paidOn` das baixas da parcela que não foram estornadas (igual ao Postgres). */
function lastActivePaidOn(settlements: Iterable<SettlementRow>, installmentId: string): string | null {
  const rows = [...settlements];
  const reversed = new Set(rows.flatMap((row) => (row.kind === 'estorno' && row.reversalOf ? [row.reversalOf] : [])));
  let last: string | null = null;
  for (const row of rows) {
    if (row.installmentId !== installmentId || row.kind !== 'baixa' || reversed.has(row.id)) continue;
    if (last === null || row.paidOn > last) last = row.paidOn;
  }
  return last;
}
