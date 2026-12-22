import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerFinanceRefs } from '../api/src/finance/ledger-finance-refs.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesApiError, SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';

/*
 * F3-C1 no Postgres real (migração 20261203000800, banco descartável dz23_f3_c1), como dz23_app, com o
 * serviço de vendas REAL e o adaptador do razão:
 *   - venda de 10000 (produto 6000 + serviço 4000, sem categoria) em 3 → um documento no razão, rateio
 *     6000 vendas_produtos + 4000 servicos, 3 vínculos com fin_installment_id e nenhum título JSON;
 *   - duas vendas simultâneas de 10000 do mesmo cliente com limite de 15000 → uma confirmada, a outra
 *     409 CREDIT_LIMIT_EXCEEDED (a pessoa travada e o aberto lido do razão na transação da venda);
 *   - cancelar com 1 parcela paga → { cancelled: 2, paid: 1 } e competência estornada só nas duas; pela
 *     venda, 409 SALE_HAS_PAYMENTS e nada muda;
 *   - perfil com escopo de conta lido do banco: conta padrão fora → 403 FINANCE_SCOPE_DENIED, nada gravado;
 *   - a guarda só liga parcela a receber de origem venda/contrato da mesma venda e empresa; CHECK "pelo
 *     menos um"; a empresa B não vê o vínculo da A; o app não altera nem apaga vínculo;
 *   - categoria/centro/conta da venda conferidos no razão (LedgerFinanceRefs).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };
const PARTY_FREE = randomUUID();
const PARTY_LIMIT = randomUUID();
const PARTY_B = randomUUID();
const PRODUCT = randomUUID();
const SERVICE = randomUUID();
const CONSULT = randomUUID();
const RESTRICTED_USER = randomUUID();
const RESTRICTED_PROFILE = randomUUID();
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;
const auditRequest = { id: 'req-f3-c1', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

type PgError = { code?: string; cause?: { code?: string } };

describeWithDatabase('F3-C1: recebíveis da venda no razão (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let audit: AuditTrailService;
  let adapter: LedgerReceivablesAdapter<DatabaseTransaction>;
  let ledgerService: FinanceLedgerService<DatabaseTransaction>;

  function context(actorId: string): SalesContext {
    return { scope: scopeA, actorId, canApprove: false, audit: async () => undefined, authorize: () => undefined };
  }

  function sales(): SalesService<DatabaseTransaction> {
    return new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database),
      lookups: { ...postgresSalesLookups(database), finance: createLedgerFinanceRefs(database) },
      receivables: adapter,
      commissions: new RecordingCommissionsPort<DatabaseTransaction>(),
      // Junção F5 onda 3 (decisão): o app real liga a porta de estoque (F5-B8) e venda de produto sem saldo passa a ser
      // recusada. Esta suíte prova os RECEBÍVEIS da F3-C1 isolados; por isso fica com o Noop EXPLÍCITO (sem estoque no
      // cenário). A venda de Vendas com a porta real — recebível da F3 + saída de estoque na MESMA transação e recusa sem
      // saldo desfazendo tudo — é provada em f5-venda-estoque.integration.test.ts e f5-juncao-o3.integration.test.ts.
      inventory: new NoopInventoryPort<DatabaseTransaction>(),
      today: () => '2026-12-10',
    });
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    adapter = createLedgerReceivablesAdapter(database, { audit, now: () => new Date('2026-12-10T15:00:00.000Z') });
    ledgerService = new FinanceLedgerService(postgresFinanceLedgerDeps({
      audit: (event, tx, actor) => audit.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx),
    }));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-C1', 'active')", [tenantId, `tenant-f3c1-${tenantId}`]);
    for (const company of [companyA, companyB]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-C1', 'active')", [company, tenantId, `company-f3c1-${company}`]);
      await database.withTenantScope({ tenantId, companyId: company }, (tx) => provisionFinanceDefaults(tx, { tenantId, companyId: company }));
      // A conta padrão nasce aberta HOJE (relógio real); as datas deste teste são fixas: abre antes delas (determinístico).
      await admin.query("UPDATE fin_bank_accounts SET opening_date = '2026-12-01' WHERE tenant_id = $1 AND company_id = $2", [tenantId, company]);
    }
    for (const [company, party, name, limit] of [[companyA, PARTY_FREE, 'Cliente Livre C1', null], [companyA, PARTY_LIMIT, 'Cliente Limite C1', '150.00'],
      [companyB, PARTY_B, 'Cliente B C1', null]] as const) {
      await admin.query(
        `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, credit_limit, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, $5, 'dono', 'dono', 'dono')`, [party, tenantId, company, name, limit],
      );
    }
    for (const [item, type, price] of [[PRODUCT, 'produto', '60.00'], [SERVICE, 'servico', '40.00'], [CONSULT, 'servico', '100.00']] as const) {
      await admin.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, $4, $5, $6, $7, 'dono')`,
        [item, tenantId, companyA, type, `Item ${type} C1`, `SKU-C1-${randomUUID()}`, price],
      );
    }
  }, 120_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]);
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
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.catalog_items WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError & Record<string, unknown>> {
    try {
      await promise;
    } catch (error) {
      return error as PgError & Record<string, unknown>;
    }
    return { code: 'NO_ERROR' };
  }
  const pgCode = (error: PgError) => error.code ?? error.cause?.code;

  async function asApp<T>(companyId: string, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  }

  const threeInstallments = [
    { number: 1, dueDate: '2026-12-01', amountCents: 3334, method: 'boleto' as const },
    { number: 2, dueDate: '2027-01-01', amountCents: 3333, method: 'pix' as const },
    { number: 3, dueDate: '2027-02-01', amountCents: 3333, method: 'boleto' as const },
  ];

  async function sale(partyId = PARTY_FREE, actor = 'vendedor-c1') {
    return sales().create(context(actor), {
      kind: 'venda', idempotencyKey: `venda-c1-${randomUUID()}`, partyId,
      items: [{ itemId: PRODUCT, quantity: '1' }, { itemId: SERVICE, quantity: '1' }], installments: threeInstallments,
    });
  }

  it('venda de 10000 em 3 → um documento no razão (6000 vendas_produtos + 4000 servicos), 3 vínculos com a parcela e nenhum título JSON', async () => {
    const created = await sale();
    const docs = await admin.query(`SELECT id::text, origin, origin_ref, total_cents::int AS total, owner_id, document_number, competence_date::text AS competence
      FROM fin_documents WHERE tenant_id = $1 AND company_id = $2 AND origin_ref = $3`, [tenantId, companyA, created.id]);
    expect(docs.rows).toEqual([expect.objectContaining({ origin: 'venda', origin_ref: created.id, total: 10000, owner_id: 'vendedor-c1',
      document_number: String(created.number), competence: '2026-12-10' })]);
    const documentId = docs.rows[0].id as string;
    const allocations = await admin.query(`SELECT c.system_key, a.amount_cents::int AS amount FROM fin_allocations a JOIN fin_categories c ON c.id = a.category_id
      WHERE a.document_id = $1 ORDER BY a.line`, [documentId]);
    expect(allocations.rows).toEqual([{ system_key: 'vendas_produtos', amount: 6000 }, { system_key: 'servicos', amount: 4000 }]);
    const installments = await admin.query(`SELECT id::text, amount_cents::int AS amount, payment_method FROM fin_installments WHERE document_id = $1 ORDER BY number`, [documentId]);
    expect(installments.rows.map((row) => [row.amount, row.payment_method])).toEqual([[3334, 'boleto'], [3333, 'pix'], [3333, 'boleto']]);
    const links = await admin.query(`SELECT installment, fin_installment_id::text AS fin, workspace_record_id FROM sales_receivable_links WHERE sale_id = $1 ORDER BY installment`, [created.id]);
    expect(links.rows).toEqual(installments.rows.map((row, index) => ({ installment: index + 1, fin: row.id, workspace_record_id: null })));
    expect((await admin.query(`SELECT count(*)::int AS n FROM workspace_records WHERE tenant_id = $1 AND resource = 'finance'`, [tenantId])).rows[0].n).toBe(0);
    const competence = await admin.query(`SELECT COALESCE(sum(amount_cents), 0)::int AS total FROM fin_ledger_entries WHERE document_id = $1 AND basis = 'competencia'`, [documentId]);
    expect(competence.rows[0].total).toBe(10000);
    expect((await admin.query(`SELECT count(*)::int AS n FROM audit_trail WHERE tenant_id = $1 AND record_id = $2 AND action = 'finance.document.create'`, [tenantId, documentId])).rows[0].n).toBe(1);

    // A venda lê a situação das parcelas no razão.
    expect((await adapter.statusForSale(scopeA, created.id)).map((row) => [row.status, row.amountCents])).toEqual([['vencida', 3334], ['aberta', 3333], ['aberta', 3333]]);
  });

  it('duas vendas simultâneas de 10000 do mesmo cliente com limite de 15000 → uma confirmada, a outra 409 do limite; só um documento', async () => {
    const service = sales();
    const results = await Promise.allSettled(['vendedor-a', 'vendedor-b'].map((actor) => service.create(context(actor), {
      kind: 'venda', idempotencyKey: `venda-limite-${actor}-${randomUUID()}`, partyId: PARTY_LIMIT, items: [{ itemId: CONSULT, quantity: '1' }],
    })));
    const ok = results.filter((result) => result.status === 'fulfilled');
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.reason).toBeInstanceOf(SalesApiError);
    expect(failed[0]!.reason).toMatchObject({ statusCode: 409, code: 'CREDIT_LIMIT_EXCEEDED', details: { openCents: 10000, limitCents: 15000 } });
    const docs = await admin.query(`SELECT count(*)::int AS n, COALESCE(sum(total_cents), 0)::int AS total FROM fin_documents WHERE tenant_id = $1 AND party_id = $2`, [tenantId, PARTY_LIMIT]);
    expect(docs.rows[0]).toEqual({ n: 1, total: 10000 });
    expect(await adapter.openAmountForParty(scopeA, PARTY_LIMIT)).toBe(10000);
  });

  it('cancelar com 1 parcela paga → { cancelled: 2, paid: 1 } e competência estornada só nas duas; pela venda, 409 SALE_HAS_PAYMENTS', async () => {
    const created = await sale();
    const [first] = (await adapter.statusForSale(scopeA, created.id));
    await database.withTenantScope(scopeA, async (tx) => {
      const accounts = await tx.execute(sql`SELECT id::text AS id FROM public.fin_bank_accounts WHERE tenant_id = ${tenantId} AND company_id = ${companyA} AND is_default`);
      await ledgerService.settle(tx, { actorId: 'financeiro-c1', access: 'system', via: 'api' }, scopeA, {
        installmentId: first!.receivableId, paidOn: '2026-12-10', bankAccountId: (accounts.rows[0] as { id: string }).id, method: 'pix', source: 'manual',
        fineCents: 0, interestCents: 0, idempotencyKey: `baixa-c1-${randomUUID()}`,
      });
    });
    expect(await errorOf(sales().cancel(context('vendedor-c1'), created.id, { reason: 'Cliente desistiu' }))).toMatchObject({ statusCode: 409, code: 'SALE_HAS_PAYMENTS' });

    const result = await database.withTenantScope(scopeA, (tx) => adapter.cancelForSale(tx, { saleId: created.id, reason: 'Cliente desistiu' }));
    expect(result).toEqual({ cancelled: 2, paid: 1 });
    const doc = await admin.query(`SELECT id::text FROM fin_documents WHERE tenant_id = $1 AND origin_ref = $2`, [tenantId, created.id]);
    const competence = await admin.query(`SELECT COALESCE(sum(amount_cents), 0)::int AS total FROM fin_ledger_entries WHERE document_id = $1 AND basis = 'competencia'`, [doc.rows[0].id]);
    expect(competence.rows[0].total).toBe(3334);
    expect((await adapter.statusForSale(scopeA, created.id)).map((row) => row.status)).toEqual(['paga', 'cancelada', 'cancelada']);
  });

  it('perfil com escopo de conta lido do banco: a conta padrão fora do escopo de quem confirma → 403 FINANCE_SCOPE_DENIED, nada gravado', async () => {
    await admin.query(`INSERT INTO access_profiles (id, tenant_id, company_id, name, is_system) VALUES ($1, $2, $3, 'Vendedor só conta X', false)`,
      [RESTRICTED_PROFILE, tenantId, companyA]);
    await admin.query(`INSERT INTO access_profile_scopes (profile_id, tenant_id, company_id, scope_type, scope_id) VALUES ($1, $2, $3, 'bank_account', $4)`,
      [RESTRICTED_PROFILE, tenantId, companyA, randomUUID()]);
    await admin.query(`INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, 'member', 'active', $5)`,
      [randomUUID(), tenantId, companyA, RESTRICTED_USER, RESTRICTED_PROFILE]);
    const before = (await admin.query(`SELECT count(*)::int AS n FROM fin_documents WHERE tenant_id = $1`, [tenantId])).rows[0].n;
    const error = await errorOf(sale(PARTY_FREE, RESTRICTED_USER));
    expect(error).toMatchObject({ statusCode: 403, code: 'FINANCE_SCOPE_DENIED' });
    expect((await admin.query(`SELECT count(*)::int AS n FROM fin_documents WHERE tenant_id = $1`, [tenantId])).rows[0].n).toBe(before);
    expect((await admin.query(`SELECT count(*)::int AS n FROM sales_documents WHERE tenant_id = $1 AND owner_id = $2`, [tenantId, RESTRICTED_USER])).rows[0].n).toBe(0);
  });

  it('a guarda liga só parcela a receber de origem venda/contrato da MESMA venda e empresa; CHECK "pelo menos um"; B não vê; o app não altera nem apaga', async () => {
    const created = await sale();
    const other = await sale();
    const link = await admin.query(`SELECT fin_installment_id::text AS fin FROM sales_receivable_links WHERE sale_id = $1 ORDER BY installment LIMIT 1`, [other.id]);
    const manual = await database.withTenantScope(scopeA, async (tx) => {
      const category = await tx.execute(sql`SELECT id::text AS id FROM public.fin_categories WHERE tenant_id = ${tenantId} AND company_id = ${companyA} AND system_key = 'servicos'`);
      return ledgerService.createDocument(tx, { actorId: 'financeiro-c1', access: 'system', via: 'api' }, scopeA, {
        direction: 'receber', partyId: PARTY_FREE, description: 'Avulso C1', competenceDate: '2026-12-10', origin: 'manual', ownerId: 'financeiro-c1',
        allocations: [{ categoryId: (category.rows[0] as { id: string }).id, amountCents: 500 }], installments: [{ dueDate: '2026-12-20', amountCents: 500 }], idempotencyKey: `avulso-c1-${randomUUID()}`,
      });
    });

    await asApp(companyA, async () => {
      const insert = (installment: number, fin: string | null) => app.query(
        `INSERT INTO sales_receivable_links (tenant_id, company_id, sale_id, installment, fin_installment_id, effect_key, created_by) VALUES ($1, $2, $3, $4, $5, 'efeito-teste-c1', 'teste')`,
        [tenantId, companyA, created.id, installment, fin],
      );
      await app.query('SAVEPOINT s');
      expect(pgCode(await errorOf(insert(9, link.rows[0].fin)))).toBe('23514');
      await app.query('ROLLBACK TO SAVEPOINT s');
      expect(pgCode(await errorOf(insert(9, manual.installments[0]!.id)))).toBe('23514');
      await app.query('ROLLBACK TO SAVEPOINT s');
      expect(pgCode(await errorOf(insert(9, null)))).toBe('23514');
      await app.query('ROLLBACK TO SAVEPOINT s');
      expect(pgCode(await errorOf(app.query(`UPDATE sales_receivable_links SET fin_installment_id = NULL WHERE sale_id = $1`, [created.id])))).toBe('42501');
      await app.query('ROLLBACK TO SAVEPOINT s');
      expect(pgCode(await errorOf(app.query(`DELETE FROM sales_receivable_links WHERE sale_id = $1`, [created.id])))).toBe('42501');
      await app.query('ROLLBACK TO SAVEPOINT s');
      expect((await app.query(`SELECT count(*)::int AS n FROM sales_receivable_links WHERE sale_id = $1`, [created.id])).rows[0].n).toBe(3);
    });
    await asApp(companyB, async () => {
      expect((await app.query(`SELECT count(*)::int AS n FROM sales_receivable_links WHERE sale_id = $1`, [created.id])).rows[0].n).toBe(0);
    });
    expect(await adapter.statusForSale(scopeB, created.id)).toEqual([]);
  });

  it('categoria, centro e conta da venda conferidos no razão: de outra empresa ou de despesa → 422 SALES_FINANCE_REF_UNKNOWN', async () => {
    const refs = createLedgerFinanceRefs(database);
    const ids = await admin.query(`SELECT
        (SELECT id::text FROM fin_categories WHERE tenant_id = $1 AND company_id = $2 AND system_key = 'servicos') AS income,
        (SELECT id::text FROM fin_categories WHERE tenant_id = $1 AND company_id = $2 AND kind = 'despesa' LIMIT 1) AS expense,
        (SELECT id::text FROM fin_bank_accounts WHERE tenant_id = $1 AND company_id = $2 AND is_default) AS account,
        (SELECT id::text FROM fin_bank_accounts WHERE tenant_id = $1 AND company_id = $3 AND is_default) AS account_b`, [tenantId, companyA, companyB]);
    const row = ids.rows[0] as { income: string; expense: string; account: string; account_b: string };
    expect(await refs.unknownRefs(scopeA, { financeCategoryId: row.income, bankAccountId: row.account })).toEqual([]);
    expect(await refs.unknownRefs(scopeA, { financeCategoryId: row.expense, bankAccountId: row.account_b })).toEqual(['financeCategoryId', 'bankAccountId']);
    const error = await errorOf(sales().create(context('vendedor-c1'), {
      kind: 'venda', idempotencyKey: `venda-ref-${randomUUID()}`, partyId: PARTY_FREE, items: [{ itemId: CONSULT, quantity: '1' }], bankAccountId: row.account_b,
    }));
    expect(error).toMatchObject({ statusCode: 422, code: 'SALES_FINANCE_REF_UNKNOWN' });
  });
});
