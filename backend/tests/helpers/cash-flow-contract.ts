import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';

import { businessToday } from '../../shared/src/finance.js';
import { apiActor, codeOf, receivable, serviceActorId, serviceFixture } from './finance-ledger-service-contract.js';

import type { CashFlowService, CashFlowVisibility } from '../../api/src/finance/cash-flow/index.js';
import type { FinanceLedgerServiceHarness, ServiceFixture } from './finance-ledger-service-contract.js';

/*
 * F3-B6: contrato de saldos e fluxo de caixa, rodado no repositório em memória (cash-flow-service.test.ts)
 * e no Postgres como dz23_app (cash-flow.integration.test.ts). Os dois têm de dar os MESMOS números, ao
 * centavo, lendo só o razão (caixa) e as parcelas, e a conferência com o razão (`differenceCents`) é 0.
 *
 * Cenário fixo da J2: conta com saldo inicial 1000,00; a receber de 1200,00 em 3 × 400,00 (10/03, 10/04 e
 * 10/05 de 2027), a 1ª paga em 12/03 com 2 dias de atraso = 408,27 (multa 8,00 + juros 0,27); despesa de
 * 350,00 paga em 15/03. Saldo 1058,27; realizado de março +408,27 / −350,00; previsto de entrada 800,00.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- a transação é a do armazenamento testado */
export type CashFlowHarness = FinanceLedgerServiceHarness & {
  /** Serviço com "agora" fixo em 2027-03-20 12h (Brasília). */
  cashFlow: CashFlowService<any>;
  /** O mesmo serviço com outro "agora". */
  cashFlowAt(now: Date): CashFlowService<any>;
};
/* eslint-enable @typescript-eslint/no-explicit-any */

export const CASH_FLOW_NOW = new Date('2027-03-20T15:00:00Z');

export const ALL: CashFlowVisibility = { bankAccountIds: 'all', costCenterIds: 'all', directions: { receber: {}, pagar: {} } };

export type J2Scenario = ServiceFixture & {
  account: string;
  receivableId: string;
  installmentIds: string[];
  settlementId: string;
  expenseId: string;
};

/** Monta o cenário da J2 numa empresa nova (conta "J2" com saldo inicial 1000,00, aberta em 01/01/2027). */
export async function j2Scenario(h: CashFlowHarness): Promise<J2Scenario> {
  const fx = await serviceFixture(h);
  const account = await h.run(fx.scope, (tx) => h.setup.saveBankAccount(tx, fx.scope, {
    name: `Conta J2 ${randomUUID().slice(0, 8)}`, kind: 'corrente', openingDate: '2027-01-01', openingBalanceCents: 100_000,
  }, serviceActorId));
  const doc = await h.run(fx.scope, (tx) => h.service.createDocument(tx, apiActor, fx.scope, receivable(fx)));
  const installmentIds = doc.installments.map((row) => row.id);
  const settled = await h.run(fx.scope, (tx) => h.service.settle(tx, apiActor, fx.scope, {
    installmentId: installmentIds[0]!, paidOn: '2027-03-12', bankAccountId: account.id, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}`,
  }));
  expect(settled.settlement.totalCents).toBe(40_827);
  const expense = await h.run(fx.scope, (tx) => h.service.createDocument(tx, apiActor, fx.scope, {
    direction: 'pagar', partyId: fx.companyPj, description: 'Aluguel de março', competenceDate: '2027-03-01', origin: 'manual', ownerId: serviceActorId,
    allocations: [{ categoryId: fx.expense, costCenterId: fx.centerB, amountCents: 35_000 }],
    installments: [{ dueDate: '2027-03-15', amountCents: 35_000 }],
    idempotencyKey: `despesa-${randomUUID()}`,
    settleNow: { paidOn: '2027-03-15', bankAccountId: account.id, method: 'pix' },
  }));
  return { ...fx, account: account.id, receivableId: doc.document.id, installmentIds, settlementId: settled.settlement.id, expenseId: expense.document.id };
}

export function cashFlowContract(harness: () => CashFlowHarness): void {
  const h = () => harness();
  const balances = (fx: ServiceFixture, date: string, visibility: CashFlowVisibility = ALL) =>
    h().run(fx.scope, (tx) => h().cashFlow.balances(tx, fx.scope, visibility, { date }));
  const flow = (fx: ServiceFixture, input: Parameters<CashFlowService['cashFlow']>[3], visibility: CashFlowVisibility = ALL, service = h().cashFlow) =>
    h().run(fx.scope, (tx) => service.cashFlow(tx, fx.scope, visibility, input));
  const row = (report: { rows: Array<{ period: string }> }, period: string) => report.rows.find((item) => item.period === period);

  it('J2: saldo 1058,27 na conta (saldo inicial + Σ caixa do razão), total da empresa e sem parcial', async () => {
    const fx = await j2Scenario(h());
    const result = await balances(fx, '2027-03-31');
    const account = result.accounts.find((item) => item.bankAccountId === fx.account);
    expect(account).toMatchObject({ balanceCents: 105_827, asOf: '2027-03-31', lastEntryAt: '2027-03-15', kind: 'corrente' });
    expect(result.totalCents).toBe(105_827);
    expect(result.partial).toBe(false);
    // Antes das baixas: só o saldo inicial.
    expect((await balances(fx, '2027-03-11')).accounts.find((item) => item.bankAccountId === fx.account)).toMatchObject({ balanceCents: 100_000, lastEntryAt: null });
    expect((await balances(fx, '2027-03-12')).totalCents).toBe(140_827);
  });

  it('J2 mensal: março +408,27/−350,00; previsto de entrada 800,00 (abril e maio); saldo projetado; conferência 0', async () => {
    const fx = await j2Scenario(h());
    const report = await flow(fx, { from: '2027-03', to: '2027-05', granularity: 'mes' });
    expect(report).toMatchObject({ granularity: 'mes', from: '2027-03-01', to: '2027-05-31', partial: false, overdue: { inCents: 0, outCents: 0 } });
    expect(report.rows.map((item) => item.period)).toEqual(['2027-03', '2027-04', '2027-05']);
    expect(row(report, '2027-03')).toEqual({ period: '2027-03', openingCents: 100_000, realizedInCents: 40_827, realizedOutCents: 35_000,
      plannedInCents: 0, plannedOutCents: 0, closingRealizedCents: 105_827, closingProjectedCents: 105_827 });
    expect(row(report, '2027-04')).toEqual({ period: '2027-04', openingCents: 105_827, realizedInCents: 0, realizedOutCents: 0,
      plannedInCents: 40_000, plannedOutCents: 0, closingRealizedCents: 105_827, closingProjectedCents: 145_827 });
    expect(row(report, '2027-05')).toMatchObject({ plannedInCents: 40_000, closingRealizedCents: 105_827, closingProjectedCents: 185_827 });
    expect(report.rows.reduce((total, item) => total + item.plannedInCents, 0)).toBe(80_000);
    expect(report.ledgerCheck).toEqual({ ledgerCashCents: 5_827, differenceCents: 0 });
  });

  it('J2 diário: baixa no dia 12, despesa no 15; vencimento de sábado (10/04) previsto no próximo dia útil (12/04)', async () => {
    const fx = await j2Scenario(h());
    const march = await flow(fx, { from: '2027-03-10', to: '2027-03-16', granularity: 'dia' });
    expect(march.rows).toHaveLength(7);
    expect(row(march, '2027-03-12')).toMatchObject({ openingCents: 100_000, realizedInCents: 40_827, closingRealizedCents: 140_827 });
    expect(row(march, '2027-03-15')).toMatchObject({ realizedOutCents: 35_000, closingRealizedCents: 105_827 });
    expect(row(march, '2027-03-16')).toMatchObject({ openingCents: 105_827, closingRealizedCents: 105_827 });
    expect(march.ledgerCheck.differenceCents).toBe(0);
    const april = await flow(fx, { from: '2027-04-09', to: '2027-04-13', granularity: 'dia' });
    expect(row(april, '2027-04-10')?.plannedInCents).toBe(0);
    expect(row(april, '2027-04-12')).toMatchObject({ plannedInCents: 40_000, closingProjectedCents: 145_827 });
    // Previsto entre hoje (20/03) e o início do relatório já entra no projetado da 1ª linha.
    expect(row(april, '2027-04-09')).toMatchObject({ openingCents: 105_827, closingProjectedCents: 105_827 });
  });

  it('F3-FIX5: o saldo inicial só entra a partir da data de abertura da conta (fluxo de período anterior à abertura começa em 0)', async () => {
    const fx = await j2Scenario(h());
    const monthly = await flow(fx, { from: '2026-11', to: '2027-02', granularity: 'mes' }, { ...ALL, bankAccountIds: [fx.account] });
    expect(row(monthly, '2026-11')).toMatchObject({ openingCents: 0, closingRealizedCents: 0 });
    expect(row(monthly, '2026-12')).toMatchObject({ openingCents: 0, closingRealizedCents: 0 });
    // Aberta em 01/01/2027: o saldo inicial aparece no mês da abertura.
    expect(row(monthly, '2027-01')).toMatchObject({ openingCents: 100_000, closingRealizedCents: 100_000 });
    expect(row(monthly, '2027-02')).toMatchObject({ openingCents: 100_000 });
    expect(monthly.ledgerCheck.differenceCents).toBe(0);
    const daily = await flow(fx, { from: '2026-12-30', to: '2027-01-02', granularity: 'dia' }, { ...ALL, bankAccountIds: [fx.account] });
    expect(daily.rows.map((item) => [item.period, item.openingCents, item.closingRealizedCents])).toEqual([
      ['2026-12-30', 0, 0], ['2026-12-31', 0, 0], ['2027-01-01', 100_000, 100_000], ['2027-01-02', 100_000, 100_000]]);
    // Relatório que começa depois da abertura: igual a antes (saldo inicial no saldo de abertura).
    expect(row(await flow(fx, { from: '2027-03', to: '2027-03', granularity: 'mes' }), '2027-03')).toMatchObject({ openingCents: 100_000 });
  });

  it('vencidas antes de hoje vão para "overdue", não para o passado nem para o projetado', async () => {
    const fx = await j2Scenario(h());
    const later = h().cashFlowAt(new Date('2027-05-20T15:00:00Z'));
    const report = await flow(fx, { from: '2027-03', to: '2027-06', granularity: 'mes' }, ALL, later);
    expect(report.overdue).toEqual({ inCents: 80_000, outCents: 0 });
    expect(report.rows.every((item) => item.plannedInCents === 0 && item.plannedOutCents === 0)).toBe(true);
    expect(row(report, '2027-06')).toMatchObject({ closingRealizedCents: 105_827, closingProjectedCents: 105_827 });
  });

  it('estorno da baixa volta o realizado e a parcela volta a ser vencida; conferência continua 0', async () => {
    const fx = await j2Scenario(h());
    await h().run(fx.scope, (tx) => h().service.reverseSettlement(tx, apiActor, fx.scope, { settlementId: fx.settlementId, reason: 'Pix devolvido', idempotencyKey: `estorno-${randomUUID()}` }));
    const report = await flow(fx, { from: '2027-03', to: '2027-03', granularity: 'mes' });
    expect(row(report, '2027-03')).toMatchObject({ realizedInCents: 0, realizedOutCents: 35_000, closingRealizedCents: 65_000 });
    expect(report.overdue).toEqual({ inCents: 40_000, outCents: 0 });
    expect(report.ledgerCheck).toEqual({ ledgerCashCents: -35_000, differenceCents: 0 });
    expect((await balances(fx, '2027-03-31')).totalCents).toBe(65_000);
  });

  it('transferência entre contas visíveis se anula no total e aparece por conta', async () => {
    const fx = await j2Scenario(h());
    await h().run(fx.scope, (tx) => h().service.transfer(tx, apiActor, fx.scope, {
      fromAccountId: fx.account, toAccountId: fx.accountY, amountCents: 10_000, transferDate: '2027-03-16', description: 'Reserva', idempotencyKey: `transf-${randomUUID()}`,
    }));
    const total = await flow(fx, { from: '2027-03-16', to: '2027-03-16', granularity: 'dia' });
    expect(total.rows[0]).toMatchObject({ realizedInCents: 0, realizedOutCents: 0, closingRealizedCents: 105_827 });
    const fromX = await flow(fx, { from: '2027-03-16', to: '2027-03-16', granularity: 'dia', bankAccountIds: [fx.account] });
    expect(fromX.rows[0]).toMatchObject({ openingCents: 105_827, realizedOutCents: 10_000, closingRealizedCents: 95_827 });
    expect(fromX.ledgerCheck).toEqual({ ledgerCashCents: -10_000, differenceCents: 0 });
    const intoY = await flow(fx, { from: '2027-03-16', to: '2027-03-16', granularity: 'dia', bankAccountIds: [fx.accountY] });
    expect(intoY.rows[0]).toMatchObject({ openingCents: 0, realizedInCents: 10_000, closingRealizedCents: 10_000 });
    expect(fromX.partial).toBe(false);
    const all = await balances(fx, '2027-03-31');
    expect(all.totalCents).toBe(105_827);
    expect(all.accounts.find((item) => item.bankAccountId === fx.accountY)?.balanceCents).toBe(10_000);
  });

  it('perfil sem a conta: saldo e fluxo sem ela e partial: true', async () => {
    const fx = await j2Scenario(h());
    const visibility: CashFlowVisibility = { ...ALL, bankAccountIds: [fx.caixa, fx.accountY] };
    const result = await balances(fx, '2027-03-31', visibility);
    expect(result.accounts.map((item) => item.bankAccountId).sort()).toEqual([fx.caixa, fx.accountY].sort());
    expect(result.totalCents).toBe(0);
    expect(result.partial).toBe(true);
    const report = await flow(fx, { from: '2027-03', to: '2027-05', granularity: 'mes' }, visibility);
    expect(report.partial).toBe(true);
    expect(row(report, '2027-03')).toMatchObject({ openingCents: 0, realizedInCents: 0, realizedOutCents: 0 });
    // A parcela sem conta esperada continua prevista (a visibilidade da B5 some só a que tem conta fora).
    expect(row(report, '2027-04')?.plannedInCents).toBe(40_000);
    expect(report.ledgerCheck.differenceCents).toBe(0);
    expect(await codeOf(flow(fx, { from: '2027-03', to: '2027-03', granularity: 'mes', bankAccountIds: [fx.account] }, visibility))).toBe('CASH_FLOW_ACCOUNT_NOT_FOUND');
  });

  it('quem vê só a receber: saídas zeradas e partial: true; só os seus: some o título de outro dono', async () => {
    const fx = await j2Scenario(h());
    const onlyIn: CashFlowVisibility = { ...ALL, directions: { receber: {} } };
    const report = await flow(fx, { from: '2027-03', to: '2027-03', granularity: 'mes' }, onlyIn);
    expect(report.partial).toBe(true);
    expect(row(report, '2027-03')).toMatchObject({ openingCents: 100_000, realizedInCents: 40_827, realizedOutCents: 0, closingRealizedCents: 140_827 });
    expect(report.ledgerCheck).toEqual({ ledgerCashCents: 40_827, differenceCents: 0 });
    expect((await balances(fx, '2027-03-31', onlyIn))).toMatchObject({ totalCents: 140_827, partial: true });
    const someoneElse: CashFlowVisibility = { ...ALL, directions: { receber: { ownerId: 'outra-pessoa' }, pagar: {} } };
    const own = await flow(fx, { from: '2027-03', to: '2027-05', granularity: 'mes' }, someoneElse);
    expect(own.partial).toBe(true);
    expect(row(own, '2027-03')).toMatchObject({ realizedInCents: 0, realizedOutCents: 35_000 });
    expect(own.rows.every((item) => item.plannedInCents === 0)).toBe(true);
    const mine: CashFlowVisibility = { ...ALL, directions: { receber: { ownerId: serviceActorId } } };
    expect(row(await flow(fx, { from: '2027-03', to: '2027-03', granularity: 'mes' }, mine), '2027-03')?.realizedInCents).toBe(40_827);
  });

  it('escopo de centro de custo: soma só títulos com todo o rateio visível e devolve partial: true', async () => {
    const fx = await j2Scenario(h());
    const onlyA: CashFlowVisibility = { ...ALL, costCenterIds: [fx.centerA] };
    const report = await flow(fx, { from: '2027-03', to: '2027-05', granularity: 'mes' }, onlyA);
    expect(report.partial).toBe(true);
    expect(row(report, '2027-03')).toMatchObject({ realizedInCents: 40_827, realizedOutCents: 0 });
    expect(row(report, '2027-04')?.plannedInCents).toBe(40_000);
    const onlyB: CashFlowVisibility = { ...ALL, costCenterIds: [fx.centerB] };
    const other = await flow(fx, { from: '2027-03', to: '2027-05', granularity: 'mes' }, onlyB);
    expect(row(other, '2027-03')).toMatchObject({ realizedInCents: 0, realizedOutCents: 35_000 });
    expect(other.rows.every((item) => item.plannedInCents === 0)).toBe(true);
    expect(other.ledgerCheck.differenceCents).toBe(0);
  });

  it('23h30 de Brasília do último dia do mês conta no mês certo (baixa e "hoje")', async () => {
    const fx = await j2Scenario(h());
    const lateNight = new Date('2027-04-01T02:30:00Z'); // 31/03/2027 23h30 em Brasília
    const paidOn = businessToday(lateNight);
    expect(paidOn).toBe('2027-03-31');
    const doc = await h().run(fx.scope, (tx) => h().service.createDocument(tx, apiActor, fx.scope, receivable(fx, {
      allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 5_000 }], installments: [{ dueDate: '2027-03-31', amountCents: 5_000 }],
      settleNow: { paidOn, bankAccountId: fx.account, method: 'dinheiro' },
    })));
    expect(doc.installments[0]?.status).toBe('paga');
    const open = await h().run(fx.scope, (tx) => h().service.createDocument(tx, apiActor, fx.scope, receivable(fx, {
      allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 7_000 }], installments: [{ dueDate: '2027-03-31', amountCents: 7_000 }],
    })));
    expect(open.installments[0]?.status).toBe('aberta');
    const report = await flow(fx, { from: '2027-03', to: '2027-04', granularity: 'mes' }, ALL, h().cashFlowAt(lateNight));
    expect(row(report, '2027-03')).toMatchObject({ realizedInCents: 45_827, plannedInCents: 7_000 });
    expect(row(report, '2027-04')).toMatchObject({ realizedInCents: 0, plannedInCents: 40_000 });
    expect(report.overdue.inCents).toBe(0);
  });

  it('intervalo: até 400 dias no diário e 36 meses no mensal; início depois do fim → 422', async () => {
    const fx = await serviceFixture(h());
    expect(await codeOf(flow(fx, { from: '2027-01-01', to: '2028-02-05', granularity: 'dia' }))).toBe('CASH_FLOW_RANGE_TOO_LARGE');
    expect((await flow(fx, { from: '2027-01-01', to: '2028-02-04', granularity: 'dia' })).rows).toHaveLength(400);
    expect(await codeOf(flow(fx, { from: '2027-01', to: '2030-01', granularity: 'mes' }))).toBe('CASH_FLOW_RANGE_TOO_LARGE');
    expect((await flow(fx, { from: '2027-01', to: '2029-12', granularity: 'mes' })).rows).toHaveLength(36);
    expect(await codeOf(flow(fx, { from: '2027-03-02', to: '2027-03-01', granularity: 'dia' }))).toBe('CASH_FLOW_INVALID');
    expect(await codeOf(flow(fx, { from: '2027-02-30', to: '2027-03-01', granularity: 'dia' }))).toBe('CASH_FLOW_INVALID');
    expect(await codeOf(balances(fx, '31/03/2027'))).toBe('CASH_FLOW_INVALID');
  });

  it('empresa B não vê nada da A (mesmo pedindo a conta da A)', async () => {
    const fx = await j2Scenario(h());
    const other = await serviceFixture(h());
    const result = await h().run(other.scope, (tx) => h().cashFlow.balances(tx, other.scope, ALL, { date: '2027-03-31' }));
    expect(result.accounts.some((item) => item.bankAccountId === fx.account)).toBe(false);
    expect(result.totalCents).toBe(0);
    expect(await codeOf(h().run(other.scope, (tx) => h().cashFlow.cashFlow(tx, other.scope, ALL, { from: '2027-03', to: '2027-03', granularity: 'mes', bankAccountIds: [fx.account] }))))
      .toBe('CASH_FLOW_ACCOUNT_NOT_FOUND');
  });
}
