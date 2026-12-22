import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { CommissionsService, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences } from '../api/src/inventory/ledger/index.js';
import { PostgresSalesInventoryReads, SalesInventoryAdapter, saleOutputEffectKey } from '../api/src/inventory/sales-inventory.adapter.js';
import { PosRepository } from '../api/src/pos/index.js';
import { DrizzlePosCatalogPort } from '../api/src/pos/pos-catalog.port.js';
import { withPosLedgerReceivables } from '../api/src/pos/pos-ledger-receivables.js';
import { DrizzlePosConsumerParties, PosSalesBridge, posMirrorSaleId } from '../api/src/pos/pos-sales.bridge.js';
import { DrizzlePricingRepository } from '../api/src/pricing/pricing.repository.js';
import { divideRoundHalfEven } from '../shared/src/rounding.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import {
  adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createKitComponent, createTenantWithCompanies,
} from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerAuditEvent, LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-B8 — a venda de Vendas movimenta o estoque, no Postgres REAL (banco descartável dz23_f5_b8, dz23_app com RLS forçado),
 * com o serviço de vendas de verdade, o razão da B2 e os recebíveis da F3 (E2E-03 no servidor):
 *   - venda de 2 produtos → conta a receber da F3 + dois `sale_output` + valor do estoque reduzido ao centavo; conferência zero;
 *   - sem saldo: a venda é recusada INTEIRA (nem venda, nem título, nem número, nem movimento) com erro em português;
 *   - duas vendas simultâneas do último item (duas conexões): uma confirma, a outra 409; N rodadas, nenhum impasse;
 *     venda de Vendas × venda do PDV dos mesmos produtos em ordem inversa: nenhum impasse;
 *   - mesma chave repetida em paralelo: uma venda, uma saída; cancelar estorna pelo valor EXATO, uma vez só;
 *   - venda REAL do PDV de ponta a ponta com o espelho em Vendas ligado ao adaptador: o saldo cai UMA vez só;
 *   - pedido faturado com reserva: a reserva é consumida pelo MESMO `post` (reserved volta a 0, consumida);
 *   - kit com componente e serviço; quantidade 0,5 ↔ numeric(15,3) '-0.500';
 *   - empresa sem depósito padrão de venda → 409 claro e nada gravado; empresa B nunca toca o estoque da A;
 *   - uma conexão por operação: duas vendas seguram as DUAS conexões do pool enquanto o adaptador roda.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const ACTOR = 'user-vendedor-b8';
const TODAY = '2026-12-13';

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

describeWithDatabase('F5-B8: venda de Vendas movimenta o estoque (Postgres real, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let small: DatabaseService;
  const repository = new PostgresStockLedgerRepository();
  const ledger = new StockLedgerService<LedgerSqlClient>(repository, { today: () => TODAY });
  const audits: LedgerAuditEvent[] = [];
  const adapter = new SalesInventoryAdapter<LedgerSqlClient>({ ledger, reads: new PostgresSalesInventoryReads(repository), audit: async (event) => { audits.push(event); } });
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  const party: Record<'a' | 'b', string> = { a: '', b: '' };
  const product: Record<'caneta' | 'lapis' | 'borracha' | 'cola' | 'ultimo' | 'servico' | 'kit' | 'pdvA' | 'pdvB' | 'canetaB', string> = {
    caneta: '', lapis: '', borracha: '', cola: '', ultimo: '', servico: '', kit: '', pdvA: '', pdvB: '', canetaB: '',
  };
  let mainA = '';

  const sales = (db = database) => new SalesService<DatabaseTransaction>({
    store: postgresSalesStore(db),
    lookups: postgresSalesLookups(db),
    receivables: createLedgerReceivablesAdapter(db),
    commissions: new RecordingCommissionsPort<DatabaseTransaction>(),
    inventory: adapter,
    today: () => TODAY,
  });
  const context = (scope: EstoqueScope, audit: SalesContext['audit'] = async () => undefined): SalesContext => ({ scope, actorId: ACTOR, canApprove: true, audit, authorize: () => undefined });
  const venda = (items: Array<{ itemId: string; quantity: string }>, options: { scope?: EstoqueScope; key?: string; db?: DatabaseService; audit?: SalesContext['audit'] } = {}) =>
    sales(options.db).create(context(options.scope ?? A, options.audit), {
      kind: 'venda', idempotencyKey: options.key ?? `venda-b8-${randomUUID()}`, partyId: (options.scope ?? A) === B ? party.b : party.a, items,
    });
  const entry = async (scope: EstoqueScope, productId: string, qtyMilli: number, valueCents: number) => database.withTenantScope(scope, async (tx) => {
    const location = await ledger.resolveDefaultSalesLocation(tx, scope, 'user-estoque', null);
    return ledger.post(tx, scope, 'user-estoque', [{
      kind: 'purchase_receipt', productId, locationId: location.id, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: randomUUID() },
      effectKey: `entrada-b8:${randomUUID()}`, reason: 'Compra SINTETICO',
    } satisfies StockMovementRequest]);
  });
  const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as { code?: string; message: string; statusCode?: number; details?: Record<string, unknown> });

  async function company(scope: EstoqueScope, productId: string): Promise<{ stock: string; value: string } | undefined> {
    await adminCompanyScope(admin, scope);
    const { rows } = await admin.query<{ stock: string; value: string }>(
      'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [scope.tenantId, scope.companyId, productId]);
    return rows[0];
  }
  async function movements(scope: EstoqueScope, originId: string) {
    await adminCompanyScope(admin, scope);
    return (await admin.query<{ id: string; movement_type: string; product_id: string; quantity: string; value_cents: string; effect_key: string; reverses: string | null; created_by: string; location_id: string }>(
      `SELECT id::text, movement_type, product_id::text, quantity::text, value_cents::text, effect_key, reverses_movement_id::text AS reverses, created_by, location_id::text
         FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND origin_id = $3 ORDER BY created_at, id`,
      [scope.tenantId, scope.companyId, originId])).rows;
  }
  async function count(sqlText: string, params: unknown[]): Promise<number> {
    const { rows } = await admin.query<{ n: string }>(sqlText, params);
    return Number(rows[0]?.n ?? 0);
  }
  let registerOpen = false;
  // Um caixa (turno) aberto na A para as vendas do PDV deste arquivo (aberto uma vez; cada teste pode rodar sozinho).
  async function ensureRegister(pos: PosRepository): Promise<void> {
    if (registerOpen) return;
    await pos.openRegister(A, { operator: 'Caixa B8', initialAmount: 0, actorId: 'user-operadora' });
    registerOpen = true;
  }
  const divergences = async (scope: EstoqueScope) => findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(scope));

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    small = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '3000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'b8-venda-estoque', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    for (const [key, scope] of [['a', A], ['b', B]] as const) {
      await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
      await admin.query("UPDATE public.fin_bank_accounts SET opening_date = '2026-12-01' WHERE tenant_id = $1 AND company_id = $2", [scope.tenantId, scope.companyId]);
      party[key] = randomUUID();
      await adminCompanyScope(admin, scope);
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente Estoque SINTETICO', 'dono', 'dono', 'dono')`, [party[key], scope.tenantId, scope.companyId]);
    }
    product.caneta = await createCatalogProduct(admin, A, { name: 'Caneta', salePrice: '5.00' });
    product.lapis = await createCatalogProduct(admin, A, { name: 'Lápis', salePrice: '2.00' });
    product.borracha = await createCatalogProduct(admin, A, { name: 'Borracha', salePrice: '1.00' });
    product.cola = await createCatalogProduct(admin, A, { name: 'Cola', salePrice: '4.00' });
    product.ultimo = await createCatalogProduct(admin, A, { name: 'Último item', salePrice: '9.00' });
    product.servico = await createCatalogProduct(admin, A, { name: 'Montagem', salePrice: '30.00', type: 'servico' });
    product.kit = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id, kit_pricing)
      VALUES ($1, $2, $3, 'kit', 'Kit escritório SINTETICO', $4, 12.00, 'dono', 'fixo')`, [product.kit, A.tenantId, A.companyId, `KIT-${product.kit}`]);
    product.pdvA = await createCatalogProduct(admin, A, { name: 'Grampo', salePrice: '3.00' });
    product.pdvB = await createCatalogProduct(admin, A, { name: 'Clipe', salePrice: '1.00' });
    product.canetaB = await createCatalogProduct(admin, B, { name: 'Caneta da B', salePrice: '5.00' });
    await createKitComponent(admin, A, product.kit, product.lapis, '2.0000', 0);
    await createKitComponent(admin, A, product.kit, product.borracha, '0.3333', 1);
    await createKitComponent(admin, A, product.kit, product.servico, '1.0000', 2);
    mainA = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'user-estoque', null))).id;
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.commission_entries WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
      for (const table of ['party_addresses', 'party_contacts', 'parties', 'salespeople']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
      for (let round = 0; round < 4; round += 1) {
        await admin.query('DELETE FROM public.fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM public.fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]).catch(() => undefined);
      }
      for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'company_establishments', 'companies']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await small?.shutdown().catch(() => undefined);
    await admin.end();
  }, 120_000);

  it('E2E-03 no servidor: venda de 2 produtos → conta a receber da F3 + dois sale_output + valor do estoque reduzido ao centavo', async () => {
    await entry(A, product.caneta, 10_000, 10_000);
    await entry(A, product.caneta, 10_000, 12_000);
    await entry(A, product.lapis, 3_000, 1_000);
    const sale = await venda([{ itemId: product.caneta, quantity: '5' }, { itemId: product.lapis, quantity: '1' }]);
    expect(sale.status).toBe('confirmada');
    const moved = await movements(A, sale.id);
    expect(moved.map((row) => [row.movement_type, row.product_id, row.quantity, row.value_cents, row.effect_key, row.location_id, row.created_by])).toEqual([
      ['sale_output', product.caneta, '-5.000', '-5500', saleOutputEffectKey(sale.id, sale.items[0]!.id), mainA, ACTOR],
      ['sale_output', product.lapis, '-1.000', '-333', saleOutputEffectKey(sale.id, sale.items[1]!.id), mainA, ACTOR],
    ]);
    expect(await company(A, product.caneta)).toEqual({ stock: '15.000', value: '16500' });
    expect(await company(A, product.lapis)).toEqual({ stock: '2.000', value: '667' });
    // A conta a receber da F3 nasceu na MESMA transação.
    expect(await count("SELECT count(*) AS n FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2 AND origin = 'venda' AND origin_ref = $3",
      [A.tenantId, A.companyId, sale.id])).toBe(1);
    expect(await divergences(A)).toEqual([]);
  });

  it('confirmar sem saldo: a venda é recusada INTEIRA (nada da venda, do financeiro, da numeração nem do estoque fica gravado)', async () => {
    await entry(A, product.cola, 2_000, 800);
    const salesBefore = await count("SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND company_id = $2 AND kind = 'venda'", [A.tenantId, A.companyId]);
    const financeBefore = await count('SELECT count(*) AS n FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId]);
    const sequenceBefore = await count("SELECT next_value AS n FROM public.document_sequences WHERE tenant_id = $1 AND company_id = $2 AND kind = 'venda'", [A.tenantId, A.companyId]);
    const movementsBefore = await count('SELECT count(*) AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId]);
    // Primeira linha com saldo, segunda sem: nada sai (nunca baixa parcial).
    const error = await errorOf(venda([{ itemId: product.caneta, quantity: '1' }, { itemId: product.cola, quantity: '3' }]));
    expect(error).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409, details: { productId: product.cola, availableQtyMilli: 2_000, requestedQtyMilli: 3_000 } });
    expect(error!.message).toBe('A venda não foi confirmada. Estoque insuficiente de Cola SINTETICO no depósito PRINCIPAL: disponível 2,000, pedido 3,000. Lance uma entrada, transfira de outro depósito ou reduza a quantidade.');
    expect(await count("SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND company_id = $2 AND kind = 'venda'", [A.tenantId, A.companyId])).toBe(salesBefore);
    expect(await count('SELECT count(*) AS n FROM public.fin_documents WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId])).toBe(financeBefore);
    expect(await count("SELECT next_value AS n FROM public.document_sequences WHERE tenant_id = $1 AND company_id = $2 AND kind = 'venda'", [A.tenantId, A.companyId])).toBe(sequenceBefore);
    expect(await count('SELECT count(*) AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId])).toBe(movementsBefore);
    expect(await company(A, product.cola)).toEqual({ stock: '2.000', value: '800' });
  });

  it('duas vendas simultâneas do último item (duas conexões): uma confirma, a outra 409 — 10 rodadas, nenhum impasse', async () => {
    for (let round = 0; round < 10; round += 1) {
      await entry(A, product.ultimo, 1_000, 900);
      const results = await Promise.allSettled([venda([{ itemId: product.ultimo, quantity: '1' }]), venda([{ itemId: product.ultimo, quantity: '1' }])]);
      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => (result.reason as { code?: string }).code);
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toEqual(['INVENTORY_INSUFFICIENT_STOCK']);
      expect(await company(A, product.ultimo)).toEqual({ stock: '0.000', value: '0' });
    }
    expect(await divergences(A)).toEqual([]);
  }, 120_000);

  it('venda de Vendas × venda do PDV dos mesmos produtos em ordem inversa (duas conexões): 10 rodadas, nenhum impasse', async () => {
    await entry(A, product.pdvA, 50_000, 15_000);
    await entry(A, product.pdvB, 50_000, 5_000);
    const pos = new PosRepository(database);
    await ensureRegister(pos);
    for (let round = 0; round < 10; round += 1) {
      const results = await Promise.allSettled([
        venda([{ itemId: product.pdvA, quantity: '1' }, { itemId: product.pdvB, quantity: '1' }]),
        pos.finalizeSale(A, {
          idempotencyKey: `b8-pdv-${randomUUID()}`, actorId: 'user-operadora',
          items: [{ productId: product.pdvB, name: 'Clipe', unitPrice: 1, quantity: 1 }, { productId: product.pdvA, name: 'Grampo', unitPrice: 3, quantity: 1 }],
          payments: [{ method: 'dinheiro', amount: 4 }], discount: 0, subtotal: 4, total: 4,
        }),
      ]);
      expect(results.map((result) => (result.status === 'rejected' ? String((result.reason as Error).message) : 'ok'))).toEqual(['ok', 'ok']);
    }
    expect(await company(A, product.pdvA)).toMatchObject({ stock: '30.000' });
    expect(await company(A, product.pdvB)).toMatchObject({ stock: '30.000' });
    expect(await divergences(A)).toEqual([]);
  }, 120_000);

  it('idempotência: a mesma chave repetida em paralelo → uma venda e UMA saída', async () => {
    await entry(A, product.borracha, 10_000, 1_000);
    const key = `venda-b8-repetida-${randomUUID()}`;
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => venda([{ itemId: product.borracha, quantity: '2' }], { key })));
    const ids = new Set(results.filter((result): result is PromiseFulfilledResult<{ id: string }> => result.status === 'fulfilled').map((result) => result.value.id));
    expect(results.filter((result) => result.status === 'rejected')).toEqual([]);
    expect(ids.size).toBe(1);
    const [saleId] = [...ids];
    expect((await movements(A, saleId!)).filter((row) => row.movement_type === 'sale_output')).toHaveLength(1);
    expect(await company(A, product.borracha)).toEqual({ stock: '8.000', value: '800' });
  });

  it('cancelar estorna pelo valor EXATO da saída (o custo médio volta ao que seria) e cancelar duas vezes não estorna em dobro', async () => {
    const before = await company(A, product.caneta);
    const sale = await venda([{ itemId: product.caneta, quantity: '4' }]);
    const output = (await movements(A, sale.id))[0]!;
    // Uma compra no meio muda o custo médio; o estorno volta pelo valor da saída, não pelo médio do dia.
    await entry(A, product.caneta, 5_000, 9_999);
    await sales().cancel(context(A), sale.id, { reason: 'Cliente desistiu' });
    await sales().cancel(context(A), sale.id, { reason: 'Cliente desistiu' });
    const reversal = (await movements(A, sale.id)).filter((row) => row.movement_type === 'sale_reversal');
    expect(reversal).toEqual([expect.objectContaining({ quantity: '4.000', value_cents: String(-Number(output.value_cents)), reverses: output.id })]);
    // Posição = a de antes da venda + a compra do meio.
    expect(await company(A, product.caneta)).toEqual({
      stock: (Number(before!.stock) + 5).toFixed(3), value: String(Number(before!.value) + 9_999),
    });
    expect(await divergences(A)).toEqual([]);
  });

  it('devolução parcial pelo razão e depois o cancelamento: volta proporcional com o teto e o estorno leva só o que falta', async () => {
    await entry(A, product.borracha, 3_000, 1_000);
    const sale = await venda([{ itemId: product.borracha, quantity: '3' }]);
    const output = (await movements(A, sale.id))[0]!;
    const returned = await database.withTenantScope(A, (tx) => ledger.post(tx, A, 'user-estoque', [{
      kind: 'sale_reversal', productId: product.borracha, locationId: mainA, lotId: null, qtyMilli: 1_000, returnsMovementId: output.id,
      origin: { kind: 'venda_devolucao', id: sale.id, lineId: 'd1' }, effectKey: `devolucao-b8:${sale.id}:1`, reason: 'Devolução parcial SINTETICO',
    }]));
    // FIX-F5-O3 (B8): o esperado de dinheiro pela mesma regra do razão (NBR 5891, divideRoundHalfEven), nunca Math.round.
    const expectedPart = Number(divideRoundHalfEven(-BigInt(String(output.value_cents)) * 1n, 3n));
    expect(returned[0]!.valueCents).toBe(expectedPart);
    await sales().cancel(context(A), sale.id, { reason: 'Cancelamento depois da devolução' });
    const reversal = (await movements(A, sale.id)).filter((row) => row.reverses === output.id);
    expect(reversal).toEqual([expect.objectContaining({ movement_type: 'sale_reversal', quantity: '2.000', value_cents: String(-Number(output.value_cents) - expectedPart) })]);
    expect(await divergences(A)).toEqual([]);
  });

  it('venda REAL do PDV de ponta a ponta com o espelho em Vendas ligado ao adaptador: o saldo cai UMA vez só (e volta uma vez no cancelamento)', async () => {
    await entry(A, product.lapis, 10_000, 3_000);
    const pos = new PosRepository(database);
    await ensureRegister(pos);
    const before = await company(A, product.lapis);
    const sale = await pos.finalizeSale(A, {
      idempotencyKey: `b8-pdv-espelho-${randomUUID()}`, actorId: 'user-operadora',
      items: [{ productId: product.lapis, name: 'Lápis', unitPrice: 2, quantity: 2 }], payments: [{ method: 'dinheiro', amount: 4 }], discount: 0, subtotal: 4, total: 4,
    });
    expect(Number((await company(A, product.lapis))!.stock)).toBe(Number(before!.stock) - 2);
    // A ponte do PDV com o ADAPTADOR REAL (pior caso de ligação): o espelho tem origem `pdv` e não baixa de novo.
    const receivables = createLedgerReceivablesAdapter(database);
    const pricing = new DrizzlePricingRepository(database);
    const bridge = new PosSalesBridge<DatabaseTransaction>({
      store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables,
      commissions: new CommissionsService(drizzleCommissionStore(database), { receivables: withPosLedgerReceivables(receivables, database) }),
      inventory: adapter,
      salespeople: { list: (scope) => pricing.listSalespeople({ tenantId: scope.tenantId, companyId: scope.companyId }) },
      consumers: new DrizzlePosConsumerParties(database), catalog: new DrizzlePosCatalogPort(database), today: () => TODAY,
    });
    const audit = async (_event: AuditEvent) => undefined;
    const mirrored = await bridge.recordSale({ scope: A, sale, actorId: 'user-operadora', audit });
    expect(mirrored).toMatchObject({ created: true, salesDocumentId: posMirrorSaleId(A, sale.id) });
    await bridge.recordSale({ scope: A, sale, actorId: 'user-operadora', audit });
    expect(await movements(A, posMirrorSaleId(A, sale.id))).toEqual([]);
    expect(Number((await company(A, product.lapis))!.stock)).toBe(Number(before!.stock) - 2);
    await adminCompanyScope(admin, A);
    // F5-D3: a venda do PDV (v2 e rota antiga) liga o movimento pela origem (pdv_venda + id da venda); sale_id fica nulo, porque a FK não deferível para pos_sales travaria o turno antes do estoque.
    expect(await count("SELECT count(*) AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND origin_kind = 'pdv_venda' AND origin_id = $3 AND movement_type = 'pos_sale'",
      [A.tenantId, A.companyId, sale.id])).toBe(1);
    // Cancelado no caixa: o PDV devolve; o espelho cancelado não devolve de novo.
    const cancelled = await pos.cancelSale(A, { id: sale.id, reason: 'Cliente desistiu', operator: 'Caixa B8', actorId: 'user-operadora' });
    await bridge.cancelSale({ scope: A, saleId: cancelled.id, reason: 'Cliente desistiu', actorId: 'user-operadora', audit });
    expect(await company(A, product.lapis)).toEqual(before);
    expect(await movements(A, posMirrorSaleId(A, sale.id))).toEqual([]);
    expect(await divergences(A)).toEqual([]);
  }, 60_000);

  it('pedido faturado com reserva: a reserva do pedido é consumida pelo MESMO post (reserved volta a 0, reserva consumida)', async () => {
    await entry(A, product.cola, 5_000, 2_000);
    const order = await sales().create(context(A), { kind: 'pedido', idempotencyKey: `pedido-b8-${randomUUID()}`, partyId: party.a, items: [{ itemId: product.cola, quantity: '3' }] });
    // A criação da reserva é da porta de reservas da F5-B4 (em andamento na onda 3): aqui a reserva entra pelo banco, como a B4
    // a grava (linha ativa + `reserved` na linha do depósito × lote), só para provar o CONSUMO no Postgres real.
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      await admin.query(`INSERT INTO public.inventory_reservations (tenant_id, company_id, location_id, product_id, quantity, owner_kind, owner_id, owner_line_id, created_by)
        VALUES ($1, $2, $3, $4, 3, 'venda', $5, $6, 'teste:b4')`, [A.tenantId, A.companyId, mainA, product.cola, order.id, order.items[0]!.id]);
      await admin.query(`UPDATE public.inventory_location_balances SET reserved = reserved + 3
        WHERE tenant_id = $1 AND company_id = $2 AND location_id = $3 AND product_id = $4 AND lot_id IS NULL`, [A.tenantId, A.companyId, mainA, product.cola]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    // Com a reserva, outra venda só tem o resto da cola disponível.
    const available = Number((await company(A, product.cola))!.stock) - 3;
    expect(await errorOf(venda([{ itemId: product.cola, quantity: String(available + 1) }]))).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: available * 1000 } });
    const invoiced = await sales().invoiceOrder(context(A), order.id, { idempotencyKey: `fatura-b8-${randomUUID()}` });
    const output = await movements(A, invoiced.id);
    expect(output.map((row) => [row.movement_type, row.quantity])).toEqual([['sale_output', '-3.000']]);
    await adminCompanyScope(admin, A);
    const reservation = await admin.query<{ status: string }>('SELECT status FROM public.inventory_reservations WHERE tenant_id = $1 AND company_id = $2 AND owner_id = $3', [A.tenantId, A.companyId, order.id]);
    expect(reservation.rows).toEqual([{ status: 'consumida' }]);
    const balance = await admin.query<{ reserved: string }>(
      'SELECT reserved::text AS reserved FROM public.inventory_location_balances WHERE tenant_id = $1 AND company_id = $2 AND location_id = $3 AND product_id = $4 AND lot_id IS NULL',
      [A.tenantId, A.companyId, mainA, product.cola]);
    expect(balance.rows).toEqual([{ reserved: '0.000' }]);
    expect(await divergences(A)).toEqual([]);
  });

  it('kit baixa os componentes (2 lápis + 0,3333 borracha; o serviço do kit não mexe) e 0,5 vira numeric(15,3) -0.500', async () => {
    await entry(A, product.lapis, 10_000, 5_000);
    await entry(A, product.borracha, 10_000, 1_000);
    const sale = await venda([{ itemId: product.kit, quantity: '0.5' }, { itemId: product.servico, quantity: '1' }]);
    const line = sale.items[0]!.id;
    const moved = await movements(A, sale.id);
    expect(moved.map((row) => [row.product_id, row.quantity, row.effect_key])).toEqual([
      [product.lapis, '-1.000', saleOutputEffectKey(sale.id, `${line}:${product.lapis}`)],
      [product.borracha, '-0.167', saleOutputEffectKey(sale.id, `${line}:${product.borracha}`)],
    ]);
    const half = await venda([{ itemId: product.caneta, quantity: '0.5' }]);
    expect((await movements(A, half.id)).map((row) => row.quantity)).toEqual(['-0.500']);
    expect(await divergences(A)).toEqual([]);
  });

  it('empresa sem depósito padrão de venda (tem depósito, nenhum padrão): 409 claro e nada da venda gravado', async () => {
    const extra = await createTenantWithCompanies(admin, 'b8-sem-padrao', 1);
    const C = extra.scopes[0]!;
    try {
      await database.withTenantScope(C, (tx) => provisionFinanceDefaults(tx, C));
      const partyC = randomUUID();
      await adminCompanyScope(admin, C);
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente C SINTETICO', 'dono', 'dono', 'dono')`, [partyC, C.tenantId, C.companyId]);
      const item = await createCatalogProduct(admin, C, { name: 'Produto C', salePrice: '5.00' });
      await admin.query(`INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, is_default_for_sales, created_by)
        VALUES ($1, $2, 'FUNDOS', 'Fundos SINTETICO', false, 'teste')`, [C.tenantId, C.companyId]);
      const error = await errorOf(sales().create(context(C), { kind: 'venda', idempotencyKey: `venda-c-${randomUUID()}`, partyId: partyC, items: [{ itemId: item, quantity: '1' }] }));
      expect(error).toMatchObject({ code: 'INVENTORY_DEFAULT_LOCATION_MISSING', statusCode: 409 });
      expect(error!.message).toContain('Marque um depósito como padrão de venda em Estoque → Depósitos');
      expect(await count("SELECT count(*) AS n FROM public.sales_documents WHERE tenant_id = $1 AND company_id = $2 AND kind = 'venda'", [C.tenantId, C.companyId])).toBe(0);
    } finally {
      await cleanupEstoqueTenant(admin, extra.tenantId, [C.companyId]);
      for (const table of ['parties']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [extra.tenantId]).catch(() => undefined);
      for (let round = 0; round < 4; round += 1) {
        await admin.query('DELETE FROM public.fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM public.fin_categories AS child WHERE child.parent_id = c.id)', [extra.tenantId]).catch(() => undefined);
      }
      for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'companies']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [extra.tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [extra.tenantId]).catch(() => undefined);
    }
  });

  it('empresa B: a venda dela baixa só o estoque dela (o escopo vem da transação, RLS) e não enxerga o da A', async () => {
    await entry(B, product.canetaB, 2_000, 1_000);
    const before = await company(A, product.caneta);
    const sale = await venda([{ itemId: product.canetaB, quantity: '1' }], { scope: B });
    expect((await movements(B, sale.id)).map((row) => [row.product_id, row.quantity])).toEqual([[product.canetaB, '-1.000']]);
    expect(await company(A, product.caneta)).toEqual(before);
    // O produto da A não existe para a B (RLS): a venda nem prepara (catálogo) e nada sai.
    expect(await errorOf(venda([{ itemId: product.caneta, quantity: '1' }], { scope: B }))).toMatchObject({ statusCode: 422 });
    // Fora de withTenantScope a porta falha fechada.
    await expect(new PostgresSalesInventoryReads().scopeOf(database.getClient())).rejects.toThrow('SALES_INVENTORY_TRANSACTION_WITHOUT_SCOPE');
  });

  it('uma conexão por operação: com as DUAS conexões do pool ocupadas (outra transação + a da venda), o adaptador termina (pedir uma 3ª estouraria em 3 s)', async () => {
    await entry(A, product.pdvA, 2_000, 600);
    // Uma transação segura a 1ª conexão do pool de 2 até a venda passar pela porta de estoque.
    const held = deferred();
    const holding = deferred();
    const holder = small.withTenantScope(A, async () => {
      held.release();
      await holding.promise;
    });
    await held.promise;
    // A trilha `sales.sale.confirm` roda DEPOIS da porta de estoque, dentro da transação da venda (a 2ª conexão).
    const sale = venda([{ itemId: product.pdvA, quantity: '1' }], {
      db: small,
      audit: async (event) => { if (event.action === 'sales.sale.confirm') holding.release(); },
    });
    const [, confirmed] = await Promise.all([holder, sale]);
    expect(confirmed.status).toBe('confirmada');
    expect((await movements(A, confirmed.id)).map((row) => [row.movement_type, row.quantity])).toEqual([['sale_output', '-1.000']]);
  }, 60_000);
});
