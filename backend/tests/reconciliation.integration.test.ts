import { createHash, randomInt, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import {
  DrizzleReconciliationRepository,
  ReconciliationService,
  RuleCategorySuggester,
  postgresReconciliationDeps,
  reconciliationStatementHooks,
} from '../api/src/banking/reconciliation/index.js';
import { DrizzleStatementsRepository, StatementImportService } from '../api/src/banking/statements/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresCategoryHistory, suggestCategory } from '../api/src/finance/ledger/category-suggestion.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { reconActor, reconciliationServiceContract } from './helpers/reconciliation-service-contract.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceLedgerAuditWriter } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { ReconciliationHarness } from './helpers/reconciliation-service-contract.js';

/*
 * F3-D4 no Postgres real (banco descartável dz23_f3_d4, migrações até a 001100), como dz23_app:
 *   - o MESMO contrato do serviço em memória (helpers/reconciliation-service-contract.ts), com a trilha
 *     gravada em audit_trail na transação da mudança;
 *   - o banco recusa sozinho: segunda conciliação ativa da linha, a mesma baixa em duas linhas, a irmã
 *     (duplicate_of) baixada junto, UPDATE/DELETE na trilha (até o dono);
 *   - duas conexões ligando a MESMA baixa a duas linhas ao mesmo tempo → uma só;
 *   - empresa B do MESMO inquilino não lê nem pendura nada na conciliação da A (RLS e FK composta);
 *   - o gancho da importação (D1): extrato importado concilia sozinho a tarifa com regra automática.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const APPEND_ONLY_TABLES = ['fin_reconciliation_undos', 'fin_reconciliation_items', 'fin_reconciliations', 'fin_ledger_entries', 'fin_transfers', 'fin_settlements',
  'fin_renegotiation_items', 'fin_document_attachments', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;
const auditRequest = { id: 'req-f3-d4', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

type PgError = { code?: string; hint?: string; message?: string };

describeWithDatabase('F3-D4: conciliação no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let ledgerService: FinanceLedgerService<DatabaseTransaction>;
  let service: ReconciliationService<DatabaseTransaction>;
  const store = new DrizzleReconciliationRepository();

  const auditWriter: FinanceLedgerAuditWriter<DatabaseTransaction> = (event: AuditEvent, tx, actor) =>
    auditService.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx);

  async function addCompany(): Promise<FinanceScope> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-D4', 'active')",
      [scope.companyId, scope.tenantId, `company-f3d4-${scope.companyId}`]);
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    return scope;
  }

  async function addTransaction(scope: FinanceScope, input: { bankAccountId: string; postedOn: string; amountCents: number; description: string;
    counterpartyDocument?: string; duplicateOf?: string }): Promise<string> {
    const importId = randomUUID();
    const id = randomUUID();
    await admin.query(`INSERT INTO fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to,
        total_lines, new_lines, duplicate_lines, created_by) VALUES ($1, $2, $3, $4, 'ofx', 'teste.ofx', $5, $6, $6, 1, 1, 0, 'teste-d4')`,
    [importId, scope.tenantId, scope.companyId, input.bankAccountId, createHash('sha256').update(importId).digest('hex'), input.postedOn]);
    await admin.query(`INSERT INTO fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description,
        counterparty_document, dedupe_key, duplicate_of, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'teste-d4')`,
    [id, scope.tenantId, scope.companyId, input.bankAccountId, importId, input.postedOn, input.amountCents, input.description, input.counterpartyDocument ?? null,
      `hash:${createHash('sha256').update(id).digest('hex')}`, input.duplicateOf ?? null]);
    return id;
  }

  const harness = (): ReconciliationHarness => ({
    service,
    ledgerService,
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    store,
    run: (scope, work) => database.withTenantScope(scope, work),
    freshScope: addCompany,
    addParty: async (scope, document) => {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer', 'supplier'], 'Acme Ltda', 'cnpj', $4, 'dono-d4', 'teste-d4', 'teste-d4')`,
        [id, scope.tenantId, scope.companyId, document],
      );
      return id;
    },
    addTransaction,
    transactionStatus: async (scope, id) => (await admin.query('SELECT status FROM fin_bank_transactions WHERE tenant_id = $1 AND company_id = $2 AND id = $3',
      [scope.tenantId, scope.companyId, id])).rows[0]?.status,
    auditActions: async (scope) => (await admin.query('SELECT action FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 ORDER BY occurred_at, id',
      [scope.tenantId, scope.companyId])).rows.map((row: { action: string }) => row.action),
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    ledgerService = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: auditWriter }));
    service = new ReconciliationService(postgresReconciliationDeps({ database, ledger: ledgerService, audit: auditWriter }));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-D4', 'active')", [tenantId, `tenant-f3d4-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** Limpa como dono: as só-inserção recusam DELETE até do dono, então os gatilhos saem só dentro desta transação. */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of APPEND_ONLY_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      await admin.query('ALTER TABLE fin_reconciliation_rules DISABLE TRIGGER USER');
      await admin.query('DELETE FROM fin_reconciliation_undos WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fin_reconciliation_items WHERE tenant_id = $1', [tenantId]);
      await admin.query('UPDATE fin_reconciliation_rules SET created_from_reconciliation_id = NULL WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fin_reconciliations WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fin_reconciliation_rules WHERE tenant_id = $1', [tenantId]);
      for (const table of APPEND_ONLY_TABLES.slice(3)) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      await admin.query('ALTER TABLE fin_reconciliation_rules ENABLE TRIGGER USER');
      for (const table of APPEND_ONLY_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['fin_bank_transactions', 'fin_statement_imports', 'parties', 'fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    }
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      let current = error as (PgError & { cause?: unknown }) | undefined;
      for (let depth = 0; depth < 5 && current; depth += 1) {
        if (current.hint || /^[0-9A-Z]{5}$/u.test(current.code ?? '')) return current;
        current = current.cause as (PgError & { cause?: unknown }) | undefined;
      }
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function scenario() {
    const scope = await addCompany();
    const h = harness();
    const account = await database.withTenantScope(scope, (tx) => h.setup.saveBankAccount(tx, scope, { name: `Banco ${randomInt(1000)}`, kind: 'corrente', openingDate: '2027-01-01' }, 'u'));
    const title = await database.withTenantScope(scope, (tx) => ledgerService.createDocument(tx, { actorId: 'u', access: 'system', via: 'api' }, scope, {
      direction: 'receber', description: 'Mensalidade', competenceDate: '2027-03-10', origin: 'manual', ownerId: 'u',
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: 10_000 }], installments: [{ dueDate: '2027-03-10', amountCents: 10_000 }],
      idempotencyKey: `t-${randomUUID()}` }));
    const settled = await database.withTenantScope(scope, (tx) => ledgerService.settle(tx, { actorId: 'sistema:cobranca', access: 'system', via: 'cobranca' }, scope, {
      installmentId: title.installments[0]!.id, paidOn: '2027-03-10', bankAccountId: account.id, method: 'pix', source: 'cobranca', sourceRef: `cob-${randomUUID()}`,
      idempotencyKey: `a-${randomUUID()}` }));
    return { scope, account: account.id, settlementId: settled.settlement.id };
  }

  reconciliationServiceContract(harness);

  it('o banco recusa: segunda conciliação ativa da linha, a mesma baixa em outra linha e a irmã baixada junto (mesmo gravando direto)', async () => {
    const { scope, account, settlementId } = await scenario();
    const line = await addTransaction(scope, { bankAccountId: account, postedOn: '2027-03-10', amountCents: 10_000, description: 'PIX' });
    const twin = await addTransaction(scope, { bankAccountId: account, postedOn: '2027-03-10', amountCents: 10_000, description: 'PIX OF', duplicateOf: line });
    const other = await addTransaction(scope, { bankAccountId: account, postedOn: '2027-03-10', amountCents: 10_000, description: 'PIX 2' });
    const insert = (tx: DatabaseTransaction, transactionId: string, kind: string, settlement: string | null) => {
      const id = randomUUID();
      return tx.execute(sql`INSERT INTO public.fin_reconciliations (id, tenant_id, company_id, bank_transaction_id, group_id, kind, note, created_by)
        VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${transactionId}::uuid, ${id}::uuid, ${kind}, ${kind === 'ignorada' ? 'teste' : null}, 'direto')`)
        .then(() => settlement ? tx.execute(sql`INSERT INTO public.fin_reconciliation_items (tenant_id, company_id, reconciliation_id, line, settlement_id)
          VALUES (${scope.tenantId}, ${scope.companyId}, ${id}::uuid, 1, ${settlement}::uuid)`) : undefined);
    };
    await database.withTenantScope(scope, (tx) => insert(tx, line, 'baixa_existente', settlementId));
    expect((await errorOf(database.withTenantScope(scope, (tx) => insert(tx, line, 'ignorada', null)))).hint).toBe('DZ23_RECONCILIATION_ALREADY_RECONCILED');
    expect((await errorOf(database.withTenantScope(scope, (tx) => insert(tx, other, 'baixa_existente', settlementId)))).hint).toBe('DZ23_RECONCILIATION_SETTLEMENT_UNAVAILABLE');
    expect((await errorOf(database.withTenantScope(scope, (tx) => insert(tx, twin, 'baixa_nova', null)))).hint).toBe('DZ23_RECONCILIATION_DUPLICATE_RECONCILED');
    // Ignorar a irmã pode.
    await database.withTenantScope(scope, (tx) => insert(tx, twin, 'ignorada', null));
  });

  it('trilha só inserção: o app não tem UPDATE/DELETE e nem o dono passa pelo gatilho; regra muda só nas colunas listadas', async () => {
    const { scope, account, settlementId } = await scenario();
    const line = await addTransaction(scope, { bankAccountId: account, postedOn: '2027-03-10', amountCents: 10_000, description: 'PIX' });
    const view = await database.withTenantScope(scope, (tx) => service.confirm(tx, reconActor, scope, { transactionId: line, kind: 'baixa_existente', settlementIds: [settlementId],
      idempotencyKey: `c-${randomUUID()}` }));
    for (const statement of [
      sql`UPDATE public.fin_reconciliations SET note = 'x' WHERE id = ${view.id}::uuid`,
      sql`DELETE FROM public.fin_reconciliations WHERE id = ${view.id}::uuid`,
      sql`DELETE FROM public.fin_reconciliation_items WHERE reconciliation_id = ${view.id}::uuid`,
    ]) {
      expect((await errorOf(database.withTenantScope(scope, (tx) => tx.execute(statement)))).code).toBe('42501');
    }
    await database.withTenantScope(scope, (tx) => service.undo(tx, reconActor, scope, { reconciliationId: view.id, reason: 'Teste de trilha' }));
    expect((await errorOf(database.withTenantScope(scope, (tx) => tx.execute(sql`UPDATE public.fin_reconciliation_undos SET reason = 'apagado' WHERE reconciliation_id = ${view.id}::uuid`)))).code).toBe('42501');
    expect((await errorOf(admin.query('DELETE FROM fin_reconciliation_undos WHERE reconciliation_id = $1', [view.id]))).hint).toBe('DZ23_FINANCE_APPEND_ONLY');
    expect((await errorOf(admin.query("UPDATE fin_reconciliations SET kind = 'ignorada' WHERE id = $1", [view.id]))).hint).toBe('DZ23_FINANCE_APPEND_ONLY');
    // Regra: direção e criação não mudam (nem para o dono); o app não muda created_by.
    const ruleId = randomUUID();
    await database.withTenantScope(scope, (tx) => store.insertRule(tx, scope, { id: ruleId, bankAccountId: null, matchText: 'tarifa doc', direction: 'pagar', amountMinCents: null,
      amountMaxCents: null, partyId: null, categoryId: defaultCategoryId(scope, 'tarifas'), costCenterId: null, action: 'sugerir', active: true, createdFromReconciliationId: null, createdBy: 'u' }));
    expect((await errorOf(admin.query("UPDATE fin_reconciliation_rules SET direction = 'receber' WHERE id = $1", [ruleId]))).hint).toBe('DZ23_RECONCILIATION_RULE_IMMUTABLE');
    expect((await errorOf(database.withTenantScope(scope, (tx) => tx.execute(sql`UPDATE public.fin_reconciliation_rules SET created_by = 'outro' WHERE id = ${ruleId}::uuid`)))).code).toBe('42501');
    expect((await errorOf(database.withTenantScope(scope, (tx) => tx.execute(sql`INSERT INTO public.fin_reconciliation_rules (id, tenant_id, company_id, match_text, direction, category_id, created_by)
      VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, 'Tarifa DOC', 'pagar', ${defaultCategoryId(scope, 'tarifas')}::uuid, 'u')`)))).code).toBe('23514');
  });

  it('duas conexões ligando a MESMA baixa a duas linhas ao mesmo tempo → uma só liga; a outra recebe RECONCILIATION_SETTLEMENT_UNAVAILABLE', async () => {
    const { scope, account, settlementId } = await scenario();
    const first = await addTransaction(scope, { bankAccountId: account, postedOn: '2027-03-10', amountCents: 10_000, description: 'PIX A' });
    const second = await addTransaction(scope, { bankAccountId: account, postedOn: '2027-03-10', amountCents: 10_000, description: 'PIX B' });
    const results = await Promise.allSettled([first, second].map((transactionId) => database.withTenantScope(scope, (tx) => service.confirm(tx, reconActor, scope, {
      transactionId, kind: 'baixa_existente', settlementIds: [settlementId], idempotencyKey: `c-${randomUUID()}` }))));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect((rejected.reason as { code?: string }).code).toBe('RECONCILIATION_SETTLEMENT_UNAVAILABLE');
    const linked = await admin.query('SELECT count(*)::int AS total FROM fin_reconciliation_items WHERE tenant_id = $1 AND company_id = $2 AND settlement_id = $3',
      [scope.tenantId, scope.companyId, settlementId]);
    expect(linked.rows[0].total).toBe(1);
  });

  it('empresa B do mesmo inquilino não lê a conciliação nem a regra da A e não pendura conciliação na linha da A', async () => {
    const a = await scenario();
    const b = await addCompany();
    const line = await addTransaction(a.scope, { bankAccountId: a.account, postedOn: '2027-03-10', amountCents: 10_000, description: 'PIX' });
    await database.withTenantScope(a.scope, (tx) => service.confirm(tx, reconActor, a.scope, { transactionId: line, kind: 'baixa_existente', settlementIds: [a.settlementId],
      idempotencyKey: `c-${randomUUID()}` }));
    const seen = await database.withTenantScope(b, async (tx) => (await tx.execute(sql`SELECT
        (SELECT count(*) FROM public.fin_reconciliations WHERE company_id = ${a.scope.companyId})::int AS reconciliations,
        (SELECT count(*) FROM public.fin_reconciliation_items WHERE company_id = ${a.scope.companyId})::int AS items,
        (SELECT count(*) FROM public.fin_reconciliation_rules WHERE company_id = ${a.scope.companyId})::int AS rules`)).rows[0]);
    expect(seen).toEqual({ reconciliations: 0, items: 0, rules: 0 });
    // Pela RLS a linha da A não existe para a B; com a empresa da B, a FK composta recusa a linha da A.
    const id = randomUUID();
    const crossed = await errorOf(database.withTenantScope(b, (tx) => tx.execute(sql`INSERT INTO public.fin_reconciliations (id, tenant_id, company_id, bank_transaction_id, group_id, kind, created_by)
      VALUES (${id}::uuid, ${b.tenantId}, ${b.companyId}, ${line}::uuid, ${id}::uuid, 'baixa_existente', 'invasor')`)));
    expect(['23503', 'P0001']).toContain(crossed.code);
    expect(await codeOfService(database.withTenantScope(b, (tx) => service.ignore(tx, reconActor, b, { transactionId: line, reason: 'Invasão' })))).toBe('RECONCILIATION_TRANSACTION_NOT_FOUND');
  });

  it('gancho da importação (D1): o extrato importado concilia sozinho a tarifa com regra automática, na mesma transação', async () => {
    const { scope, account } = await scenario();
    const tarifas = defaultCategoryId(scope, 'tarifas');
    const first = await addTransaction(scope, { bankAccountId: account, postedOn: '2027-03-05', amountCents: -990, description: 'TARIFA DOC' });
    await database.withTenantScope(scope, (tx) => service.createTitleAndReconcile(tx, reconActor, scope, { transactionId: first, categoryId: tarifas, description: 'Tarifa',
      learnRule: true, idempotencyKey: `c-${randomUUID()}` }));
    const [rule] = await database.withTenantScope(scope, (tx) => store.listRules(tx, scope));
    // Porta da B5: ao lançar título sem histórico com a pessoa, a regra aprendida sugere a categoria.
    const suggestion = await database.withTenantScope(scope, (tx) => suggestCategory({ history: new PostgresCategoryHistory(), rules: new RuleCategorySuggester(store),
      setup: new DrizzleFinanceSetupRepository() }, tx, scope, { direction: 'pagar', description: 'Tarifa DOC de abril', today: '2027-04-10' }));
    expect(suggestion).toMatchObject({ categoryId: tarifas, source: 'regra_conciliacao' });
    await database.withTenantScope(scope, (tx) => store.updateRule(tx, scope, rule!.id, { action: 'conciliar_automatico', updatedBy: 'u' }));
    const statements = new DrizzleStatementsRepository(database);
    const importer = new StatementImportService(statements, reconciliationStatementHooks(service));
    const actor = { actorId: 'u', audit: (event: AuditEvent, tx: DatabaseTransaction) => auditService.recordInTransaction(auditRequest, { ...event, actorId: 'u' }, tx) };
    const csv = Buffer.from(`Data;Histórico;Valor\n05/04/2027;TARIFA DOC;-9,90\n06/04/2027;PIX SEM REGRA;-123,45\n`, 'utf8');
    const result = await statements.transaction(scope, (tx) => importer.importFile(tx, actor, scope, { bankAccountId: account, fileName: 'extrato.csv', content: csv, format: 'csv',
      csvMapping: { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', amountColumn: 'Valor', decimal: ',' } }));
    expect(result.newLines).toBe(2);
    const rows = await admin.query(`SELECT description, status FROM fin_bank_transactions WHERE tenant_id = $1 AND company_id = $2 AND import_id = $3 ORDER BY posted_on`,
      [scope.tenantId, scope.companyId, result.importId]);
    expect(rows.rows).toEqual([{ description: 'TARIFA DOC', status: 'conciliada' }, { description: 'PIX SEM REGRA', status: 'pendente' }]);
    const auto = await admin.query(`SELECT r.auto, r.created_by, r.kind FROM fin_reconciliations r JOIN fin_bank_transactions t ON t.id = r.bank_transaction_id
      WHERE r.tenant_id = $1 AND r.company_id = $2 AND t.import_id = $3`, [scope.tenantId, scope.companyId, result.importId]);
    expect(auto.rows).toEqual([{ auto: true, created_by: 'sistema:conciliacao', kind: 'titulo_novo' }]);
  });
});

async function codeOfService(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return String((error as { code?: unknown }).code ?? (error as Error).message);
  }
  return 'NO_ERROR';
}
