import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { PostgresDemoDataRepository } from '../api/src/onboarding-missions/demo-data.repository.js';
import { DemoDataService } from '../api/src/onboarding-missions/demo-data.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { handleCreateWorkspaceRecord, handleUpdateWorkspaceRecord } from '../api/src/routes/workspace-records/index.js';
import { postgresSalesStore } from '../api/src/sales/sales.service.js';
import { WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteLedgerDataOfTenant } from './helpers/ledger-test-company.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX19 no Postgres real (banco descartável dz23_f2_fix19, como dz23_app com RLS; migração 20261202003500):
 *   achado 1  título do Financeiro com partyId de pessoa da empresa B (mesmo inquilino), de pessoa que não
 *             existe ou fora do formato uuid: o banco recusa (23503 PARTY_NOT_FOUND) ao criar e ao trocar a
 *             pessoa; pessoa excluída continua 23503 PARTY_DELETED. Registro antigo (gravado antes, pelo
 *             migrador) com pessoa de fora: editar outro campo, excluir e restaurar continuam.
 *   F3-FIX13  o mesmo achado 1 no razão: o serviço recusa pessoa da B, inexistente, fora do formato e excluída
 *             (FINANCE_REF_NOT_FOUND); no banco a FK composta fin_documents_party_fkey recusa a da B.
 *   achado 7  a rota (handlers de produção + repositório do Postgres) devolve 422 FINANCE_PARTY_NOT_FOUND e
 *             422 FINANCE_PARTY_DELETED em POST e PATCH /api/finance.
 *   DeepSeek  a rota reconhece a recusa pelo código estável (23503 + HINT), não pelo texto da mensagem;
 *             remover a demonstração: item de demonstração cuja VARIAÇÃO tem saldo de estoque fica (kept).
 *   achado 3  idempotência: o store do Postgres sabe se a venda foi liberada acima do limite (trilha
 *             sales.credit_limit.override da própria venda, lida com RLS).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const owner = `u-dono-fix19-${run}`;
const CLIENTE_A = randomUUID();
const EXCLUIDA_A = randomUUID();
const CLIENTE_B = randomUUID();
const NINGUEM = randomUUID();

type PgFailure = { code?: string; message?: string; hint?: string; constraint?: string; cause?: PgFailure };

describeWithDatabase('F2-FIX19: título do Financeiro só com pessoa viva da mesma empresa (banco e rota)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let app: FastifyInstance | undefined;

  const asApp = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scopeA, work);
  const title = (partyId?: string, extra: Record<string, unknown> = {}) => JSON.stringify({
    direction: 'receber', description: 'Mensalidade', amountCents: 1000, ...(partyId === undefined ? {} : { partyId }), ...extra,
  });
  const insertTitle = (data: string, id = randomUUID()) => asApp((tx) => tx.execute(sql`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
    VALUES (${id}::uuid, ${tenantId}, ${companyA}, 'finance', ${data}::jsonb, ${owner}, ${owner})`));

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

  async function buildFinanceApp(): Promise<FastifyInstance> {
    const access = new InMemoryAccessRepository();
    const presets = access.seedPresets(scopeA);
    access.addMember(scopeA, { userId: owner, companyRole: 'company_owner', tenantRole: 'tenant_owner', accessProfileId: presets.dono });
    const instance = Fastify();
    instance.decorateRequest('authenticated', false);
    instance.decorateRequest('actor', undefined);
    instance.decorateRequest('membershipContext', undefined);
    instance.decorateRequest('authContext', undefined);
    instance.decorate('workspaceRecords', new WorkspaceRecordsRepository(database) as unknown as FastifyInstance['workspaceRecords']);
    instance.decorate('workspaceModuleAccess', { assertEnabled: async () => undefined, assertStateTransition: async () => undefined } as unknown as FastifyInstance['workspaceModuleAccess']);
    instance.decorate('automation', { executeEvent: async () => undefined } as unknown as FastifyInstance['automation']);
    instance.decorate('billing', { features: { requireFeature: async () => ({}) } } as unknown as FastifyInstance['billing']);
    instance.decorate('access', new AccessService(access));
    instance.decorate('config', ConfigService.fromEnv(validEnv()));
    instance.addHook('onRequest', async (request) => {
      request.authenticated = true;
      request.actor = { id: owner, role: 'tenant_owner', tenantId, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId: owner, tenantId, companyId: companyA,
        tenantMembership: { tenantId, actorId: owner, role: 'tenant_owner', status: 'active' },
        companyMembership: { tenantId, companyId: companyA, actorId: owner, role: 'company_owner', status: 'active' },
        tenantRole: 'tenant_owner', companyRole: 'company_owner', status: 'active',
        allowedCompanyIds: [companyA], allowedBusinessUnitIds: [], roles: ['tenant_owner', 'company_owner'],
      } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(instance);
    instance.post('/api/finance', async (request) => handleCreateWorkspaceRecord(request, instance, 'finance'));
    instance.patch('/api/finance/:id', async (request) => handleUpdateWorkspaceRecord(request, instance, 'finance'));
    await instance.ready();
    return instance;
  }

  /**
   * Limpeza sem engolir erro (regra da FIX17). Ficam inquilino, empresas, pessoas e o funil da
   * demonstração (histórico só de inclusão) — ids aleatórios num banco descartável.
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
    // F3-FIX13: o título do razão (e os cadastros do financeiro da empresa A) do caso do achado 1 no razão.
    await deleteLedgerDataOfTenant(admin, tenantId);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM public.fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM public.fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    for (const statement of [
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
      'DELETE FROM public.workspace_records WHERE tenant_id = $1',
      'DELETE FROM public.catalog_item_variants WHERE tenant_id = $1',
      'DELETE FROM public.catalog_items WHERE tenant_id = $1',
    ]) {
      await admin.query(statement, [tenantId]);
    }
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query('INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, $4)', [tenantId, `fix19-${run}`, 'Inquilino FIX19', 'active']);
    await admin.query(`INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $3, $4, 'Empresa A FIX19', 'active'),
      ($2, $3, $5, 'Empresa B FIX19', 'active')`, [companyA, companyB, tenantId, `fix19-a-${run}`, `fix19-b-${run}`]);
    await admin.query(`INSERT INTO public.company_settings (id, tenant_id, company_id, business_branch, branch_confirmed_at, onboarding_state)
      VALUES ($1, $2, $3, 'comercio', now(), '{}'::jsonb)`, [randomUUID(), tenantId, companyA]);
    for (const [id, company, name, deleted] of [
      [CLIENTE_A, companyA, 'Cliente A FIX19', false], [EXCLUIDA_A, companyA, 'Excluída A FIX19', true], [CLIENTE_B, companyB, 'Cliente B FIX19', false],
    ] as const) {
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, deleted_at)
        VALUES ($1, $2, $3, 'pj', ARRAY['customer'], $4, $5, $5, $5, CASE WHEN $6 THEN now() END)`, [id, tenantId, company, name, owner, deleted]);
    }
  }, 60_000);

  afterAll(async () => {
    try {
      await app?.close();
      await cleanup();
    } finally {
      try {
        await database?.shutdown();
      } finally {
        await admin.end();
      }
    }
  });

  // F3-C5: o financeiro antigo foi cortado. Toda gravação do app no título antigo é recusada pelo corte
  // (WORKSPACE_RESOURCE_MOVED, 42501) — com pessoa da B, inexistente, fora do formato, excluída ou da própria A —
  // e a rota antiga responde 410. A pessoa do título do razão é conferida pela FK composta (B2).
  it('achado 1 (F3-C5): empresa A gravando título com qualquer pessoa → recusado pelo corte (WORKSPACE_RESOURCE_MOVED); nada gravado', async () => {
    for (const party of [CLIENTE_B, NINGUEM, 'cliente-antigo-123', EXCLUIDA_A, CLIENTE_A, undefined, '']) {
      expect(await failure(insertTitle(title(party))), String(party)).toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
    }
    const stored = await admin.query(`SELECT count(*)::int AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance'`, [tenantId]);
    expect(stored.rows).toEqual([{ n: 0 }]);
  });

  it('achado 1 (F3-C5): trocar a pessoa de um título antigo, ou um registro virar título → recusado pelo corte; nada muda', async () => {
    const id = randomUUID();
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`, [id, tenantId, companyA, title(CLIENTE_A), owner]);
    for (const party of [CLIENTE_B, NINGUEM, 'abc', CLIENTE_A]) {
      expect(await failure(asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET data = ${title(party, { description: 'Outra' })}::jsonb WHERE id = ${id}::uuid`))), party)
        .toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
    }
    // Registro de outro recurso que vira título: também recusado.
    const task = randomUUID();
    await asApp((tx) => tx.execute(sql`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES (${task}::uuid, ${tenantId}, ${companyA}, 'tasks', ${title(CLIENTE_B)}::jsonb, ${owner}, ${owner})`));
    expect(await failure(asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET resource = 'finance' WHERE id = ${task}::uuid`))))
      .toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
    const row = await admin.query(`SELECT data ->> 'partyId' AS party FROM public.workspace_records WHERE id = $1`, [id]);
    expect(row.rows).toEqual([{ party: CLIENTE_A }]);
  });

  it('registro antigo (gravado pelo migrador com pessoa de fora ou fora do formato): o app não edita, não exclui nem restaura; o migrador sim', async () => {
    for (const party of [CLIENTE_B, 'cliente-antigo-9']) {
      const id = randomUUID();
      await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
        VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`, [id, tenantId, companyA, title(party), owner]);
      expect(await failure(asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET data = data || '{"description":"Mensalidade antiga"}'::jsonb WHERE id = ${id}::uuid`))))
        .toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
      expect(await failure(asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET deleted_at = now() WHERE id = ${id}::uuid`))))
        .toMatchObject({ code: '42501', message: 'WORKSPACE_RESOURCE_MOVED' });
      // O migrador (manutenção, LGPD, marca da migração) continua podendo.
      await admin.query(`UPDATE public.workspace_records SET data = data || '{"description":"Mensalidade antiga"}'::jsonb WHERE id = $1`, [id]);
      await admin.query('UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', [id]);
      await admin.query('UPDATE public.workspace_records SET deleted_at = NULL WHERE id = $1', [id]);
      const row = await admin.query(`SELECT data ->> 'partyId' AS party, data ->> 'description' AS description, deleted_at FROM public.workspace_records WHERE id = $1`, [id]);
      expect(row.rows).toEqual([{ party, description: 'Mensalidade antiga', deleted_at: null }]);
    }
  });

  it('achado 1 (F3-FIX13, razão): o título do razão só nasce com pessoa viva da própria empresa — o serviço recusa a da B, a inexistente, a fora do formato e a excluída (FINANCE_REF_NOT_FOUND); no banco a FK composta recusa a da B ao criar e ao trocar', async () => {
    await admin.query('SELECT dz23_private.f3_provision_finance_defaults($1, $2)', [tenantId, companyA]);
    const category = randomUUID();
    await admin.query(`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by) VALUES ($1, $2, $3, 'Mensalidades FIX19', 'receita', 'receita_bruta', $4)`,
      [category, tenantId, companyA, owner]);
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    const actor = { actorId: owner, access: 'system' as const, via: 'api' as const };
    const create = (partyId: string) => asApp((tx) => ledger.createDocument(tx, actor, scopeA, {
      direction: 'receber', partyId, description: 'Mensalidade no razão', competenceDate: '2026-12-01', origin: 'manual', ownerId: owner,
      allocations: [{ categoryId: category, amountCents: 1000 }], installments: [{ dueDate: '2026-12-20', amountCents: 1000 }], idempotencyKey: `fix19-razao-${randomUUID()}`,
    }));
    for (const party of [CLIENTE_B, NINGUEM, 'cliente-antigo-123', EXCLUIDA_A]) {
      await expect(create(party), party).rejects.toMatchObject({ code: 'FINANCE_REF_NOT_FOUND' });
    }
    const created = await create(CLIENTE_A);
    expect(created.document.partyId).toBe(CLIENTE_A);
    const documents = async () => (await admin.query('SELECT party_id::text AS party FROM public.fin_documents WHERE tenant_id = $1', [tenantId])).rows;
    expect(await documents()).toEqual([{ party: CLIENTE_A }]);

    // Direto no banco, como dz23_app: a FK composta (tenant, empresa, pessoa) recusa a pessoa da B ao criar e ao trocar.
    expect(await failure(asApp((tx) => tx.execute(sql`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, total_cents, installments_count, owner_id, created_by)
      VALUES (${randomUUID()}::uuid, ${tenantId}, ${companyA}, 'receber', ${CLIENTE_B}::uuid, 'Direto no banco', '2026-12-01', 1000, 1, ${owner}, ${owner})`))))
      .toMatchObject({ code: '23503', constraint: 'fin_documents_party_fkey' });
    expect(await failure(asApp((tx) => tx.execute(sql`UPDATE public.fin_documents SET party_id = ${CLIENTE_B}::uuid WHERE id = ${created.document.id}::uuid`))))
      .toMatchObject({ code: '23503', constraint: 'fin_documents_party_fkey' });
    expect(await documents()).toEqual([{ party: CLIENTE_A }]);
  });

  it('achado 7 (F3-C5): a rota antiga (POST e PATCH /api/finance com o repositório do Postgres) responde 410 RESOURCE_MOVED, sem gravar', async () => {
    app = await buildFinanceApp();
    const count = async () => (await admin.query(`SELECT count(*)::int AS n FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance'`, [tenantId])).rows;
    const before = await count();
    const body = (partyId: string) => ({ direction: 'receber', description: 'Mensalidade pela rota', customer: 'Cliente', amount: 10, amountCents: 1000, dueAt: '2026-12-20T12:00:00.000Z', status: 'aberta', partyId });
    for (const party of [CLIENTE_B, EXCLUIDA_A, CLIENTE_A]) {
      const created = await app.inject({ method: 'POST', url: '/api/finance', payload: body(party) });
      expect(created.statusCode, party).toBe(410);
      expect(created.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { movedTo: '/api/finance/titles' } });
    }
    const id = randomUUID();
    await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`, [id, tenantId, companyA, title(CLIENTE_A), owner]);
    for (const partyId of [NINGUEM, EXCLUIDA_A]) {
      const patched = await app.inject({ method: 'PATCH', url: `/api/finance/${id}`, payload: { partyId } });
      expect(patched.statusCode).toBe(410);
      expect(patched.json().error?.code).toBe('RESOURCE_MOVED');
    }
    const row = await admin.query(`SELECT data ->> 'partyId' AS party FROM public.workspace_records WHERE id = $1`, [id]);
    expect(row.rows).toEqual([{ party: CLIENTE_A }]);
    expect(await count()).toEqual([{ n: before[0].n + 1 }]);
  });

  it('DeepSeek: remover a demonstração — item de demonstração cuja VARIAÇÃO tem saldo de estoque fica (kept)', async () => {
    const demo = new DemoDataService({ repository: new PostgresDemoDataRepository(database) });
    await demo.load({ ...scopeA, actorId: owner });
    const state = await admin.query<{ records: Record<string, string[]> }>(
      `SELECT onboarding_state -> 'demoRecords' AS records FROM public.company_settings WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyA]);
    const demoItem = state.rows[0]!.records.catalog_items[0]!;
    const variant = randomUUID();
    await admin.query(`INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku)
      VALUES ($1, $2, $3, $4, '{"cor":"verde"}'::jsonb, $5)`, [variant, tenantId, companyA, demoItem, `SKU-FIX19-VAR-${run}`]);
    // Saldo real só na variação. F5-L1 (antigo → novo): entrava pelo caminho antigo (movimento SEM depósito + linha de saldo
    // gravados à mão pelo app); desde o corte o banco recusa movimento sem depósito (INVENTORY_LOCATION_REQUIRED). A entrada
    // real da variação passa pelo razão v2 (depósito, custo em centavos), que grava o movimento e o saldo na mesma transação.
    const location = await depositOfCompanyA();
    await asApp((tx) => new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository()).post(tx, scopeA, owner, [{
      kind: 'entry', productId: variant, locationId: location, lotId: null, qtyMilli: 3_000, valueCents: 300,
      origin: { kind: 'estoque_manual', id: `fix19-${run}` }, effectKey: `teste-fix19:${randomUUID()}`, reason: 'Entrada real da variação FIX19',
    }]));
    expect((await admin.query('SELECT item_id::text AS item, variant_id::text AS variant, stock::text AS stock FROM public.inventory_item_stock WHERE tenant_id = $1 AND product_id = $2',
      [tenantId, variant])).rows).toEqual([{ item: demoItem, variant, stock: '3.000' }]);
    const removed = await demo.remove({ ...scopeA, actorId: owner });
    expect(removed.kept).toBeGreaterThanOrEqual(1);
    const item = await admin.query('SELECT deleted_at FROM public.catalog_items WHERE id = $1', [demoItem]);
    expect(item.rows).toEqual([{ deleted_at: null }]);
    const others = await admin.query(`SELECT count(*)::int AS n FROM public.catalog_items
      WHERE tenant_id = $1 AND company_id = $2 AND is_demo AND deleted_at IS NULL AND id <> $3`, [tenantId, companyA, demoItem]);
    expect(others.rows).toEqual([{ n: 0 }]);
  });

  it('achado 3: o store do Postgres lê a liberação de crédito da própria venda na trilha (RLS da empresa)', async () => {
    const store = postgresSalesStore(database);
    const released = randomUUID();
    const plain = randomUUID();
    await admin.query(`INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary)
      VALUES ($1, $2, $3, 'user', 'sales.credit_limit.override', 'sales_documents', $4, 'Venda liberada acima do limite'),
             ($1, $2, $3, 'user', 'sales.sale.confirm', 'sales_documents', $5, 'Venda confirmada'),
             ($1, $6, $3, 'user', 'sales.credit_limit.override', 'sales_documents', $5, 'Mesma venda na empresa B')`,
    [tenantId, companyA, owner, released, plain, companyB]);
    expect(await store.creditOverridden!(scopeA, released)).toBe(true);
    // A liberação de outra empresa (mesmo id) não conta para a A.
    expect(await store.creditOverridden!(scopeA, plain)).toBe(false);
    expect(await store.creditOverridden!({ tenantId, companyId: companyB }, plain)).toBe(true);
  });
});
