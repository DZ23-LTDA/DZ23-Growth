import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';

import { defaultCategoryId } from '../../api/src/finance/setup/default-chart.js';

import type {
  FinanceLedgerRepository,
  NewAllocation,
  NewAttachment,
  NewDocument,
  NewInstallment,
  NewLedgerEntry,
  NewSettlement,
  NewTransfer,
} from '../../api/src/finance/ledger/index.js';
import type { FinanceScope, FinanceSetupRepository } from '../../api/src/finance/setup/index.js';

/*
 * F3-B2: contrato do FinanceLedgerRepository, rodado contra o repositório em memória
 * (finance-ledger-repository.test.ts) e contra o do Postgres como dz23_app
 * (f3-titulos-e-razao.integration.test.ts). Os dois têm de se comportar igual: mesmas recusas, mesmos códigos.
 */
export type FinanceLedgerHarness = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a transação é do repositório testado
  repository: FinanceLedgerRepository<any>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- idem
  setup: FinanceSetupRepository<any>;
  /** Uma transação no escopo da empresa (no banco: withTenantScope). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- idem
  run<T>(scope: FinanceScope, work: (tx: any) => Promise<T>): Promise<T>;
  /** Padrões do financeiro da empresa (B1). */
  provision(scope: FinanceScope): Promise<void>;
  /** Empresa nova e vazia do inquilino A (para listas e totais sem resto de outros testes). */
  freshScope(): Promise<FinanceScope>;
};

export const ledgerActor = 'usuario-b2';

export async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message);
  }
  return 'NO_ERROR';
}

export type LedgerFixture = {
  scope: FinanceScope;
  accountId: string;
  otherAccountId: string;
  income: string;
  incomeOther: string;
  expense: string;
  centerA: string;
  centerB: string;
};

export async function ledgerFixture(harness: FinanceLedgerHarness, scope: FinanceScope): Promise<LedgerFixture> {
  await harness.provision(scope);
  const suffix = randomUUID().slice(0, 8);
  const account = await harness.run(scope, (tx) => harness.setup.saveBankAccount(tx, scope,
    { name: `Banco B2 ${suffix}`, kind: 'corrente', openingDate: '2026-01-01' }, ledgerActor));
  const other = await harness.run(scope, (tx) => harness.setup.saveBankAccount(tx, scope,
    { name: `Poupança B2 ${suffix}`, kind: 'poupanca', openingDate: '2026-02-01' }, ledgerActor));
  const centerA = await harness.run(scope, (tx) => harness.setup.saveCostCenter(tx, scope, { name: `Comercial ${suffix}` }, ledgerActor));
  const centerB = await harness.run(scope, (tx) => harness.setup.saveCostCenter(tx, scope, { name: `Operações ${suffix}` }, ledgerActor));
  return {
    scope,
    accountId: account.id,
    otherAccountId: other.id,
    income: defaultCategoryId(scope, 'servicos'),
    incomeOther: defaultCategoryId(scope, 'vendas_produtos'),
    expense: defaultCategoryId(scope, 'aluguel'),
    centerA: centerA.id,
    centerB: centerB.id,
  };
}

export type TitleDraft = { doc: NewDocument; allocations: NewAllocation[]; installments: NewInstallment[] };

/** Título a receber de 1200,00 em 3 parcelas de 400,00 (10/03, 10/04, 10/05 de 2026), rateio inteiro no centro A. */
export function titleDraft(fx: LedgerFixture, over: Partial<NewDocument> & { parts?: number[]; allocations?: NewAllocation[]; dueDates?: string[] } = {}): TitleDraft {
  const { parts = [40_000, 40_000, 40_000], allocations, dueDates, ...docOver } = over;
  const direction = docOver.direction ?? 'receber';
  const total = docOver.totalCents ?? parts.reduce((sum, part) => sum + part, 0);
  const id = docOver.id ?? randomUUID();
  const doc: NewDocument = {
    id,
    direction,
    partyId: null,
    description: 'Consultoria de março',
    documentNumber: 'NF 123',
    competenceDate: '2026-03-01',
    origin: 'manual',
    originRef: null,
    totalCents: total,
    installmentsCount: parts.length,
    fineBp: 200,
    interestMonthlyBp: 100,
    renegotiationId: null,
    ownerId: ledgerActor,
    notes: null,
    idempotencyKey: null,
    createdBy: ledgerActor,
    ...docOver,
  };
  const ownerId = doc.ownerId;
  return {
    doc,
    allocations: allocations ?? [{ line: 1, categoryId: direction === 'receber' ? fx.income : fx.expense, costCenterId: fx.centerA, amountCents: total }],
    installments: parts.map((amountCents, index) => ({
      id: randomUUID(),
      number: index + 1,
      dueDate: dueDates?.[index] ?? `2026-0${3 + index}-10`,
      amountCents,
      ownerId,
      createdBy: ledgerActor,
    })),
  };
}

export function settlementDraft(fx: LedgerFixture, installmentId: string, over: Partial<NewSettlement> = {}): NewSettlement {
  const principalCents = over.principalCents ?? 10_000;
  const fineCents = over.fineCents ?? 0;
  const interestCents = over.interestCents ?? 0;
  const discountCents = over.discountCents ?? 0;
  return {
    id: randomUUID(),
    installmentId,
    kind: 'baixa',
    reversalOf: null,
    paidOn: '2026-03-12',
    bankAccountId: fx.accountId,
    method: 'pix',
    source: 'manual',
    sourceRef: null,
    idempotencyKey: null,
    reason: null,
    createdBy: ledgerActor,
    ...over,
    principalCents,
    fineCents,
    interestCents,
    discountCents,
    totalCents: over.totalCents ?? principalCents + fineCents + interestCents - discountCents,
  };
}

export function reversalDraft(settlement: NewSettlement, over: Partial<NewSettlement> = {}): NewSettlement {
  return { ...settlement, id: randomUUID(), kind: 'estorno', reversalOf: settlement.id, paidOn: '2026-03-20', source: 'manual', sourceRef: null,
    idempotencyKey: null, reason: 'Baixa lançada na parcela errada', ...over };
}

export function entryDraft(fx: LedgerFixture, over: Partial<NewLedgerEntry> = {}): NewLedgerEntry {
  return {
    id: randomUUID(),
    basis: 'caixa',
    entryDate: '2026-03-12',
    amountCents: 10_000,
    categoryId: fx.income,
    costCenterId: fx.centerA,
    bankAccountId: fx.accountId,
    partyId: null,
    documentId: null,
    installmentId: null,
    settlementId: null,
    transferId: null,
    reversalOf: null,
    sourceKind: 'baixa',
    description: 'Recebimento de teste',
    createdBy: ledgerActor,
    ...over,
  };
}

export function transferDraft(fx: LedgerFixture, over: Partial<NewTransfer> = {}): NewTransfer {
  return {
    id: randomUUID(),
    fromAccountId: fx.accountId,
    toAccountId: fx.otherAccountId,
    amountCents: 10_000,
    transferDate: '2026-03-15',
    description: 'Reserva para impostos',
    reversalOf: null,
    reason: null,
    idempotencyKey: null,
    createdBy: ledgerActor,
    ...over,
  };
}

export function financeLedgerContract(harness: () => FinanceLedgerHarness, scopes: () => { a: FinanceScope; b: FinanceScope }): void {
  const h = () => harness();
  const repo = () => harness().repository;
  const insert = (scope: FinanceScope, draft: TitleDraft) => h().run(scope, (tx) => repo().insertDocument(tx, scope, draft.doc, draft.allocations, draft.installments));
  const find = (scope: FinanceScope, id: string) => h().run(scope, (tx) => repo().findDocument(tx, scope, id));
  const settle = (scope: FinanceScope, row: NewSettlement) => h().run(scope, (tx) => repo().insertSettlement(tx, scope, row));
  const installment = async (scope: FinanceScope, documentId: string, number: number) => {
    const aggregate = await find(scope, documentId);
    return aggregate!.installments.find((item) => item.number === number)!;
  };

  it('grava título com rateio e parcelas; findDocument devolve documento, rateio, parcelas, baixas e anexos', async () => {
    const fx = await ledgerFixture(h(), scopes().a);
    const draft = titleDraft(fx, { totalCents: 120_000 });
    draft.allocations = [
      { line: 1, categoryId: fx.income, costCenterId: fx.centerA, amountCents: 72_000 },
      { line: 2, categoryId: fx.incomeOther, costCenterId: null, amountCents: 48_000 },
    ];
    await insert(fx.scope, draft);
    const aggregate = await find(fx.scope, draft.doc.id);
    expect(aggregate).not.toBeNull();
    expect(aggregate!.document).toMatchObject({ id: draft.doc.id, direction: 'receber', totalCents: 120_000, installmentsCount: 3, status: 'ativo',
      origin: 'manual', competenceDate: '2026-03-01', description: 'Consultoria de março', documentNumber: 'NF 123', fineBp: 200, interestMonthlyBp: 100,
      ownerId: ledgerActor, createdBy: ledgerActor });
    expect(aggregate!.allocations).toEqual([
      { documentId: draft.doc.id, line: 1, categoryId: fx.income, costCenterId: fx.centerA, amountCents: 72_000 },
      { documentId: draft.doc.id, line: 2, categoryId: fx.incomeOther, costCenterId: null, amountCents: 48_000 },
    ]);
    expect(aggregate!.installments.map((item) => [item.number, item.dueDate, item.amountCents, item.paidCents, item.openCents, item.status]))
      .toEqual([[1, '2026-03-10', 40_000, 0, 40_000, 'aberta'], [2, '2026-04-10', 40_000, 0, 40_000, 'aberta'], [3, '2026-05-10', 40_000, 0, 40_000, 'aberta']]);
    expect(aggregate!.settlements).toEqual([]);
    expect(aggregate!.attachments).toEqual([]);
    expect(await find(fx.scope, randomUUID())).toBeNull();
    expect(await find(fx.scope, 'nao-e-uuid')).toBeNull();
  });

  it('rateio que não soma o total, parcelas que não somam e categoria do tipo errado: recusados, nada gravado', async () => {
    const fx = await ledgerFixture(h(), scopes().a);
    const allocation = titleDraft(fx);
    allocation.allocations[0]!.amountCents = 119_999;
    expect(await codeOf(insert(fx.scope, allocation))).toBe('FINANCE_ALLOCATION_SUM_MISMATCH');
    expect(await find(fx.scope, allocation.doc.id)).toBeNull();
    const parts = titleDraft(fx, { totalCents: 120_000, parts: [40_000, 40_000, 39_999] });
    expect(await codeOf(insert(fx.scope, parts))).toBe('FINANCE_INSTALLMENT_SUM_MISMATCH');
    const count = titleDraft(fx);
    count.doc.installmentsCount = 2;
    expect(await codeOf(insert(fx.scope, count))).toBe('FINANCE_INSTALLMENT_SUM_MISMATCH');
    const kind = titleDraft(fx);
    kind.allocations[0]!.categoryId = fx.expense;
    expect(await codeOf(insert(fx.scope, kind))).toBe('FINANCE_ALLOCATION_KIND_MISMATCH');
    expect(await find(fx.scope, kind.doc.id)).toBeNull();
    const payable = titleDraft(fx, { direction: 'pagar' });
    payable.allocations[0]!.categoryId = fx.income;
    expect(await codeOf(insert(fx.scope, payable))).toBe('FINANCE_ALLOCATION_KIND_MISMATCH');
    const foreignCategory = titleDraft(fx);
    foreignCategory.allocations[0]!.categoryId = defaultCategoryId(scopes().b, 'servicos');
    expect(await codeOf(insert(fx.scope, foreignCategory))).toBe('FINANCE_REF_NOT_FOUND');
    const zero = titleDraft(fx, { totalCents: 0, parts: [0] });
    expect(await codeOf(insert(fx.scope, zero))).toBe('FINANCE_LEDGER_INVALID');
  });

  it('origem travada não se repete (mesma venda duas vezes) e a chave de idempotência é única por empresa', async () => {
    const fx = await ledgerFixture(h(), scopes().a);
    const ref = randomUUID();
    await insert(fx.scope, titleDraft(fx, { origin: 'venda', originRef: ref }));
    expect(await codeOf(insert(fx.scope, titleDraft(fx, { origin: 'venda', originRef: ref })))).toBe('FINANCE_DUPLICATE_SOURCE');
    await insert(fx.scope, titleDraft(fx, { origin: 'importacao', originRef: ref }));
    await insert(fx.scope, titleDraft(fx, { origin: 'importacao', originRef: ref }));
    const key = `chave-${randomUUID()}`;
    const first = titleDraft(fx, { idempotencyKey: key });
    await insert(fx.scope, first);
    expect(await codeOf(insert(fx.scope, titleDraft(fx, { idempotencyKey: key })))).toBe('FINANCE_IDEMPOTENCY_CONFLICT');
    expect(await h().run(fx.scope, (tx) => repo().findByIdempotencyKey(tx, fx.scope, 'document', key))).toBe(first.doc.id);
    expect(await h().run(fx.scope, (tx) => repo().findByIdempotencyKey(tx, fx.scope, 'settlement', key))).toBeNull();
    expect(await h().run(scopes().b, (tx) => repo().findByIdempotencyKey(tx, scopes().b, 'document', key))).toBeNull();
    const parcel = await installment(fx.scope, first.doc.id, 1);
    const paid = settlementDraft(fx, parcel.id, { idempotencyKey: key });
    await settle(fx.scope, paid);
    expect(await h().run(fx.scope, (tx) => repo().findByIdempotencyKey(tx, fx.scope, 'settlement', key))).toBe(paid.id);
    expect(await codeOf(settle(fx.scope, settlementDraft(fx, parcel.id, { idempotencyKey: key })))).toBe('FINANCE_IDEMPOTENCY_CONFLICT');
    const charge = `cob-${randomUUID()}`;
    await settle(fx.scope, settlementDraft(fx, parcel.id, { source: 'cobranca', sourceRef: charge }));
    expect(await codeOf(settle(fx.scope, settlementDraft(fx, parcel.id, { source: 'cobranca', sourceRef: charge })))).toBe('FINANCE_DUPLICATE_SOURCE');
    const transfer = transferDraft(fx, { idempotencyKey: key });
    await h().run(fx.scope, (tx) => repo().insertTransfer(tx, fx.scope, transfer));
    expect(await h().run(fx.scope, (tx) => repo().findByIdempotencyKey(tx, fx.scope, 'transfer', key))).toBe(transfer.id);
  });

  it('baixa de 100 em parcela de 300 → parcial; estorno → aberta; segundo estorno recusado; acima do aberto recusado; quitação → paga', async () => {
    const fx = await ledgerFixture(h(), scopes().a);
    const draft = titleDraft(fx, { parts: [30_000] });
    await insert(fx.scope, draft);
    const parcel = draft.installments[0]!;
    const paid = settlementDraft(fx, parcel.id, { principalCents: 10_000, fineCents: 200, interestCents: 27 });
    await settle(fx.scope, paid);
    expect(await installment(fx.scope, draft.doc.id, 1)).toMatchObject({ status: 'parcial', paidCents: 10_000, openCents: 20_000 });
    const reversal = reversalDraft(paid);
    await settle(fx.scope, reversal);
    expect(await installment(fx.scope, draft.doc.id, 1)).toMatchObject({ status: 'aberta', paidCents: 0, openCents: 30_000 });
    expect(await codeOf(settle(fx.scope, reversalDraft(paid)))).toBe('SETTLEMENT_ALREADY_REVERSED');
    expect(await codeOf(settle(fx.scope, reversalDraft(reversal)))).toBe('SETTLEMENT_REVERSAL_MISMATCH');
    expect(await codeOf(settle(fx.scope, reversalDraft(paid, { reversalOf: randomUUID() })))).toBe('FINANCE_REF_NOT_FOUND');
    const second = settlementDraft(fx, parcel.id, { principalCents: 5_000 });
    await settle(fx.scope, second);
    expect(await codeOf(settle(fx.scope, reversalDraft(second, { principalCents: 4_999, totalCents: 4_999 })))).toBe('SETTLEMENT_REVERSAL_MISMATCH');
    expect(await codeOf(settle(fx.scope, reversalDraft(second, { bankAccountId: fx.otherAccountId })))).toBe('SETTLEMENT_REVERSAL_MISMATCH');
    await settle(fx.scope, reversalDraft(second));
    expect(await codeOf(settle(fx.scope, settlementDraft(fx, parcel.id, { principalCents: 30_001 })))).toBe('SETTLEMENT_EXCEEDS_OPEN');
    expect(await codeOf(settle(fx.scope, settlementDraft(fx, parcel.id, { totalCents: 1 })))).toBe('FINANCE_LEDGER_INVALID');
    await settle(fx.scope, settlementDraft(fx, parcel.id, { principalCents: 30_000, discountCents: 1_000 }));
    const done = await find(fx.scope, draft.doc.id);
    expect(done!.installments[0]).toMatchObject({ status: 'paga', paidCents: 30_000, openCents: 0 });
    expect(done!.settlements.map((row) => [row.kind, row.principalCents, row.totalCents, row.reversalOf])).toEqual([
      ['baixa', 10_000, 10_227, null], ['estorno', 10_000, 10_227, paid.id], ['baixa', 5_000, 5_000, null], ['estorno', 5_000, 5_000, second.id],
      ['baixa', 30_000, 29_000, null],
    ]);
    expect(await codeOf(settle(fx.scope, settlementDraft(fx, parcel.id, { principalCents: 1 })))).toBe('INSTALLMENT_NOT_OPEN');
    expect(await h().run(fx.scope, (tx) => repo().findSettlement(tx, fx.scope, paid.id))).toMatchObject({ id: paid.id, kind: 'baixa', fineCents: 200 });
    expect(await codeOf(settle(fx.scope, settlementDraft(fx, parcel.id, { paidOn: '2025-12-31' })))).toBe('INSTALLMENT_NOT_OPEN');
  });

  it('baixa antes da abertura da conta é recusada; parcela cancelada não recebe baixa; cancelar parcela com baixa → INSTALLMENT_HAS_SETTLEMENTS', async () => {
    const fx = await ledgerFixture(h(), scopes().a);
    const draft = titleDraft(fx);
    await insert(fx.scope, draft);
    const [first, second, third] = draft.installments;
    expect(await codeOf(settle(fx.scope, settlementDraft(fx, first!.id, { paidOn: '2025-12-31' })))).toBe('FINANCE_BEFORE_OPENING');
    await settle(fx.scope, settlementDraft(fx, first!.id));
    expect(await codeOf(h().run(fx.scope, (tx) => repo().updateInstallment(tx, fx.scope, first!.id, { status: 'cancelada', cancelReason: 'Desistiu', updatedBy: ledgerActor }))))
      .toBe('INSTALLMENT_HAS_SETTLEMENTS');
    await h().run(fx.scope, (tx) => repo().updateInstallment(tx, fx.scope, second!.id, { status: 'cancelada', cancelReason: 'Desistiu', updatedBy: ledgerActor }));
    expect(await codeOf(settle(fx.scope, settlementDraft(fx, second!.id)))).toBe('INSTALLMENT_NOT_OPEN');
    expect(await codeOf(h().run(fx.scope, (tx) => repo().updateInstallment(tx, fx.scope, second!.id, { status: 'renegociada', updatedBy: ledgerActor }))))
      .toBe('INSTALLMENT_STATUS_INVALID');
    expect(await codeOf(h().run(fx.scope, (tx) => repo().updateInstallment(tx, fx.scope, third!.id, { status: 'cancelada', updatedBy: ledgerActor }))))
      .toBe('FINANCE_LEDGER_INVALID');
    await h().run(fx.scope, (tx) => repo().updateInstallment(tx, fx.scope, third!.id, { dueDate: '2026-06-15', dunningPaused: true, paymentMethod: 'boleto',
      expectedBankAccountId: fx.otherAccountId, updatedBy: 'outra-pessoa' }));
    const aggregate = await find(fx.scope, draft.doc.id);
    expect(aggregate!.installments.map((item) => [item.number, item.status, item.dueDate])).toEqual([
      [1, 'parcial', '2026-03-10'], [2, 'cancelada', '2026-04-10'], [3, 'aberta', '2026-06-15'],
    ]);
    expect(aggregate!.installments[1]).toMatchObject({ cancelReason: 'Desistiu', openCents: 0 });
    expect(aggregate!.installments[1]!.cancelledAt).not.toBeNull();
    expect(aggregate!.installments[2]).toMatchObject({ dunningPaused: true, paymentMethod: 'boleto', expectedBankAccountId: fx.otherAccountId, updatedBy: 'outra-pessoa' });
    expect(await codeOf(h().run(fx.scope, (tx) => repo().updateInstallment(tx, fx.scope, randomUUID(), { dueDate: '2026-06-15', updatedBy: ledgerActor }))))
      .toBe('FINANCE_INSTALLMENT_NOT_FOUND');
  });

  it('razão: caixa antes da abertura e caixa sem conta recusados; estorno espelha a linha e não se repete', async () => {
    const fx = await ledgerFixture(h(), scopes().a);
    const entries = (rows: NewLedgerEntry[]) => h().run(fx.scope, (tx) => repo().insertEntries(tx, fx.scope, rows));
    expect(await codeOf(entries([entryDraft(fx, { entryDate: '2025-12-31' })]))).toBe('FINANCE_BEFORE_OPENING');
    expect(await codeOf(entries([entryDraft(fx, { bankAccountId: fx.otherAccountId, entryDate: '2026-01-15' })]))).toBe('FINANCE_BEFORE_OPENING');
    expect(await codeOf(entries([entryDraft(fx, { bankAccountId: null })]))).toBe('FINANCE_LEDGER_INVALID');
    expect(await codeOf(entries([entryDraft(fx, { amountCents: 0 })]))).toBe('FINANCE_LEDGER_INVALID');
    expect(await codeOf(entries([entryDraft(fx, { categoryId: null })]))).toBe('FINANCE_LEDGER_INVALID');
    const competence = entryDraft(fx, { basis: 'competencia', bankAccountId: null, entryDate: '2025-06-30', amountCents: -5_000 });
    const cash = entryDraft(fx);
    await entries([competence, cash]);
    const mirror = entryDraft(fx, { reversalOf: cash.id, amountCents: -10_000, entryDate: '2026-03-20', sourceKind: 'estorno' });
    await entries([mirror]);
    expect(await codeOf(entries([entryDraft(fx, { reversalOf: cash.id, amountCents: -10_000 })]))).toBe('FINANCE_ENTRY_ALREADY_REVERSED');
    expect(await codeOf(entries([entryDraft(fx, { reversalOf: competence.id, amountCents: 4_999, basis: 'competencia', bankAccountId: null })])))
      .toBe('FINANCE_ENTRY_REVERSAL_MISMATCH');
    expect(await codeOf(entries([entryDraft(fx, { reversalOf: competence.id, amountCents: 5_000 })]))).toBe('FINANCE_ENTRY_REVERSAL_MISMATCH');
    const listed = await h().run(fx.scope, (tx) => repo().listEntries(tx, fx.scope, { ids: [competence.id, cash.id, mirror.id] }));
    expect(listed.map((row) => [row.basis, row.amountCents, row.competence, row.reversalOf])).toEqual([
      ['competencia', -5_000, '2025-06', null], ['caixa', 10_000, '2026-03', null], ['caixa', -10_000, '2026-03', cash.id],
    ]);
  });

  it('transferência e estorno da transferência; mesma conta, valor zero e segundo estorno recusados', async () => {
    const fx = await ledgerFixture(h(), scopes().a);
    const transfer = transferDraft(fx);
    const save = (row: NewTransfer) => h().run(fx.scope, (tx) => repo().insertTransfer(tx, fx.scope, row));
    await save(transfer);
    expect(await codeOf(save(transferDraft(fx, { toAccountId: fx.accountId })))).toBe('FINANCE_LEDGER_INVALID');
    expect(await codeOf(save(transferDraft(fx, { amountCents: 0 })))).toBe('FINANCE_LEDGER_INVALID');
    expect(await codeOf(save(transferDraft(fx, { transferDate: '2026-01-20' })))).toBe('FINANCE_BEFORE_OPENING');
    const back = transferDraft(fx, { fromAccountId: fx.otherAccountId, toAccountId: fx.accountId, reversalOf: transfer.id, reason: 'Valor errado' });
    expect(await codeOf(save({ ...back, id: randomUUID(), reason: null }))).toBe('FINANCE_LEDGER_INVALID');
    expect(await codeOf(save({ ...back, id: randomUUID(), amountCents: 9_000 }))).toBe('FINANCE_TRANSFER_REVERSAL_MISMATCH');
    await save(back);
    expect(await codeOf(save({ ...back, id: randomUUID() }))).toBe('FINANCE_TRANSFER_ALREADY_REVERSED');
    expect(await h().run(fx.scope, (tx) => repo().findTransfer(tx, fx.scope, back.id))).toMatchObject({ reversalOf: transfer.id, amountCents: 10_000 });
    const lines = [
      entryDraft(fx, { amountCents: -10_000, categoryId: null, costCenterId: null, transferId: transfer.id, sourceKind: 'transferencia' }),
      entryDraft(fx, { amountCents: 10_000, categoryId: null, costCenterId: null, bankAccountId: fx.otherAccountId, transferId: transfer.id, sourceKind: 'transferencia' }),
    ];
    await h().run(fx.scope, (tx) => repo().insertEntries(tx, fx.scope, lines));
    const listed = await h().run(fx.scope, (tx) => repo().listEntries(tx, fx.scope, { transferId: transfer.id }));
    expect(listed.reduce((sum, row) => sum + row.amountCents, 0)).toBe(0);
  });

  it('updateDocument troca rateio (soma conferida), texto e dono; lockInstallments devolve na ordem do id', async () => {
    const fx = await ledgerFixture(h(), scopes().a);
    const draft = titleDraft(fx);
    await insert(fx.scope, draft);
    await h().run(fx.scope, (tx) => repo().updateDocument(tx, fx.scope, draft.doc.id, {
      description: 'Consultoria de março (revista)',
      documentNumber: null,
      notes: 'Cliente pediu 60/40',
      ownerId: 'novo-dono',
      allocations: [
        { line: 1, categoryId: fx.income, costCenterId: fx.centerA, amountCents: 72_000 },
        { line: 2, categoryId: fx.income, costCenterId: fx.centerB, amountCents: 48_000 },
      ],
      updatedBy: 'outra-pessoa',
    }));
    const aggregate = await find(fx.scope, draft.doc.id);
    expect(aggregate!.document).toMatchObject({ description: 'Consultoria de março (revista)', documentNumber: null, notes: 'Cliente pediu 60/40',
      ownerId: 'novo-dono', updatedBy: 'outra-pessoa' });
    expect(aggregate!.allocations.map((row) => [row.line, row.costCenterId, row.amountCents])).toEqual([[1, fx.centerA, 72_000], [2, fx.centerB, 48_000]]);
    expect(await codeOf(h().run(fx.scope, (tx) => repo().updateDocument(tx, fx.scope, draft.doc.id, {
      allocations: [{ line: 1, categoryId: fx.income, costCenterId: null, amountCents: 1 }], updatedBy: ledgerActor,
    })))).toBe('FINANCE_ALLOCATION_SUM_MISMATCH');
    expect(await codeOf(h().run(fx.scope, (tx) => repo().updateDocument(tx, fx.scope, draft.doc.id, {
      allocations: [{ line: 1, categoryId: fx.expense, costCenterId: null, amountCents: 120_000 }], updatedBy: ledgerActor,
    })))).toBe('FINANCE_ALLOCATION_KIND_MISMATCH');
    expect((await find(fx.scope, draft.doc.id))!.allocations).toHaveLength(2);
    expect(await codeOf(h().run(fx.scope, (tx) => repo().updateDocument(tx, fx.scope, draft.doc.id, { status: 'renegociado', updatedBy: ledgerActor }))))
      .toBe('NO_ERROR');
    expect(await codeOf(h().run(fx.scope, (tx) => repo().updateDocument(tx, fx.scope, draft.doc.id, { status: 'cancelado', updatedBy: ledgerActor }))))
      .toBe('FINANCE_DOCUMENT_STATUS_INVALID');
    expect(await codeOf(h().run(fx.scope, (tx) => repo().updateDocument(tx, fx.scope, randomUUID(), { notes: 'x', updatedBy: ledgerActor }))))
      .toBe('FINANCE_DOCUMENT_NOT_FOUND');
    const ids = draft.installments.map((item) => item.id);
    const locked = await h().run(fx.scope, (tx) => repo().lockInstallments(tx, fx.scope, [...ids].reverse()));
    expect(locked.map((row) => row.id)).toEqual([...ids].sort());
    expect(await h().run(scopes().b, (tx) => repo().lockInstallments(tx, scopes().b, ids))).toEqual([]);
  });

  it('renegociação grava os itens; o documento novo aponta para ela; parcela não entra em duas renegociações', async () => {
    const fx = await ledgerFixture(h(), scopes().a);
    const old = titleDraft(fx);
    await insert(fx.scope, old);
    const renegotiationId = randomUUID();
    const key = `reneg-${randomUUID()}`;
    await h().run(fx.scope, (tx) => repo().insertRenegotiation(tx, fx.scope, {
      id: renegotiationId, direction: 'receber', partyId: null, adjustmentCents: 5_000, reason: 'Cliente pediu mais prazo', idempotencyKey: key, createdBy: ledgerActor,
    }, [{ installmentId: old.installments[0]!.id, openCents: 40_000 }, { installmentId: old.installments[1]!.id, openCents: 40_000 }]));
    expect(await h().run(fx.scope, (tx) => repo().findByIdempotencyKey(tx, fx.scope, 'renegotiation', key))).toBe(renegotiationId);
    const fresh = titleDraft(fx, { origin: 'renegociacao', renegotiationId, parts: [42_500, 42_500] });
    await insert(fx.scope, fresh);
    expect((await find(fx.scope, fresh.doc.id))!.document).toMatchObject({ origin: 'renegociacao', renegotiationId });
    expect(await codeOf(insert(fx.scope, titleDraft(fx, { origin: 'renegociacao', renegotiationId, parts: [85_000] })))).toBe('FINANCE_DUPLICATE_SOURCE');
    expect(await codeOf(insert(fx.scope, titleDraft(fx, { origin: 'manual', renegotiationId: randomUUID() })))).toBe('FINANCE_LEDGER_INVALID');
    expect(await codeOf(h().run(fx.scope, (tx) => repo().insertRenegotiation(tx, fx.scope, {
      id: randomUUID(), direction: 'receber', partyId: null, adjustmentCents: 0, reason: 'De novo', idempotencyKey: null, createdBy: ledgerActor,
    }, [{ installmentId: old.installments[0]!.id, openCents: 40_000 }])))).toBe('FINANCE_INSTALLMENT_ALREADY_RENEGOTIATED');
  });

  it('anexos: grava, lista no documento e apaga; tipo e tamanho conferidos', async () => {
    const fx = await ledgerFixture(h(), scopes().a);
    const draft = titleDraft(fx);
    await insert(fx.scope, draft);
    const attachment = { id: randomUUID(), documentId: draft.doc.id, storageKey: `fin/${randomUUID()}.pdf`, fileName: 'boleto.pdf', mime: 'application/pdf' as const,
      sizeBytes: 2048, createdBy: ledgerActor };
    await h().run(fx.scope, (tx) => repo().insertAttachment(tx, fx.scope, attachment));
    expect((await find(fx.scope, draft.doc.id))!.attachments).toMatchObject([{ id: attachment.id, fileName: 'boleto.pdf', sizeBytes: 2048 }]);
    expect(await codeOf(h().run(fx.scope, (tx) => repo().insertAttachment(tx, fx.scope, { ...attachment, id: randomUUID(), storageKey: 'x', sizeBytes: 10_485_761 }))))
      .toBe('FINANCE_LEDGER_INVALID');
    const wrongMime = { ...attachment, id: randomUUID(), storageKey: 'y', mime: 'text/plain' } as unknown as NewAttachment;
    expect(await codeOf(h().run(fx.scope, (tx) => repo().insertAttachment(tx, fx.scope, wrongMime)))).toBe('FINANCE_LEDGER_INVALID');
    expect(await h().run(scopes().b, (tx) => repo().deleteAttachment(tx, scopes().b, attachment.id))).toBe(false);
    expect(await h().run(fx.scope, (tx) => repo().deleteAttachment(tx, fx.scope, attachment.id))).toBe(true);
    expect((await find(fx.scope, draft.doc.id))!.attachments).toEqual([]);
  });

  it('isolamento: B não lê, não trava, não baixa, não lança e não transfere na A', async () => {
    const fx = await ledgerFixture(h(), scopes().a);
    const fxB = await ledgerFixture(h(), scopes().b);
    const draft = titleDraft(fx);
    await insert(fx.scope, draft);
    const b = scopes().b;
    expect(await find(b, draft.doc.id)).toBeNull();
    expect((await h().run(b, (tx) => repo().listTitles(tx, b, { documentId: draft.doc.id }, { costCenterIds: 'all', bankAccountIds: 'all' }))).total).toBe(0);
    expect(await codeOf(settle(b, settlementDraft(fxB, draft.installments[0]!.id)))).toBe('FINANCE_REF_NOT_FOUND');
    expect(await codeOf(h().run(b, (tx) => repo().insertEntries(tx, b, [entryDraft(fxB, { documentId: draft.doc.id })])))).toBe('FINANCE_REF_NOT_FOUND');
    expect(await codeOf(h().run(b, (tx) => repo().insertEntries(tx, b, [entryDraft(fxB, { bankAccountId: fx.accountId })])))).toBe('FINANCE_REF_NOT_FOUND');
    expect(await codeOf(h().run(b, (tx) => repo().insertTransfer(tx, b, transferDraft(fxB, { toAccountId: fx.accountId }))))).toBe('FINANCE_REF_NOT_FOUND');
    expect(await codeOf(h().run(b, (tx) => repo().updateInstallment(tx, b, draft.installments[0]!.id, { dueDate: '2027-01-01', updatedBy: ledgerActor }))))
      .toBe('FINANCE_INSTALLMENT_NOT_FOUND');
    expect(await codeOf(h().run(b, (tx) => repo().updateDocument(tx, b, draft.doc.id, { notes: 'invadido', updatedBy: ledgerActor })))).toBe('FINANCE_DOCUMENT_NOT_FOUND');
    const withForeignCenter = titleDraft(fxB);
    withForeignCenter.allocations[0]!.costCenterId = fx.centerA;
    expect(await codeOf(insert(b, withForeignCenter))).toBe('FINANCE_REF_NOT_FOUND');
    expect((await find(fx.scope, draft.doc.id))!.installments[0]).toMatchObject({ status: 'aberta', paidCents: 0, dueDate: '2026-03-10' });
  });

  it('listTitles: filtros, vencidas, totais, página e visibilidade (dono e TODO o rateio no centro visível)', async () => {
    const scope = await h().freshScope();
    const fx = await ledgerFixture(h(), scope);
    const mine = titleDraft(fx, { description: 'Mensalidade Ação Social', ownerId: 'vendedor-1', parts: [10_000, 20_000], dueDates: ['2026-03-10', '2026-12-10'] });
    const split = titleDraft(fx, { description: 'Projeto dividido', ownerId: 'vendedor-2', parts: [50_000],
      allocations: [
        { line: 1, categoryId: fx.income, costCenterId: fx.centerA, amountCents: 30_000 },
        { line: 2, categoryId: fx.income, costCenterId: fx.centerB, amountCents: 20_000 },
      ] });
    const payable = titleDraft(fx, { direction: 'pagar', description: 'Aluguel da loja', ownerId: 'vendedor-1', parts: [70_000], dueDates: ['2026-04-01'],
      competenceDate: '2026-04-01', origin: 'venda', originRef: randomUUID() });
    for (const draft of [mine, split, payable]) await insert(scope, draft);
    await settle(scope, settlementDraft(fx, mine.installments[0]!.id, { principalCents: 4_000, bankAccountId: fx.otherAccountId }));
    const list = (filter: Parameters<FinanceLedgerRepository['listTitles']>[2], visibility: Parameters<FinanceLedgerRepository['listTitles']>[3] = { costCenterIds: 'all', bankAccountIds: 'all' }) =>
      h().run(scope, (tx) => repo().listTitles(tx, scope, filter, visibility));

    const all = await list({ today: '2026-06-01' });
    expect(all.total).toBe(4);
    expect(all.items.map((item) => [item.description, item.number, item.installmentsCount, item.dueDate, item.openCents, item.overdue])).toEqual([
      ['Mensalidade Ação Social', 1, 2, '2026-03-10', 6_000, true],
      ['Projeto dividido', 1, 1, '2026-03-10', 50_000, true],
      ['Aluguel da loja', 1, 1, '2026-04-01', 70_000, true],
      ['Mensalidade Ação Social', 2, 2, '2026-12-10', 20_000, false],
    ]);
    expect(all.sums).toEqual({ amountCents: 150_000, paidCents: 4_000, openCents: 146_000, overdueCents: 126_000 });
    expect(all.items[1]).toMatchObject({ categoryIds: [fx.income], costCenterIds: [fx.centerA, fx.centerB].sort(), direction: 'receber', origin: 'manual' });
    expect(all.items[0]).toMatchObject({ status: 'parcial', paidCents: 4_000, documentId: mine.doc.id, installmentId: mine.installments[0]!.id, partyId: null });

    expect((await list({ direction: 'pagar' })).items.map((item) => item.description)).toEqual(['Aluguel da loja']);
    expect((await list({ origin: 'venda' })).total).toBe(1);
    expect((await list({ status: 'vencida', today: '2026-06-01' })).total).toBe(3);
    expect((await list({ status: 'vencida', today: '2026-03-10' })).total).toBe(0);
    expect((await list({ status: 'parcial' })).items.map((item) => item.installmentId)).toEqual([mine.installments[0]!.id]);
    expect((await list({ dueFrom: '2026-04-01', dueTo: '2026-12-31' })).total).toBe(2);
    expect((await list({ competence: '2026-04' })).items.map((item) => item.description)).toEqual(['Aluguel da loja']);
    expect((await list({ q: 'acao social' })).total).toBe(2);
    expect((await list({ q: '100%' })).total).toBe(0);
    expect((await list({ costCenterId: fx.centerB })).items.map((item) => item.description)).toEqual(['Projeto dividido']);
    expect((await list({ categoryId: fx.expense })).items.map((item) => item.description)).toEqual(['Aluguel da loja']);
    expect((await list({ bankAccountId: fx.otherAccountId })).items.map((item) => item.installmentId)).toEqual([mine.installments[0]!.id]);
    expect((await list({ documentId: split.doc.id })).total).toBe(1);
    const page = await list({ page: 2, pageSize: 3 });
    expect(page.total).toBe(4);
    expect(page.items.map((item) => item.dueDate)).toEqual(['2026-12-10']);
    expect(page.sums.amountCents).toBe(150_000);
    expect(await codeOf(list({ partyId: 'nao-e-uuid' }))).toBe('FINANCE_LEDGER_INVALID');
    expect(await codeOf(list({ competence: '2026-13' }))).toBe('FINANCE_LEDGER_INVALID');

    const own = await list({}, { ownerId: 'vendedor-1', costCenterIds: 'all', bankAccountIds: 'all' });
    expect(own.items.map((item) => item.description)).toEqual(['Mensalidade Ação Social', 'Aluguel da loja', 'Mensalidade Ação Social']);
    expect(own.sums.amountCents).toBe(100_000);
    const onlyA = await list({}, { costCenterIds: [fx.centerA], bankAccountIds: 'all' });
    expect(onlyA.items.map((item) => item.description)).toEqual(['Mensalidade Ação Social', 'Aluguel da loja', 'Mensalidade Ação Social']);
    expect((await list({}, { costCenterIds: [], bankAccountIds: 'all' })).total).toBe(0);
    await h().run(scope, (tx) => repo().updateInstallment(tx, scope, payable.installments[0]!.id, { expectedBankAccountId: fx.otherAccountId, updatedBy: ledgerActor }));
    const accountScope = await list({}, { costCenterIds: 'all', bankAccountIds: [fx.accountId] });
    expect(accountScope.items.map((item) => item.description)).toEqual(['Mensalidade Ação Social', 'Projeto dividido', 'Mensalidade Ação Social']);
  });

  it('F3-FIX12 listTitles: paidOn = última baixa ATIVA da parcela quitada (parcial e aberta: null; estornada não conta); createdAt do título', async () => {
    const scope = await h().freshScope();
    const fx = await ledgerFixture(h(), scope);
    // Quatro parcelas de 400,00: vencem 10/03, 10/04, 10/05 e 10/06.
    const draft = titleDraft(fx, { parts: [40_000, 40_000, 40_000, 40_000], dueDates: ['2026-03-10', '2026-04-10', '2026-05-10', '2026-06-10'] });
    await insert(scope, draft);
    const [march, april, may, june] = draft.installments.map((row) => row.id) as [string, string, string, string];
    // Mês trocado: vence em março, paga em abril.
    await settle(scope, settlementDraft(fx, march, { principalCents: 40_000, paidOn: '2026-04-02' }));
    // Parcial: só metade paga.
    await settle(scope, settlementDraft(fx, april, { principalCents: 20_000, paidOn: '2026-04-09' }));
    // Estornada não conta: duas metades (12/03 e 20/05), estorna a de 20/05 e paga a outra metade em 01/04.
    await settle(scope, settlementDraft(fx, may, { principalCents: 20_000, paidOn: '2026-03-12' }));
    const late = settlementDraft(fx, may, { principalCents: 20_000, paidOn: '2026-05-20' });
    await settle(scope, late);
    await settle(scope, reversalDraft(late, { paidOn: late.paidOn }));
    await settle(scope, settlementDraft(fx, may, { principalCents: 20_000, paidOn: '2026-04-01' }));
    // Junho: quitada e estornada por inteiro → volta a aberta, sem data de pagamento.
    const full = settlementDraft(fx, june, { principalCents: 40_000, paidOn: '2026-06-10' });
    await settle(scope, full);
    await settle(scope, reversalDraft(full, { paidOn: full.paidOn }));

    const list = await h().run(scope, (tx) => repo().listTitles(tx, scope, { today: '2026-07-01' }, { costCenterIds: 'all', bankAccountIds: 'all' }));
    const byId = new Map(list.items.map((item) => [item.installmentId, item]));
    expect([march, april, may, june].map((id) => [byId.get(id)!.status, byId.get(id)!.paidOn])).toEqual([
      ['paga', '2026-04-02'],
      ['parcial', null],
      ['paga', '2026-04-01'],
      ['aberta', null],
    ]);
    for (const item of list.items) {
      expect(typeof item.documentCreatedAt).toBe('string');
      expect(Number.isNaN(Date.parse(item.documentCreatedAt))).toBe(false);
      expect(new Date(item.documentCreatedAt).toISOString()).toBe(item.documentCreatedAt);
    }
  });
}
