import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { DdaService } from '../api/src/banking/dda/dda.service.js';
import { InMemoryStatementsRepository, StatementImportService } from '../api/src/banking/statements/index.js';
import { CashFlowService, LedgerCashFlowRepository } from '../api/src/finance/cash-flow/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, LedgerBankAccountProbe, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { FinanceSetupService } from '../api/src/finance/setup/setup.service.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DdaBoletoRow } from '../api/src/banking/dda/dda.repository.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F3-FIX7b (bancos e contas), sem banco e sem rede:
 *   2. o saldo que o Open Finance informa tem id estável: sincronizar de novo (mesmo dia, mesmo valor, outro
 *      instante — o provedor que não manda o carimbo) não grava outra linha; saldo que mudou grava; voltar ao
 *      valor anterior grava de novo (o mais recente vale);
 *   3. a trava da conta (`lockBankAccount`) é obrigatória no repositório de cadastros e o razão a toma em TODO
 *      caminho que mexe no caixa da conta (baixa, "já pago", estorno, transferência e estorno da transferência);
 *      mudar a conta (desativar, data de abertura) trava ANTES de ler o saldo;
 *   6. saldo de abertura e período: conta aberta antes, dentro e depois do período do fluxo de caixa; saldo na
 *      data anterior à abertura é zero; abertura depois do primeiro lançamento continua recusada;
 *  14. lista do DDA com escopo restrito: a varredura que para no teto avisa `truncated: true`.
 */

const owner = { isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess;
const actor: FinanceActor = { actorId: 'usuario-fix7b', access: owner, via: 'api' };

describe('F3-FIX7b item 2: saldo do Open Finance com id estável', () => {
  const scope = { tenantId: 'tenant-fix7b', companyId: 'empresa-a' };
  const account = '11111111-1111-4111-8111-111111111111';
  const connection = '22222222-2222-4222-8222-222222222222';

  function world() {
    const repository = new InMemoryStatementsRepository({ accounts: [{ scope, id: account, bankCode: '999', branch: '0001', accountNumber: '1', active: true }] });
    const service = new StatementImportService(repository);
    const record = (balanceCents: number, at: string, balanceOn = '2026-12-08') => repository.transaction(scope, (tx) => service.recordProviderBalance(tx, scope,
      { bankAccountId: account, connectionId: connection, balanceCents, balanceOn, at }));
    const balances = async () => (await repository.listImports(undefined, scope, account, { page: 1, pageSize: 100 })).items
      .filter((row) => row.source === 'open_finance').map((row) => row.statementBalanceCents);
    return { record, balances };
  }

  it('mesmo saldo no mesmo dia em duas sincronizações (instantes diferentes) → UMA linha', async () => {
    const w = world();
    expect(await w.record(150_000, '2026-12-08T12:00:00.000Z')).toBe(true);
    expect(await w.record(150_000, '2026-12-08T12:05:00.000Z')).toBe(false);
    expect(await w.record(150_000, '2026-12-08T18:30:00.000Z')).toBe(false);
    expect(await w.balances()).toEqual([150_000]);
  });

  it('saldo novo grava; voltar ao valor anterior grava de novo (o mais recente é o que vale); repetir o último não grava', async () => {
    const w = world();
    await w.record(150_000, '2026-12-08T12:00:00.000Z');
    expect(await w.record(90_000, '2026-12-08T13:00:00.000Z')).toBe(true);
    expect(await w.record(150_000, '2026-12-08T14:00:00.000Z')).toBe(true);
    expect(await w.record(150_000, '2026-12-08T15:00:00.000Z')).toBe(false);
    // listImports devolve o mais recente primeiro.
    expect(await w.balances()).toEqual([150_000, 90_000, 150_000]);
  });

  it('dia novo com o mesmo valor grava (é outro saldo do extrato)', async () => {
    const w = world();
    await w.record(150_000, '2026-12-08T12:00:00.000Z');
    expect(await w.record(150_000, '2026-12-09T12:00:00.000Z', '2026-12-09')).toBe(true);
    expect(await w.balances()).toHaveLength(2);
  });
});

/** Cadastros em memória que anotam cada trava pedida (e a ordem em relação à leitura do saldo). */
class LockSpySetup extends InMemoryFinanceSetupRepository {
  readonly log: string[] = [];

  override async lockBankAccount(_tx: unknown, _scope: FinanceScope, accountId: string, mode: 'update' | 'share' = 'update'): Promise<void> {
    this.log.push(`lock:${mode}:${accountId.toLowerCase()}`);
  }
}

describe('F3-FIX7b item 3: trava da conta em todo caminho que mexe no caixa', () => {
  async function world() {
    const now = () => new Date('2027-03-12T15:00:00Z');
    const setup = new LockSpySetup({ now });
    const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
    const parties = new InMemoryFinancePartyReader();
    const scope = { tenantId: 'tenant-fix7b-trava', companyId: `empresa-${randomUUID().slice(0, 8)}` };
    await setup.provisionDefaults(scope);
    const x = (await setup.saveBankAccount(undefined, scope, { name: 'Banco X', kind: 'corrente', openingDate: '2027-01-01' }, 'dono')).id;
    const y = (await setup.saveBankAccount(undefined, scope, { name: 'Banco Y', kind: 'corrente', openingDate: '2027-01-01' }, 'dono')).id;
    const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, audit: async () => undefined }));
    const receivable = (over: Record<string, unknown> = {}) => service.createDocument(undefined, actor, scope, {
      direction: 'receber', description: 'Serviço', competenceDate: '2027-03-01', origin: 'manual', ownerId: actor.actorId,
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 50_000 }], installments: [{ dueDate: '2027-03-10', amountCents: 50_000 }],
      idempotencyKey: `titulo-${randomUUID()}`, ...over,
    } as never);
    return { setup, ledger, service, scope, x, y, receivable, now };
  }

  it('baixa e estorno da baixa: trava compartilhada da conta da baixa', async () => {
    const w = await world();
    const doc = await w.receivable();
    w.setup.log.length = 0;
    const settled = await w.service.settle(undefined, actor, w.scope, { installmentId: doc.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: w.x, method: 'pix',
      source: 'manual', idempotencyKey: `baixa-${randomUUID()}` });
    expect(w.setup.log).toEqual([`lock:share:${w.x}`]);
    w.setup.log.length = 0;
    await w.service.reverseSettlement(undefined, actor, w.scope, { settlementId: settled.settlement.id, reason: 'engano', idempotencyKey: `estorno-${randomUUID()}` });
    expect(w.setup.log).toEqual([`lock:share:${w.x}`]);
  });

  it('título "já pago" (settleNow): trava a conta antes de lançar', async () => {
    const w = await world();
    w.setup.log.length = 0;
    await w.receivable({ settleNow: { paidOn: '2027-03-10', bankAccountId: w.y, method: 'pix' } });
    expect(w.setup.log).toContain(`lock:share:${w.y}`);
  });

  it('transferência e estorno da transferência: as DUAS contas, sempre na mesma ordem (sem impasse)', async () => {
    const w = await world();
    const ordered = [w.x, w.y].sort();
    w.setup.log.length = 0;
    const transfer = await w.service.transfer(undefined, actor, w.scope, { fromAccountId: w.y, toAccountId: w.x, amountCents: 1_000, transferDate: '2027-03-10',
      description: 'ida', idempotencyKey: `transf-${randomUUID()}` });
    expect(w.setup.log).toEqual(ordered.map((id) => `lock:share:${id}`));
    w.setup.log.length = 0;
    await w.service.reverseTransfer(undefined, actor, w.scope, { transferId: transfer.transfer.id, reason: 'volta' });
    expect(w.setup.log).toEqual(ordered.map((id) => `lock:share:${id}`));
  });

  it('mudar a conta (desativar ou mudar a abertura): trava exclusiva ANTES de ler o saldo do razão', async () => {
    const w = await world();
    const probe = new LedgerBankAccountProbe(w.ledger);
    const setupService = new FinanceSetupService({
      repository: w.setup,
      ledger: { cashSummary: async (tx, scope, id) => { w.setup.log.push('saldo'); return probe.cashSummary(tx, scope, id); } },
      transaction: async (_scope, work) => work(undefined),
      auditTransaction: () => undefined,
    });
    const context = { scope: w.scope, actorId: 'dono', audit: async () => undefined };
    w.setup.log.length = 0;
    await setupService.updateBankAccount(context, 'all', w.y, { openingDate: '2026-12-01' });
    expect(w.setup.log).toEqual([`lock:update:${w.y}`, 'saldo']);
    w.setup.log.length = 0;
    await setupService.deactivateBankAccount(context, 'all', w.y);
    expect(w.setup.log).toEqual([`lock:update:${w.y}`, 'saldo']);
  });

  it('o repositório de cadastros em memória implementa a trava (não é mais opcional)', async () => {
    const plain = new InMemoryFinanceSetupRepository();
    expect(typeof plain.lockBankAccount).toBe('function');
    await expect(plain.lockBankAccount(undefined, { tenantId: 't', companyId: 'c' }, randomUUID())).resolves.toBeUndefined();
  });
});

describe('F3-FIX7b item 6: saldo de abertura × período e lançamentos', () => {
  const visibility = { bankAccountIds: 'all' as const, costCenterIds: 'all' as const, directions: { receber: {}, pagar: {} } };

  async function world() {
    const now = () => new Date('2027-03-12T15:00:00Z');
    const setup = new InMemoryFinanceSetupRepository({ now });
    const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
    const s = { tenantId: 'tenant-fix7b-abertura', companyId: `empresa-${randomUUID().slice(0, 8)}` };
    await setup.provisionDefaults(s);
    const antes = await setup.saveBankAccount(undefined, s, { name: 'Aberta antes', kind: 'corrente', openingDate: '2027-01-15', openingBalanceCents: 10_000 }, 'dono');
    const dentro = await setup.saveBankAccount(undefined, s, { name: 'Aberta dentro', kind: 'corrente', openingDate: '2027-03-01', openingBalanceCents: 20_000 }, 'dono');
    const depois = await setup.saveBankAccount(undefined, s, { name: 'Aberta depois', kind: 'corrente', openingDate: '2027-05-02', openingBalanceCents: 40_000 }, 'dono');
    const service = new CashFlowService({ repository: new LedgerCashFlowRepository({ ledger, setup }), now });
    return { setup, ledger, s, service, antes, dentro, depois, now };
  }

  it('mensal fev–abr: abertura de fev = só a conta aberta antes; a de mar soma a aberta em 01/03; a aberta depois do fim não entra', async () => {
    const w = await world();
    const report = await w.service.cashFlow(undefined, w.s, visibility, { from: '2027-02', to: '2027-04', granularity: 'mes', bankAccountIds: [w.antes.id, w.dentro.id, w.depois.id] });
    expect(report.rows.map((row) => [row.period, row.openingCents])).toEqual([['2027-02', 10_000], ['2027-03', 30_000], ['2027-04', 30_000]]);
  });

  it('diário com abertura no primeiro dia do período: entra no próprio dia (não na abertura do período anterior)', async () => {
    const w = await world();
    const report = await w.service.cashFlow(undefined, w.s, visibility, { from: '2027-02-27', to: '2027-03-02', granularity: 'dia', bankAccountIds: [w.dentro.id] });
    expect(report.rows.map((row) => [row.period, row.openingCents])).toEqual([['2027-02-27', 0], ['2027-02-28', 0], ['2027-03-01', 20_000], ['2027-03-02', 20_000]]);
  });

  it('saldo na data anterior à abertura é zero; na abertura vale o saldo inicial', async () => {
    const w = await world();
    const before = await w.service.balances(undefined, w.s, visibility, { date: '2027-02-28' });
    expect(before.accounts.find((row) => row.bankAccountId === w.dentro.id)?.balanceCents ?? 0).toBe(0);
    const on = await w.service.balances(undefined, w.s, visibility, { date: '2027-03-01' });
    expect(on.accounts.find((row) => row.bankAccountId === w.dentro.id)!.balanceCents).toBe(20_000);
  });

  it('abertura depois do primeiro lançamento continua recusada (BANK_ACCOUNT_OPENING_AFTER_ENTRIES); antes dele, aceita', async () => {
    const w = await world();
    const parties = new InMemoryFinancePartyReader();
    const ledgerService = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger: w.ledger, setup: w.setup, parties, now: w.now, audit: async () => undefined }));
    await ledgerService.createDocument(undefined, actor, w.s, {
      direction: 'receber', description: 'Serviço', competenceDate: '2027-03-01', origin: 'manual', ownerId: actor.actorId,
      allocations: [{ categoryId: defaultCategoryId(w.s, 'servicos'), amountCents: 5_000 }], installments: [{ dueDate: '2027-03-10', amountCents: 5_000 }],
      idempotencyKey: `titulo-${randomUUID()}`, settleNow: { paidOn: '2027-03-05', bankAccountId: w.dentro.id, method: 'pix' },
    } as never);
    const setupService = new FinanceSetupService({ repository: w.setup, ledger: new LedgerBankAccountProbe(w.ledger), transaction: async (_scope, work) => work(undefined),
      auditTransaction: () => undefined });
    const context = { scope: w.s, actorId: 'dono', audit: async () => undefined };
    await expect(setupService.updateBankAccount(context, 'all', w.dentro.id, { openingDate: '2027-03-06' })).rejects.toMatchObject({ code: 'BANK_ACCOUNT_OPENING_AFTER_ENTRIES' });
    await expect(setupService.updateBankAccount(context, 'all', w.dentro.id, { openingDate: '2027-03-05' })).resolves.toMatchObject({ openingDate: '2027-03-05' });
  });
});

describe('F3-FIX7b item 14: lista do DDA com escopo restrito avisa quando para no teto', () => {
  function row(index: number): DdaBoletoRow {
    return { id: `d-${index}`, provider: 'parceiro_asaas', providerBoletoId: `p-${index}`, beneficiaryName: 'Fornecedor', beneficiaryDocument: '11222333000181',
      amountCents: 100, dueDate: '2026-12-20', linhaDigitavel: '', linhaValida: false, warning: null, status: 'ignorado', installmentId: null, partyId: null,
      ignoreReason: 'x', decidedAt: null, decidedBy: null, firstSeenAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', createdBy: 'x', updatedBy: null };
  }

  function service(total: number) {
    const repository = {
      list: async (_tx: unknown, _scope: FinanceScope, filter: { page: number; pageSize: number }) => {
        const start = (filter.page - 1) * filter.pageSize;
        return { items: Array.from({ length: Math.max(0, Math.min(filter.pageSize, total - start)) }, (_, offset) => row(start + offset + 1)), total };
      },
    };
    const backend = { repository, transaction: async (_scope: FinanceScope, work: (tx: unknown) => Promise<unknown>) => work(undefined) };
    return new DdaService<unknown>({ backend: backend as never, partner: { resolve: async () => ({ key: 'parceiro_asaas' }) } as never });
  }

  const restricted = { isOwner: false, grants: [], scopes: { bankAccountIds: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'], costCenterIds: 'all' } } as unknown as EffectiveAccess;
  const context = { scope: { tenantId: 't', companyId: 'c' }, actorId: 'u', access: restricted, audit: async () => undefined } as never;

  it('mais boletos do que o teto → truncated: true; abaixo do teto → truncated: false', async () => {
    expect(await service(12_000).list(context, { page: 1, pageSize: 50 })).toMatchObject({ partial: true, truncated: true });
    expect(await service(40).list(context, { page: 1, pageSize: 50 })).toMatchObject({ partial: true, truncated: false, total: 40 });
  });

  it('sem escopo (paginado no banco) → truncated: false', async () => {
    const result = await service(12_000).list({ ...(context as object), access: owner } as never, { page: 1, pageSize: 50 });
    expect(result).toMatchObject({ total: 12_000, partial: false, truncated: false });
  });
});
