import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';

import { defaultBankAccountId, defaultCategoryId } from '../../api/src/finance/setup/default-chart.js';

import type { EffectiveAccess } from '../../api/src/access-control/access.types.js';
import type { FinanceLedgerRepository, LedgerEntryRow } from '../../api/src/finance/ledger/index.js';
import type { CreateDocumentInput, FinanceActor, FinanceLedgerService } from '../../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope, FinanceSetupRepository } from '../../api/src/finance/setup/index.js';

/*
 * F3-B3: contrato do FinanceLedgerService, rodado no repositório em memória (finance-ledger-service.test.ts)
 * e no Postgres como dz23_app (finance-ledger-service.integration.test.ts). Os dois têm de lançar o MESMO
 * razão: mesmos valores, mesmas recusas e os mesmos códigos.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- a transação é a do armazenamento testado */
export type FinanceLedgerServiceHarness = {
  service: FinanceLedgerService<any>;
  ledger: FinanceLedgerRepository<any>;
  setup: FinanceSetupRepository<any>;
  /** Uma transação no escopo da empresa (no banco: withTenantScope). */
  run<T>(scope: FinanceScope, work: (tx: any) => Promise<T>): Promise<T>;
  /** Empresa nova do inquilino A, com os padrões do financeiro (B1). */
  freshScope(): Promise<FinanceScope>;
  /** Pessoa da empresa: pf com CPF (consumidor) ou pj com CNPJ. */
  addParty(scope: FinanceScope, kind: 'pf' | 'pj'): Promise<string>;
  /** Ações gravadas na trilha da empresa, na ordem. */
  auditActions(scope: FinanceScope): Promise<string[]>;
};
/* eslint-enable @typescript-eslint/no-explicit-any */

export const serviceActorId = 'usuario-b3';

export const ownerAccess: EffectiveAccess = {
  profileId: 'perfil-dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};

export function restrictedAccess(costCenterIds: string[], bankAccountIds: string[]): EffectiveAccess {
  return {
    profileId: 'perfil-restrito', profileName: 'Financeiro restrito', isOwner: false,
    grants: [{ resource: 'finance_receivables', actions: ['view', 'create', 'edit', 'approve'], ownOnly: false },
      { resource: 'finance_payables', actions: ['view', 'create', 'edit', 'approve'], ownOnly: false },
      { resource: 'bank_accounts', actions: ['view', 'create', 'edit'], ownOnly: false }],
    scopes: { costCenterIds, bankAccountIds },
  };
}

export const apiActor: FinanceActor = { actorId: serviceActorId, access: ownerAccess, via: 'api' };

export type ServiceFixture = {
  scope: FinanceScope;
  accountX: string;
  accountY: string;
  caixa: string;
  income: string;
  incomeOther: string;
  expense: string;
  interestIn: string;
  centerA: string;
  centerB: string;
  personPf: string;
  companyPj: string;
};

export async function serviceFixture(h: FinanceLedgerServiceHarness): Promise<ServiceFixture> {
  const scope = await h.freshScope();
  const suffix = randomUUID().slice(0, 8);
  const accountX = await h.run(scope, (tx) => h.setup.saveBankAccount(tx, scope, { name: `Banco X ${suffix}`, kind: 'corrente', openingDate: '2027-01-01' }, serviceActorId));
  const accountY = await h.run(scope, (tx) => h.setup.saveBankAccount(tx, scope, { name: `Banco Y ${suffix}`, kind: 'poupanca', openingDate: '2027-01-01' }, serviceActorId));
  const centerA = await h.run(scope, (tx) => h.setup.saveCostCenter(tx, scope, { name: `Comercial ${suffix}` }, serviceActorId));
  const centerB = await h.run(scope, (tx) => h.setup.saveCostCenter(tx, scope, { name: `Operações ${suffix}` }, serviceActorId));
  return {
    scope,
    accountX: accountX.id,
    accountY: accountY.id,
    caixa: defaultBankAccountId(scope),
    income: defaultCategoryId(scope, 'servicos'),
    incomeOther: defaultCategoryId(scope, 'vendas_produtos'),
    expense: defaultCategoryId(scope, 'aluguel'),
    interestIn: defaultCategoryId(scope, 'juros_recebidos'),
    centerA: centerA.id,
    centerB: centerB.id,
    personPf: await h.addParty(scope, 'pf'),
    companyPj: await h.addParty(scope, 'pj'),
  };
}

/** A receber de 1200,00 em 3 parcelas mensais de 400,00 (10/03, 10/04, 10/05 de 2027), rateio inteiro no centro A. */
export function receivable(fx: ServiceFixture, over: Partial<CreateDocumentInput> = {}): CreateDocumentInput {
  return {
    direction: 'receber',
    partyId: fx.companyPj,
    description: 'Consultoria de março',
    documentNumber: 'NF 123',
    competenceDate: '2027-03-01',
    origin: 'manual',
    ownerId: serviceActorId,
    allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 120_000 }],
    installments: { count: 3, firstDueDate: '2027-03-10', every: 'mes' },
    idempotencyKey: `titulo-${randomUUID()}`,
    ...over,
  };
}

export async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message);
  }
  return 'NO_ERROR';
}

const sum = (rows: readonly { amountCents: number }[]) => rows.reduce((total, row) => total + row.amountCents, 0);
const desc = (left: number, right: number) => right - left;

export function financeLedgerServiceContract(harness: () => FinanceLedgerServiceHarness): void {
  const h = () => harness();
  const svc = () => harness().service;
  const entries = (scope: FinanceScope): Promise<LedgerEntryRow[]> => h().run(scope, (tx) => h().ledger.listEntries(tx, scope, {}));
  const basis = async (scope: FinanceScope, wanted: 'caixa' | 'competencia') => (await entries(scope)).filter((row) => row.basis === wanted);
  const cashOf = async (scope: FinanceScope, accountId: string) => sum((await basis(scope, 'caixa')).filter((row) => row.bankAccountId === accountId));
  const create = (fx: ServiceFixture, input: CreateDocumentInput, actor: FinanceActor = apiActor) => h().run(fx.scope, (tx) => svc().createDocument(tx, actor, fx.scope, input));
  const document = (fx: ServiceFixture, id: string) => h().run(fx.scope, async (tx) => (await h().ledger.findDocument(tx, fx.scope, id))!);

  it('título a receber de 1200 em 3 parcelas → 3 de 400 mensais e competência +1200; trilha finance.document.create', async () => {
    const fx = await serviceFixture(h());
    const view = await create(fx, receivable(fx));
    expect(view.replayed).toBe(false);
    expect(view.document).toMatchObject({ direction: 'receber', totalCents: 120_000, installmentsCount: 3, origin: 'manual', status: 'ativo', fineBp: 200, interestMonthlyBp: 100 });
    expect(view.installments.map((row) => [row.number, row.dueDate, row.amountCents, row.status])).toEqual([
      [1, '2027-03-10', 40_000, 'aberta'], [2, '2027-04-10', 40_000, 'aberta'], [3, '2027-05-10', 40_000, 'aberta'],
    ]);
    const competence = await basis(fx.scope, 'competencia');
    expect(competence.map((row) => [row.entryDate, row.amountCents, row.categoryId, row.costCenterId, row.documentId])).toEqual([
      ['2027-03-01', 120_000, fx.income, fx.centerA, view.document.id],
    ]);
    expect(await basis(fx.scope, 'caixa')).toEqual([]);
    expect(await h().auditActions(fx.scope)).toEqual(['finance.document.create']);
  });

  it('baixa com 2 dias de atraso = amount-due: 40827 (principal 40000, multa 800, juros 27); caixa +40000/+800/+27; estorno zera o caixa e reabre', async () => {
    const fx = await serviceFixture(h());
    const view = await create(fx, receivable(fx));
    const first = view.installments[0]!;
    const due = await h().run(fx.scope, (tx) => svc().amountDue(tx, fx.scope, first.id, '2027-03-12'));
    expect(due).toMatchObject({ principalCents: 40_000, fineCents: 800, interestCents: 27, discountCents: 0, totalCents: 40_827, lateDays: 2 });

    const settled = await h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: first.id, paidOn: '2027-03-12', bankAccountId: fx.accountX,
      method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    expect(settled.settlement).toMatchObject({ kind: 'baixa', principalCents: 40_000, fineCents: 800, interestCents: 27, discountCents: 0, totalCents: 40_827 });
    expect(settled.installment).toMatchObject({ status: 'paga', paidCents: 40_000, openCents: 0 });
    expect(settled.entries.filter((row) => row.basis === 'caixa').map((row) => row.amountCents).sort(desc)).toEqual([40_000, 800, 27]);
    expect(await cashOf(fx.scope, fx.accountX)).toBe(40_827);
    // Competência: o título (+1200) mais multa e juros na data da baixa.
    expect(sum(await basis(fx.scope, 'competencia'))).toBe(120_827);

    const reversed = await h().run(fx.scope, (tx) => svc().reverseSettlement(tx, apiActor, fx.scope, { settlementId: settled.settlement.id,
      reason: 'Baixa lançada na parcela errada', idempotencyKey: `estorno-${randomUUID()}` }));
    expect(reversed.settlement).toMatchObject({ kind: 'estorno', reversalOf: settled.settlement.id, totalCents: 40_827, paidOn: '2027-03-12' });
    expect(reversed.installment).toMatchObject({ status: 'aberta', paidCents: 0 });
    expect(await cashOf(fx.scope, fx.accountX)).toBe(0);
    expect(sum(await basis(fx.scope, 'competencia'))).toBe(120_000);
    expect(await codeOf(h().run(fx.scope, (tx) => svc().reverseSettlement(tx, apiActor, fx.scope, { settlementId: settled.settlement.id, reason: 'De novo',
      idempotencyKey: `estorno-${randomUUID()}` })))).toBe('SETTLEMENT_ALREADY_REVERSED');
    expect(await codeOf(h().run(fx.scope, (tx) => svc().reverseSettlement(tx, apiActor, fx.scope, { settlementId: reversed.settlement.id, reason: 'Estorno do estorno',
      idempotencyKey: `estorno-${randomUUID()}` })))).toBe('FINANCE_REVERSAL_OF_REVERSAL');
    expect(await h().auditActions(fx.scope)).toEqual(['finance.document.create', 'finance.settlement.create', 'finance.settlement.reverse']);
  });

  it('baixa parcial deixa parcial; principal acima do aberto → SETTLEMENT_EXCEEDS_OPEN; parcela paga → INSTALLMENT_NOT_OPEN', async () => {
    const fx = await serviceFixture(h());
    const view = await create(fx, receivable(fx));
    const first = view.installments[0]!;
    const settle = (principalCents: number) => h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: first.id, paidOn: '2027-03-05',
      bankAccountId: fx.accountX, method: 'dinheiro', principalCents, source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    const partial = await settle(10_000);
    expect(partial.installment).toMatchObject({ status: 'parcial', paidCents: 10_000, openCents: 30_000 });
    expect(partial.settlement).toMatchObject({ fineCents: 0, interestCents: 0, discountCents: 0, totalCents: 10_000 });
    expect(await codeOf(settle(30_001))).toBe('SETTLEMENT_EXCEEDS_OPEN');
    await settle(30_000);
    expect(await codeOf(settle(1))).toBe('INSTALLMENT_NOT_OPEN');
  });

  it('despesa de 350 rateada 60/40 entre dois centros → competência −210 e −140', async () => {
    const fx = await serviceFixture(h());
    await create(fx, receivable(fx, { direction: 'pagar', description: 'Aluguel de março', partyId: fx.companyPj, installments: [{ dueDate: '2027-03-05', amountCents: 35_000 }],
      allocations: [{ categoryId: fx.expense, costCenterId: fx.centerA, amountCents: 21_000 }, { categoryId: fx.expense, costCenterId: fx.centerB, amountCents: 14_000 }] }));
    expect((await basis(fx.scope, 'competencia')).map((row) => [row.costCenterId, row.amountCents]).sort()).toEqual([[fx.centerA, -21_000], [fx.centerB, -14_000]].sort());
  });

  it('rateio de 1000 em 3 linhas iguais → caixa 334/333/333', async () => {
    const fx = await serviceFixture(h());
    const view = await create(fx, receivable(fx, { installments: [{ dueDate: '2027-03-10', amountCents: 1_000 }, { dueDate: '2027-04-10', amountCents: 2_000 }],
      allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 1_000 }, { categoryId: fx.incomeOther, costCenterId: fx.centerA, amountCents: 1_000 },
        { categoryId: fx.income, costCenterId: fx.centerB, amountCents: 1_000 }] }));
    const settled = await h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountX, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    expect(settled.entries.map((row) => row.amountCents).sort(desc)).toEqual([334, 333, 333]);
  });

  it('renegociar 2 parcelas de 400 com acréscimo de 50 → parcelas antigas renegociadas, título novo de 850 e competência só +50', async () => {
    const fx = await serviceFixture(h());
    const view = await create(fx, receivable(fx));
    const [first, second] = view.installments;
    const before = sum(await basis(fx.scope, 'competencia'));
    const renegotiated = await h().run(fx.scope, (tx) => svc().renegotiate(tx, apiActor, fx.scope, { installmentIds: [first!.id, second!.id], adjustmentCents: 5_000,
      reason: 'Cliente pediu mais prazo', installments: { count: 2, firstDueDate: '2027-06-10', every: 'mes' }, idempotencyKey: `reneg-${randomUUID()}` }));
    expect(renegotiated.document).toMatchObject({ origin: 'renegociacao', totalCents: 85_000, partyId: fx.companyPj, direction: 'receber', status: 'ativo' });
    expect(renegotiated.document.renegotiationId).toBeTruthy();
    expect(renegotiated.installments.map((row) => row.amountCents)).toEqual([42_500, 42_500]);
    expect(sum(renegotiated.allocations)).toBe(85_000);
    expect(sum(await basis(fx.scope, 'competencia')) - before).toBe(5_000);
    const old = await document(fx, view.document.id);
    expect(old.installments.map((row) => row.status)).toEqual(['renegociada', 'renegociada', 'aberta']);
    expect(old.document.status).toBe('ativo');
    expect(await codeOf(h().run(fx.scope, (tx) => svc().renegotiate(tx, apiActor, fx.scope, { installmentIds: [first!.id], adjustmentCents: 0, reason: 'De novo',
      installments: [{ dueDate: '2027-07-10', amountCents: 40_000 }], idempotencyKey: `reneg-${randomUUID()}` })))).toBe('INSTALLMENT_NOT_OPEN');
    expect(await h().auditActions(fx.scope)).toContain('finance.renegotiation.create');
  });

  it('renegociar exige o mesmo cliente e a mesma direção', async () => {
    const fx = await serviceFixture(h());
    const one = await create(fx, receivable(fx));
    const other = await create(fx, receivable(fx, { partyId: fx.personPf, fineBp: 200 }));
    expect(await codeOf(h().run(fx.scope, (tx) => svc().renegotiate(tx, apiActor, fx.scope, { installmentIds: [one.installments[0]!.id, other.installments[0]!.id],
      adjustmentCents: 0, reason: 'Junta tudo', installments: { count: 1, firstDueDate: '2027-06-10', every: 'mes' }, idempotencyKey: `reneg-${randomUUID()}` })))).toBe('FINANCE_RENEGOTIATION_INVALID');
  });

  it('cancelar parcela baixada → INSTALLMENT_HAS_SETTLEMENTS; sem baixa → competência −400; todas canceladas → título cancelado', async () => {
    const fx = await serviceFixture(h());
    const view = await create(fx, receivable(fx));
    const [first, second, third] = view.installments;
    await h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: first!.id, paidOn: '2027-03-10', bankAccountId: fx.accountX, method: 'pix',
      source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    expect(await codeOf(h().run(fx.scope, (tx) => svc().cancelInstallments(tx, apiActor, fx.scope, { installmentIds: [first!.id], reason: 'Cliente desistiu' })))).toBe('INSTALLMENT_HAS_SETTLEMENTS');
    const cancelled = await h().run(fx.scope, (tx) => svc().cancelInstallments(tx, apiActor, fx.scope, { installmentIds: [second!.id, third!.id], reason: 'Cliente desistiu' }));
    expect(cancelled.cancelled).toBe(2);
    expect(sum(await basis(fx.scope, 'competencia'))).toBe(40_000);
    expect((await document(fx, view.document.id)).document.status).toBe('ativo');

    const lone = await create(fx, receivable(fx, { installments: [{ dueDate: '2027-03-10', amountCents: 120_000 }] }));
    await h().run(fx.scope, (tx) => svc().cancelInstallments(tx, apiActor, fx.scope, { installmentIds: [lone.installments[0]!.id], reason: 'Lançado em dobro' }));
    expect((await document(fx, lone.document.id)).document.status).toBe('cancelado');
    expect(sum(await basis(fx.scope, 'competencia'))).toBe(40_000);
  });

  it('título de origem venda: edição de rateio pela API → 409 com a origem; baixa pela API → ok; venda só nasce pela venda', async () => {
    const fx = await serviceFixture(h());
    const saleActor: FinanceActor = { actorId: 'dz23:vendas', access: 'system', via: 'venda' };
    expect(await codeOf(create(fx, receivable(fx, { origin: 'venda', originRef: randomUUID() })))).toBe('FINANCE_ORIGIN_RESERVED');
    const view = await create(fx, receivable(fx, { origin: 'venda', originRef: randomUUID(), documentNumber: '123' }), saleActor);
    const edit = h().run(fx.scope, (tx) => svc().updateDocument(tx, apiActor, fx.scope, view.document.id, {
      allocations: [{ categoryId: fx.incomeOther, costCenterId: fx.centerA, amountCents: 120_000 }] }));
    await expect(edit).rejects.toMatchObject({ code: 'FINANCE_TITLE_LOCKED_BY_ORIGIN', statusCode: 409, message: 'Este título veio da Venda nº 123. Altere pela venda.' });
    expect(await codeOf(h().run(fx.scope, (tx) => svc().cancelInstallments(tx, apiActor, fx.scope, { installmentIds: [view.installments[1]!.id], reason: 'Pela API' }))))
      .toBe('FINANCE_TITLE_LOCKED_BY_ORIGIN');
    const settled = await h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountX, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    expect(settled.installment.status).toBe('paga');
    const renamed = await h().run(fx.scope, (tx) => svc().updateDocument(tx, apiActor, fx.scope, view.document.id, { notes: 'Cliente pediu boleto' }));
    expect(renamed.document.notes).toBe('Cliente pediu boleto');
    const viaSale = await h().run(fx.scope, (tx) => svc().cancelInstallments(tx, saleActor, fx.scope, { installmentIds: [view.installments[2]!.id], reason: 'Venda cancelada' }));
    expect(viaSale.cancelled).toBe(1);
  });

  it('transferência de 100 entre contas → Σ caixa da empresa inalterada; estorno volta; segundo estorno → 409', async () => {
    const fx = await serviceFixture(h());
    const transfer = await h().run(fx.scope, (tx) => svc().transfer(tx, apiActor, fx.scope, { fromAccountId: fx.accountX, toAccountId: fx.accountY, amountCents: 10_000,
      transferDate: '2027-03-15', description: 'Reserva para impostos', idempotencyKey: `transf-${randomUUID()}` }));
    expect(transfer.entries.map((row) => [row.bankAccountId, row.amountCents])).toEqual([[fx.accountX, -10_000], [fx.accountY, 10_000]]);
    expect(sum(await basis(fx.scope, 'caixa'))).toBe(0);
    expect(await cashOf(fx.scope, fx.accountY)).toBe(10_000);
    const back = await h().run(fx.scope, (tx) => svc().reverseTransfer(tx, apiActor, fx.scope, { transferId: transfer.transfer.id, reason: 'Conta errada' }));
    expect(back.transfer).toMatchObject({ fromAccountId: fx.accountY, toAccountId: fx.accountX, amountCents: 10_000, reversalOf: transfer.transfer.id });
    expect(await cashOf(fx.scope, fx.accountY)).toBe(0);
    expect(await cashOf(fx.scope, fx.accountX)).toBe(0);
    expect(await codeOf(h().run(fx.scope, (tx) => svc().reverseTransfer(tx, apiActor, fx.scope, { transferId: transfer.transfer.id, reason: 'De novo' })))).toBe('FINANCE_TRANSFER_ALREADY_REVERSED');
    expect(await h().auditActions(fx.scope)).toEqual(['finance.transfer.create', 'finance.transfer.reverse']);
  });

  it('multa acima de 2 % para pessoa física → 422 FINANCE_CONSUMER_FINE_LIMIT; pessoa jurídica aceita; padrão da empresa acima de 2 % vira 2 % na PF', async () => {
    const fx = await serviceFixture(h());
    expect(await codeOf(create(fx, receivable(fx, { partyId: fx.personPf, fineBp: 300 })))).toBe('FINANCE_CONSUMER_FINE_LIMIT');
    const company = await create(fx, receivable(fx, { partyId: fx.companyPj, fineBp: 300 }));
    expect(company.document.fineBp).toBe(300);
    await h().run(fx.scope, (tx) => h().setup.saveSettings(tx, fx.scope, { defaultFineBp: 500, defaultInterestMonthlyBp: 150 }, serviceActorId));
    const person = await create(fx, receivable(fx, { partyId: fx.personPf }));
    expect(person.document).toMatchObject({ fineBp: 200, interestMonthlyBp: 150 });
    const supplier = await create(fx, receivable(fx, { direction: 'pagar', partyId: fx.personPf, fineBp: 300,
      allocations: [{ categoryId: fx.expense, costCenterId: fx.centerA, amountCents: 120_000 }] }));
    expect(supplier.document.fineBp).toBe(300);
  });

  it('escopo do ator: centro ou conta fora do escopo → 403 FINANCE_SCOPE_DENIED (rateio sem centro conta como fora)', async () => {
    const fx = await serviceFixture(h());
    const restricted: FinanceActor = { actorId: 'financeiro-restrito', access: restrictedAccess([fx.centerA], [fx.accountX]), via: 'api' };
    expect(await codeOf(create(fx, receivable(fx, { allocations: [{ categoryId: fx.income, costCenterId: fx.centerB, amountCents: 120_000 }] }), restricted))).toBe('FINANCE_SCOPE_DENIED');
    expect(await codeOf(create(fx, receivable(fx, { allocations: [{ categoryId: fx.income, amountCents: 120_000 }] }), restricted))).toBe('FINANCE_SCOPE_DENIED');
    const view = await create(fx, receivable(fx), restricted);
    expect(await codeOf(h().run(fx.scope, (tx) => svc().settle(tx, restricted, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountY, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` })))).toBe('FINANCE_SCOPE_DENIED');
    const outside = await create(fx, receivable(fx, { allocations: [{ categoryId: fx.income, costCenterId: fx.centerB, amountCents: 120_000 }] }));
    expect(await codeOf(h().run(fx.scope, (tx) => svc().settle(tx, restricted, fx.scope, { installmentId: outside.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountX, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` })))).toBe('FINANCE_SCOPE_DENIED');
    expect(await codeOf(h().run(fx.scope, (tx) => svc().transfer(tx, restricted, fx.scope, { fromAccountId: fx.accountX, toAccountId: fx.accountY, amountCents: 100,
      transferDate: '2027-03-15', description: 'Fora do escopo', idempotencyKey: `transf-${randomUUID()}` })))).toBe('FINANCE_SCOPE_DENIED');
    const ok = await h().run(fx.scope, (tx) => svc().settle(tx, restricted, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountX, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    expect(ok.installment.status).toBe('paga');
  });

  it('idempotência: mesma chave e mesmo corpo → o mesmo resultado; corpo diferente → 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const fx = await serviceFixture(h());
    const input = receivable(fx);
    const first = await create(fx, input);
    const again = await create(fx, { ...input });
    expect(again.replayed).toBe(true);
    expect(again.document.id).toBe(first.document.id);
    expect(await codeOf(create(fx, { ...input, description: 'Outra coisa' }))).toBe('IDEMPOTENCY_KEY_REUSED');

    const key = `baixa-${randomUUID()}`;
    const settle = (principalCents: number) => h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: first.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountX, method: 'pix', principalCents, source: 'manual', idempotencyKey: key }));
    const once = await settle(10_000);
    const twice = await settle(10_000);
    expect(twice.replayed).toBe(true);
    expect(twice.settlement.id).toBe(once.settlement.id);
    expect(twice.installment.paidCents).toBe(10_000);
    expect(await codeOf(settle(20_000))).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await h().auditActions(fx.scope)).filter((action) => action === 'finance.settlement.create')).toHaveLength(1);
  });

  it('"já pago" (settleNow) cria a baixa de cada parcela e o caixa na hora', async () => {
    const fx = await serviceFixture(h());
    const view = await create(fx, receivable(fx, { direction: 'pagar', description: 'Conta de luz', installments: [{ dueDate: '2027-02-20', amountCents: 18_000 }],
      allocations: [{ categoryId: fx.expense, costCenterId: fx.centerA, amountCents: 18_000 }], settleNow: { paidOn: '2027-03-01', bankAccountId: fx.accountX, method: 'debito_automatico' } }));
    expect(view.installments[0]).toMatchObject({ status: 'paga', paidCents: 18_000 });
    expect(view.settlements).toHaveLength(1);
    expect(view.settlements[0]).toMatchObject({ fineCents: 0, interestCents: 0, totalCents: 18_000, method: 'debito_automatico' });
    expect(await cashOf(fx.scope, fx.accountX)).toBe(-18_000);
  });

  it('reprogramar muda o vencimento com trilha; troca de dono move o título e as parcelas abertas (paga fica)', async () => {
    const fx = await serviceFixture(h());
    const view = await create(fx, receivable(fx));
    const moved = await h().run(fx.scope, (tx) => svc().reschedule(tx, apiActor, fx.scope, { installmentId: view.installments[1]!.id, dueDate: '2027-04-20', reason: 'Cliente pediu' }));
    expect(moved.dueDate).toBe('2027-04-20');
    await h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: fx.accountX, method: 'pix',
      source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    const result = await h().run(fx.scope, (tx) => svc().transferOwner(tx, apiActor, fx.scope, { documentIds: [view.document.id], ownerId: 'vendedora-nova' }));
    expect(result.moved).toBe(1);
    const after = await document(fx, view.document.id);
    expect(after.document.ownerId).toBe('vendedora-nova');
    expect(after.installments.map((row) => row.ownerId)).toEqual([serviceActorId, 'vendedora-nova', 'vendedora-nova']);
    expect(await h().auditActions(fx.scope)).toEqual(['finance.document.create', 'finance.installment.reschedule', 'finance.settlement.create', 'finance.owner_transfer']);
  });

  it('trocar o rateio relança a competência; com baixa → 409 FINANCE_DOCUMENT_HAS_MOVEMENT', async () => {
    const fx = await serviceFixture(h());
    const view = await create(fx, receivable(fx));
    const updated = await h().run(fx.scope, (tx) => svc().updateDocument(tx, apiActor, fx.scope, view.document.id, { competenceDate: '2027-02-15',
      allocations: [{ categoryId: fx.incomeOther, costCenterId: fx.centerA, amountCents: 70_000 }, { categoryId: fx.income, costCenterId: fx.centerB, amountCents: 50_000 }] }));
    expect(updated.allocations.map((row) => row.amountCents)).toEqual([70_000, 50_000]);
    const competence = await basis(fx.scope, 'competencia');
    expect(sum(competence)).toBe(120_000);
    const net = (categoryId: string) => sum(competence.filter((row) => row.categoryId === categoryId));
    expect([net(fx.incomeOther), net(fx.income)]).toEqual([70_000, 50_000]);
    expect(sum(competence.filter((row) => row.entryDate === '2027-02-15'))).toBe(120_000);
    await h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: fx.accountX, method: 'pix',
      source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    expect(await codeOf(h().run(fx.scope, (tx) => svc().updateDocument(tx, apiActor, fx.scope, view.document.id, {
      allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 120_000 }] })))).toBe('FINANCE_DOCUMENT_HAS_MOVEMENT');
    expect(await codeOf(h().run(fx.scope, (tx) => svc().updateDocument(tx, apiActor, fx.scope, view.document.id, {})))).toBe('FINANCE_PATCH_EMPTY');
  });

  /* --------------------------------------------------- F3-FIX2 (auditorias Codex + DeepSeek da onda 3) */

  it('FIX2: renegociação repetida com a mesma chave e outras parcelas originais ou outro ajuste → 422 IDEMPOTENCY_KEY_REUSED; igual → o mesmo resultado', async () => {
    const fx = await serviceFixture(h());
    const view = await create(fx, receivable(fx));
    const [first, second] = view.installments;
    const key = `reneg-${randomUUID()}`;
    const renegotiate = (installmentIds: string[], adjustmentCents: number) => h().run(fx.scope, (tx) => svc().renegotiate(tx, apiActor, fx.scope, {
      installmentIds, adjustmentCents, reason: 'Cliente pediu mais prazo', installments: { count: 2, firstDueDate: '2027-06-10', every: 'mes' }, idempotencyKey: key }));
    const once = await renegotiate([first!.id, second!.id], 5_000);
    const again = await renegotiate([second!.id, first!.id], 5_000);
    expect(again.replayed).toBe(true);
    expect(again.document.id).toBe(once.document.id);
    expect(await codeOf(renegotiate([first!.id, second!.id], 6_000))).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await codeOf(renegotiate([first!.id], 5_000))).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await h().auditActions(fx.scope)).filter((action) => action === 'finance.renegotiation.create')).toHaveLength(1);
  });

  it('FIX2: trocar só a competência depois de uma baixa → 409 FINANCE_DOCUMENT_HAS_MOVEMENT (como o rateio); antes da baixa, troca', async () => {
    const fx = await serviceFixture(h());
    const view = await create(fx, receivable(fx));
    const moved = await h().run(fx.scope, (tx) => svc().updateDocument(tx, apiActor, fx.scope, view.document.id, { competenceDate: '2027-02-20' }));
    expect(moved.document.competenceDate).toBe('2027-02-20');
    await h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: fx.accountX, method: 'pix',
      source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    const before = await basis(fx.scope, 'competencia');
    expect(await codeOf(h().run(fx.scope, (tx) => svc().updateDocument(tx, apiActor, fx.scope, view.document.id, { competenceDate: '2027-01-15' })))).toBe('FINANCE_DOCUMENT_HAS_MOVEMENT');
    expect((await document(fx, view.document.id)).document.competenceDate).toBe('2027-02-20');
    expect(await basis(fx.scope, 'competencia')).toHaveLength(before.length);
    // Texto continua editável depois da baixa.
    const renamed = await h().run(fx.scope, (tx) => svc().updateDocument(tx, apiActor, fx.scope, view.document.id, { description: 'Consultoria de março (NF corrigida)' }));
    expect(renamed.document.description).toBe('Consultoria de março (NF corrigida)');
  });

  it('FIX2: repetir a chave de outra pessoa NÃO devolve nada fora do escopo do perfil (título, baixa e renegociação conferem o escopo antes do replay)', async () => {
    const fx = await serviceFixture(h());
    const restricted: FinanceActor = { actorId: 'financeiro-restrito', access: restrictedAccess([fx.centerA], [fx.accountX]), via: 'api' };
    // Título do centro B lançado pelo dono; o restrito (só centro A) repete o MESMO pedido com a mesma chave.
    const outsideInput = receivable(fx, { allocations: [{ categoryId: fx.income, costCenterId: fx.centerB, amountCents: 120_000 }] });
    const outside = await create(fx, outsideInput);
    expect(await codeOf(create(fx, { ...outsideInput }, restricted))).toBe('FINANCE_SCOPE_DENIED');
    // Baixa do título do centro B: o restrito repete a mesma baixa.
    const settleKey = `baixa-${randomUUID()}`;
    const settleOutside = (actor: FinanceActor) => h().run(fx.scope, (tx) => svc().settle(tx, actor, fx.scope, { installmentId: outside.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountX, method: 'pix', source: 'manual', idempotencyKey: settleKey }));
    await settleOutside(apiActor);
    expect(await codeOf(settleOutside(restricted))).toBe('FINANCE_SCOPE_DENIED');
    // Baixa na conta Y (fora do escopo de conta) de um título do centro A.
    const inside = await create(fx, receivable(fx));
    const accountKey = `baixa-${randomUUID()}`;
    const settleOnY = (actor: FinanceActor) => h().run(fx.scope, (tx) => svc().settle(tx, actor, fx.scope, { installmentId: inside.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountY, method: 'pix', source: 'manual', idempotencyKey: accountKey }));
    await settleOnY(apiActor);
    expect(await codeOf(settleOnY(restricted))).toBe('FINANCE_SCOPE_DENIED');
    // Renegociação do título do centro B.
    const renegKey = `reneg-${randomUUID()}`;
    const renegotiateOutside = (actor: FinanceActor) => h().run(fx.scope, (tx) => svc().renegotiate(tx, actor, fx.scope, {
      installmentIds: [outside.installments[1]!.id], adjustmentCents: 0, reason: 'Mais prazo', installments: [{ dueDate: '2027-07-10', amountCents: 40_000 }], idempotencyKey: renegKey }));
    await renegotiateOutside(apiActor);
    expect(await codeOf(renegotiateOutside(restricted))).toBe('FINANCE_SCOPE_DENIED');
  });

  it('onda 4 (pendência da FIX2): repetir a chave do ESTORNO de outra pessoa confere o escopo antes do replay (centro e conta)', async () => {
    const fx = await serviceFixture(h());
    const restricted: FinanceActor = { actorId: 'financeiro-restrito', access: restrictedAccess([fx.centerA], [fx.accountX]), via: 'api' };
    // Estorno de baixa de um título do centro B (fora do escopo de centro): o restrito repete o MESMO estorno.
    const outside = await create(fx, receivable(fx, { allocations: [{ categoryId: fx.income, costCenterId: fx.centerB, amountCents: 120_000 }] }));
    const settledOutside = await h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: outside.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountX, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    const centerKey = `estorno-${randomUUID()}`;
    const reverseOutside = (actor: FinanceActor) => h().run(fx.scope, (tx) => svc().reverseSettlement(tx, actor, fx.scope, {
      settlementId: settledOutside.settlement.id, reason: 'Baixa em duplicidade', idempotencyKey: centerKey }));
    await reverseOutside(apiActor);
    expect(await codeOf(reverseOutside(restricted))).toBe('FINANCE_SCOPE_DENIED');
    // Estorno de baixa na conta Y (fora do escopo de conta) de um título do centro A.
    const inside = await create(fx, receivable(fx));
    const settledOnY = await h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: inside.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountY, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    const accountKey = `estorno-${randomUUID()}`;
    const reverseOnY = (actor: FinanceActor) => h().run(fx.scope, (tx) => svc().reverseSettlement(tx, actor, fx.scope, {
      settlementId: settledOnY.settlement.id, reason: 'Conta errada', idempotencyKey: accountKey }));
    await reverseOnY(apiActor);
    expect(await codeOf(reverseOnY(restricted))).toBe('FINANCE_SCOPE_DENIED');
  });

  it('empresa B não baixa nem lê parcela da A', async () => {
    const a = await serviceFixture(h());
    const b = await serviceFixture(h());
    const view = await create(a, receivable(a));
    expect(await codeOf(h().run(b.scope, (tx) => svc().settle(tx, apiActor, b.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: b.accountX, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` })))).toBe('FINANCE_INSTALLMENT_NOT_FOUND');
    expect(await codeOf(h().run(b.scope, (tx) => svc().amountDue(tx, b.scope, view.installments[0]!.id, '2027-03-10')))).toBe('FINANCE_INSTALLMENT_NOT_FOUND');
  });

  it('conta padrão "Caixa da empresa" (B1) recebe baixa', async () => {
    const fx = await serviceFixture(h());
    // A conta padrão abre no dia da criação da empresa: a baixa vem depois disso, antes do vencimento.
    const view = await create(fx, receivable(fx, { installments: [{ dueDate: '2027-03-20', amountCents: 120_000 }] }));
    await h().run(fx.scope, (tx) => svc().settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-15', bankAccountId: fx.caixa, method: 'dinheiro',
      source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    expect(await cashOf(fx.scope, fx.caixa)).toBe(120_000);
  });
}
