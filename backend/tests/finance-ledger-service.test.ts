import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import {
  FinanceLedgerService,
  InMemoryFinancePartyReader,
  LedgerBankAccountProbe,
  inMemoryFinanceLedgerDeps,
} from '../api/src/finance/ledger/ledger.service.js';
import { FinancePeriodService, InMemoryFinancePeriodRepository } from '../api/src/finance/period-lock/index.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { FinanceSetupService } from '../api/src/finance/setup/setup.service.js';
import { apiActor, codeOf, financeLedgerServiceContract, receivable, serviceFixture } from './helpers/finance-ledger-service-contract.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FinanceLedgerServiceHarness } from './helpers/finance-ledger-service-contract.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F3-B3: serviço de lançamentos sobre o repositório em memória (app de teste), com o MESMO contrato do
 * Postgres (helpers/finance-ledger-service-contract.ts), mais o que só a memória mostra fácil: a trilha
 * recebe a transação da mudança e o saldo da conta (B4) vem do razão real.
 */
describe('F3-B3: serviço de lançamentos em memória', () => {
  const now = () => new Date('2027-03-12T15:00:00Z');
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const events: Array<{ scope: FinanceScope; action: string; tx: unknown; after?: unknown }> = [];
  const tenant = randomUUID();
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({
    ledger, setup, parties, now,
    audit: async (event: AuditEvent, tx) => {
      events.push({ scope: event.scope as FinanceScope, action: event.action, tx, after: event.after });
    },
  }));
  const harness: FinanceLedgerServiceHarness = {
    service,
    ledger,
    setup,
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
    auditActions: async (scope) => events.filter((event) => event.scope.companyId === scope.companyId && event.scope.tenantId === scope.tenantId).map((event) => event.action),
  };

  financeLedgerServiceContract(() => harness);

  it('a trilha recebe o escopo da empresa e a transação da mudança', async () => {
    const fx = await serviceFixture(harness);
    await harness.run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, receivable(fx)));
    const last = events.at(-1)!;
    expect(last).toMatchObject({ action: 'finance.document.create', tx: 'tx-memoria', scope: fx.scope });
  });

  it('SEG-13: multa e juros digitados diferentes da conta do servidor ficam na trilha com os dois valores; iguais, só um', async () => {
    const fx = await serviceFixture(harness);
    const settle = async (charges: { fineCents?: number; interestCents?: number }) => {
      const view = await harness.run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, receivable(fx, { installments: [{ dueDate: '2027-02-10', amountCents: 120_000 }], fineBp: 200, interestMonthlyBp: 100 })));
      await harness.run(fx.scope, (tx) => service.settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-12', bankAccountId: fx.accountX, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}`, ...charges }));
      return events.filter((event) => event.action === 'finance.settlement.create').at(-1)!.after as Record<string, number>;
    };
    const computed = await settle({});
    expect(computed.fineCents).toBe(2_400);
    expect(computed.interestCents).toBeGreaterThan(0);
    expect(computed).not.toHaveProperty('computedFineCents');
    expect(await settle({ fineCents: 0, interestCents: 0 })).toMatchObject({ fineCents: 0, interestCents: 0, computedFineCents: 2_400, computedInterestCents: computed.interestCents });
  });

  it('R27 DIN-1: pagamento de mês fechado entra no dia aberto, e a trilha da baixa guarda também o dia em que ele aconteceu', async () => {
    const fx = await serviceFixture(harness);
    const actor = { ...apiActor, lateFacts: 'data_aberta' as const };
    const pay = async (paidOn: string) => {
      const view = await harness.run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, receivable(fx, { installments: [{ dueDate: '2027-04-10', amountCents: 120_000 }] })));
      await harness.run(fx.scope, (tx) => service.settle(tx, actor, fx.scope, { installmentId: view.installments[0]!.id, paidOn, bankAccountId: fx.accountX, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
      return events.filter((event) => event.action === 'finance.settlement.create').at(-1)!.after;
    };
    const periods = new FinancePeriodService({ repository: new InMemoryFinancePeriodRepository(ledger, now), transaction: (_scope, work) => work('tx-memoria'), auditTransaction: () => undefined }, now);
    await periods.change({ scope: fx.scope, actorId: 'gestora', audit: async () => undefined }, 'fechar',
      { closedThrough: '2027-02-28', previewHash: (await periods.preview(fx.scope, 'fechar', '2027-02-28')).previewHash, reason: 'Mês conferido', idempotencyKey: `fechar-${randomUUID()}` });
    expect(await pay('2027-02-20')).toMatchObject({ paidOn: '2027-03-12', factDate: '2027-02-20' });
    const open = await pay('2027-03-05');
    expect(open).toMatchObject({ paidOn: '2027-03-05' });
    expect(open).not.toHaveProperty('factDate');
  });

  it('pessoa que não é da empresa → FINANCE_REF_NOT_FOUND', async () => {
    const fx = await serviceFixture(harness);
    expect(await codeOf(harness.run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, receivable(fx, { partyId: randomUUID() }))))).toBe('FINANCE_REF_NOT_FOUND');
  });

  it('B4 com o razão real: conta com saldo não desativa (BANK_ACCOUNT_HAS_BALANCE); depois de transferir o saldo, desativa', async () => {
    const fx = await serviceFixture(harness);
    const view = await harness.run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, receivable(fx, { installments: [{ dueDate: '2027-03-10', amountCents: 120_000 }],
      settleNow: { paidOn: '2027-03-10', bankAccountId: fx.accountY, method: 'pix' } })));
    expect(view.installments[0]!.status).toBe('paga');
    const setupService = new FinanceSetupService({
      repository: setup,
      ledger: new LedgerBankAccountProbe(ledger),
      transaction: async (_scope, work) => work('tx-memoria'),
      auditTransaction: () => undefined,
    });
    const context = { scope: fx.scope, actorId: 'dono', audit: async () => undefined };
    await expect(setupService.deactivateBankAccount(context, 'all', fx.accountY)).rejects.toMatchObject({ code: 'BANK_ACCOUNT_HAS_BALANCE', details: { balanceCents: 120_000 } });
    await harness.run(fx.scope, (tx) => service.transfer(tx, apiActor, fx.scope, { fromAccountId: fx.accountY, toAccountId: fx.accountX, amountCents: 120_000,
      transferDate: '2027-03-11', description: 'Zera a poupança', idempotencyKey: `transf-${randomUUID()}` }));
    const deactivated = await setupService.deactivateBankAccount(context, 'all', fx.accountY);
    expect(deactivated.active).toBe(false);
    expect(await codeOf(harness.run(fx.scope, (tx) => service.settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountY, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` })))).toBe('INSTALLMENT_NOT_OPEN');
  });

  it('conta desativada não recebe baixa nova (FINANCE_BANK_ACCOUNT_INACTIVE)', async () => {
    const fx = await serviceFixture(harness);
    await setup.saveBankAccount(null, fx.scope, { id: fx.accountY, active: false }, 'dono');
    const view = await harness.run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, receivable(fx)));
    expect(await codeOf(harness.run(fx.scope, (tx) => service.settle(tx, apiActor, fx.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: fx.accountY, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` })))).toBe('FINANCE_BANK_ACCOUNT_INACTIVE');
  });

  it('parcelas geradas: semanal, quinzenal e a cada N dias; mensal prende no fim do mês; centavos que sobram na 1ª', async () => {
    const fx = await serviceFixture(harness);
    const dates = async (every: 'semana' | 'quinzena' | { days: number } | 'mes', firstDueDate = '2027-03-10') => (await harness.run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope,
      receivable(fx, { installments: { count: 3, firstDueDate, every }, allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 100_001 }] })))).installments;
    expect((await dates('semana')).map((row) => row.dueDate)).toEqual(['2027-03-10', '2027-03-17', '2027-03-24']);
    expect((await dates('quinzena')).map((row) => row.dueDate)).toEqual(['2027-03-10', '2027-03-25', '2027-04-09']);
    expect((await dates({ days: 10 })).map((row) => row.dueDate)).toEqual(['2027-03-10', '2027-03-20', '2027-03-30']);
    const monthly = await dates('mes', '2027-01-31');
    expect(monthly.map((row) => row.dueDate)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
    expect(monthly.map((row) => row.amountCents)).toEqual([33_335, 33_333, 33_333]);
  });
});
