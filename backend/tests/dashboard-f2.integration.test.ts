import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { createDashboardCommercialSource, postgresDashboardCommercialReaders } from '../api/src/dashboard/dashboard-commercial.source.js';
import { DatabaseService } from '../api/src/database/index.js';
import { OperationalIntelligenceService, operationalVisibilityFor } from '../api/src/operational-intelligence/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';

/*
 * F2-I2 no Postgres real (banco descartável dz23_f2_i2), como dz23_app com RLS:
 *   - o Início lê clientes (`parties`), funil (`crm_opportunities`) e vendas confirmadas
 *     (`sales_documents`) da empresa da sessão — nada da empresa B; "só os seus" filtra no banco;
 *   - as próximas ações contam oportunidades abertas paradas e contratos recorrentes em rascunho
 *     do domínio novo, nunca `workspace_records` (um 'deals' antigo parado não conta).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const owner = 'user-i2-dono';
const seller = 'user-i2-vendedor';
const colleague = 'user-i2-colega';
const period = { from: new Date('2026-12-01T03:00:00.000Z'), to: new Date('2026-12-31T02:59:59.999Z'), timezone: 'America/Sao_Paulo' };

function presetAccess(key: PresetProfileKey): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

describeWithDatabase('F2-I2: Início e próximas ações leem o domínio novo no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;

  async function party(company: string, name: string, ownerId: string, roles = '{customer}'): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', $4::text[], $5, $6, $6, $6)`, [id, tenantId, company, roles, name, ownerId],
    );
    return id;
  }

  async function sale(company: string, partyId: string, itemId: string, number: number, ownerId: string, kind: string, status: string, total: string): Promise<void> {
    await admin.query('BEGIN');
    try {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, '2026-12-02', $8::numeric, $8::numeric, $9, $9, $9)`,
        [id, tenantId, company, kind, number, status, partyId, total, ownerId],
      );
      await admin.query(
        `INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total)
         VALUES ($1, $2, $3, 1, $4, 'Item I2', 1, $5::numeric, $5::numeric)`,
        [tenantId, company, id, itemId, total],
      );
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));

    const customerA1 = await party(companyA, 'Padaria do Vendedor', seller);
    await party(companyA, 'Mercado do Colega', colleague);
    await party(companyA, 'Só Fornecedor', owner, '{supplier}');
    const customerB = await party(companyB, 'Cliente da B', seller);

    const items = new Map<string, string>();
    for (const company of [companyA, companyB]) {
      const item = randomUUID();
      items.set(company, item);
      await admin.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Serviço I2', $4, 10.00, $5)`,
        [item, tenantId, company, `SKU-I2-${randomUUID()}`, owner],
      );
    }
    await sale(companyA, customerA1, items.get(companyA)!, 920001, seller, 'venda', 'confirmada', '150.25');
    await sale(companyA, customerA1, items.get(companyA)!, 920002, colleague, 'venda', 'confirmada', '49.75');
    await sale(companyA, customerA1, items.get(companyA)!, 920003, seller, 'orcamento', 'rascunho', '999.00');
    await sale(companyB, customerB, items.get(companyB)!, 920004, seller, 'venda', 'confirmada', '777.00');

    const pipeline = randomUUID();
    const open = randomUUID();
    await admin.query(`INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, is_default) VALUES ($1, $2, $3, 'Funil I2', true)`, [pipeline, tenantId, companyA]);
    await admin.query(`INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, kind, position) VALUES ($1, $2, $3, $4, 'Proposta', 'aberta', 0)`, [open, tenantId, companyA, pipeline]);
    for (const [title, ownerId, value] of [['Oportunidade do vendedor', seller, '100.00'], ['Oportunidade do colega', colleague, '200.00']] as const) {
      await admin.query(
        `INSERT INTO public.crm_opportunities (tenant_id, company_id, pipeline_id, stage_id, title, value, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6::numeric, $7, $7, $7)`, [tenantId, companyA, pipeline, open, title, value, ownerId],
      );
    }
    // Paradas há mais de 3 dias (o gatilho de updated_at só age em UPDATE; o admin grava direto).
    await admin.query(`UPDATE public.crm_opportunities SET updated_at = now() - interval '10 days' WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyA])

    await admin.query(
      `INSERT INTO public.sales_contracts (tenant_id, company_id, number, party_id, discount_amount, start_date, owner_id, created_by, updated_by)
       VALUES ($1, $2, 930001, $3, 0, '2026-12-02', $4, $4, $4)`, [tenantId, companyA, customerA1, owner],
    );
    // Negócio ANTIGO parado em workspace_records: não pode contar em lugar nenhum.
    await admin.query(
      `INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, updated_at)
       VALUES ($1, $2, $3, 'deals', '{"title":"Negócio antigo","status":"open"}'::jsonb, $4, $4, now() - interval '30 days')`, [randomUUID(), tenantId, companyA, owner],
    );
  });

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('clientes, funil e vendas confirmadas da empresa A (nada da B), com valores em centavos', async () => {
    const source = createDashboardCommercialSource(postgresDashboardCommercialReaders(database));
    const scope = { tenantId, companyId: companyA, ...period, reach: { mode: 'all' } as const };
    const customers = await source.load({ ...scope, resource: 'customers' });
    const opportunities = await source.load({ ...scope, resource: 'opportunities' });
    const sales = await source.load({ ...scope, resource: 'sales' });
    expect(customers.map((row) => row.name).sort()).toEqual(['Mercado do Colega', 'Padaria do Vendedor']);
    expect(opportunities.map((row) => [row.title, row.valueCents, row.stageName, row.status]).sort()).toEqual([
      ['Oportunidade do colega', 20_000, 'Proposta', 'aberta'],
      ['Oportunidade do vendedor', 10_000, 'Proposta', 'aberta'],
    ]);
    expect(sales.map((row) => Number(row.totalCents)).sort((a, b) => a - b)).toEqual([4_975, 15_025]);
    expect(JSON.stringify([customers, opportunities, sales])).not.toMatch(/Cliente da B|77700/u);
  });

  it('"só os seus" filtra no banco: o vendedor só recebe os próprios clientes, oportunidades e vendas', async () => {
    const source = createDashboardCommercialSource(postgresDashboardCommercialReaders(database));
    const scope = { tenantId, companyId: companyA, ...period, reach: { mode: 'own', ownerId: seller } as const };
    expect((await source.load({ ...scope, resource: 'customers' })).map((row) => row.name)).toEqual(['Padaria do Vendedor']);
    expect((await source.load({ ...scope, resource: 'opportunities' })).map((row) => row.title)).toEqual(['Oportunidade do vendedor']);
    expect((await source.load({ ...scope, resource: 'sales' })).map((row) => row.totalCents)).toEqual([15_025]);
  });

  it('próximas ações: funil parado e contrato em rascunho do domínio novo; o negócio antigo não conta', async () => {
    const service = new OperationalIntelligenceService(database);
    const asOwner = await service.recommendations({ tenantId, companyId: companyA }, operationalVisibilityFor(owner, presetAccess('dono')));
    expect(asOwner.find((action) => action.kind === 'follow_up')?.count).toBe(2);
    expect(asOwner.find((action) => action.kind === 'contract')?.count).toBe(1);
    const asSeller = await service.recommendations({ tenantId, companyId: companyA }, operationalVisibilityFor(seller, presetAccess('vendedor')));
    expect(asSeller.find((action) => action.kind === 'follow_up')?.count).toBe(1);
    expect(asSeller.find((action) => action.kind === 'contract')).toBeUndefined();
    const inB = await service.recommendations({ tenantId, companyId: companyB }, operationalVisibilityFor(owner, presetAccess('dono')));
    expect(inB.filter((action) => action.kind === 'follow_up' || action.kind === 'contract')).toEqual([]);
  });
});
