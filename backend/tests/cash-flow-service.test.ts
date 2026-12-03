import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  CashFlowError,
  CashFlowService,
  LedgerCashFlowRepository,
  cashFlowPeriods,
  cashFlowVisibility,
  normalizeCashFlowRange,
} from '../api/src/finance/cash-flow/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { CASH_FLOW_NOW, cashFlowContract } from './helpers/cash-flow-contract.js';

import type { CashFlowHarness } from './helpers/cash-flow-contract.js';

/*
 * F3-B6: saldos e fluxo de caixa sobre o razão em memória (app de teste), com o MESMO contrato do
 * Postgres (helpers/cash-flow-contract.ts), mais as funções puras (períodos, intervalo e visibilidade).
 */
describe('F3-B6: saldos e fluxo de caixa em memória', () => {
  const now = () => new Date('2027-03-12T15:00:00Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const tenant = randomUUID();
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, audit: async () => undefined }));
  const repository = new LedgerCashFlowRepository({ ledger, setup });
  const cashFlowAt = (at: Date) => new CashFlowService({ repository, now: () => at });
  const harness: CashFlowHarness = {
    service,
    ledger,
    setup,
    cashFlow: cashFlowAt(CASH_FLOW_NOW),
    cashFlowAt,
    run: (_scope, work) => work('tx-memoria'),
    freshScope: async () => {
      const scope = { tenantId: tenant, companyId: randomUUID() };
      await setup.provisionDefaults(scope);
      return scope;
    },
    addParty: async (scope, kind) => {
      const id = randomUUID();
      parties.add(scope, { id, kind, documentKind: kind === 'pf' ? 'cpf' : 'cnpj' });
      return id;
    },
    auditActions: async () => [],
  };

  cashFlowContract(() => harness);
});

describe('F3-B6: funções puras do fluxo', () => {
  it('normaliza o intervalo: diário em datas; mensal aceita AAAA-MM e vai do 1º ao último dia', () => {
    expect(normalizeCashFlowRange({ from: '2027-03-05', to: '2027-03-07', granularity: 'dia' })).toEqual({ from: '2027-03-05', to: '2027-03-07' });
    expect(normalizeCashFlowRange({ from: '2027-02', to: '2027-02', granularity: 'mes' })).toEqual({ from: '2027-02-01', to: '2027-02-28' });
    expect(normalizeCashFlowRange({ from: '2028-02-15', to: '2028-03-02', granularity: 'mes' })).toEqual({ from: '2028-02-01', to: '2028-03-31' });
    expect(() => normalizeCashFlowRange({ from: '2027-03', to: '2027-03-07', granularity: 'dia' })).toThrow(CashFlowError);
    expect(() => normalizeCashFlowRange({ from: '2027-13', to: '2028-01', granularity: 'mes' })).toThrow(CashFlowError);
  });

  it('períodos: dias e meses em ordem, com o rótulo AAAA-MM-DD ou AAAA-MM', () => {
    expect(cashFlowPeriods({ from: '2027-02-27', to: '2027-03-02' }, 'dia').map((period) => period.label)).toEqual(['2027-02-27', '2027-02-28', '2027-03-01', '2027-03-02']);
    expect(cashFlowPeriods({ from: '2027-11-01', to: '2028-02-29' }, 'mes')).toEqual([
      { label: '2027-11', start: '2027-11-01', end: '2027-11-30' },
      { label: '2027-12', start: '2027-12-01', end: '2027-12-31' },
      { label: '2028-01', start: '2028-01-01', end: '2028-01-31' },
      { label: '2028-02', start: '2028-02-01', end: '2028-02-29' },
    ]);
  });

  it('visibilidade: da visão de títulos (B5) + direções; o dono de cada direção é guardado', () => {
    expect(cashFlowVisibility({ costCenterIds: 'all', bankAccountIds: ['A'] }, ['receber'])).toEqual({
      costCenterIds: 'all', bankAccountIds: ['a'], directions: { receber: {} },
    });
    expect(cashFlowVisibility({ ownerId: 'u1', costCenterIds: ['C'], bankAccountIds: 'all' }, ['receber', 'pagar'])).toEqual({
      costCenterIds: ['c'], bankAccountIds: 'all', directions: { receber: { ownerId: 'u1' }, pagar: { ownerId: 'u1' } },
    });
  });

  it('sem nenhuma direção visível o serviço recusa (a rota já barrou antes)', async () => {
    const setup = new InMemoryFinanceSetupRepository();
    const ledger = new InMemoryFinanceLedgerRepository({ setup });
    const cashFlow = new CashFlowService({ repository: new LedgerCashFlowRepository({ ledger, setup }) });
    const scope = { tenantId: randomUUID(), companyId: randomUUID() };
    await setup.provisionDefaults(scope);
    await expect(cashFlow.balances(undefined, scope, { bankAccountIds: 'all', costCenterIds: 'all', directions: {} }, { date: '2027-03-01' }))
      .rejects.toMatchObject({ code: 'CASH_FLOW_NOTHING_VISIBLE', statusCode: 403 });
  });
});
