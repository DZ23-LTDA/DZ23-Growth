import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { postgresLegacyMigrationReportReader } from '../api/src/legacy-migration-report/legacy-migration-report.js';
import { PostgresDemoDataRepository } from '../api/src/onboarding-missions/demo-data.repository.js';
import { DemoDataService } from '../api/src/onboarding-missions/demo-data.service.js';
import { DrizzleSalesRepository, SalesError } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { buildLegacyReportApp } from './helpers/legacy-report-app.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyInstance } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';

/*
 * F2-FIX18 no Postgres real (banco descartável dz23_f2_fix18, como dz23_app com RLS; migração 20261202003400):
 *   item 1  nenhum perfil PRONTO "vendedor" tem credit_checks; empresa nova também não ganha; perfil próprio
 *           da empresa pode continuar com credit_checks (a migração não mexe nele).
 *   item 4  remover a demonstração: item de demonstração com saldo de estoque (inventory_item_stock) FICA e
 *           conta em `kept`; o saldo continua apontando para item vivo.
 *   item 5  GET /api/legacy-migration-report pelo leitor do Postgres: 200 com o relatório da empresa da
 *           sessão; a B não vê o da A.
 *   item 6  ligar o vendedor em documento travado sem vendedor: só venda confirmada; venda cancelada e
 *           pedido cancelado continuam travados (SALE_LOCKED).
 *   item 7  linha de venda e de contrato para item ou variação excluídos: o banco recusa (23503, nome da FK,
 *           o repositório traduz para SALES_ITEM_NOT_FOUND); F3-C5: título do Financeiro antigo o app não grava
 *           mais (WORKSPACE_RESOURCE_MOVED) — criar, trocar a pessoa e restaurar.
 *   item 8  link de orçamento com decision_name e sem decided_at não existe (CHECK da 001900).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const companyNew = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const owner = `u-dono-fix18-${run}`;
const CLIENTE = randomUUID();
const EXCLUIDA = randomUUID();
const ITEM = randomUUID();
const ITEM_EXCLUIDO = randomUUID();
const VARIANTE_EXCLUIDA = randomUUID();
const VERA = randomUUID();
const LEGACY_A = randomUUID();

type PgFailure = { code?: string; message?: string; constraint?: string; cause?: PgFailure };

describeWithDatabase('F2-FIX18: vendedor sem histórico de crédito, guardas do catálogo e do Financeiro, demonstração e relatório do legado', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let sales: DrizzleSalesRepository;
  let reportApp: FastifyInstance | undefined;

  const asApp = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeA, work);

  async function failure(work: Promise<unknown>): Promise<PgFailure> {
    try {
      await work;
    } catch (error) {
      let current = error as PgFailure | undefined;
      for (let depth = 0; current && depth < 5; depth += 1) {
        if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
        current = current.cause;
      }
      return { message: (error as Error).message };
    }
    throw new Error('esperava erro');
  }

  const draft = (overrides: Partial<SalesDocumentDraft> & Pick<SalesDocumentDraft, 'kind' | 'number'>): SalesDocumentDraft => ({
    issueDate: '2026-12-01', ownerId: owner, partyId: CLIENTE,
    items: [{ itemId: ITEM, description: 'Serviço', quantity: '1', unitPriceCents: 10000 }],
    discount: { type: 'valor', value: 0 }, freightCents: 0,
    ...(overrides.kind === 'venda' ? { installments: [{ number: 1, dueDate: '2026-12-31', amountCents: 10000, method: 'pix' }] } : {}),
    ...overrides,
  } as SalesDocumentDraft);

  /**
   * Limpeza sem engolir erro (regra da FIX17). Ficam o inquilino, as empresas, as pessoas e o funil da
   * demonstração: o histórico de etapas é só de inclusão (DZ23_AUDIT_APPEND_ONLY) e segura a oportunidade,
   * que segura a pessoa — ids aleatórios num banco descartável.
   */
  /** F5-L1: o depósito principal da empresa A (o razão v2 exige depósito), gravado pelo migrador no escopo da empresa. */
  async function depositOfCompanyA(): Promise<string> {
    const id = randomUUID();
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyA]);
      await admin.query(`INSERT INTO public.inventory_locations (id, tenant_id, company_id, code, name, is_default_for_sales, created_by)
        VALUES ($1, $2, $3, 'PRINCIPAL', 'Depósito principal SINTETICO', true, $4)`, [id, tenantId, companyA, owner]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    return id;
  }

  async function cleanup(): Promise<void> {
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    for (const statement of [
      'DELETE FROM public.quote_share_links WHERE tenant_id = $1',
      'DELETE FROM public.sales_contract_items WHERE tenant_id = $1',
      'DELETE FROM public.sales_contracts WHERE tenant_id = $1',
    ]) {
      await admin.query(statement, [tenantId]);
    }
    // F5-B1: o razão é só-inserção (gatilho recusa DELETE até do dono); os gatilhos saem só nesta transação (como na F3).
    // F5-L1: o saldo veio do razão v2 (saldo por depósito, lote, saldo da empresa e o depósito), com RLS por empresa para todo
    // papel: a limpeza liga o escopo da empresa A e roda os gatilhos adiados antes de religar (SET CONSTRAINTS ALL IMMEDIATE).
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyA]);
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER USER');
      for (const table of ['inventory_location_balances', 'inventory_stock_movements', 'inventory_lots', 'inventory_stock_balances', 'inventory_item_stock', 'inventory_locations']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      }
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER USER');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    for (const statement of [
      'DELETE FROM public.legacy_migration_reports WHERE tenant_id = $1',
      'DELETE FROM public.workspace_records WHERE tenant_id = $1',
      'DELETE FROM public.catalog_item_variants WHERE tenant_id = $1',
      'DELETE FROM public.catalog_items WHERE tenant_id = $1',
      'DELETE FROM public.salespeople WHERE tenant_id = $1',
      'DELETE FROM public.access_profile_grants WHERE tenant_id = $1',
      'DELETE FROM public.access_profiles WHERE tenant_id = $1',
    ]) {
      await admin.query(statement, [tenantId]);
    }
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    sales = new DrizzleSalesRepository(database);
    await admin.query('INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, $4)', [tenantId, `fix18-${run}`, 'Inquilino FIX18', 'active']);
    await admin.query(`INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $4, $5, 'Empresa A FIX18', 'active'),
      ($2, $4, $6, 'Empresa B FIX18', 'active'), ($3, $4, $7, 'Empresa nova FIX18', 'active')`,
    [companyA, companyB, companyNew, tenantId, `fix18-a-${run}`, `fix18-b-${run}`, `fix18-n-${run}`]);
    await admin.query(`INSERT INTO public.company_settings (id, tenant_id, company_id, business_branch, branch_confirmed_at, onboarding_state)
      VALUES ($1, $2, $3, 'comercio', now(), '{}'::jsonb)`, [randomUUID(), tenantId, companyA]);
    for (const [id, name, deleted] of [[CLIENTE, 'Cliente Vivo FIX18', false], [EXCLUIDA, 'Cliente Excluído FIX18', true]] as const) {
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, deleted_at)
        VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, $5, $5, $5, CASE WHEN $6 THEN now() END)`, [id, tenantId, companyA, name, owner, deleted]);
    }
    for (const [id, sku, deleted] of [[ITEM, 'VIVO', false], [ITEM_EXCLUIDO, 'EXCL', true]] as const) {
      await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id, deleted_at)
        VALUES ($1, $2, $3, 'produto', $4, $5, 100.00, $6, CASE WHEN $7 THEN now() END)`, [id, tenantId, companyA, `Item ${sku}`, `SKU-FIX18-${sku}-${run}`, owner, deleted]);
    }
    await admin.query(`INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku, deleted_at)
      VALUES ($1, $2, $3, $4, '{"cor":"azul"}'::jsonb, $5, now())`, [VARIANTE_EXCLUIDA, tenantId, companyA, ITEM, `SKU-FIX18-VAR-${run}`]);
    await admin.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, active, created_by, updated_by) VALUES ($1, $2, $3, 'Vera', true, $4, $4)`,
      [VERA, tenantId, companyA, owner]);
  }, 60_000);

  afterAll(async () => {
    try {
      await reportApp?.close();
      await cleanup();
    } finally {
      try {
        await database?.shutdown();
      } finally {
        await admin.end();
      }
    }
  });

  it('item 1: nenhum perfil pronto "vendedor" tem credit_checks; empresa nova também não; perfil próprio continua podendo ter', async () => {
    const leftovers = await admin.query(`SELECT count(*)::int AS n FROM public.access_profile_grants g JOIN public.access_profiles p ON p.id = g.profile_id
      WHERE p.is_system AND p.preset_key = 'vendedor' AND g.resource = 'credit_checks'`);
    expect(leftovers.rows).toEqual([{ n: 0 }]);
    await database.withTenantScope({ tenantId, companyId: companyNew }, (tx) => tx.execute(sql`SELECT dz23_private.provision_company_access_presets(${tenantId}, ${companyNew})`));
    const fresh = await admin.query<{ preset_key: string; resources: string[] }>(`SELECT p.preset_key, array_agg(g.resource ORDER BY g.resource) AS resources
      FROM public.access_profiles p JOIN public.access_profile_grants g ON g.profile_id = p.id
      WHERE p.tenant_id = $1 AND p.company_id = $2 AND p.is_system GROUP BY p.preset_key`, [tenantId, companyNew]);
    const byPreset = Object.fromEntries(fresh.rows.map((row) => [row.preset_key, row.resources]));
    // F3-A1 (20261203000100): o vendedor ganhou cobranças e contas a receber "só os seus"; credit_checks segue fora.
    // F4-A1 (20261210000100): e notas fiscais "só as suas" (sem emitir).
    // F5-A1 (20261213000100): e estoque (ver), caixa e ordens de serviço "só os seus".
    expect(byPreset.vendedor).toEqual(['calendar', 'charges', 'commissions', 'customers', 'finance_receivables', 'fiscal', 'inbox', 'inventory', 'pos', 'products', 'sales', 'service_orders', 'tasks']);
    expect(byPreset.vendedor).not.toContain('credit_checks');
    expect(byPreset.financeiro).toContain('credit_checks');
    // Perfil próprio (não pronto) com credit_checks: a empresa decide; o banco aceita.
    const custom = randomUUID();
    await database.withTenantScope({ tenantId, companyId: companyNew }, async (tx) => {
      await tx.execute(sql`INSERT INTO public.access_profiles (id, tenant_id, company_id, name, is_system) VALUES (${custom}::uuid, ${tenantId}, ${companyNew}, 'Vendedor com crédito', false)`);
      await tx.execute(sql`INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only)
        VALUES (${custom}::uuid, ${tenantId}, ${companyNew}, 'credit_checks', ARRAY['view']::text[], false)`);
    });
    const kept = await admin.query('SELECT resource FROM public.access_profile_grants WHERE profile_id = $1', [custom]);
    expect(kept.rows).toEqual([{ resource: 'credit_checks' }]);
  });

  it('item 6: ligar vendedor em documento travado só vale para venda confirmada', async () => {
    const confirmed = await asApp((tx) => sales.create(tx, scopeA, draft({ kind: 'venda', number: 18101, status: 'confirmada' }), owner));
    const cancelled = await asApp((tx) => sales.create(tx, scopeA, draft({ kind: 'venda', number: 18102, status: 'confirmada' }), owner));
    await asApp((tx) => tx.execute(sql`UPDATE public.sales_documents SET status = 'cancelada' WHERE id = ${cancelled.id}::uuid`));
    const order = await asApp((tx) => sales.create(tx, scopeA, draft({ kind: 'pedido', number: 18103 }), owner));
    await asApp((tx) => tx.execute(sql`UPDATE public.sales_documents SET status = 'cancelado' WHERE id = ${order.id}::uuid`));

    for (const id of [cancelled.id, order.id]) {
      const refused = await failure(asApp((tx) => tx.execute(sql`UPDATE public.sales_documents SET salesperson_id = ${VERA}::uuid WHERE id = ${id}::uuid`)));
      expect(refused.message ?? '').toMatch(/SALE_LOCKED/u);
    }
    await asApp((tx) => tx.execute(sql`UPDATE public.sales_documents SET salesperson_id = ${VERA}::uuid WHERE id = ${confirmed.id}::uuid`));
    const rows = await admin.query<{ id: string; salesperson_id: string | null }>(
      'SELECT id::text, salesperson_id::text FROM public.sales_documents WHERE id = ANY($1::uuid[]) ORDER BY number', [[confirmed.id, cancelled.id, order.id]]);
    expect(rows.rows).toEqual([
      { id: confirmed.id, salesperson_id: VERA },
      { id: cancelled.id, salesperson_id: null },
      { id: order.id, salesperson_id: null },
    ]);
  });

  it('item 7: linha de venda/orçamento para item ou variação excluídos — o banco recusa com o nome da FK; o repositório traduz', async () => {
    const quote = await asApp((tx) => sales.create(tx, scopeA, draft({ kind: 'orcamento', number: 18201 }), owner));
    const insertLine = (itemId: string, variantId: string | null) => asApp((tx) => tx.execute(sql`
      INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, variant_id, description, quantity, unit_price, line_total)
      VALUES (${tenantId}, ${companyA}, ${quote.id}::uuid, 9, ${itemId}::uuid, ${variantId}::uuid, 'Linha', 1, 10.00, 10.00)`));
    expect(await failure(insertLine(ITEM_EXCLUIDO, null))).toMatchObject({ code: '23503', constraint: 'sales_document_items_item_fkey', message: 'CATALOG_ITEM_DELETED' });
    expect(await failure(insertLine(ITEM, VARIANTE_EXCLUIDA))).toMatchObject({ code: '23503', constraint: 'sales_document_items_variant_fkey', message: 'CATALOG_VARIANT_DELETED' });
    // Pelo repositório (o caminho do app), a recusa vira o erro de domínio de item não encontrado.
    const viaRepository = await asApp((tx) => sales.create(tx, scopeA, draft({ kind: 'orcamento', number: 18202,
      items: [{ itemId: ITEM_EXCLUIDO, description: 'Excluído', quantity: '1', unitPriceCents: 10000 }] }), owner)).catch((error: unknown) => error);
    expect(viaRepository).toBeInstanceOf(SalesError);
    expect((viaRepository as SalesError).code).toBe('SALES_ITEM_NOT_FOUND');
    // O app nem troca o item de uma linha (sem UPDATE na coluna: a linha é apagada e regravada); o gatilho
    // também cobre UPDATE OF item_id, variant_id para qualquer outro papel que não seja o migrador.
    const lineUpdate = await failure(asApp((tx) => tx.execute(sql`UPDATE public.sales_document_items SET item_id = ${ITEM_EXCLUIDO}::uuid WHERE document_id = ${quote.id}::uuid`)));
    expect(lineUpdate).toMatchObject({ code: '42501' });
  });

  it('item 7: item de contrato para item excluído — recusado (sales_contract_items_item_fkey)', async () => {
    const contract = randomUUID();
    await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, start_date, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 18301, $4, '2026-12-01', $5, $5, $5)`, [contract, tenantId, companyA, CLIENTE, owner]);
    const insertItem = (itemId: string, line: number) => asApp((tx) => tx.execute(sql`
      INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price)
      VALUES (${tenantId}, ${companyA}, ${contract}::uuid, ${line}, ${itemId}::uuid, 'Mensalidade', 1, 10.00)`));
    expect(await failure(insertItem(ITEM_EXCLUIDO, 1))).toMatchObject({ code: '23503', constraint: 'sales_contract_items_item_fkey' });
    await insertItem(ITEM, 2);
  });

  // F3-C5: o financeiro antigo foi cortado — o app não grava mais título em workspace_records (para pessoa viva ou
  // excluída), e a guarda da pessoa (finance_party_alive) fica atrás da recusa do corte. O título do razão confere a
  // pessoa pela FK composta (fin_documents.party_id; B2/H1).
  it('item 7 (F3-C5): título do Financeiro antigo — o app não cria, não troca a pessoa e não restaura (WORKSPACE_RESOURCE_MOVED)', async () => {
    const title = (partyId: string) => JSON.stringify({ description: 'Mensalidade', direction: 'receber', amountCents: 1000, partyId });
    for (const party of [EXCLUIDA, CLIENTE]) {
      expect(await failure(asApp((tx) => tx.execute(sql`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
        VALUES (${randomUUID()}::uuid, ${tenantId}, ${companyA}, 'finance', ${title(party)}::jsonb, ${owner}, ${owner})`))), party).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
    }
    // Título vivo gravado antes do corte (pelo migrador): o app não troca a pessoa nem a descrição.
    const alive = randomUUID();
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`, [alive, tenantId, companyA, title(CLIENTE), owner]);
    expect(await failure(asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET data = ${title(EXCLUIDA)}::jsonb WHERE id = ${alive}::uuid`))))
      .toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
    expect(await failure(asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET data = data || '{"description":"Mensalidade de dezembro"}'::jsonb WHERE id = ${alive}::uuid`))))
      .toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
    // Título excluído de pessoa excluída (gravado antes) não volta.
    const old = randomUUID();
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, deleted_at)
      VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5, now())`, [old, tenantId, companyA, title(EXCLUIDA), owner]);
    expect(await failure(asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET deleted_at = NULL WHERE id = ${old}::uuid`))))
      .toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
    // Outro recurso com a mesma marca não é conferido.
    await asApp((tx) => tx.execute(sql`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES (${randomUUID()}::uuid, ${tenantId}, ${companyA}, 'tasks', ${title(EXCLUIDA)}::jsonb, ${owner}, ${owner})`));
    const stored = await admin.query(`SELECT data ->> 'partyId' AS party, data ->> 'description' AS description FROM public.workspace_records WHERE id = $1`, [alive]);
    expect(stored.rows).toEqual([{ party: CLIENTE, description: 'Mensalidade' }]);
  });

  it('item 4: remover a demonstração — item de demonstração com saldo de estoque fica (kept) e o saldo segue com item vivo', async () => {
    const demo = new DemoDataService({ repository: new PostgresDemoDataRepository(database) });
    await demo.load({ ...scopeA, actorId: owner });
    const state = await admin.query<{ records: Record<string, string[]> }>(
      `SELECT onboarding_state -> 'demoRecords' AS records FROM public.company_settings WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyA]);
    const stocked = state.rows[0]!.records.catalog_items[0]!;
    // F5-L1 (antigo → novo): o saldo real entrava pelo caminho antigo (movimento SEM depósito + linha de saldo gravados à mão
    // pelo app); desde o corte o banco recusa movimento sem depósito (INVENTORY_LOCATION_REQUIRED). A entrada real passa pelo
    // razão v2 (depósito, custo em centavos), que grava o movimento e o saldo (inventory_item_stock) na mesma transação.
    const location = await depositOfCompanyA();
    await asApp((tx) => new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository()).post(tx, scopeA, owner, [{
      kind: 'entry', productId: stocked, locationId: location, lotId: null, qtyMilli: 7_000, valueCents: 700,
      origin: { kind: 'estoque_manual', id: `fix18-${run}` }, effectKey: `teste-fix18:${randomUUID()}`, reason: 'Entrada real FIX18',
    }]));
    expect((await admin.query('SELECT stock::text AS stock FROM public.inventory_item_stock WHERE tenant_id = $1 AND product_id = $2', [tenantId, stocked])).rows)
      .toEqual([{ stock: '7.000' }]);
    const removed = await demo.remove({ ...scopeA, actorId: owner });
    expect(removed.kept).toBe(1);
    const item = await admin.query('SELECT deleted_at FROM public.catalog_items WHERE id = $1', [stocked]);
    expect(item.rows).toEqual([{ deleted_at: null }]);
    const others = await admin.query(`SELECT count(*)::int AS n FROM public.catalog_items
      WHERE tenant_id = $1 AND company_id = $2 AND is_demo AND deleted_at IS NULL AND id <> $3`, [tenantId, companyA, stocked]);
    expect(others.rows).toEqual([{ n: 0 }]);
  });

  it('item 5: GET /api/legacy-migration-report pelo leitor do Postgres — 200 com o da empresa da sessão; a B não vê o da A', async () => {
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES ($1, $2, $3, 'contacts', '{"name":"Cliente Antigo FIX18"}'::jsonb, $4, $4)`, [LEGACY_A, tenantId, companyA, owner]);
    await admin.query(`INSERT INTO public.legacy_migration_reports (tenant_id, company_id, migration, not_migrated, not_migrated_count)
      VALUES ($1, $2, 'fix18-teste', $3::jsonb, 1)`, [tenantId, companyA, JSON.stringify([{ resource: 'contacts', id: LEGACY_A, reason: 'documento_invalido' }])]);
    reportApp = await buildLegacyReportApp(tenantId, {
      donoA: { id: `${owner}-a`, companyId: companyA, companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
      donoB: { id: `${owner}-b`, companyId: companyB, companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
    }, postgresLegacyMigrationReportReader(database));
    const own = await reportApp.inject({ method: 'GET', url: '/api/legacy-migration-report', headers: { 'x-test-actor': 'donoA' } });
    expect(own.statusCode).toBe(200);
    expect(own.json().data).toMatchObject({ notMigratedCount: 1, items: [{ resource: 'contacts', id: LEGACY_A, reason: 'documento_invalido', label: 'Cliente Antigo FIX18' }] });
    const other = await reportApp.inject({ method: 'GET', url: '/api/legacy-migration-report', headers: { 'x-test-actor': 'donoB' } });
    expect(other.statusCode).toBe(200);
    expect(other.json().data).toEqual({ notMigratedCount: 0, items: [], generatedAt: null });
    expect(other.body).not.toContain(LEGACY_A);
  });

  it('item 8: link com decision_name e sem decided_at não existe — o CHECK da 001900 recusa (o filtro da LGPD não deixa linha de fora)', async () => {
    const quote = await asApp((tx) => sales.create(tx, scopeA, draft({ kind: 'orcamento', number: 18401 }), owner));
    const refused = await failure(admin.query(`INSERT INTO public.quote_share_links (id, tenant_id, company_id, document_id, token_hash, expires_at, revoked_at, decision_name, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5, now() + interval '10 days', now(), 'Nome Solto', $6, $6)`, [randomUUID(), tenantId, companyA, quote.id, 'c'.repeat(64), owner]));
    expect(refused).toMatchObject({ code: '23514', constraint: 'quote_share_links_decided_check' });
  });
});
