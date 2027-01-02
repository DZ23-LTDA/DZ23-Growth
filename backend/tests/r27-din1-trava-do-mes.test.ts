import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryReconciliationRepository, ReconciliationService, inMemoryReconciliationDeps } from '../api/src/banking/reconciliation/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { FinancePeriodService, InMemoryFinancePeriodRepository, REVERSAL_DATE_RULE, REVERSAL_DATE_RULES, assertPeriodChange, dayAfter, openDay, reversalDate } from '../api/src/finance/period-lock/index.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { reconActor } from './helpers/reconciliation-service-contract.js';

import type { FinancePeriodBackend } from '../api/src/finance/period-lock/index.js';

/* R27 DIN-1: as regras de data num ponto só, o que se pode fechar e reabrir, e a conciliação automática com linha de mês fechado. */
describe('R27 DIN-1: data do estorno', () => {
  it('vale "dia em que acontece"; a outra opção continua prevista', () => {
    expect(REVERSAL_DATE_RULE).toBe('dia_em_que_acontece');
    expect(REVERSAL_DATE_RULES).toEqual(['dia_em_que_acontece', 'data_original']);
  });

  it.each([
    // regra, original, hoje, fechado até, esperado
    ['dia_em_que_acontece', '2025-12-20', '2026-01-10', null, '2026-01-10'],
    ['dia_em_que_acontece', '2025-12-20', '2026-01-10', '2025-12-31', '2026-01-10'],
    ['data_original', '2025-12-20', '2026-01-10', null, '2025-12-20'],
    ['data_original', '2025-12-20', '2026-01-10', '2025-12-31', '2026-01-10'],
    ['data_original', '2025-12-31', '2026-01-10', '2025-12-31', '2026-01-10'],
    ['data_original', '2026-01-01', '2026-01-10', '2025-12-31', '2026-01-01'],
    // Baixa com data futura: nunca antes dela.
    ['dia_em_que_acontece', '2026-01-20', '2026-01-10', null, '2026-01-20'],
    // Hoje dentro do período fechado (fuso trocado): primeiro dia aberto.
    ['dia_em_que_acontece', '2025-12-20', '2025-12-31', '2025-12-31', '2026-01-01'],
  ] as const)('%s: baixa em %s, hoje %s, fechado até %s → %s', (rule, originalDate, today, closedThrough, expected) => {
    expect(reversalDate({ rule, originalDate, today, closedThrough })).toBe(expected);
  });

  it('dia seguinte vira o mês, o ano e o bissexto', () => {
    expect(['2025-12-31', '2028-02-28', '2028-02-29'].map(dayAfter)).toEqual(['2026-01-01', '2028-02-29', '2028-03-01']);
    expect([openDay('2026-01-10', '2025-12-31'), openDay('2026-01-10', '2026-01-31')]).toEqual(['2026-01-10', '2026-02-01']);
  });
});

describe('R27 DIN-1: o que se pode fechar e reabrir', () => {
  it.each([
    ['fechar', null, '2025-12-31', true], ['fechar', '2025-11-30', '2025-12-31', true], ['fechar', null, '2026-01-31', false], ['fechar', null, '2025-12-30', false],
    ['fechar', '2025-12-31', '2025-12-31', false], ['fechar', '2025-12-31', '2025-11-30', false], ['fechar', null, null, false],
    ['reabrir', '2025-12-31', '2025-11-30', true], ['reabrir', '2025-12-31', null, true], ['reabrir', '2025-12-31', '2025-12-31', false], ['reabrir', null, null, false],
  ] as const)('%s de %s para %s → %s', (action, from, to, allowed) => {
    const run = () => assertPeriodChange(action, from, to, '2026-01-10');
    if (allowed) expect(run).not.toThrow();
    else expect(run).toThrow(expect.objectContaining({ code: 'FINANCE_PERIOD_INVALID', statusCode: 422 }));
  });
});

describe('R27 DIN-1: conciliação com linha de mês fechado (memória)', () => {
  it('a regra automática não lança sozinha: vira uma pendência só, a linha continua no extrato e reabrir libera', async () => {
    const now = () => new Date('2026-01-10T15:00:00Z');
    const setup = new InMemoryFinanceSetupRepository({ now });
    const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
    const audit = async () => undefined;
    const ledgerService = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties: new InMemoryFinancePartyReader(), now, audit }));
    const store = new InMemoryReconciliationRepository({ ledger, now });
    const service = new ReconciliationService(inMemoryReconciliationDeps({ store, ledgerRepository: ledger, ledger: ledgerService, audit, now }));
    const scope = { tenantId: randomUUID(), companyId: randomUUID() };
    await setup.provisionDefaults(scope);
    const account = await setup.saveBankAccount(null, scope, { name: 'Banco', kind: 'corrente', openingDate: '2025-01-01' }, 'u');
    const category = (await setup.listCategories(null, scope, { kind: 'despesa' })).find((row) => row.name === 'Tarifas bancárias')!;
    const line = (postedOn: string) => store.putTransaction(scope, { id: randomUUID(), bankAccountId: account.id, postedOn, amountCents: -990, description: 'TARIFA DOC', counterpartyName: null, counterpartyDocument: null, duplicateOf: null });
    await service.createTitleAndReconcile('tx', reconActor, scope, { transactionId: await line('2025-11-05'), categoryId: category.id, description: 'Tarifa', learnRule: true, idempotencyKey: `k-${randomUUID()}` });
    const [rule] = await store.listRules('tx', scope);
    await store.updateRule('tx', scope, rule!.id, { action: 'conciliar_automatico', updatedBy: 'u' });

    const backend: FinancePeriodBackend<unknown> = { repository: new InMemoryFinancePeriodRepository(ledger, now), transaction: (_scope, work) => work('tx'), auditTransaction: () => undefined };
    const periods = new FinancePeriodService(backend, now);
    const change = async (action: 'fechar' | 'reabrir', to: string | null) => periods.change({ scope, actorId: 'g', audit }, action,
      { closedThrough: to, previewHash: (await periods.preview(scope, action, to)).previewHash, reason: 'Motivo', idempotencyKey: `p-${randomUUID()}` });
    await change('fechar', '2025-12-31');

    const late = await line('2025-12-05');
    const before = (await ledger.listEntries('tx', scope, {})).length;
    for (let time = 0; time < 2; time += 1) expect(await service.autoReconcile('tx', scope, [late])).toEqual({ reconciled: 0 });
    expect((await ledger.listEntries('tx', scope, {})).length).toBe(before);
    expect((await store.lockTransactions('tx', scope, [late]))[0]!.status).toBe('pendente');
    expect(ledger.lateFacts(scope)).toMatchObject([{ subjectKind: 'linha_extrato', subjectId: late, factDate: '2025-12-05', postedOn: null, amountCents: 990, direction: 'pagar', status: 'aberta' }]);

    // Mês aberto: a mesma regra lança normalmente.
    expect(await service.autoReconcile('tx', scope, [await line('2026-01-05')])).toEqual({ reconciled: 1 });
    await change('reabrir', '2025-11-30');
    expect(await service.autoReconcile('tx', scope, [late])).toEqual({ reconciled: 1 });
    expect((await ledger.listEntries('tx', scope, {})).filter((row) => row.basis === 'caixa' && row.entryDate === '2025-12-05').map((row) => row.amountCents)).toEqual([-990]);
  });

  it('as opções da tela: o que já terminou, do mais novo ao mais antigo, e até onde fica fechado depois de reabrir', async () => {
    const now = () => new Date('2026-01-10T15:00:00Z');
    const ledger = new InMemoryFinanceLedgerRepository({ setup: new InMemoryFinanceSetupRepository({ now }), now });
    const periods = new FinancePeriodService({ repository: new InMemoryFinancePeriodRepository(ledger, now), transaction: (_scope, work) => work('tx'), auditTransaction: () => undefined }, now);
    const scope = { tenantId: 't', companyId: 'c' };
    const open = await periods.state(scope);
    expect(open).toMatchObject({ closedThrough: null, nextMonthEnd: '2025-12-31', reopenOptions: [] });
    expect(open.closeOptions).toHaveLength(12);
    expect(open.closeOptions[0]).toEqual({ month: '2025-12-31', closedThrough: '2025-12-31' });
    ledger.setClosedThrough(scope, '2025-11-30');
    const closed = await periods.state(scope);
    expect(closed.closeOptions).toEqual([{ month: '2025-12-31', closedThrough: '2025-12-31' }]);
    expect(closed.reopenOptions.slice(0, 2)).toEqual([{ month: '2025-11-30', closedThrough: '2025-10-31' }, { month: '2025-10-31', closedThrough: '2025-09-30' }]);
  });
});