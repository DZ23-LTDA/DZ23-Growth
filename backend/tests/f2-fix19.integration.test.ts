import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresDemoDataRepository } from '../api/src/onboarding-missions/demo-data.repository.js';
import { DemoDataService } from '../api/src/onboarding-missions/demo-data.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { handleCreateWorkspaceRecord, handleUpdateWorkspaceRecord } from '../api/src/routes/workspace-records/index.js';
import { postgresSalesStore } from '../api/src/sales/sales.service.js';
import { WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX19 no Postgres real (banco descartável dz23_f2_fix19, como dz23_app com RLS; migração 20261202003500):
 *   achado 1  título do Financeiro com partyId de pessoa da empresa B (mesmo inquilino), de pessoa que não
 *             existe ou fora do formato uuid: o banco recusa (23503 PARTY_NOT_FOUND) ao criar e ao trocar a
 *             pessoa; pessoa excluída continua 23503 PARTY_DELETED. Registro antigo (gravado antes, pelo
 *             migrador) com pessoa de fora: editar outro campo, excluir e restaurar continuam.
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
  async function cleanup(): Promise<void> {
    await deleteSalesDocumentsOfTenant(admin, tenantId);
    for (const statement of [
      'DELETE FROM public.sales_contract_items WHERE tenant_id = $1',
      'DELETE FROM public.sales_contracts WHERE tenant_id = $1',
      'DELETE FROM public.inventory_item_stock WHERE tenant_id = $1',
      'DELETE FROM public.inventory_stock_movements WHERE tenant_id = $1',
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

  it('achado 1: empresa A gravando título com a pessoa da empresa B (mesmo inquilino) → recusado (PARTY_NOT_FOUND)', async () => {
    expect(await failure(insertTitle(title(CLIENTE_B)))).toMatchObject({ code: '23503', message: 'PARTY_NOT_FOUND', hint: 'DZ23_FINANCE_PARTY_NOT_FOUND' });
    expect(await failure(insertTitle(title(NINGUEM)))).toMatchObject({ code: '23503', message: 'PARTY_NOT_FOUND', hint: 'DZ23_FINANCE_PARTY_NOT_FOUND' });
    expect(await failure(insertTitle(title('cliente-antigo-123')))).toMatchObject({ code: '23503', message: 'PARTY_NOT_FOUND', hint: 'DZ23_FINANCE_PARTY_NOT_FOUND' });
    expect(await failure(insertTitle(title(EXCLUIDA_A)))).toMatchObject({ code: '23503', message: 'PARTY_DELETED', hint: 'DZ23_FINANCE_PARTY_DELETED' });
    // Pessoa da própria empresa, título sem pessoa e partyId vazio: gravam.
    await insertTitle(title(CLIENTE_A));
    await insertTitle(title());
    await insertTitle(title(''));
    const stored = await admin.query(`SELECT data ->> 'partyId' AS party FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'finance' ORDER BY party NULLS FIRST`, [tenantId]);
    expect(stored.rows.map((row: { party: string | null }) => row.party)).toEqual([null, '', CLIENTE_A]);
  });

  it('achado 1: trocar a pessoa de um título vivo para a da empresa B, inexistente ou fora do formato → recusado; para a da A → passa', async () => {
    const id = randomUUID();
    await insertTitle(title(CLIENTE_A), id);
    for (const party of [CLIENTE_B, NINGUEM, 'abc']) {
      expect(await failure(asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET data = ${title(party)}::jsonb WHERE id = ${id}::uuid`))), party)
        .toMatchObject({ code: '23503', message: 'PARTY_NOT_FOUND', hint: 'DZ23_FINANCE_PARTY_NOT_FOUND' });
    }
    // Registro de outro recurso que vira título com a pessoa da B: também recusado.
    const task = randomUUID();
    await asApp((tx) => tx.execute(sql`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES (${task}::uuid, ${tenantId}, ${companyA}, 'tasks', ${title(CLIENTE_B)}::jsonb, ${owner}, ${owner})`));
    expect(await failure(asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET resource = 'finance' WHERE id = ${task}::uuid`))))
      .toMatchObject({ code: '23503', message: 'PARTY_NOT_FOUND', hint: 'DZ23_FINANCE_PARTY_NOT_FOUND' });
    await asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET data = ${title(CLIENTE_A, { description: 'Outra' })}::jsonb WHERE id = ${id}::uuid`));
    const row = await admin.query(`SELECT data ->> 'partyId' AS party FROM public.workspace_records WHERE id = $1`, [id]);
    expect(row.rows).toEqual([{ party: CLIENTE_A }]);
  });

  it('registro antigo (gravado pelo migrador com pessoa de fora ou fora do formato): editar outro campo, excluir e restaurar continuam', async () => {
    for (const party of [CLIENTE_B, 'cliente-antigo-9']) {
      const id = randomUUID();
      await admin.query(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
        VALUES ($1, $2, $3, 'finance', $4::jsonb, $5, $5)`, [id, tenantId, companyA, title(party), owner]);
      await asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET data = data || '{"description":"Mensalidade antiga"}'::jsonb WHERE id = ${id}::uuid`));
      await asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET deleted_at = now() WHERE id = ${id}::uuid`));
      await asApp((tx) => tx.execute(sql`UPDATE public.workspace_records SET deleted_at = NULL WHERE id = ${id}::uuid`));
      const row = await admin.query(`SELECT data ->> 'partyId' AS party, data ->> 'description' AS description, deleted_at FROM public.workspace_records WHERE id = $1`, [id]);
      expect(row.rows).toEqual([{ party, description: 'Mensalidade antiga', deleted_at: null }]);
    }
  });

  it('achado 7: a rota (POST e PATCH /api/finance com o repositório do Postgres) devolve os dois 422', async () => {
    app = await buildFinanceApp();
    const body = (partyId: string) => ({ direction: 'receber', description: 'Mensalidade pela rota', customer: 'Cliente', amount: 10, amountCents: 1000, dueAt: '2026-12-20T12:00:00.000Z', status: 'aberta', partyId });
    const notFound = await app.inject({ method: 'POST', url: '/api/finance', payload: body(CLIENTE_B) });
    expect(notFound.statusCode).toBe(422);
    expect(notFound.json().error).toMatchObject({ code: 'FINANCE_PARTY_NOT_FOUND', message: 'A pessoa deste título não foi encontrada nesta empresa. Escolha outra pessoa.' });
    const deleted = await app.inject({ method: 'POST', url: '/api/finance', payload: body(EXCLUIDA_A) });
    expect(deleted.statusCode).toBe(422);
    expect(deleted.json().error).toMatchObject({ code: 'FINANCE_PARTY_DELETED' });

    const created = await app.inject({ method: 'POST', url: '/api/finance', payload: body(CLIENTE_A) });
    expect(created.statusCode).toBe(200);
    const id = (created.json().data as { id: string }).id;
    const patchNotFound = await app.inject({ method: 'PATCH', url: `/api/finance/${id}`, payload: { partyId: NINGUEM } });
    expect(patchNotFound.statusCode).toBe(422);
    expect(patchNotFound.json().error?.code).toBe('FINANCE_PARTY_NOT_FOUND');
    const patchDeleted = await app.inject({ method: 'PATCH', url: `/api/finance/${id}`, payload: { partyId: EXCLUIDA_A } });
    expect(patchDeleted.statusCode).toBe(422);
    expect(patchDeleted.json().error?.code).toBe('FINANCE_PARTY_DELETED');
    const row = await admin.query(`SELECT data ->> 'partyId' AS party FROM public.workspace_records WHERE id = $1`, [id]);
    expect(row.rows).toEqual([{ party: CLIENTE_A }]);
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
    // Saldo real só na variação (a movimentação no razão na mesma transação, como exige o gatilho do estoque).
    await asApp(async (tx) => {
      await tx.execute(sql`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, reason, created_by)
        VALUES (${randomUUID()}::uuid, ${tenantId}, ${companyA}, ${variant}::uuid, 'entry', 3, 0, 3, 'Entrada real da variação FIX19', ${owner})`);
      await tx.execute(sql`INSERT INTO public.inventory_item_stock (tenant_id, company_id, product_id, item_id, variant_id, stock, created_by, updated_by)
        VALUES (${tenantId}, ${companyA}, ${variant}::uuid, ${demoItem}::uuid, ${variant}::uuid, 3, ${owner}, ${owner})`);
    });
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
