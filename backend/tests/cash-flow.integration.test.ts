import { randomInt, randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { CashFlowService, LedgerCashFlowRepository, PostgresCashFlowRepository } from '../api/src/finance/cash-flow/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ALL, CASH_FLOW_NOW, cashFlowContract, j2Scenario } from './helpers/cash-flow-contract.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { CashFlowVisibility } from '../api/src/finance/cash-flow/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { CashFlowHarness } from './helpers/cash-flow-contract.js';

/*
 * F3-B6 no Postgres real (banco descartável dz23_f3_b6, migrações até a 000600), como dz23_app:
 *   - o MESMO contrato da memória (helpers/cash-flow-contract.ts): saldos e fluxo agregados no SQL
 *     (generate_series de dias/meses) batem ao centavo com o razão e `differenceCents = 0`;
 *   - a consulta SQL e a leitura genérica do razão (a da memória, sobre o repositório Drizzle) dão o MESMO
 *     relatório em várias visões (todas, sem conta, só a receber, só os seus, centro restrito);
 *   - o RLS: com a sessão da empresa B, nada da A aparece nem pedindo a conta da A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;

describeWithDatabase('F3-B6: saldos e fluxo de caixa no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: FinanceLedgerService<DatabaseTransaction>;
  const repository = new PostgresCashFlowRepository();
  const cashFlowAt = (at: Date) => new CashFlowService({ repository, now: () => at });

  async function addCompany(): Promise<FinanceScope> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-B6', 'active')",
      [scope.companyId, scope.tenantId, `company-f3b6-${scope.companyId}`]);
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    return scope;
  }

  const harness = (): CashFlowHarness => ({
    service,
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    cashFlow: cashFlowAt(CASH_FLOW_NOW),
    cashFlowAt,
    run: (scope, work) => database.withTenantScope(scope, work),
    freshScope: addCompany,
    addParty: async (scope, kind) => {
      const id = randomUUID();
      const document = kind === 'pf' ? String(randomInt(10_000_000_000, 99_999_999_999)) : `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`;
      await admin.query(
        `INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, ARRAY['customer', 'supplier'], $5, $6, $7, 'dono-b6', 'teste-b6', 'teste-b6')`,
        [id, scope.tenantId, scope.companyId, kind, kind === 'pf' ? 'Maria Consumidora' : 'Empresa Cliente Ltda', kind === 'pf' ? 'cpf' : 'cnpj', document],
      );
      return id;
    },
    auditActions: async () => [],
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    service = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-B6', 'active')", [tenantId, `tenant-f3b6-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** Limpa como dono: as só-inserção recusam DELETE até do dono, então o gatilho sai só dentro desta transação. */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of LEDGER_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  cashFlowContract(harness);

  it('a agregação no SQL e a leitura do razão linha a linha dão o mesmo relatório em todas as visões', async () => {
    const h = harness();
    const fx = await j2Scenario(h);
    await h.run(fx.scope, (tx) => service.transfer(tx, { actorId: 'usuario-b6', access: 'system', via: 'api' }, fx.scope, {
      fromAccountId: fx.account, toAccountId: fx.accountY, amountCents: 12_345, transferDate: '2027-03-18', description: 'Reserva', idempotencyKey: `transf-${randomUUID()}`,
    }));
    const generic = new CashFlowService({ repository: new LedgerCashFlowRepository({ ledger: new DrizzleFinanceLedgerRepository(), setup: new DrizzleFinanceSetupRepository() }), now: () => CASH_FLOW_NOW });
    const views: CashFlowVisibility[] = [
      ALL,
      { ...ALL, bankAccountIds: [fx.caixa, fx.accountY] },
      { ...ALL, directions: { receber: {} } },
      { ...ALL, directions: { receber: { ownerId: 'outra-pessoa' }, pagar: {} } },
      { ...ALL, costCenterIds: [fx.centerA] },
    ];
    for (const visibility of views) {
      for (const input of [
        { from: '2027-02', to: '2027-06', granularity: 'mes' as const },
        { from: '2027-03-01', to: '2027-04-30', granularity: 'dia' as const },
        { from: '2027-03-01', to: '2027-03-31', granularity: 'dia' as const, bankAccountIds: [fx.accountY] },
      ]) {
        if (input.bankAccountIds && visibility.bankAccountIds !== 'all' && !visibility.bankAccountIds.includes(input.bankAccountIds[0]!)) continue;
        const sql = await h.run(fx.scope, (tx) => h.cashFlow.cashFlow(tx, fx.scope, visibility, input));
        const lineByLine = await h.run(fx.scope, (tx) => generic.cashFlow(tx, fx.scope, visibility, input));
        expect(sql, JSON.stringify({ visibility, input })).toEqual(lineByLine);
        expect(sql.ledgerCheck.differenceCents).toBe(0);
      }
      const sqlBalances = await h.run(fx.scope, (tx) => h.cashFlow.balances(tx, fx.scope, visibility, { date: '2027-03-31' }));
      const genericBalances = await h.run(fx.scope, (tx) => generic.balances(tx, fx.scope, visibility, { date: '2027-03-31' }));
      expect(sqlBalances).toEqual(genericBalances);
    }
  });

  /* F3-FIX11 item 4 no Postgres: extrato do razão por conta (SQL = linha a linha; fecha = saldo) e lista de transferências. */
  it('F3-FIX11: extrato do razão da conta — SQL igual à leitura linha a linha, corrido coerente e fechamento = /balances, em todas as visões', async () => {
    const h = harness();
    const fx = await j2Scenario(h);
    await h.run(fx.scope, (tx) => service.transfer(tx, { actorId: 'usuario-b6', access: 'system', via: 'api' }, fx.scope, {
      fromAccountId: fx.account, toAccountId: fx.accountY, amountCents: 12_345, transferDate: '2027-03-18', description: 'Reserva', idempotencyKey: `transf-${randomUUID()}`,
    }));
    const generic = new CashFlowService({ repository: new LedgerCashFlowRepository({ ledger: new DrizzleFinanceLedgerRepository(), setup: new DrizzleFinanceSetupRepository() }), now: () => CASH_FLOW_NOW });
    const views: CashFlowVisibility[] = [ALL, { ...ALL, directions: { receber: {} } }, { ...ALL, directions: { receber: { ownerId: 'outra-pessoa' }, pagar: {} } }, { ...ALL, costCenterIds: [fx.centerA] }];
    const byId = <T extends { entryId: string }>(items: readonly T[]) => [...items].sort((left, right) => (left.entryId < right.entryId ? -1 : 1));
    for (const visibility of views) {
      for (const account of [fx.account, fx.accountY]) {
        for (const period of [{ from: '2027-03-01', to: '2027-03-31' }, { from: '2026-12-01', to: '2027-04-30' }]) {
          const input = { accountId: account, ...period, page: 1, pageSize: 500 };
          const sqlView = await h.run(fx.scope, (tx) => h.cashFlow.accountLedger(tx, fx.scope, visibility, input));
          const lineByLine = await h.run(fx.scope, (tx) => generic.accountLedger(tx, fx.scope, visibility, input));
          const label = JSON.stringify({ visibility, account, period });
          const { items: sqlItems, ...sqlRest } = sqlView;
          const { items: genericItems, ...genericRest } = lineByLine;
          expect(sqlRest, label).toEqual(genericRest);
          expect(byId(sqlItems.map(({ runningBalanceCents: _r, createdAt: _c, ...item }) => item)), label)
            .toEqual(byId(genericItems.map(({ runningBalanceCents: _r, createdAt: _c, ...item }) => item)));
          let running = sqlView.openingBalanceCents + (sqlView.accountOpening?.amountCents ?? 0);
          for (const line of sqlItems) {
            running += line.amountCents;
            expect(line.runningBalanceCents, label).toBe(running);
          }
          expect(sqlView.closingBalanceCents, label).toBe(running);
          const balance = (await h.run(fx.scope, (tx) => h.cashFlow.balances(tx, fx.scope, visibility, { date: period.to }))).accounts.find((row) => row.bankAccountId === account);
          expect(sqlView.closingBalanceCents, label).toBe(balance?.balanceCents ?? 0);
        }
      }
    }
    // Paginação: a página 2 continua o corrido da 1.
    const whole = await h.run(fx.scope, (tx) => h.cashFlow.accountLedger(tx, fx.scope, ALL, { accountId: fx.account, from: '2027-03-01', to: '2027-03-31', page: 1, pageSize: 500 }));
    const second = await h.run(fx.scope, (tx) => h.cashFlow.accountLedger(tx, fx.scope, ALL, { accountId: fx.account, from: '2027-03-01', to: '2027-03-31', page: 2, pageSize: 1 }));
    expect(second.items).toEqual(whole.items.slice(1, 2));
    // Conta de outra empresa: 404.
    const other = await addCompany();
    await expect(h.run(fx.scope, (tx) => h.cashFlow.accountLedger(tx, fx.scope, ALL, { accountId: randomUUID(), from: '2027-03-01', to: '2027-03-31', page: 1, pageSize: 10 })))
      .rejects.toMatchObject({ code: 'CASH_FLOW_ACCOUNT_NOT_FOUND' });
    const leaked = await database.withTenantScope(other, (tx) => repository.accountLedger(tx, fx.scope, ALL, { accountId: fx.account, from: '2027-01-01', to: '2027-12-31', page: 1, pageSize: 10 }));
    expect(leaked).toEqual({ items: [], total: 0, periodCents: 0 });
  });

  it('F3-FIX11: lista de transferências no Postgres — originais com o estorno, as duas pontas no escopo, filtros e RLS', async () => {
    const h = harness();
    const fx = await j2Scenario(h);
    const actor = { actorId: 'usuario-fix11', access: 'system' as const, via: 'api' as const };
    const first = await h.run(fx.scope, (tx) => service.transfer(tx, actor, fx.scope, {
      fromAccountId: fx.account, toAccountId: fx.accountY, amountCents: 1_000, transferDate: '2027-03-10', description: 'Primeira', idempotencyKey: `t1-${randomUUID()}`,
    }));
    const second = await h.run(fx.scope, (tx) => service.transfer(tx, actor, fx.scope, {
      fromAccountId: fx.caixa, toAccountId: fx.account, amountCents: 2_000, transferDate: '2027-03-12', description: 'Segunda', idempotencyKey: `t2-${randomUUID()}`,
    }));
    await h.run(fx.scope, (tx) => service.reverseTransfer(tx, actor, fx.scope, { transferId: first.transfer.id, reason: 'Conta errada' }));
    const ledger = new DrizzleFinanceLedgerRepository();
    const list = (filter: Partial<Parameters<typeof ledger.listTransfers>[2]>) => h.run(fx.scope, (tx) => ledger.listTransfers(tx, fx.scope, { accountIds: 'all', page: 1, pageSize: 50, ...filter }));
    const all = await list({});
    expect(all.total).toBe(2);
    expect(all.items.map((item) => item.id)).toEqual([second.transfer.id, first.transfer.id]);
    expect(all.items[1]).toMatchObject({ amountCents: 1_000, transferDate: '2027-03-10', reversalOf: null, reversal: { reversalOf: first.transfer.id, reason: 'Conta errada',
      fromAccountId: fx.accountY, toAccountId: fx.account } });
    expect(all.items[0]!.reversal).toBeNull();
    expect((await list({ status: 'ativa' })).items.map((item) => item.id)).toEqual([second.transfer.id]);
    expect((await list({ status: 'desfeita' })).items.map((item) => item.id)).toEqual([first.transfer.id]);
    expect((await list({ bankAccountId: fx.accountY })).items.map((item) => item.id)).toEqual([first.transfer.id]);
    expect((await list({ from: '2027-03-11', to: '2027-03-31' })).items.map((item) => item.id)).toEqual([second.transfer.id]);
    // Escopo: as duas pontas dentro; uma fora → some.
    expect((await list({ accountIds: [fx.account, fx.accountY] })).items.map((item) => item.id)).toEqual([first.transfer.id]);
    expect((await list({ accountIds: [fx.account] })).total).toBe(0);
    expect((await list({ page: 2, pageSize: 1 })).items.map((item) => item.id)).toEqual([first.transfer.id]);
    // RLS: a sessão de outra empresa não vê nada, mesmo pedindo o escopo da A.
    const other = await addCompany();
    expect(await database.withTenantScope(other, (tx) => ledger.listTransfers(tx, fx.scope, { accountIds: 'all', page: 1, pageSize: 50 }))).toEqual({ items: [], total: 0 });
  });

  it('RLS: a sessão da empresa B não soma linha nenhuma da A, mesmo filtrando pelo id da conta da A', async () => {
    const h = harness();
    const fx = await j2Scenario(h);
    const other = await addCompany();
    // Consulta direta no repositório, passando o escopo da A dentro da sessão da B: o RLS barra.
    const leaked = await database.withTenantScope(other, (tx) => repository.cashByAccount(tx, fx.scope, ALL, { accountIds: [fx.account], until: '2027-12-31' }));
    expect(leaked).toEqual([]);
    const accounts = await database.withTenantScope(other, (tx) => repository.listAccounts(tx, fx.scope));
    expect(accounts).toEqual([]);
  });
});
