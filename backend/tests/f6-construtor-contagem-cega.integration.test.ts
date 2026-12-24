import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { businessToday } from '../shared/src/business-date.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { MOVIMENTOS_ESTOQUE_DATASET } from '../api/src/reports/builder/datasets/movimentos-estoque.dataset.js';
import { runDefinition } from '../api/src/reports/builder/run-definition.js';
import { postgresReportReadExecutor, reportScopeOf } from '../api/src/reports/engine/index.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AccessGrant, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-F6-W4 (REQ-F5-025, FIX-O11A) no Postgres real: o conjunto `movimentos_estoque` do construtor durante a contagem CEGA. A
 * soma dos movimentos é o saldo: quem conta (sem aprovar inventário) não pode vê-la, nem deduzi-la pelo total ou pela
 * diferença com outra linha. Cenário SINTETICO: Farinha 3,000 + 37,000 em dois depósitos; Fermento 4,250.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const perfil = (actions: AccessGrant['actions'], isOwner = false): EffectiveAccess => ({ profileId: 'teste', profileName: 'Teste SINTETICO', isOwner,
  grants: [{ resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'inventory', actions, ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
const CONTA = perfil(['view', 'edit']);
const APROVA = perfil(['view', 'edit', 'approve']);
const DONO = perfil([], true);

describeWithDatabase('FIX-F6-W4: contagem cega no construtor (PostgreSQL)', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  let A: EstoqueScope;
  let B: EstoqueScope;
  const ids: Record<string, string> = {};

  async function location(scope: EstoqueScope, code: string, isDefault = false): Promise<string> {
    await adminCompanyScope(admin, scope);
    return (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, is_default_for_sales, created_by)
      VALUES ($1, $2, $3, $4, $5, 'teste:w4') RETURNING id::text AS id`, [scope.tenantId, scope.companyId, code, `Depósito ${code} SINTETICO`, isDefault])).rows[0]!.id;
  }
  /** Abre a contagem, roda `work` e a cancela. */
  async function during(scope: EstoqueScope, locationId: string, productIds: string[] | null, work: () => Promise<void>, blind = true): Promise<void> {
    await adminCompanyScope(admin, scope);
    const id = (await admin.query<{ id: string }>(`INSERT INTO public.inventory_counts (tenant_id, company_id, location_id, blind, product_ids, snapshot_mark, idempotency_key, request_sha256, created_by)
      VALUES ($1, $2, $3, $4, $5::uuid[], pg_catalog.pg_current_snapshot(), $6, $7, 'teste:w4') RETURNING id::text AS id`,
    [scope.tenantId, scope.companyId, locationId, blind, productIds, `w4-${randomUUID()}`, 'a'.repeat(64)])).rows[0]!.id;
    try {
      await work();
    } finally {
      await adminCompanyScope(admin, scope);
      await admin.query(`UPDATE public.inventory_counts SET status = 'cancelada', version = version + 1, cancelled_at = now(), cancelled_by = 'teste:w4', cancel_reason = 'Fim SINTETICO' WHERE id = $1`, [id]);
    }
  }
  async function run(access: EffectiveAccess, dimensions: string[] = ['produto'], productId?: string) {
    const now = new Date();
    const scope = reportScopeOf({ ...A, actorId: 'u-1', access, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now });
    const result = await runDefinition({ dataset: MOVIMENTOS_ESTOQUE_DATASET, title: 'Movimentos SINTETICO', scope,
      definition: { dataset: 'movimentos_estoque', dimensions, measures: ['quantidade_movimentada'], period: { preset: 'ultimos_30_dias' },
        ...(productId ? { filters: [{ key: 'produto', op: 'em_lista', values: [productId] }] } : {}) } },
    { executor: postgresReportReadExecutor(database), now: () => now });
    return { rows: result.rows.map((row) => [String(row[dimensions[0]!] ?? 'total').split(' ')[0], row.quantidade_movimentada]), total: result.totals.quantidade_movimentada, partial: result.partial, blindCount: result.blindCount };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    [A, B] = (await createTenantWithCompanies(admin, 'w4-cega', 2)).scopes as [EstoqueScope, EstoqueScope];
    ids.principal = await location(A, 'PRINCIPAL', true);
    ids.fundos = await location(A, 'FUNDOS');
    ids.locB = await location(B, 'PRINCIPAL', true);
    ids.farinha = await createCatalogProduct(admin, A, { name: 'Farinha' });
    ids.fermento = await createCatalogProduct(admin, A, { name: 'Fermento' });
    const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => businessToday() });
    for (const [productId, locationId, qtyMilli] of [[ids.farinha, ids.principal, 3_000], [ids.farinha, ids.fundos, 37_000], [ids.fermento, ids.principal, 4_250]] as const) {
      await database.withTenantScope({ ...A, businessUnitIds: [] }, (tx) => ledger.post(tx, A, 'teste', [{ kind: 'opening_balance', productId, locationId, lotId: null, qtyMilli, valueCents: qtyMilli,
        origin: { kind: 'estoque_manual', id: `w4-${randomUUID()}` }, effectKey: `teste-w4:${randomUUID()}`, reason: 'Saldo inicial SINTETICO' }]));
    }
  });

  afterAll(async () => {
    if (A) {
      await admin.query('BEGIN');
      await admin.query('ALTER TABLE public.inventory_counts DISABLE TRIGGER USER');
      for (const scope of [A, B]) {
        await adminCompanyScope(admin, scope, true);
        await admin.query('DELETE FROM public.inventory_counts WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
      }
      await admin.query('ALTER TABLE public.inventory_counts ENABLE TRIGGER USER');
      await admin.query('COMMIT');
      await cleanupEstoqueTenant(admin, A.tenantId, [A.companyId, B.companyId]);
    }
    await database?.shutdown();
    await admin.end();
  });

  const TUDO = { rows: [['Farinha', 40_000], ['Fermento', 4_250]], total: 44_250, blindCount: undefined };

  it('sem contagem, e com contagem que não é cega ou é de outra empresa: quem conta vê tudo', async () => {
    expect(await run(CONTA)).toMatchObject(TUDO);
    await during(A, ids.fundos!, [ids.farinha!], async () => { expect(await run(CONTA)).toMatchObject(TUDO); }, false);
    await during(B, ids.locB!, null, async () => { expect(await run(CONTA)).toMatchObject(TUDO); });
  });

  it('produto em contagem cega num depósito: some da linha, do total e do recorte por depósito; quem aprova e o dono veem', async () => {
    await during(A, ids.fundos!, [ids.farinha!], async () => {
      expect(await run(CONTA)).toEqual({ rows: [['Fermento', 4_250]], total: 4_250, partial: true, blindCount: true });
      expect(await run(CONTA, [])).toMatchObject({ total: 4_250 });
      expect(await run(CONTA, ['deposito'])).toMatchObject({ rows: [['Depósito', 4_250]], total: 4_250 });
      expect(await run(APROVA)).toMatchObject(TUDO);
      expect(await run(DONO)).toMatchObject({ ...TUDO, partial: false });
    });
  });

  it('R-F6-86: o sinal é o mesmo para qualquer filtro e não conta qual produto nem quantos; quem aprova e o dono não recebem o sinal', async () => {
    const sinal = { partial: true, blindCount: true };
    await during(A, ids.fundos!, [ids.farinha!], async () => {
      // Filtrar pelo produto que está em contagem ou pelo que não está dá o mesmo sinal: ele não serve para descobrir qual é.
      expect(await run(CONTA, ['produto'], ids.farinha)).toEqual({ rows: [], total: 0, ...sinal });
      expect(await run(CONTA, ['produto'], ids.fermento)).toEqual({ rows: [['Fermento', 4_250]], total: 4_250, ...sinal });
      expect(await run(APROVA, ['produto'], ids.farinha)).toMatchObject({ total: 40_000, blindCount: undefined });
      expect(await run(DONO)).toMatchObject({ ...TUDO, partial: false });
    });
    await during(A, ids.fundos!, [ids.farinha!, ids.fermento!], async () => { expect(await run(CONTA)).toEqual({ rows: [], total: 0, ...sinal }); });
    expect(await run(CONTA)).toMatchObject(TUDO);
  });

  it('depósito inteiro em contagem cega: nenhuma quantidade para quem conta; terminou, volta', async () => {
    await during(A, ids.fundos!, null, async () => { expect(await run(CONTA)).toMatchObject({ rows: [], total: 0 }); });
    expect(await run(CONTA)).toMatchObject(TUDO);
  });
});
