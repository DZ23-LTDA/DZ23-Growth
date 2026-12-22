import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { InventoryAccountingRecorder } from '../api/src/accounting-events/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { CMV_METRICS } from '../api/src/reports/catalog/metrics/cmv.metrics.js';
import { metricLookupOf, postgresCompanyTimeZone, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { cmvReport } from '../api/src/reports/library/cmv.report.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { LedgerSqlClient, PostedMovement, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { CmvReportRow } from '../api/src/reports/library/cmv.report.js';
import type { ReportResult } from '../api/src/reports/types.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F6-C2 no Postgres real (banco descartável dz23_f6_c2, todas as migrações), lendo como dz23_app com RLS forçado.
 *
 * O razão é gravado pelo SERVIÇO DO RAZÃO de verdade (`StockLedgerService` + `PostgresStockLedgerRepository`), com o
 * gravador do evento contábil da F5-H1 (`InventoryAccountingRecorder`) na MESMA transação de cada movimento: o custo médio,
 * o valor de cada saída e os `AccountingEvent` do domínio `inventory` são os que o produto grava — o relatório só lê e
 * reconcilia. Cenário da ADR-0007 (produto P, depósito principal da empresa A):
 *   entra 10,000 por 10000; entra 10,000 por 12000 → 20,000 / 22000;
 *   venda de Vendas 5,000 → saída 5500 → 15,000 / 16500;
 *   venda do PDV 1,000 → 1100 → 14,000 / 15400;
 *   estorno da venda de Vendas → +5500 → 19,000 / 20900;
 *   consumo da OS 2,000 → 2200 → 17,000 / 18700;
 *   ajuste de inventário −1,000 (sai pelo médio) e transferência de 1,000 do principal para o D2: NÃO entram no CMV.
 * CMV = 5500 + 1100 + 2200 − 5500 = 3300; por origem: venda 0, pdv 1100, ordem_servico 2200.
 * Unidade U1 (depósito da U1): produto P2 entra 1,000 por 700 e sai 1,000 pelo PDV (CMV 700) — só o dono e quem tem a U1 veem.
 * Empresa B (mesmo inquilino): venda de 999 — nunca aparece na A.
 * Os movimentos são de AGORA (o razão grava `now()`): o período é "hoje" no fuso da empresa (relógio real do teste).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Scope = { tenantId: string; companyId: string };
const TIME_ZONE = 'America/Sao_Paulo';
const access = (grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER = access([], true);
/** Estoquista que edita estoque: vê custo (R-F5-08). */
const STOCK_KEEPER = access([{ resource: 'inventory', actions: ['view', 'edit'], ownOnly: false }]);
/** Vendedor: vê estoque, não vê custo. */
const SELLER = access([{ resource: 'inventory', actions: ['view'], ownOnly: false }, { resource: 'sales', actions: ['view', 'create'], ownOnly: true }]);
const LOOKUP = metricLookupOf([...METRIC_CATALOG, ...CMV_METRICS]);
const ZERO = { saidasCents: 0, estornosCents: 0, cmvCents: 0 };

describeWithDatabase('F6-C2: relatório de CMV no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { accounting: new InventoryAccountingRecorder() });
  let A: Scope;
  let B: Scope;
  const ids = {} as Record<'unitU1' | 'main' | 'd2' | 'locU1' | 'mainB' | 'p' | 'p2' | 'pB', string>;

  const effect = (label: string) => `f6c2:${label}:${randomUUID()}`;
  const post = (scope: Scope, requests: StockMovementRequest[]): Promise<PostedMovement[]> =>
    database.withTenantScope(scope, (tx) => ledger.post(tx, scope, 'u-estoquista', requests));
  const receipt = (productId: string, locationId: string, qtyMilli: number, valueCents: number): StockMovementRequest => ({
    kind: 'purchase_receipt', productId, locationId, lotId: null, qtyMilli, valueCents, origin: { kind: 'purchase_receipt', id: randomUUID() },
    effectKey: effect('entrada'), reason: 'Compra SINTETICO',
  });

  async function location(scope: Scope, code: string, unitId: string | null): Promise<string> {
    await adminCompanyScope(admin, scope);
    return (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, created_by)
      VALUES ($1, $2, $3, $4, $5, 'teste:f6c2') RETURNING id::text AS id`, [scope.tenantId, scope.companyId, unitId, code, `Depósito ${code} SINTETICO`])).rows[0]!.id;
  }

  /** Executa PELO MOTOR (`runReport`) com o executor do Postgres (UMA transação READ ONLY REPEATABLE READ do dz23_app). */
  async function run(scope: Scope, options: { actorId?: string; access?: EffectiveAccess; units?: string[]; filters?: Record<string, unknown> } = {}) {
    const now = new Date();
    const reportScope = reportScopeOf({
      ...scope, actorId: options.actorId ?? 'u-dono', access: options.access ?? OWNER, memberBusinessUnitIds: options.units ?? [], timeZone: TIME_ZONE, now,
    });
    return runReport(cmvReport, reportScope, { preset: 'hoje', ...(options.filters ?? {}) }, { executor: postgresReportReadExecutor(database), now: () => now, metricLookup: LOOKUP });
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '3', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const tenant = await createTenantWithCompanies(admin, 'f6c2', 2);
    [A, B] = tenant.scopes as [Scope, Scope];
    ids.unitU1 = await createBusinessUnit(admin, A, 'U1');
    ids.p = await createCatalogProduct(admin, A, { name: 'Produto P' });
    ids.p2 = await createCatalogProduct(admin, A, { name: 'Produto P2' });
    ids.pB = await createCatalogProduct(admin, B, { name: 'Produto B' });
    ids.main = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'u-estoquista', null))).id;
    ids.mainB = (await database.withTenantScope(B, (tx) => ledger.resolveDefaultSalesLocation(tx, B, 'u-estoquista', null))).id;
    ids.d2 = await location(A, 'D2', null);
    ids.locU1 = await location(A, 'LOJA1', ids.unitU1);
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");

    // Cenário da ADR-0007 (empresa A, depósito principal), pelo serviço do razão.
    await post(A, [receipt(ids.p, ids.main, 10_000, 10_000)]);
    await post(A, [receipt(ids.p, ids.main, 10_000, 12_000)]);
    const [sale] = await post(A, [{ kind: 'sale_output', productId: ids.p, locationId: ids.main, lotId: null, qtyMilli: 5_000,
      origin: { kind: 'venda', id: randomUUID() }, effectKey: effect('venda'), reason: 'Venda SINTETICO' }]);
    expect(sale!.valueCents).toBe(5500);
    const [pos] = await post(A, [{ kind: 'pos_sale', productId: ids.p, locationId: ids.main, lotId: null, qtyMilli: 1_000,
      origin: { kind: 'pdv_venda', id: randomUUID() }, effectKey: effect('pdv'), reason: 'Venda PDV SINTETICO' }]);
    expect(pos!.valueCents).toBe(1100);
    const [reversal] = await post(A, [{ kind: 'sale_reversal', productId: ids.p, locationId: ids.main, lotId: null, qtyMilli: 5_000, reversesMovementId: sale!.id,
      origin: { kind: 'venda_cancelamento', id: randomUUID() }, effectKey: effect('estorno'), reason: 'Estorno SINTETICO' }]);
    expect(reversal!.valueCents).toBe(5500);
    const [os] = await post(A, [{ kind: 'service_order_consume', productId: ids.p, locationId: ids.main, lotId: null, qtyMilli: 2_000,
      origin: { kind: 'ordem_servico', id: randomUUID() }, effectKey: effect('os'), reason: 'Consumo OS SINTETICO' }]);
    expect(os!.valueCents).toBe(2200);
    expect(os!.resulting).toMatchObject({ companyQtyMilli: 17_000, companyValueCents: 18_700 });
    // Ajuste de inventário (falta de 1 un) e transferência principal → D2: não entram no CMV.
    await post(A, [{ kind: 'adjustment', direction: 'out', productId: ids.p, locationId: ids.main, lotId: null, qtyMilli: 1_000,
      origin: { kind: 'ajuste_manual', id: randomUUID() }, effectKey: effect('ajuste'), reason: 'Ajuste SINTETICO' }]);
    const transfer = { kind: 'transferencia', id: randomUUID(), lineId: '1' };
    await post(A, [
      { kind: 'transfer_out', productId: ids.p, locationId: ids.main, lotId: null, qtyMilli: 1_000, origin: transfer, effectKey: effect('transf-saida'), reason: 'Transferência SINTETICO' },
      { kind: 'transfer_in', productId: ids.p, locationId: ids.d2, lotId: null, qtyMilli: 1_000, origin: transfer, effectKey: effect('transf-entrada'), reason: 'Transferência SINTETICO' },
    ]);
    // Unidade U1: P2 entra e sai pelo PDV (CMV 700, só para quem vê a U1).
    await post(A, [receipt(ids.p2, ids.locU1, 1_000, 700)]);
    await post(A, [{ kind: 'pos_sale', productId: ids.p2, locationId: ids.locU1, lotId: null, qtyMilli: 1_000,
      origin: { kind: 'pdv_venda', id: randomUUID() }, effectKey: effect('pdv-u1'), reason: 'Venda PDV U1 SINTETICO' }]);
    // Empresa B.
    await post(B, [receipt(ids.pB, ids.mainB, 1_000, 999)]);
    await post(B, [{ kind: 'sale_output', productId: ids.pB, locationId: ids.mainB, lotId: null, qtyMilli: 1_000,
      origin: { kind: 'venda', id: randomUUID() }, effectKey: effect('venda-b'), reason: 'Venda B SINTETICO' }]);
  }, 120_000);

  // Sem limpeza linha a linha: o razão e o log contábil são só-inserção; o inquilino é aleatório e o banco descartável
  // dz23_f6_c2 é apagado no fim da tarefa (limpar.ps1).
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('CMV do período = 3300 (membro sem unidade: só o depósito sem unidade; a U1 não aparece)', async () => {
    const result = await run(A, { actorId: 'u-estoquista', access: STOCK_KEEPER, units: [] });
    expect(result.totals).toEqual({ saidasCents: 8800, estornosCents: 5500, cmvCents: 3300 });
    expect(result.partial).toBe(true);
    expect(result.metricBases).toEqual({ cmv: 'movimento', cmv_saidas: 'movimento', cmv_estornos: 'movimento' });
  });

  it('por origem: venda 0, pdv 1100, ordem_servico 2200', async () => {
    const result = await run(A, { access: STOCK_KEEPER, units: [], filters: { agruparPor: 'origem' } });
    expect(result.rows).toEqual([
      { chave: 'venda', rotulo: 'Vendas', saidasCents: 5500, estornosCents: 5500, cmvCents: 0 },
      { chave: 'pdv', rotulo: 'PDV (caixa)', saidasCents: 1100, estornosCents: 0, cmvCents: 1100 },
      { chave: 'ordem_servico', rotulo: 'Ordem de serviço', saidasCents: 2200, estornosCents: 0, cmvCents: 2200 },
    ]);
  });

  it('estorno abate o CMV: só Vendas dá 0 (saída 5500 − estorno 5500)', async () => {
    const result = await run(A, { access: STOCK_KEEPER, units: [], filters: { origem: 'venda' } });
    expect(result.totals).toEqual({ saidasCents: 5500, estornosCents: 5500, cmvCents: 0 });
    expect(result.reconciliation[0]).toMatchObject({ reportCents: 0, sourceCents: 0, differenceCents: 0 });
  });

  it('ajuste de inventário e transferência não entram: CMV continua 3300 (por produto e no depósito D2)', async () => {
    const byProduct = await run(A, { access: STOCK_KEEPER, units: [], filters: { agruparPor: 'produto' } });
    expect(byProduct.rows).toEqual([{ chave: ids.p, rotulo: 'Produto P SINTETICO', saidasCents: 8800, estornosCents: 5500, cmvCents: 3300 }]);
    const inD2 = await run(A, { access: STOCK_KEEPER, units: [], filters: { depositoIds: ids.d2 } });
    expect(inD2.totals).toEqual(ZERO);
    // O razão tem mesmo o ajuste e a transferência (o relatório os deixa de fora).
    await adminCompanyScope(admin, A);
    const others = await admin.query<{ movement_type: string }>(`SELECT movement_type FROM public.inventory_stock_movements
      WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3 AND movement_type IN ('adjustment', 'transfer_out', 'transfer_in') ORDER BY movement_type`,
    [A.tenantId, A.companyId, ids.p]);
    expect(others.rows.map((row) => row.movement_type)).toEqual(['adjustment', 'transfer_in', 'transfer_out']);
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");
  });

  it('conferência com o AccountingEvent do estoque: diferença 0 (e para o dono, com a U1, também)', async () => {
    const result = await run(A, { access: STOCK_KEEPER, units: [] });
    expect(result.reconciliation).toHaveLength(1);
    expect(result.reconciliation[0]).toMatchObject({ reportCents: 3300, sourceCents: 3300, differenceCents: 0 });
    const owner = await run(A);
    expect(owner.reconciliation[0]).toMatchObject({ reportCents: 4000, sourceCents: 4000, differenceCents: 0 });
    const byOrigin = await run(A, { filters: { origem: 'ordem_servico' } });
    expect(byOrigin.reconciliation[0]).toMatchObject({ reportCents: 2200, sourceCents: 2200, differenceCents: 0 });
  });

  it('membro sem unidade só vê depósito sem unidade; quem tem a U1 e o dono veem a U1', async () => {
    const noUnit = await run(A, { access: STOCK_KEEPER, units: [], filters: { depositoIds: ids.locU1 } });
    expect(noUnit.totals).toEqual(ZERO);
    const withU1 = await run(A, { access: STOCK_KEEPER, units: [ids.unitU1], filters: { depositoIds: ids.locU1 } });
    expect(withU1.totals).toEqual({ saidasCents: 700, estornosCents: 0, cmvCents: 700 });
    const owner = await run(A);
    expect(owner.totals).toEqual({ saidasCents: 9500, estornosCents: 5500, cmvCents: 4000 });
    expect(owner.partial).toBe(false);
  });

  it('vendedor sem custo: a decisão nega com ACCESS_SCOPE_DENIED (a rota responde 403)', () => {
    expect(cmvReport.access('u-vendedor', SELLER)).toEqual({ allowed: false, code: 'ACCESS_SCOPE_DENIED' });
    expect(cmvReport.access('u-estoquista', STOCK_KEEPER)).toEqual({ allowed: true });
  });

  it('isolamento: a empresa B não vê a A e a A não vê a B', async () => {
    const companyB = await run(B);
    expect(companyB.totals).toEqual({ saidasCents: 999, estornosCents: 0, cmvCents: 999 });
    expect(companyB.reconciliation[0]).toMatchObject({ reportCents: 999, sourceCents: 999, differenceCents: 0 });
    const crossed = await run(A, { filters: { produtoIds: ids.pB } });
    expect(crossed.totals).toEqual(ZERO);
  });

  it('período sem movimento: zero, e o período anterior compara sem base', async () => {
    const yesterday = await run(A, { filters: { preset: 'ontem' } });
    expect(yesterday.totals).toEqual(ZERO);
    const compared = await run(A, { filters: { comparison: 'periodo_anterior' } });
    expect(compared.totalsComparison?.cmvCents).toEqual({ currentCents: 4000, previousCents: 0, deltaCents: 4000, percentBp: null });
  });

  it('roda numa transação só de leitura (o leitor nunca grava)', async () => {
    await expect(run(A, { filters: { comparison: 'ano_anterior', agruparPor: 'mes' } })).resolves.toMatchObject({ reportKey: 'cmv' });
  });

  /*
   * A ROTA HTTP do motor (`GET /api/reports/library/cmv`) com a biblioteca [cmvReport] e o catálogo com as métricas do CMV
   * (as junções de `library/index.ts` e `catalog/index.ts` ainda não foram aplicadas pelo coordenador), o executor do
   * Postgres e o fuso lido no banco.
   */
  it('rota HTTP do motor: estoquista abre (3300, conferência 0); vendedor sem custo recebe 403 antes de qualquer leitura', async () => {
    const userId = 'u-estoquista';
    const stamp = '2026-12-01T00:00:00.000Z';
    const now = new Date();
    const context = await buildTestApp({}, {
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      usersFallbackData: { users: [{ id: userId, email: 'estoquista-f6c2@exemplo.test', status: 'active', profile: { displayName: 'Estoquista SINTETICO' }, createdAt: stamp, updatedAt: stamp }] },
      companiesFallbackData: { companies: [{ id: A.companyId, tenantId: A.tenantId, slug: `f6c2-${A.companyId.slice(0, 8)}`, name: 'Empresa A SINTETICO', status: 'active',
        type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
      membershipFallbackData: {
        tenantMemberships: [{ actorId: userId, tenantId: A.tenantId, role: 'operator', status: 'active' }],
        companyMemberships: [{ actorId: userId, tenantId: A.tenantId, companyId: A.companyId, role: 'manager', status: 'active' }],
      },
      reportsLibrary: {
        reports: [cmvReport], metricCatalog: [...METRIC_CATALOG, ...CMV_METRICS],
        executor: postgresReportReadExecutor(database), timeZoneOf: postgresCompanyTimeZone(database), now: () => now,
      },
    });
    try {
      await context.app.ready();
      const forRequest = vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(STOCK_KEEPER);
      const issued = Math.floor(Date.now() / 1_000);
      const token = await new SignJWT({ tenantId: A.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId: A.tenantId, companyId: A.companyId }] } satisfies Partial<JwtClaimsPayload>)
        .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(userId).setIssuedAt(issued).setExpirationTime(issued + 3_600)
        .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
      const get = (url: string) => context.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

      const list = await get('/api/reports/library');
      expect(list.statusCode, list.body).toBe(200);
      expect(list.json().data.items).toEqual([{ key: 'cmv', title: 'CMV — custo das mercadorias vendidas', module: 'inventory' }]);

      const response = await get('/api/reports/library/cmv?preset=hoje&agruparPor=origem');
      expect(response.statusCode, response.body).toBe(200);
      const report = response.json().data.report as ReportResult<CmvReportRow>;
      expect(report).toMatchObject({ reportKey: 'cmv', timeZone: TIME_ZONE, partial: true, page: { page: 1, pageSize: 50, total: 3 } });
      expect(report.totals).toEqual({ saidasCents: 8800, estornosCents: 5500, cmvCents: 3300 });
      expect(report.rows.map((row) => [row.chave, row.cmvCents])).toEqual([['venda', 0], ['pdv', 1100], ['ordem_servico', 2200]]);
      expect(report.reconciliation[0]).toMatchObject({ reportCents: 3300, sourceCents: 3300, differenceCents: 0 });

      const invalid = await get('/api/reports/library/cmv?origem=ajuste');
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.code).toBe('REPORT_QUERY_INVALID');

      forRequest.mockResolvedValue(SELLER);
      const denied = await get('/api/reports/library/cmv?origem=ajuste');
      expect(denied.statusCode).toBe(403);
      expect(['ACCESS_ACTION_DENIED', 'ACCESS_SCOPE_DENIED']).toContain(denied.json().error.code);
      const deniedList = await get('/api/reports/library');
      expect(deniedList.json().data.items).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await context.close();
    }
  }, 60_000);
});
