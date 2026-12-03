import { randomInt, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FinanceSetupService, postgresFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import { validEnv } from './helpers/env.js';
import { apiActor, codeOf, financeLedgerServiceContract, receivable, serviceFixture } from './helpers/finance-ledger-service-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceLedgerAuditWriter } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceLedgerServiceHarness } from './helpers/finance-ledger-service-contract.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';

/*
 * F3-B3 no Postgres real (banco descartável dz23_f3_b3, migrações até a 000450), como dz23_app:
 *   - o MESMO contrato do serviço em memória (helpers/finance-ledger-service-contract.ts), com a trilha
 *     gravada em audit_trail na transação da mudança;
 *   - clique duplo: a mesma baixa (e o mesmo título) pedidos ao mesmo tempo por duas conexões → um só;
 *   - trilha que falha desfaz tudo (nem título, nem razão);
 *   - B4 com o razão real: conta com saldo não desativa; depois da transferência, desativa;
 *   - F3-FIX2: duas empresas do MESMO inquilino — a B não lê nem altera título, parcela, baixa ou razão
 *     da A no banco (RLS como dz23_app) e não pendura rateio/parcela na A (FK composta).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;

/** Requisição mínima para a trilha (o ator e o escopo vêm do evento). */
const auditRequest = { id: 'req-f3-b3', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

describeWithDatabase('F3-B3: serviço de lançamentos no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let service: FinanceLedgerService<DatabaseTransaction>;

  const auditWriter: FinanceLedgerAuditWriter<DatabaseTransaction> = (event: AuditEvent, tx, actor) =>
    auditService.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx);

  async function addCompany(): Promise<FinanceScope> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-B3', 'active')",
      [scope.companyId, scope.tenantId, `company-f3b3-${scope.companyId}`]);
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    return scope;
  }

  const harness = (): FinanceLedgerServiceHarness => ({
    service,
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (scope, work) => database.withTenantScope(scope, work),
    freshScope: addCompany,
    addParty: async (scope, kind) => {
      const id = randomUUID();
      const document = kind === 'pf' ? String(randomInt(10_000_000_000, 99_999_999_999)) : `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`;
      await admin.query(
        `INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, ARRAY['customer', 'supplier'], $5, $6, $7, 'dono-b3', 'teste-b3', 'teste-b3')`,
        [id, scope.tenantId, scope.companyId, kind, kind === 'pf' ? 'Maria Consumidora' : 'Empresa Cliente Ltda', kind === 'pf' ? 'cpf' : 'cnpj', document],
      );
      return id;
    },
    auditActions: async (scope) => (await admin.query(
      'SELECT action FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 ORDER BY occurred_at, id', [scope.tenantId, scope.companyId],
    )).rows.map((row: { action: string }) => row.action),
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    service = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: auditWriter }));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-B3', 'active')", [tenantId, `tenant-f3b3-${tenantId}`]);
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
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  financeLedgerServiceContract(harness);

  it('FIX2: empresa B do MESMO inquilino não lê nem altera título, parcela, baixa ou razão da A (RLS) e não pendura nada nela (FK)', async () => {
    const h = harness();
    const a = await serviceFixture(h);
    const b = await serviceFixture(h);
    expect(b.scope.tenantId).toBe(a.scope.tenantId);
    const view = await h.run(a.scope, (tx) => service.createDocument(tx, apiActor, a.scope, receivable(a)));
    const settled = await h.run(a.scope, (tx) => service.settle(tx, apiActor, a.scope, { installmentId: view.installments[0]!.id, paidOn: '2027-03-10',
      bankAccountId: a.accountX, method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    const seen = await database.withTenantScope(b.scope, async (tx) => (await tx.execute(sql`SELECT
        (SELECT count(*) FROM public.fin_documents WHERE company_id = ${a.scope.companyId})::int AS documents,
        (SELECT count(*) FROM public.fin_installments WHERE company_id = ${a.scope.companyId})::int AS installments,
        (SELECT count(*) FROM public.fin_allocations WHERE company_id = ${a.scope.companyId})::int AS allocations,
        (SELECT count(*) FROM public.fin_settlements WHERE company_id = ${a.scope.companyId})::int AS settlements,
        (SELECT count(*) FROM public.fin_ledger_entries WHERE company_id = ${a.scope.companyId})::int AS entries`)).rows[0]);
    expect(seen).toEqual({ documents: 0, installments: 0, allocations: 0, settlements: 0, entries: 0 });
    const touched = await database.withTenantScope(b.scope, async (tx) => ({
      document: (await tx.execute(sql`UPDATE public.fin_documents SET description = 'invadido' WHERE id = ${view.document.id}::uuid`)).rowCount,
      installment: (await tx.execute(sql`UPDATE public.fin_installments SET due_date = '2030-01-01' WHERE id = ${view.installments[1]!.id}::uuid`)).rowCount,
    }));
    expect(touched).toEqual({ document: 0, installment: 0 });
    const intact = (await admin.query('SELECT d.description, i.due_date::text AS due_date FROM fin_documents d JOIN fin_installments i ON i.document_id = d.id WHERE i.id = $1', [view.installments[1]!.id])).rows[0];
    expect(intact).toEqual({ description: 'Consultoria de março', due_date: '2027-04-10' });
    // Rateio da B apontando o título da A → FK composta (o título não existe na B).
    const crossed = await database.withTenantScope(b.scope, (tx) => tx.execute(sql`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by)
      VALUES (${b.scope.tenantId}, ${b.scope.companyId}, ${view.document.id}::uuid, 9, ${b.income}::uuid, 100, 'teste')`)).then(() => null, (error: { code?: string; cause?: { code?: string } }) => error.code ?? error.cause?.code);
    expect(crossed).toBe('23503');
    // Pelo serviço: a B não acha a baixa nem a parcela da A.
    expect(await codeOf(h.run(b.scope, (tx) => service.reverseSettlement(tx, apiActor, b.scope, { settlementId: settled.settlement.id, reason: 'Invasão', idempotencyKey: `estorno-${randomUUID()}` }))))
      .toBe('FINANCE_SETTLEMENT_NOT_FOUND');
  });

  it('clique duplo: a mesma baixa pedida ao mesmo tempo por duas conexões → uma baixa só, as duas respostas iguais', async () => {
    const h = harness();
    const fx = await serviceFixture(h);
    const view = await h.run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, receivable(fx)));
    const input = { installmentId: view.installments[0]!.id, paidOn: '2027-03-12', bankAccountId: fx.accountX, method: 'pix' as const, source: 'manual' as const,
      idempotencyKey: `clique-duplo-${randomUUID()}` };
    const [one, two] = await Promise.all([
      h.run(fx.scope, (tx) => service.settle(tx, apiActor, fx.scope, input)),
      h.run(fx.scope, (tx) => service.settle(tx, apiActor, fx.scope, input)),
    ]);
    expect(one.settlement.id).toBe(two.settlement.id);
    expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
    const settlements = await admin.query('SELECT count(*)::int AS total FROM fin_settlements WHERE company_id = $1', [fx.scope.companyId]);
    expect(settlements.rows[0].total).toBe(1);
    const cash = await admin.query("SELECT COALESCE(sum(amount_cents), 0)::int AS total FROM fin_ledger_entries WHERE company_id = $1 AND basis = 'caixa'", [fx.scope.companyId]);
    expect(cash.rows[0].total).toBe(40_827);
  });

  it('clique duplo no lançamento do título: duas conexões, mesma chave → um título', async () => {
    const h = harness();
    const fx = await serviceFixture(h);
    const input = receivable(fx);
    const [one, two] = await Promise.all([
      h.run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, input)),
      h.run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, input)),
    ]);
    expect(one.document.id).toBe(two.document.id);
    const documents = await admin.query('SELECT count(*)::int AS total FROM fin_documents WHERE company_id = $1', [fx.scope.companyId]);
    expect(documents.rows[0].total).toBe(1);
    const competence = await admin.query("SELECT COALESCE(sum(amount_cents), 0)::int AS total FROM fin_ledger_entries WHERE company_id = $1 AND basis = 'competencia'", [fx.scope.companyId]);
    expect(competence.rows[0].total).toBe(120_000);
  });

  it('trilha que falha desfaz tudo: nem título, nem parcela, nem razão', async () => {
    const h = harness();
    const fx = await serviceFixture(h);
    const broken = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => {
      throw new Error('AUDIT_DOWN');
    } }));
    expect(await codeOf(h.run(fx.scope, (tx) => broken.createDocument(tx, apiActor, fx.scope, receivable(fx))))).toBe('AUDIT_DOWN');
    for (const table of ['fin_documents', 'fin_installments', 'fin_ledger_entries']) {
      const rows = await admin.query(`SELECT count(*)::int AS total FROM ${table} WHERE company_id = $1`, [fx.scope.companyId]);
      expect(rows.rows[0].total, table).toBe(0);
    }
  });

  it('B4 com o razão real: conta com saldo não desativa (409 BANK_ACCOUNT_HAS_BALANCE); transferido o saldo, desativa', async () => {
    const h = harness();
    const fx = await serviceFixture(h);
    await h.run(fx.scope, (tx) => service.createDocument(tx, apiActor, fx.scope, receivable(fx, { installments: [{ dueDate: '2027-03-10', amountCents: 120_000 }],
      settleNow: { paidOn: '2027-03-10', bankAccountId: fx.accountY, method: 'pix' } })));
    const setupService = new FinanceSetupService(postgresFinanceSetupBackend(database));
    const context = { scope: fx.scope, actorId: 'dono-b3', audit: async (event: AuditEvent, tx: DatabaseTransaction | undefined) => {
      await auditService.recordInTransaction(auditRequest, { ...event, actorId: 'dono-b3' }, tx!);
    } };
    await expect(setupService.deactivateBankAccount(context, 'all', fx.accountY)).rejects.toMatchObject({ code: 'BANK_ACCOUNT_HAS_BALANCE', statusCode: 409,
      details: { balanceCents: 120_000 } });
    await h.run(fx.scope, (tx) => service.transfer(tx, apiActor, fx.scope, { fromAccountId: fx.accountY, toAccountId: fx.accountX, amountCents: 120_000,
      transferDate: '2027-03-11', description: 'Zera a poupança', idempotencyKey: `transf-${randomUUID()}` }));
    const deactivated = await setupService.deactivateBankAccount(context, 'all', fx.accountY);
    expect(deactivated.active).toBe(false);
    await expect(setupService.deactivateBankAccount(context, 'all', fx.accountX)).rejects.toMatchObject({ code: 'BANK_ACCOUNT_HAS_BALANCE', details: { balanceCents: 120_000 } });
  });
});
