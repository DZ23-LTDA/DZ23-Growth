import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { InventoryCountService, postgresCountBackend } from '../api/src/inventory/counts/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { postgresHoldBackend } from '../api/src/inventory/reservations/index.js';
import { postgresInventoryV2Backend } from '../api/src/plugins/inventory-v2.js';
import { postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { postgresPurchaseReturnBackend } from '../api/src/purchases/returns/return.backend.js';
import { PurchaseReturnService } from '../api/src/purchases/returns/return.service.js';
import { ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';
import { accessWith } from './helpers/purchase-fixtures.js';

import type { AccessAction, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O15B no Postgres real (banco descartável dz23_o15b, dz23_app com RLS). Dados SINTETICOS.
 *   R4-B-01 — as ROTAS reais da reserva, do bloqueio e do movimento manual sobre os backends Postgres (o app de teste usa a
 *     empresa sintética `tenant_1`; um invólucro troca esse escopo pelo da empresa criada aqui em cada chamada aos backends):
 *     escrita feita antes da contagem cega ABERTA de verdade e repetida durante ela com a mesma chave → 200 `replayed`, nada
 *     gravado de novo (uma reserva, um bloqueio, um movimento), a resposta do movimento sem os saldos resultantes; chave nova →
 *     409 INVENTORY_COUNT_IN_PROGRESS.
 *   R4-B-02 (Ruling R-O15B-01) — devolução de compra pelo serviço Postgres: com a contagem cega do produto no depósito do
 *     recebimento, o Financeiro (não aprova inventário) recebe 409 INVENTORY_COUNT_IN_PROGRESS; nada no razão nem em
 *     purchase_returns; quem aprova inventário devolve; a repetição de uma devolução de antes da contagem volta sem o valor.
 *   Hipótese (c) medida: dois recebimentos a custos diferentes e uma saída deixam 0,5 copo valendo R$ 1,50 na empresa; a
 *     devolução de 0,5 copo pelo custo da entrada (R$ 2,50) sai por R$ 1,50 — o valor em estoque da empresa — com diferença de
 *     R$ 1,00. Com o copo em contagem em OUTRO depósito, o Financeiro recebe a devolução sem esses números; quem aprova vê.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const KEY = (label: string) => `chave-o15b-${label}-${randomUUID()}`;
const inventory = (actions: AccessAction[]): EffectiveAccess['grants'][number] => ({ resource: 'inventory', actions, ownOnly: false });
const grant = (actions: AccessAction[]): EffectiveAccess => ({
  profileId: 'test:estoque', profileName: 'Estoque SINTETICO', isOwner: false, grants: [inventory(actions)], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
// Financeiro (presets: compras ver/aprovar, estoque só ver) e o conferente (aprova compras e inventário).
const FINANCEIRO = accessWith(['view', 'approve'], { extra: [inventory(['view'])] });
const CONFERENTE = accessWith(['view', 'create', 'edit', 'delete', 'approve'], { extra: [inventory(['view', 'create', 'edit', 'approve'])] });
const COMPRADOR = accessWith(['view', 'create', 'edit', 'delete', 'approve']);

/**
 * O backend Postgres visto pela rota do app de teste: todo argumento com o escopo sintético (`tenant_1`) vira o da empresa
 * criada aqui (transação, repositório, razão e a porta das contagens cegas). O resto da chamada segue igual.
 */
function onScope<T extends object>(target: T, real: EstoqueScope): T {
  const map = (value: unknown) => (value !== null && typeof value === 'object' && (value as { tenantId?: unknown }).tenantId === ACCESS_TEST_TENANT ? { ...value, ...real } : value);
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value === 'function') return (...args: unknown[]) => (value as (...inner: unknown[]) => unknown).apply(object, args.map(map));
      if (value !== null && typeof value === 'object' && (property === 'repository' || property === 'service')) return onScope(value, real);
      return value;
    },
  });
}

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message?: string; details?: Record<string, unknown> } | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error as { code?: string; statusCode?: number; message?: string; details?: Record<string, unknown> };
  }
}

describeWithDatabase('FIX-O15B: repetição durante a contagem cega e devolução de compra (PostgreSQL, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-21' });
  let counts: InventoryCountService<LedgerSqlClient>;
  let tenantId = '';
  let scopes: EstoqueScope[] = [];
  const now = () => new Date('2026-12-21T12:00:00.000Z');
  const countCtx = (scope: EstoqueScope, actorId: string): InventoryActorContext => ({ scope, actorId, audit: async () => undefined });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    counts = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(database));
    const created = await createTenantWithCompanies(admin, 'o15b-contagem-cega', 3);
    tenantId = created.tenantId;
    scopes = created.scopes;
  }, 120_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        const tables = ['purchase_return_lines', 'purchase_returns', 'purchase_cost_alerts', 'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts',
          'inventory_count_items', 'inventory_counts'];
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('ALTER TABLE public.catalog_items DISABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('UPDATE public.catalog_items SET last_purchase_cost_cents = NULL, last_purchase_at = NULL, last_purchase_receipt_id = NULL WHERE tenant_id = $1', [tenantId]);
        await admin.query('ALTER TABLE public.catalog_items ENABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await cleanupEstoqueTenant(admin, tenantId, scopes.map((scope) => scope.companyId));
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 120_000);

  const location = async (scope: EstoqueScope, code: string) => {
    await adminCompanyScope(admin, scope);
    return (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'Depósito SINTETICO O15B', 'teste:o15b') RETURNING id::text AS id",
      [scope.tenantId, scope.companyId, code])).rows[0]!.id;
  };
  const entry = (productId: string, locationId: string, qtyMilli: number): StockMovementRequest => {
    const key = `e:${randomUUID()}`;
    return { kind: 'purchase_receipt', productId, locationId, lotId: null, qtyMilli, valueCents: qtyMilli, origin: { kind: 'teste', id: key }, effectKey: key, reason: 'Compra SINTETICO' };
  };

  it('o app roda como dz23_app e o migrador como dz23_migrator', async () => {
    const app = new Client({ connectionString: appUrl });
    await app.connect();
    try {
      expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    } finally {
      await app.end();
    }
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
  });

  /** Contagem de linhas pelo migrador (escopo da empresa ligado na sessão dele). */
  const countRows = async (scope: EstoqueScope, sql: string, params: unknown[]) => {
    await adminCompanyScope(admin, scope);
    return (await admin.query<{ n: number }>(sql, params)).rows[0]!.n;
  };

  it('R4-B-01: reserva, bloqueio e movimento de ANTES da contagem, repetidos DURANTE ela pelas rotas reais → 200 replayed sem gravar de novo; chave nova → 409', async () => {
    const A = scopes[0]!;
    const main = await location(A, 'CEGA-O15B');
    const product = await createCatalogProduct(admin, A, { name: 'Peça SINTETICO em contagem cega O15B' });
    await database.withTenantScope(A, (tx: LedgerSqlClient) => ledger.post(tx, A, 'semeio', [entry(product, main, 37_000)]));
    // A trilha de verdade está provada nos testes da auditoria; aqui ela só aceita o evento dentro da transação da escrita.
    const audit: AuditSink = { record: async () => undefined, recordInTransaction: async () => undefined };
    const context = await buildTestApp({}, {
      ...accessTestMemberData(),
      inventoryV2: { backend: onScope(postgresInventoryV2Backend(database), A), audit },
      inventoryReservations: { backend: onScope(postgresHoldBackend(database), A), audit },
    });
    await context.app.ready();
    const accessOf: Partial<Record<string, EffectiveAccess>> = { 'atendente-1': grant(['view', 'create', 'edit', 'delete']), 'admin-1': grant(['view', 'create', 'edit', 'delete', 'approve']) };
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => accessOf[request.actor?.id ?? ''] ?? grant([]));
    const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
    try {
      const reserveBody = { idempotencyKey: KEY('res'), productId: product, locationId: main, qtyMilli: 1_000, reason: 'Separado SINTETICO' };
      const blockBody = { ...reserveBody, idempotencyKey: KEY('blq') };
      const movementBody = { idempotencyKey: KEY('mov'), kind: 'output', productId: product, locationId: main, qtyMilli: 1_000, reason: 'Saída SINTETICO' };
      const reserved = await send('atendente-1', 'POST', '/api/inventory/v2/reservations', reserveBody);
      const blocked = await send('atendente-1', 'POST', '/api/inventory/v2/blocks', blockBody);
      const moved = await send('atendente-1', 'POST', '/api/inventory/v2/movements', movementBody);
      expect([reserved.statusCode, blocked.statusCode, moved.statusCode], `${reserved.body} ${blocked.body} ${moved.body}`).toEqual([201, 201, 201]);
      expect((moved.json() as { data: { movements: Array<Record<string, unknown>> } }).data.movements[0]).toMatchObject({ resultingLocationOnHandMilli: 36_000 });

      const { count } = await counts.open(countCtx(A, 'estoquista-o15b'), { locationId: main, blind: true, productIds: [product] }, KEY('abre'), TODA_A_EMPRESA);
      const again = await Promise.all([
        send('atendente-1', 'POST', '/api/inventory/v2/reservations', reserveBody),
        send('atendente-1', 'POST', '/api/inventory/v2/blocks', blockBody),
      ]);
      for (const response of again) {
        expect(response.statusCode, response.body).toBe(200);
        expect((response.json() as { data: { replayed: boolean } }).data.replayed).toBe(true);
      }
      const movedAgain = await send('atendente-1', 'POST', '/api/inventory/v2/movements', movementBody);
      expect(movedAgain.statusCode, movedAgain.body).toBe(200);
      const replayed = (movedAgain.json() as { data: { replayed: boolean; movements: Array<Record<string, unknown>> } }).data;
      expect(replayed.replayed).toBe(true);
      expect(replayed.movements[0]).toMatchObject({ qtyMilli: 1_000, blindCount: true });
      expect(replayed.movements[0]!.resultingLocationOnHandMilli).toBeUndefined();
      expect(replayed.movements[0]!.resultingCompanyQtyMilli).toBeUndefined();
      expect(movedAgain.body).not.toMatch(/36000|37000/u);

      for (const [url, body] of [['/api/inventory/v2/reservations', { ...reserveBody, idempotencyKey: KEY('res-nova') }], ['/api/inventory/v2/blocks', { ...blockBody, idempotencyKey: KEY('blq-nova') }],
        ['/api/inventory/v2/movements', { ...movementBody, idempotencyKey: KEY('mov-nova') }]] as const) {
        const refused = await send('atendente-1', 'POST', url, body);
        expect(refused.statusCode, `${url} ${refused.body}`).toBe(409);
        expect((refused.json() as { error: { code: string; details: unknown } }).error).toMatchObject({ code: 'INVENTORY_COUNT_IN_PROGRESS', details: { locationId: main, productIds: [product], blindCount: true } });
      }
      // No banco: uma reserva, um bloqueio, um movimento manual; o saldo é o do primeiro pedido.
      const rows = {
        reservations: await countRows(A, "SELECT count(*)::int AS n FROM public.inventory_reservations WHERE tenant_id = $1 AND product_id = $2 AND owner_kind = 'manual'", [A.tenantId, product]),
        blocks: await countRows(A, 'SELECT count(*)::int AS n FROM public.inventory_blocks WHERE tenant_id = $1 AND product_id = $2', [A.tenantId, product]),
        movements: await countRows(A, "SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND product_id = $2 AND origin_kind = 'estoque_manual'", [A.tenantId, product]),
      };
      expect(rows).toEqual({ reservations: 1, blocks: 1, movements: 1 });
      expect(await database.withTenantScope(A, (tx: LedgerSqlClient) => ledger.position(tx, A, product))).toMatchObject({ qtyMilli: 36_000 });
      await counts.cancel(countCtx(A, 'gerente-o15b'), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
    } finally {
      await context.close();
    }
  });

  /* ------------------------------------------------------------------------------------------------
   * R4-B-02 — devolução de compra
   * ---------------------------------------------------------------------------------------------- */

  type Company = { scope: PurchaseScope; supplier: string; copo: string; location: string; other: string };
  const effects = postgresPurchaseReceiptEffects({ now });
  const receipts = () => new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), now, payable: effects });
  const returns = () => new PurchaseReturnService<DatabaseTransaction>({ backend: postgresPurchaseReturnBackend(database, ledger), now });
  const ctx = (scope: PurchaseScope, actorId: string, access: EffectiveAccess): PurchaseActorContext => ({ scope, actorId, access, businessUnitIds: [], audit: async () => undefined });

  async function company(scope: EstoqueScope): Promise<Company> {
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste:o15b')`, [scope.tenantId, scope.companyId]);
    const supplier = randomUUID();
    const copo = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Fornecedor SINTETICO', 'cnpj', '11444777000161', 'o15b', 'o15b', 'o15b')`, [supplier, scope.tenantId, scope.companyId]);
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id)
      VALUES ($1, $2, $3, 'produto', 'Copo SINTETICO', 'COPO-O15B', 10.00, 'dono')`, [copo, scope.tenantId, scope.companyId]);
    await database.withTenantScope(scope, (tx: DatabaseTransaction) => provisionFinanceDefaults(tx, scope));
    const main = (await database.withTenantScope(scope, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, scope, 'teste', null))).id;
    return { scope, supplier, copo, location: main, other: await location(scope, 'OUTRO-O15B') };
  }

  /** Recebimento manual SEM pedido confirmado: 24 copos a `unitPriceCents` cada. */
  async function received(c: Company, unitPriceCents: number) {
    const who = ctx(c.scope, 'comprador-o15b', COMPRADOR);
    const service = receipts();
    const { receipt } = await service.start(who, { purchaseOrderId: null, supplierPartyId: c.supplier, locationId: c.location }, KEY('inicio'));
    await service.setLines(who, receipt.id, [{ orderLineId: null, productId: c.copo, qtyMilli: 24_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents,
      discountCents: 0, ipiCents: 0, icmsStCents: 0 }], receipt.version);
    const preview = await service.preview(who, receipt.id);
    return (await service.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: KEY('confirma'), acceptedDivergenceIds: preview.pendingDivergenceIds })).receipt;
  }

  const devolve = async (c: Company, who: PurchaseActorContext, receiptId: string, lines: Array<{ receiptLineId: string; qtyMilli: number }>, key = KEY('devolucao')) => {
    const preview = await returns().preview(ctx(c.scope, 'conferente-o15b', CONFERENTE), { receiptId, lines });
    return returns().confirm(who, { receiptId, lines, previewHash: preview.previewHash, idempotencyKey: key });
  };
  const returnRows = (c: Company) => countRows(c.scope, 'SELECT count(*)::int AS n FROM public.purchase_returns WHERE tenant_id = $1 AND company_id = $2', [c.scope.tenantId, c.scope.companyId]);

  it('R4-B-02: contagem cega no depósito do recebimento — o Financeiro recebe 409 INVENTORY_COUNT_IN_PROGRESS (nada gravado); quem aprova devolve; a repetição de antes volta sem o valor', async () => {
    const c = await company(scopes[1]!);
    const receipt = await received(c, 500);
    const lines = [{ receiptLineId: receipt.lines[0]!.id, qtyMilli: 1_000 }];
    const financeiro = ctx(c.scope, 'financeiro-o15b', FINANCEIRO);
    const firstPreview = await returns().preview(financeiro, { receiptId: receipt.id, lines });
    const earlierBody = { receiptId: receipt.id, lines, previewHash: firstPreview.previewHash, idempotencyKey: KEY('antes') };
    const earlier = await returns().confirm(financeiro, earlierBody);
    expect(earlier.purchaseReturn).toMatchObject({ valueCents: 500 });

    const { count } = await counts.open(countCtx(c.scope, 'estoquista-o15b'), { locationId: c.location, blind: true, productIds: [c.copo] }, KEY('abre'), TODA_A_EMPRESA);
    const before = await database.withTenantScope(c.scope, (tx: LedgerSqlClient) => ledger.position(tx, c.scope, c.copo));
    const refused = await errorOf(devolve(c, financeiro, receipt.id, lines));
    expect(refused).toMatchObject({ code: 'INVENTORY_COUNT_IN_PROGRESS', statusCode: 409, details: { locationId: c.location.toLowerCase(), productIds: [c.copo.toLowerCase()], blindCount: true } });
    expect(refused?.message).toMatch(/devolução/u);
    expect(JSON.stringify(refused?.details)).not.toMatch(/23000|availableQtyMilli/u);
    expect(await returnRows(c)).toBe(1);
    expect(await database.withTenantScope(c.scope, (tx: LedgerSqlClient) => ledger.position(tx, c.scope, c.copo))).toEqual(before);

    // A repetição (mesma chave e corpo) da devolução feita antes da contagem: a gravada (nada novo), sem o valor para o Financeiro.
    const again = await returns().confirm(financeiro, earlierBody);
    expect(again).toMatchObject({ replayed: true, purchaseReturn: { id: earlier.purchaseReturn.id, blindCount: true } });
    expect((again.purchaseReturn as unknown as Record<string, unknown>).valueCents).toBeUndefined();
    expect(await returnRows(c)).toBe(1);

    // Quem aprova inventário devolve durante a contagem (é quem confere a diferença).
    const approved = await devolve(c, ctx(c.scope, 'conferente-o15b', CONFERENTE), receipt.id, lines);
    expect(approved).toMatchObject({ replayed: false, purchaseReturn: { status: 'confirmada', valueCents: 500 } });
    expect(await returnRows(c)).toBe(2);
    await counts.cancel(countCtx(c.scope, 'gerente-o15b'), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
  });

  it('hipótese (c) medida e fechada: o valor da devolução é o valor em estoque da empresa; com contagem em OUTRO depósito, o Financeiro não recebe os números', async () => {
    const c = await company(scopes[2]!);
    const expensive = await received(c, 500); // 24 copos, R$ 120,00
    await received(c, 100); // 24 copos, R$ 24,00 → 48 copos valendo R$ 144,00
    await database.withTenantScope(c.scope, (tx: LedgerSqlClient) => ledger.post(tx, c.scope, 'vendedor-o15b', [{ kind: 'output', productId: c.copo, locationId: c.location,
      lotId: null, qtyMilli: 47_500, origin: { kind: 'estoque_manual', id: KEY('saida'), lineId: c.copo }, effectKey: KEY('saida'), reason: 'Saída SINTETICO' }]));
    const position = await database.withTenantScope(c.scope, (tx: LedgerSqlClient) => ledger.position(tx, c.scope, c.copo));
    expect(position).toMatchObject({ qtyMilli: 500, valueCents: 150 });

    const { count } = await counts.open(countCtx(c.scope, 'estoquista-o15b'), { locationId: c.other, blind: true, productIds: [c.copo] }, KEY('abre-outro'), TODA_A_EMPRESA);
    const lines = [{ receiptLineId: expensive.lines[0]!.id, qtyMilli: 500 }];
    const done = await devolve(c, ctx(c.scope, 'financeiro-o15b', FINANCEIRO), expensive.id, lines);
    const shown = done.purchaseReturn as unknown as Record<string, unknown> & { id: string; lines: Array<Record<string, unknown>> };
    expect(shown).toMatchObject({ status: 'confirmada', blindCount: true, lines: [{ qtyMilli: 500, blindCount: true }] });
    for (const field of ['valueCents', 'costDifferenceCents', 'abatedCents', 'supplierCreditCents']) expect(shown[field], field).toBeUndefined();
    expect(shown.lines[0]!.valueCents).toBeUndefined();
    const listed = await returns().list(ctx(c.scope, 'financeiro-o15b', FINANCEIRO), { receiptId: expensive.id });
    expect((listed.items[0] as unknown as Record<string, unknown>).valueCents).toBeUndefined();

    // Quem aprova inventário lê: o valor efetivo (R$ 1,50) é exatamente o que a empresa tinha em estoque; a diferença (R$ 1,00)
    // é o que faltou para o custo da entrada (R$ 2,50). Era isso que o 201 revelava a quem conta.
    const seen = await returns().get(ctx(c.scope, 'conferente-o15b', CONFERENTE), shown.id);
    expect(seen).toMatchObject({ valueCents: 150, costDifferenceCents: 100, lines: [{ valueCents: 150, costDifferenceCents: 100 }] });
    expect(seen.valueCents).toBe(position.valueCents);
    await counts.cancel(countCtx(c.scope, 'gerente-o15b'), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
    expect(await returns().get(ctx(c.scope, 'financeiro-o15b', FINANCEIRO), shown.id)).toMatchObject({ valueCents: 150 });
  });

  it('nenhuma transação parada no servidor', async () => {
    const rows = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND pid <> pg_backend_pid()");
    expect(rows.rows).toEqual([{ n: 0 }]);
  });
});
