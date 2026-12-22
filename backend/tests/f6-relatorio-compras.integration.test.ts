import { createHash, randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresCompanyTimeZone, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { REPORTS_LIBRARY } from '../api/src/reports/library/index.js';
import { purchasesReport } from '../api/src/reports/library/purchases.report.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { PurchasesReportRow } from '../api/src/reports/library/purchases.report.js';
import type { ReportResult } from '../api/src/reports/types.js';

/*
 * F6-C1 no Postgres real (banco descartável, todas as migrações), lendo como dz23_app com RLS forçado, com o cenário
 * SINTETICO do plano gravado pelo migrador (os gatilhos de compras e do razão deixam o migrador gravar fora do fluxo do
 * serviço; cada linha respeita os CHECK). JUNCAO-W2: o relatório roda PELO MOTOR da B2 (`runReport` com o executor do
 * Postgres: UMA transação READ ONLY REPEATABLE READ com tempo-limite; período e comparação resolvidos pelo motor) e, no
 * último bloco, pela ROTA HTTP do motor (`GET /api/reports/library/compras`, app com a biblioteca real e o executor do
 * Postgres):
 *
 * Empresa A, fuso America/Sao_Paulo, período 2026-12-01..2026-12-21:
 *   - "Fornecedor SINTETICO A": pedido O1 aprovado em 02/12 (P1 10 × 5000 = 50000; P2 5 × 10000 = 50000; total 100000),
 *     recebimento R1 em 03/12 (P1 10 un, custo 50000), recebimento R2 em 23/12 (P2 5 un, 50000 — fora do período),
 *     devolução D1 em 10/12 (P1 2 un, 10000 pelo custo da entrada); tudo criado por "u-comprador";
 *   - pedido O2 do mesmo fornecedor aprovado em 05/12 e CANCELADO em 06/12 (não conta);
 *   - unidade U1 (depósito da U1), "Fornecedor SINTETICO U1": pedido O3 aprovado em 04/12 (P1 3 × 1000 = 3000) e
 *     recebimento R3 confirmado em 2026-12-22T02:30Z = 21/12 23:30 no fuso da empresa (P1 1 un, custo 700), criado por
 *     "u-outro".
 * Empresa B (mesmo inquilino): pedido aprovado em 02/12 de 77777 — nunca aparece na A.
 * Razão de estoque: um movimento purchase_receipt por item recebido e um purchase_return por item devolvido, nos mesmos
 * instantes das confirmações (como o serviço grava, na mesma transação).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Scope = { tenantId: string; companyId: string };
const TIME_ZONE = 'America/Sao_Paulo';
/** "Agora" fixo: 21/12/2026 12:00 no fuso da empresa (o "hoje" do período `mes_atual` = 2026-12-01..2026-12-21). */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const access = (grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER = access([], true);
const BUYER = access([{ resource: 'purchases', actions: ['view'], ownOnly: false }]);
const OWN_ONLY_BUYER = access([{ resource: 'purchases', actions: ['view'], ownOnly: true }]);

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const key = (label: string) => `${label}-${randomUUID()}`;

describeWithDatabase('F6-C1: relatório de compras no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let A: Scope;
  let B: Scope;
  const ids = {} as Record<'unitU1' | 'loc' | 'locU1' | 'supplierA' | 'supplierU1' | 'supplierB' | 'p1' | 'p2' | 'pB' | 'locB', string>;
  let sequence = 0;

  async function party(scope: Scope, name: string): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], $4, 'dono', 'teste:f6c1', 'teste:f6c1')`, [id, scope.tenantId, scope.companyId, name]);
    return id;
  }

  async function location(scope: Scope, code: string, unitId: string | null): Promise<string> {
    await adminCompanyScope(admin, scope);
    return (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, created_by)
      VALUES ($1, $2, $3, $4, $5, 'teste:f6c1') RETURNING id::text AS id`, [scope.tenantId, scope.companyId, unitId, code, `Depósito ${code} SINTETICO`])).rows[0]!.id;
  }

  type OrderLine = { productId: string; qty: string; unitPriceCents: number; lineTotalCents: number };
  async function order(scope: Scope, input: {
    supplierId: string; locationId: string; unitId: string | null; approvedAt: string; status: string; createdBy: string; lines: OrderLine[];
    cancelledAt?: string;
  }): Promise<{ id: string; lineIds: string[] }> {
    sequence += 1;
    const id = randomUUID();
    const total = input.lines.reduce((sum, line) => sum + line.lineTotalCents, 0);
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.purchase_orders (id, tenant_id, company_id, number, sequence_number, status, supplier_party_id, business_unit_id,
        location_id, payment_terms, goods_cents, total_cents, idempotency_key, request_fingerprint, version, submitted_at, submitted_by, approved_at, approved_by,
        cancelled_at, cancelled_by, cancel_reason, created_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '[{"days":30,"percentPpm":1000000}]'::jsonb, $10, $10, $11, $12, 2, $13::timestamptz - interval '1 hour', $14,
        $13::timestamptz, 'u-aprovador', $15::timestamptz, $16, $17, $13::timestamptz - interval '2 hours', $14)`,
    [id, scope.tenantId, scope.companyId, `PC-${String(sequence).padStart(6, '0')}`, sequence, input.status, input.supplierId, input.unitId, input.locationId,
      total, key('f6c1-pedido'), sha(`pedido-${id}`), input.approvedAt, input.createdBy, input.cancelledAt ?? null, input.cancelledAt ? 'u-aprovador' : null,
      input.cancelledAt ? 'Cancelado no cenário SINTETICO' : null]);
    const lineIds: string[] = [];
    for (const [index, line] of input.lines.entries()) {
      const lineId = randomUUID();
      lineIds.push(lineId);
      await admin.query(`INSERT INTO public.purchase_order_lines (id, tenant_id, company_id, order_id, line_no, product_id, description, qty, purchase_unit,
          conversion_factor, unit_price_cents, line_total_cents, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, 'Item SINTETICO', $7::numeric, 'UN', 1, $8, $9, $10)`,
      [lineId, scope.tenantId, scope.companyId, id, index + 1, line.productId, line.qty, line.unitPriceCents, line.lineTotalCents, input.createdBy]);
    }
    return { id, lineIds };
  }

  /** Movimento do razão (caminho novo) com a corrente da linha fechando (CHECK por linha). */
  async function movement(scope: Scope, input: {
    productId: string; locationId: string; unitId: string | null; type: 'purchase_receipt' | 'purchase_return'; qty: number; valueCents: number;
    originId: string; originLineId: string; at: string; returnedMovementId?: string;
  }): Promise<string> {
    const id = randomUUID();
    const previousStock = input.type === 'purchase_receipt' ? 0 : -input.qty;
    const previousValue = input.type === 'purchase_receipt' ? 0 : -input.valueCents;
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock,
        business_unit_id, previous_unit_stock, resulting_unit_stock, location_id, value_cents, previous_value_cents, resulting_value_cents, origin_kind, origin_id,
        origin_line_id, returned_movement_id, effect_key, fingerprint, created_by, created_at)
      VALUES ($1, $2, $3, $4, $5, $6::numeric, $7::numeric, $7::numeric + $6::numeric, $8, CASE WHEN $8::uuid IS NULL THEN NULL ELSE $7::numeric END,
        CASE WHEN $8::uuid IS NULL THEN NULL ELSE $7::numeric + $6::numeric END, $9, $10::bigint, $11::bigint, $11::bigint + $10::bigint, $5, $12, $13, $14, $15, $16,
        'teste:f6c1', $17::timestamptz)`,
    [id, scope.tenantId, scope.companyId, input.productId, input.type, String(input.qty), String(previousStock), input.unitId, input.locationId, input.valueCents,
      previousValue, input.originId, input.originLineId, input.returnedMovementId ?? null, `${input.type}:${input.originId}:${input.originLineId}`,
      sha(`movimento-${id}`), input.at]);
    return id;
  }

  type ReceiptLine = { productId: string; orderLineId: string | null; qty: number; unitPriceCents: number; costCents: number };
  async function receipt(scope: Scope, input: {
    supplierId: string; locationId: string; unitId: string | null; orderId: string | null; confirmedAt: string; createdBy: string; lines: ReceiptLine[];
  }): Promise<{ id: string; lines: Array<{ id: string; movementId: string } & ReceiptLine> }> {
    const id = randomUUID();
    const goods = input.lines.reduce((sum, line) => sum + line.qty * line.unitPriceCents, 0);
    const cost = input.lines.reduce((sum, line) => sum + line.costCents, 0);
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.purchase_receipts (id, tenant_id, company_id, purchase_order_id, supplier_party_id, location_id, business_unit_id, status,
        goods_cents, total_cost_cents, idempotency_key, request_fingerprint, confirm_idempotency_key, confirm_fingerprint, version, confirmed_at, confirmed_by,
        created_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'confirmado', $8, $9, $10, $11, $12, $11, 3, $13::timestamptz, $14, $13::timestamptz - interval '1 hour', $14)`,
    [id, scope.tenantId, scope.companyId, input.orderId, input.supplierId, input.locationId, input.unitId, goods, cost, key('f6c1-receb'), sha(`receb-${id}`),
      key('f6c1-confirma'), input.confirmedAt, input.createdBy]);
    const lines: Array<{ id: string; movementId: string } & ReceiptLine> = [];
    for (const [index, line] of input.lines.entries()) {
      const lineId = randomUUID();
      const movementId = await movement(scope, { productId: line.productId, locationId: input.locationId, unitId: input.unitId, type: 'purchase_receipt',
        qty: line.qty, valueCents: line.costCents, originId: id, originLineId: lineId, at: input.confirmedAt });
      await admin.query(`INSERT INTO public.purchase_receipt_lines (id, tenant_id, company_id, receipt_id, line_no, order_line_id, product_id, qty, purchase_unit,
          conversion_factor, stock_qty, unit_price_cents, product_cents, cost_cents, stock_movement_id, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::numeric, 'UN', 1, $8::numeric, $9, $10, $11, $12, $13)`,
      [lineId, scope.tenantId, scope.companyId, id, index + 1, line.orderLineId, line.productId, String(line.qty), line.unitPriceCents,
        line.qty * line.unitPriceCents, line.costCents, movementId, input.createdBy]);
      lines.push({ ...line, id: lineId, movementId });
    }
    return { id, lines };
  }

  async function purchaseReturn(scope: Scope, input: {
    receiptId: string; receiptLine: { id: string; movementId: string; productId: string }; supplierId: string; locationId: string; unitId: string | null;
    qty: number; valueCents: number; confirmedAt: string; createdBy: string;
  }): Promise<string> {
    const id = randomUUID();
    const lineId = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.purchase_returns (id, tenant_id, company_id, receipt_id, supplier_party_id, location_id, business_unit_id, status, value_cents,
        finance_outcome, idempotency_key, request_fingerprint, confirmed_at, created_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'confirmada', $8, 'sem_financeiro', $9, $10, $11::timestamptz, $11::timestamptz, $12)`,
    [id, scope.tenantId, scope.companyId, input.receiptId, input.supplierId, input.locationId, input.unitId, input.valueCents, key('f6c1-devol'),
      sha(`devol-${id}`), input.confirmedAt, input.createdBy]);
    const movementId = await movement(scope, { productId: input.receiptLine.productId, locationId: input.locationId, unitId: input.unitId, type: 'purchase_return',
      qty: -input.qty, valueCents: -input.valueCents, originId: id, originLineId: lineId, at: input.confirmedAt, returnedMovementId: input.receiptLine.movementId });
    await admin.query(`INSERT INTO public.purchase_return_lines (id, tenant_id, company_id, return_id, line_no, receipt_line_id, product_id, qty, stock_movement_id,
        value_cents, created_by)
      VALUES ($1, $2, $3, $4, 1, $5, $6, $7::numeric, $8, $9, $10)`,
    [lineId, scope.tenantId, scope.companyId, id, input.receiptLine.id, input.receiptLine.productId, String(input.qty), movementId, input.valueCents, input.createdBy]);
    return id;
  }

  /**
   * Executa o relatório PELO MOTOR (`runReport`): consulta crua (como a da URL) → período e comparação resolvidos no fuso
   * da empresa com o "hoje" de NOW → UMA transação READ ONLY REPEATABLE READ do dz23_app (executor do Postgres) → envelope
   * conferido. `units` = unidades do vínculo (o dono vê todas, pelo acesso de dono).
   */
  async function run(scope: Scope, options: { actorId?: string; access?: EffectiveAccess; units?: string[]; filters?: Record<string, unknown> } = {}) {
    const reportScope = reportScopeOf({
      ...scope, actorId: options.actorId ?? 'u-dono', access: options.access ?? OWNER, memberBusinessUnitIds: options.units ?? [], timeZone: TIME_ZONE, now: NOW,
    });
    return runReport(purchasesReport, reportScope, options.filters ?? {}, { executor: postgresReportReadExecutor(database), now: () => NOW });
  }
  const totals = (result: ReportResult<PurchasesReportRow>) => result.totals;
  const PLAN_TOTALS = { pedidosEmitidos: 1, valorPedidoCents: 100000, entradasCents: 50000, devolvidoCents: 10000, entradasLiquidasCents: 40000, emAbertoCents: 50000 };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const tenant = await createTenantWithCompanies(admin, 'f6c1', 2);
    [A, B] = tenant.scopes as [Scope, Scope];
    ids.unitU1 = await createBusinessUnit(admin, A, 'U1');
    ids.loc = await location(A, 'PRINCIPAL', null);
    ids.locU1 = await location(A, 'LOJA1', ids.unitU1);
    ids.locB = await location(B, 'PRINCIPAL', null);
    ids.supplierA = await party(A, 'Fornecedor SINTETICO A');
    ids.supplierU1 = await party(A, 'Fornecedor SINTETICO U1');
    ids.supplierB = await party(B, 'Fornecedor SINTETICO B');
    ids.p1 = await createCatalogProduct(admin, A, { name: 'Parafuso' });
    ids.p2 = await createCatalogProduct(admin, A, { name: 'Porca' });
    ids.pB = await createCatalogProduct(admin, B, { name: 'Arruela' });

    const o1 = await order(A, { supplierId: ids.supplierA, locationId: ids.loc, unitId: null, approvedAt: '2026-12-02T16:00:00Z', status: 'parcialmente_recebido',
      createdBy: 'u-comprador', lines: [
        { productId: ids.p1, qty: '10', unitPriceCents: 5000, lineTotalCents: 50000 },
        { productId: ids.p2, qty: '5', unitPriceCents: 10000, lineTotalCents: 50000 },
      ] });
    const r1 = await receipt(A, { supplierId: ids.supplierA, locationId: ids.loc, unitId: null, orderId: o1.id, confirmedAt: '2026-12-03T15:00:00Z',
      createdBy: 'u-comprador', lines: [{ productId: ids.p1, orderLineId: o1.lineIds[0]!, qty: 10, unitPriceCents: 5000, costCents: 50000 }] });
    await receipt(A, { supplierId: ids.supplierA, locationId: ids.loc, unitId: null, orderId: o1.id, confirmedAt: '2026-12-23T15:00:00Z',
      createdBy: 'u-comprador', lines: [{ productId: ids.p2, orderLineId: o1.lineIds[1]!, qty: 5, unitPriceCents: 10000, costCents: 50000 }] });
    await purchaseReturn(A, { receiptId: r1.id, receiptLine: r1.lines[0]!, supplierId: ids.supplierA, locationId: ids.loc, unitId: null, qty: 2, valueCents: 10000,
      confirmedAt: '2026-12-10T15:00:00Z', createdBy: 'u-comprador' });
    // Cancelado: não conta.
    await order(A, { supplierId: ids.supplierA, locationId: ids.loc, unitId: null, approvedAt: '2026-12-05T15:00:00Z', status: 'cancelado',
      cancelledAt: '2026-12-06T15:00:00Z', createdBy: 'u-comprador', lines: [{ productId: ids.p1, qty: '1', unitPriceCents: 9999, lineTotalCents: 9999 }] });
    // Unidade U1 (outro autor), recebimento na virada do dia no fuso da empresa.
    const o3 = await order(A, { supplierId: ids.supplierU1, locationId: ids.locU1, unitId: ids.unitU1, approvedAt: '2026-12-04T15:00:00Z', status: 'aprovado',
      createdBy: 'u-outro', lines: [{ productId: ids.p1, qty: '3', unitPriceCents: 1000, lineTotalCents: 3000 }] });
    await receipt(A, { supplierId: ids.supplierU1, locationId: ids.locU1, unitId: ids.unitU1, orderId: o3.id, confirmedAt: '2026-12-22T02:30:00Z',
      createdBy: 'u-outro', lines: [{ productId: ids.p1, orderLineId: o3.lineIds[0]!, qty: 1, unitPriceCents: 700, costCents: 700 }] });
    // Empresa B.
    await order(B, { supplierId: ids.supplierB, locationId: ids.locB, unitId: null, approvedAt: '2026-12-02T16:00:00Z', status: 'aprovado',
      createdBy: 'u-comprador', lines: [{ productId: ids.pB, qty: '1', unitPriceCents: 77777, lineTotalCents: 77777 }] });
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");
  });

  // Sem limpeza linha a linha: o razão e as devoluções são só-inserção; o inquilino é aleatório e o banco descartável
  // dz23_f6_c1 é apagado no fim da tarefa (limpar.ps1).
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('totais do período (comprador sem unidade: os números do plano; a U1 não aparece)', async () => {
    const result = await run(A, { actorId: 'u-comprador', access: BUYER, units: [] });
    expect(totals(result)).toEqual(PLAN_TOTALS);
    expect(result.partial).toBe(true);
    expect(result.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
  });

  it('dono filtrando o fornecedor A: os números do plano, sem parcial', async () => {
    const result = await run(A, { filters: { fornecedorIds: ids.supplierA } });
    expect(totals(result)).toEqual(PLAN_TOTALS);
    expect(result.partial).toBe(false);
  });

  it('por fornecedor', async () => {
    const result = await run(A, { actorId: 'u-comprador', access: BUYER, units: [], filters: { agruparPor: 'fornecedor' } });
    expect(result.rows).toEqual([{ chave: ids.supplierA, rotulo: 'Fornecedor SINTETICO A', ...PLAN_TOTALS }]);
  });

  it('por produto', async () => {
    const result = await run(A, { actorId: 'u-comprador', access: BUYER, units: [], filters: { agruparPor: 'produto' } });
    const byProduct = Object.fromEntries(result.rows.map((row) => [row.chave, row]));
    expect(byProduct[ids.p1]).toMatchObject({ rotulo: 'Parafuso SINTETICO', entradasLiquidasCents: 40000, emAbertoCents: 0 });
    expect(byProduct[ids.p2]).toMatchObject({ rotulo: 'Porca SINTETICO', entradasLiquidasCents: 0, emAbertoCents: 50000 });
    expect(result.rows).toHaveLength(2);
  });

  it('por mês', async () => {
    const result = await run(A, { actorId: 'u-comprador', access: BUYER, units: [], filters: { agruparPor: 'mes' } });
    expect(result.rows).toEqual([{ chave: '2026-12', rotulo: '12/2026', ...PLAN_TOTALS, emAbertoCents: null }]);
  });

  it('conferência com o razão', async () => {
    const result = await run(A, { actorId: 'u-comprador', access: BUYER, units: [] });
    expect(result.reconciliation).toHaveLength(1);
    expect(result.reconciliation[0]).toMatchObject({ reportCents: 40000, sourceCents: 40000, differenceCents: 0 });
    // O dono, sem filtro, também confere com diferença 0 (inclui a U1).
    const owner = await run(A);
    expect(owner.reconciliation[0]).toMatchObject({ reportCents: 40700, sourceCents: 40700, differenceCents: 0 });
  });

  it('comparação com o período anterior sem compras', async () => {
    const result = await run(A, { actorId: 'u-comprador', access: BUYER, units: [], filters: { comparison: 'periodo_anterior' } });
    expect(result.comparison.period).toEqual({ from: '2026-11-10', to: '2026-11-30' });
    expect(result.totalsComparison?.entradasLiquidasCents).toEqual({ currentCents: 40000, previousCents: 0, deltaCents: 40000, percentBp: null });
    expect(result.totalsComparison?.valorPedidoCents?.percentBp).toBeNull();
  });

  it('membro sem unidade não vê pedido da unidade U1; quem tem a U1 e o dono veem', async () => {
    const noUnit = await run(A, { actorId: 'u-comprador', access: BUYER, units: [], filters: { fornecedorIds: ids.supplierU1 } });
    expect(totals(noUnit)).toEqual({ pedidosEmitidos: 0, valorPedidoCents: 0, entradasCents: 0, devolvidoCents: 0, entradasLiquidasCents: 0, emAbertoCents: 0 });
    expect(noUnit.rows).toEqual([]);
    const withU1 = await run(A, { actorId: 'u-comprador', access: BUYER, units: [ids.unitU1], filters: { fornecedorIds: ids.supplierU1 } });
    expect(totals(withU1)).toMatchObject({ pedidosEmitidos: 1, valorPedidoCents: 3000, entradasCents: 700, emAbertoCents: 2000 });
    const owner = await run(A);
    expect(totals(owner)).toEqual({ pedidosEmitidos: 2, valorPedidoCents: 103000, entradasCents: 50700, devolvidoCents: 10000, entradasLiquidasCents: 40700,
      emAbertoCents: 52000 });
  });

  it('fuso da empresa: recebimento às 02:30 UTC de 22/12 é do dia 21/12', async () => {
    const until21 = await run(A, { filters: { fornecedorIds: ids.supplierU1, preset: 'personalizado', from: '2026-12-21', to: '2026-12-21' } });
    expect(totals(until21).entradasCents).toBe(700);
    const on22 = await run(A, { filters: { fornecedorIds: ids.supplierU1, preset: 'personalizado', from: '2026-12-22', to: '2026-12-22' } });
    expect(totals(on22).entradasCents).toBe(0);
  });

  it('"só os seus": quem não criou nada não vê nada; o autor vê o que criou', async () => {
    const other = await run(A, { actorId: 'u-ninguem', access: OWN_ONLY_BUYER, units: [] });
    expect(totals(other)).toEqual({ pedidosEmitidos: 0, valorPedidoCents: 0, entradasCents: 0, devolvidoCents: 0, entradasLiquidasCents: 0, emAbertoCents: 0 });
    expect(other.reconciliation[0]).toMatchObject({ reportCents: 0, sourceCents: 0, differenceCents: 0 });
    const author = await run(A, { actorId: 'u-comprador', access: OWN_ONLY_BUYER, units: [ids.unitU1] });
    expect(totals(author)).toEqual(PLAN_TOTALS);
    expect(author.partial).toBe(true);
  });

  it('pedido cancelado não conta', async () => {
    // O2 (cancelado, 9999) é do fornecedor A e de P1: nem o total nem a linha de P1 o incluem.
    const result = await run(A, { filters: { fornecedorIds: ids.supplierA, agruparPor: 'produto' } });
    const p1 = result.rows.find((row) => row.chave === ids.p1);
    expect(p1).toMatchObject({ pedidosEmitidos: 1, valorPedidoCents: 50000 });
    expect(totals(result).pedidosEmitidos).toBe(1);
  });

  it('pedido cancelado DEPOIS do fim do período conta como emitido e em aberto naquele período', async () => {
    // O2 foi aprovado em 05/12 e cancelado em 06/12: no período 01..05/12 estava emitido e em aberto (9999).
    const result = await run(A, { filters: { fornecedorIds: ids.supplierA, preset: 'personalizado', from: '2026-12-01', to: '2026-12-05' } });
    expect(totals(result)).toMatchObject({ pedidosEmitidos: 2, valorPedidoCents: 109999, emAbertoCents: 59999 });
  });

  it('isolamento: a empresa B não vê a A e a A não vê a B', async () => {
    const companyB = await run(B);
    expect(totals(companyB)).toMatchObject({ pedidosEmitidos: 1, valorPedidoCents: 77777, entradasCents: 0, emAbertoCents: 77777 });
    const companyA = await run(A);
    expect(totals(companyA).valorPedidoCents).toBe(103000);
    // Fornecedor da B pedido na A: nada (o id não revela nada da outra empresa).
    const crossed = await run(A, { filters: { fornecedorIds: ids.supplierB } });
    expect(totals(crossed).pedidosEmitidos).toBe(0);
  });

  it('roda numa transação só de leitura (o leitor nunca grava)', async () => {
    // A transação do teste é READ ONLY: qualquer escrita do leitor falharia com 25006; o relatório termina normalmente.
    await expect(run(A, { filters: { comparison: 'ano_anterior', agruparPor: 'produto' } })).resolves.toMatchObject({ reportKey: 'compras' });
  });

  /*
   * JUNCAO-W2: a ROTA HTTP do motor. App de teste com a biblioteca REAL (`REPORTS_LIBRARY`, onde a junção pôs o relatório
   * de compras), o executor do Postgres (dz23_app, RLS forçado) e o fuso lido no banco; sessão na empresa A (JWT de teste);
   * o perfil do comprador (compras: ver) e nenhuma unidade no vínculo.
   */
  it('rota HTTP do motor: GET /api/reports/library/compras abre e devolve os números do plano', async () => {
    expect(REPORTS_LIBRARY).toContain(purchasesReport);
    const buyerId = 'u-comprador';
    const stamp = '2026-12-01T00:00:00.000Z';
    const context = await buildTestApp({}, {
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      usersFallbackData: { users: [{ id: buyerId, email: 'comprador-f6w2@exemplo.test', status: 'active', profile: { displayName: 'Comprador SINTETICO' }, createdAt: stamp, updatedAt: stamp }] },
      companiesFallbackData: { companies: [{ id: A.companyId, tenantId: A.tenantId, slug: `f6w2-${A.companyId.slice(0, 8)}`, name: 'Empresa A SINTETICO', status: 'active',
        type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
      membershipFallbackData: {
        tenantMemberships: [{ actorId: buyerId, tenantId: A.tenantId, role: 'operator', status: 'active' }],
        companyMemberships: [{ actorId: buyerId, tenantId: A.tenantId, companyId: A.companyId, role: 'manager', status: 'active' }],
      },
      reportsLibrary: { executor: postgresReportReadExecutor(database), timeZoneOf: postgresCompanyTimeZone(database), now: () => NOW },
    });
    try {
      await context.app.ready();
      const forRequest = vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(BUYER);
      const issued = Math.floor(Date.now() / 1_000);
      const token = await new SignJWT({ tenantId: A.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId: A.tenantId, companyId: A.companyId }] } satisfies Partial<JwtClaimsPayload>)
        .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(buyerId).setIssuedAt(issued).setExpirationTime(issued + 3_600)
        .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
      const get = (url: string) => context.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

      const list = await get('/api/reports/library');
      expect(list.statusCode, list.body).toBe(200);
      expect(list.json().data.items).toEqual([{ key: 'compras', title: 'Compras', module: 'purchases' }]);

      const response = await get('/api/reports/library/compras?preset=mes_atual&comparison=periodo_anterior&agruparPor=fornecedor');
      expect(response.statusCode, response.body).toBe(200);
      const report = response.json().data.report as ReportResult<PurchasesReportRow>;
      expect(report).toMatchObject({
        reportKey: 'compras', title: 'Compras', period: { from: '2026-12-01', to: '2026-12-21' }, timeZone: TIME_ZONE, generatedAt: NOW.toISOString(),
        comparison: { mode: 'periodo_anterior', period: { from: '2026-11-10', to: '2026-11-30' } }, partial: true, page: { page: 1, pageSize: 50, total: 1 },
      });
      // Os números do plano: 100000 pedido, 50000 de entradas, 10000 devolvido, 40000 líquido, 50000 em aberto.
      expect(report.totals).toEqual(PLAN_TOTALS);
      expect(report.rows).toEqual([{ chave: ids.supplierA, rotulo: 'Fornecedor SINTETICO A', ...PLAN_TOTALS }]);
      // Conferência com o razão de estoque: sem diferença.
      expect(report.reconciliation).toHaveLength(1);
      expect(report.reconciliation[0]).toMatchObject({ reportCents: 40000, sourceCents: 40000, differenceCents: 0 });
      // Comparação pelo motor (período anterior sem compras: base 0 → sem percentual).
      expect(report.totalsComparison?.entradasLiquidasCents).toEqual({ currentCents: 40000, previousCents: 0, deltaCents: 40000, percentBp: null });
      expect(report.metricBases).toEqual({
        compras_pedidos_emitidos: 'emissao', compras_valor_pedido: 'emissao', compras_recebido: 'movimento', compras_devolvido: 'movimento',
        compras_recebido_liquido: 'movimento', compras_em_aberto: 'posicao',
      });
      expect(Date.parse(report.dataAsOf)).not.toBeNaN();

      // Filtro inválido de quem tem acesso → 400 em português; perfil sem compras: ver → 403 antes de qualquer leitura.
      const invalid = await get('/api/reports/library/compras?agruparPor=cliente');
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.code).toBe('REPORT_QUERY_INVALID');
      // JUNCAO-W3: com a biblioteca real completa, quem só vê vendas abre o relatório "vendas" (C5); pela R-F6-07, sem a
      // ação na fonte de compras ele recebe o mesmo 404 do inexistente. Quem não abre NENHUM relatório recebe o 403.
      forRequest.mockResolvedValue(access([{ resource: 'sales', actions: ['view'], ownOnly: false }]));
      const hidden = await get('/api/reports/library/compras');
      expect(hidden.statusCode).toBe(404);
      forRequest.mockResolvedValue(access([{ resource: 'calendar', actions: ['view'], ownOnly: false }]));
      const denied = await get('/api/reports/library/compras');
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.code).toBe('ACCESS_ACTION_DENIED');
    } finally {
      vi.restoreAllMocks();
      await context.close();
    }
  }, 60_000);
});
