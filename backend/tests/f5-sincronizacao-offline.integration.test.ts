import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { OfflineSyncService, postgresOfflineSyncBackend } from '../api/src/pos/offline-sync/index.js';
import { SaleV2Service, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies, createCatalogProduct, createKitComponent } from './helpers/f5-estoque-integracao.js';
import { runDownAutocommitEachStatement, runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { OfflineSaleInput } from '../api/src/pos/offline-sync/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-D6 no Postgres REAL (banco descartável dz23_f5_d6, todas as migrações + a 20261213001000; dz23_app com RLS forçado):
 *   - migração: tabelas, RLS ENABLE + FORCE, privilégios mínimos, ciclo up → down → up numa transação desfeita; o down recusa com
 *     aparelho/venda offline gravados (em transação, comando a comando e em autocommit);
 *   - duas abas sincronizando a MESMA fila ao mesmo tempo (duas conexões) = 1 venda, 1 linha offline, 1 movimento de estoque;
 *   - pos_sales.sold_at gravado (o soldAt do aparelho); a venda entra no turno que ela traz;
 *   - sem saldo: SAVEPOINT em volta do razão → venda com TODOS os itens pendentes, nada negativo, nenhuma saída; "baixar agora"
 *     depois da entrada baixa pelo custo médio do momento;
 *   - recusada guardada (corpo sem cartão; o CHECK do banco recusa número de cartão no payload); só-inserção (UPDATE do corpo e
 *     DELETE recusados) e empresa B não vê nada da A;
 *   - guarda REAL ligada no backend Postgres do turno: aparelho com fila recusa o fechamento; forçar fecha e a venda que chega depois
 *     entra como late_sync com o evento venda_apos_fechamento (o fechamento gravado não muda).
 * Dados SINTETICOS; nenhuma transação fica aberta.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const UP = readSql(new URL('20261213001000_f5_sincronizacao_offline.sql', scriptsDir));
const DOWN = readSql(new URL('down/20261213001000_f5_sincronizacao_offline.sql', scriptsDir));

async function failure(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; message?: string; details?: Record<string, unknown> }> {
  return promise.then(() => { throw new Error('esperava erro'); }, (error: { code?: string; statusCode?: number; message?: string }) => error);
}

describeWithDatabase('F5-D6: venda offline do PDV no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let sync: OfflineSyncService<DatabaseTransaction>;
  let sales: SaleV2Service<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let ledger: StockLedgerService<DatabaseTransaction>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  const products = { caneta: '', raro: '' };
  let terminal = '';

  const scopeOf = (scope: EstoqueScope) => ({ ...scope, businessUnitIds: [] as string[] });
  const ctx = (scope: EstoqueScope, actorId = 'caixa-1', extra: Partial<SaleV2ActorContext> = {}): SaleV2ActorContext => ({
    scope: scopeOf(scope), actorId, ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined, ...extra,
  });
  const shiftCtx = (scope: EstoqueScope, actorId = 'caixa-1'): PosActorContext => ({ scope: scopeOf(scope), actorId, ownerOnly: false, foreignShift: 'not_found' });
  const key = (label: string) => `d6-${label}-${randomUUID()}`;

  async function rows<T = Record<string, unknown>>(scope: EstoqueScope, text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, scope);
    await admin.query("SELECT set_config('dz23.business_unit_ids', '', false)");
    return (await admin.query(text, params)).rows as T[];
  }

  async function entry(scope: EstoqueScope, productId: string, qtyMilli: number, valueCents: number): Promise<void> {
    await database.withTenantScope(scopeOf(scope), async (tx) => {
      const location = await ledger.resolveDefaultSalesLocation(tx, scopeOf(scope), 'estoquista-1', null);
      await ledger.post(tx, scopeOf(scope), 'estoquista-1', [{
        kind: 'entry', productId, locationId: location.id, lotId: null, qtyMilli, valueCents,
        origin: { kind: 'teste_d6', id: randomUUID(), lineId: productId }, effectKey: `d6-entrada:${randomUUID()}`, reason: 'Entrada SINTETICO',
      }]);
    });
  }

  async function newTerminal(scope: EstoqueScope, code: string): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, $4, $5, 'teste:f5d6', 'teste:f5d6')`, [id, scope.tenantId, scope.companyId, `Terminal ${code} SINTETICO`, `${code}-${id.slice(0, 6).toUpperCase()}`]);
    return id;
  }

  async function setOffline(scope: EstoqueScope, enabled: boolean): Promise<void> {
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, created_by) VALUES ($1, $2, $3, 'teste:f5d6')
      ON CONFLICT (tenant_id, company_id) DO UPDATE SET offline_sales_enabled = EXCLUDED.offline_sales_enabled, updated_by = 'teste:f5d6'`, [scope.tenantId, scope.companyId, enabled]);
  }

  async function openShift(scope: EstoqueScope, terminalId: string, actorId = 'caixa-1'): Promise<string> {
    await adminCompanyScope(admin, scope);
    await admin.query("UPDATE public.pos_cash_registers SET status = 'fechado', closed_at = now() WHERE terminal_id = $1 AND status IN ('aberto', 'fechando')", [terminalId]);
    return (await shifts.open(shiftCtx(scope, actorId), { terminalId, initialAmountCents: 10000, operator: `Operador ${actorId}` }, key('abrir'))).shift.id;
  }

  async function freshDevice(scope: EstoqueScope, terminalId: string): Promise<string> {
    const deviceId = randomUUID();
    await sync.registerDevice(ctx(scope), { deviceId, terminalId });
    return deviceId;
  }

  async function quiet(scope: EstoqueScope, deviceId: string, terminalId: string): Promise<void> {
    await sync.heartbeat(ctx(scope), deviceId, { terminalId, pendingCount: 0, oldestSoldAt: null });
  }

  const sale = (deviceId: string, shiftId: string, extra: Partial<OfflineSaleInput> = {}): OfflineSaleInput => ({
    deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId,
    items: [{ productId: products.caneta, qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0, name: 'Caneta SINTETICO' }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: 6000 }], changeCents: 1000, offline: { soldAt: new Date().toISOString() }, ...extra,
  });

  async function companyStock(scope: EstoqueScope, productId: string) {
    const [row] = await rows<{ stock: string; value: string }>(scope, 'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE product_id = $1', [productId]);
    return row ?? { stock: '0.000', value: '0' };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    sync = new OfflineSyncService(postgresOfflineSyncBackend(database));
    sales = new SaleV2Service(postgresSaleV2Backend(database));
    shifts = new ShiftService(postgresShiftBackend(database));
    ledger = new StockLedgerService(new PostgresStockLedgerRepository());
    const created = await createTenantWithCompanies(admin, 'f5d6', 2);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    products.caneta = await createCatalogProduct(admin, A, { name: 'Caneta', salePrice: '33.33', costPrice: '10.00' });
    products.raro = await createCatalogProduct(admin, A, { name: 'Peça rara', salePrice: '20.00', costPrice: '8.00' });
    await entry(A, products.caneta, 100_000, 1_000_000);
    terminal = await newTerminal(A, 'D6A');
    await setOffline(A, true);
  }, 120_000);

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    if (tenantId) {
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  /* ------------------------------------------------------------------------------------------------
   * Migração 20261213001000
   * ---------------------------------------------------------------------------------------------- */

  const objects = async () => (await admin.query<{ n: number }>(`SELECT
      (SELECT count(*) FROM pg_catalog.pg_class WHERE oid IN (pg_catalog.to_regclass('public.pos_devices'), pg_catalog.to_regclass('public.pos_offline_sales'))
         AND relrowsecurity AND relforcerowsecurity)
    + (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pos_sales' AND column_name = 'sold_at') AS n`)).rows[0]!.n;

  it('migração: tabelas com RLS ENABLE + FORCE, sold_at, privilégios mínimos; ciclo up → down → up numa transação desfeita', async () => {
    expect(Number(await objects())).toBe(3);
    const privileges = await admin.query<{ d: boolean; u: boolean; s: boolean }>(`SELECT has_table_privilege('dz23_app', 'public.pos_offline_sales', 'DELETE') AS d,
      has_column_privilege('dz23_app', 'public.pos_offline_sales', 'payload', 'UPDATE') AS u, has_table_privilege('dz23_app', 'public.pos_offline_sales', 'SELECT') AS s`);
    expect(privileges.rows[0]).toEqual({ d: false, u: false, s: true });
    await admin.query('BEGIN');
    try {
      // Dados de outros casos deste banco ficam fora do ciclo: a transação desfeita apaga e devolve tudo.
      await admin.query('ALTER TABLE public.pos_offline_sales DISABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.pos_devices DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.pos_offline_sales');
      await admin.query('DELETE FROM public.pos_devices');
      await admin.query('ALTER TABLE public.pos_sales NO FORCE ROW LEVEL SECURITY');
      await admin.query('UPDATE public.pos_sales SET sold_at = NULL WHERE sold_at IS NOT NULL');
      await admin.query('ALTER TABLE public.pos_sales FORCE ROW LEVEL SECURITY');
      await admin.query(DOWN);
      expect(Number(await objects())).toBe(0);
      await admin.query(UP);
      expect(Number(await objects())).toBe(3);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(Number(await objects())).toBe(3);
  });

  /* ------------------------------------------------------------------------------------------------
   * Sincronização
   * ---------------------------------------------------------------------------------------------- */

  it('duas abas sincronizando a mesma fila ao mesmo tempo = 1 venda (uma linha offline, um movimento, um financeiro)', async () => {
    const shiftId = await openShift(A, terminal);
    const deviceId = await freshDevice(A, terminal);
    const queue = [sale(deviceId, shiftId), sale(deviceId, shiftId)];
    // Duas abas, cada uma com a fila inteira, enviando ao mesmo tempo (duas conexões), cada venda duas vezes.
    const tab = async () => { const out = []; for (const item of queue) out.push(await sync.submit(ctx(A), deviceId, item)); return out; };
    const [one, two] = await Promise.all([tab(), tab()]);
    for (const [index, item] of queue.entries()) {
      expect(one[index]!.saleId).toBe(two[index]!.saleId);
      expect([one[index]!.replayed, two[index]!.replayed].filter((replayed) => !replayed)).toHaveLength(1);
      const offline = await rows(A, 'SELECT id FROM public.pos_offline_sales WHERE device_id = $1 AND client_sale_id = $2', [deviceId, item.clientSaleId]);
      expect(offline).toHaveLength(1);
      expect(await rows(A, "SELECT id FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_venda' AND origin_id = $1", [one[index]!.saleId])).toHaveLength(1);
      expect(await rows(A, 'SELECT id FROM public.pos_finance_ledger_entries WHERE sale_id = $1', [one[index]!.saleId])).toHaveLength(1);
    }
    await quiet(A, deviceId, terminal);
  }, 120_000);

  it('pos_sales.sold_at gravado com o soldAt do aparelho; created_at = recebimento; a venda entra no turno que ela traz', async () => {
    const shiftId = await openShift(A, terminal);
    const deviceId = await freshDevice(A, terminal);
    const soldAt = new Date(Date.now() - 60_000).toISOString();
    const result = await sync.submit(ctx(A), deviceId, sale(deviceId, shiftId, { offline: { soldAt } }));
    expect(result).toMatchObject({ state: 'aceita', conflicts: [] });
    const [row] = await rows<{ sold: string; created: string; turno: string; terminal: string }>(A,
      'SELECT sold_at AS sold, created_at AS created, register_id::text AS turno, terminal_id::text AS terminal FROM public.pos_sales WHERE id = $1', [result.saleId]);
    expect(new Date(row!.sold).toISOString()).toBe(soldAt);
    expect(new Date(row!.created).getTime()).toBeGreaterThan(Date.parse(soldAt));
    expect(row).toMatchObject({ turno: shiftId, terminal });
    // A venda online não tem sold_at.
    const online = await sales.finalize(ctx(A), { deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId, items: [{ productId: products.caneta, qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0 }], discountCents: 0, payments: [{ method: 'pix', amountCents: 3333 }], changeCents: 0 });
    expect(await rows(A, 'SELECT sold_at FROM public.pos_sales WHERE id = $1', [online.id])).toEqual([{ sold_at: null }]);
    await quiet(A, deviceId, terminal);
  });

  it('PEND-330: o kit vendido sem internet guarda a composição; o que ficou pendente guarda a composição que saiu de fato', async () => {
    const shiftId = await openShift(A, terminal);
    const deviceId = await freshDevice(A, terminal);
    const [kit, part, other] = [await createCatalogProduct(admin, A, { name: 'Kit 330', type: 'kit', salePrice: '20.00' }), await createCatalogProduct(admin, A, { name: 'Parte 330' }), await createCatalogProduct(admin, A, { name: 'Outra parte 330' })];
    await createKitComponent(admin, A, kit, part, '2.0000');
    const sell = () => sync.submit(ctx(A), deviceId, sale(deviceId, shiftId, { items: [{ productId: kit, qtyMilli: 1000, unitPriceCents: 2000, discountCents: 0, name: 'Kit 330 SINTETICO' }], payments: [{ method: 'pix', amountCents: 2000 }], changeCents: 0 }));
    const composition = async (id: string | null) => (await rows<{ kit: unknown }>(A, 'SELECT kit_components AS kit FROM public.pos_sale_items WHERE sale_id = $1', [id]))[0]!.kit;
    await entry(A, part, 2_000, 2_000);
    const taken = await sell();
    expect(await composition(taken.saleId)).toEqual([{ productId: part, factor4: 20_000 }]);

    const waiting = await sell();
    expect(waiting).toMatchObject({ state: 'pendencia_estoque' });
    await createKitComponent(admin, A, kit, other, '1.0000', 1);
    await entry(A, part, 2_000, 2_000);
    await entry(A, other, 1_000, 500);
    const preview = await sync.resolvePreview(ctx(A), waiting.offlineSaleId);
    await sync.resolvePending(ctx(A), waiting.offlineSaleId, { kind: 'baixar_agora' }, preview.stockNowPreviewHash!);
    expect(await composition(waiting.saleId)).toEqual(expect.arrayContaining([{ productId: part, factor4: 20_000 }, { productId: other, factor4: 10_000 }]));
    expect(await composition(taken.saleId), 'a venda que já tinha saído não muda').toEqual([{ productId: part, factor4: 20_000 }]);
    await quiet(A, deviceId, terminal);
  });

  it('sem saldo: SAVEPOINT → todos os itens pendentes, nada negativo, nenhuma saída; "baixar agora" depois da entrada usa o custo do momento', async () => {
    const shiftId = await openShift(A, terminal);
    const deviceId = await freshDevice(A, terminal);
    const canetaBefore = await companyStock(A, products.caneta);
    const result = await sync.submit(ctx(A), deviceId, sale(deviceId, shiftId, {
      items: [{ productId: products.caneta, qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0, name: 'Caneta SINTETICO' },
        { productId: products.raro, qtyMilli: 2000, unitPriceCents: 2000, discountCents: 0, name: 'Peça rara SINTETICO' }],
      payments: [{ method: 'pix', amountCents: 7333 }], changeCents: 0,
    }));
    expect(result).toMatchObject({ state: 'pendencia_estoque', conflicts: [expect.objectContaining({ kind: 'estoque' })] });
    expect(await rows(A, 'SELECT stock_pending FROM public.pos_sale_items WHERE sale_id = $1 ORDER BY id', [result.saleId])).toEqual([{ stock_pending: true }, { stock_pending: true }]);
    expect(await rows(A, "SELECT id FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_venda' AND origin_id = $1", [result.saleId])).toEqual([]);
    expect(await companyStock(A, products.caneta)).toEqual(canetaBefore);
    expect(await rows(A, 'SELECT count(*)::int AS n FROM public.inventory_location_balances WHERE on_hand < 0')).toEqual([{ n: 0 }]);
    // O saldo chegou (custo 9,00 por unidade): baixar agora pelo custo médio do momento.
    await entry(A, products.raro, 5_000, 45_000);
    const preview = await sync.resolvePreview(ctx(A), result.offlineSaleId);
    expect(await failure(sync.resolvePending(ctx(A), result.offlineSaleId, { kind: 'baixar_agora' }, 'f'.repeat(64)))).toMatchObject({ code: 'POS_OFFLINE_PREVIEW_STALE' });
    await sync.resolvePending(ctx(A), result.offlineSaleId, { kind: 'baixar_agora' }, preview.stockNowPreviewHash!);
    const movements = await rows<{ product: string; qty: string; value: string }>(A, `SELECT product_id::text AS product, quantity::text AS qty, value_cents::text AS value
      FROM public.inventory_stock_movements WHERE origin_kind = 'pdv_venda' AND origin_id = $1 ORDER BY product_id`, [result.saleId]);
    expect(movements).toEqual(expect.arrayContaining([
      { product: products.raro, qty: '-2.000', value: '-18000' },
      { product: products.caneta, qty: '-1.000', value: '-10000' },
    ]));
    expect(await rows(A, 'SELECT bool_or(stock_pending) AS pending FROM public.pos_sale_items WHERE sale_id = $1', [result.saleId])).toEqual([{ pending: false }]);
    const [offline] = await rows<{ state: string; resolution: string }>(A, 'SELECT state, resolution FROM public.pos_offline_sales WHERE id = $1', [result.offlineSaleId]);
    expect(offline).toEqual({ state: 'aceita', resolution: 'baixada' });
    await quiet(A, deviceId, terminal);
  });

  it('recusada guardada (cartão); o banco recusa número de cartão no corpo; só-inserção (UPDATE do corpo e DELETE recusados); empresa B não vê', async () => {
    const shiftId = await openShift(A, terminal);
    const deviceId = await freshDevice(A, terminal);
    const result = await sync.submit(ctx(A), deviceId, sale(deviceId, shiftId, { payments: [{ method: 'credito', amountCents: 5000 }], changeCents: 0 }));
    expect(result).toMatchObject({ state: 'recusada', saleId: null, reason: { code: 'POS_OFFLINE_CARD_NOT_ALLOWED' } });
    const [stored] = await rows<{ payload: { payments: unknown[] }; reason: string }>(A, 'SELECT payload, reason_code AS reason FROM public.pos_offline_sales WHERE id = $1', [result.offlineSaleId]);
    expect(stored).toMatchObject({ reason: 'POS_OFFLINE_CARD_NOT_ALLOWED', payload: { payments: [{ method: 'credito', amountCents: 5000 }] } });
    // dz23_app não tem UPDATE no que chegou (só nas colunas da resolução): a escrita é recusada pelo privilégio.
    expect(await failure(database.withTenantScope(scopeOf(A), (tx) => tx.execute(sql`UPDATE public.pos_offline_sales SET reason_message = 'mudado' WHERE id = ${result.offlineSaleId}::uuid`))))
      .toMatchObject({ cause: { code: '42501' } });
    await adminCompanyScope(admin, A);
    await expect(admin.query("UPDATE public.pos_offline_sales SET payload = '{}'::jsonb WHERE id = $1", [result.offlineSaleId])).rejects.toMatchObject({ message: 'POS_OFFLINE_SALE_IMMUTABLE' });
    await expect(admin.query('DELETE FROM public.pos_offline_sales WHERE id = $1', [result.offlineSaleId])).rejects.toMatchObject({ message: 'POS_OFFLINE_SALE_NO_DELETE' });
    await expect(admin.query(`INSERT INTO public.pos_offline_sales (tenant_id, company_id, device_id, client_sale_id, fingerprint, sold_at, state, reason_code, payload, created_by)
      VALUES ($1, $2, $3, $4, $5, now(), 'recusada', 'POS_OFFLINE_CARD_NOT_ALLOWED', $6::jsonb, 'teste')`,
    [A.tenantId, A.companyId, deviceId, randomUUID(), 'a'.repeat(64), JSON.stringify({ observations: 'cartão 4111 1111 1111 1111' })])).rejects.toMatchObject({ message: expect.stringContaining('pos_offline_sales_payload_check') });
    // Empresa B (dz23_app com RLS): não vê a venda offline nem o aparelho da A.
    const seenByB = await database.withTenantScope(scopeOf(B), async (tx) => {
      const offline = await tx.execute(sql`SELECT count(*)::int AS n FROM public.pos_offline_sales`);
      const devices = await tx.execute(sql`SELECT count(*)::int AS n FROM public.pos_devices`);
      return [(offline.rows[0] as { n: number }).n, (devices.rows[0] as { n: number }).n];
    });
    expect(seenByB).toEqual([0, 0]);
    await quiet(A, deviceId, terminal);
  });

  it('FIX-O6 A-04: UPDATE direto sem ator (deactivated_by / resolved_by NULL) é recusado pelo CHECK (23514); nada muda', async () => {
    const shiftId = await openShift(A, terminal);
    const deviceId = await freshDevice(A, terminal);
    const semSaldo = await createCatalogProduct(admin, A, { name: 'Sem saldo A-04', salePrice: '20.00', costPrice: '8.00' });
    const pending = await sync.submit(ctx(A), deviceId, sale(deviceId, shiftId, {
      items: [{ productId: semSaldo, qtyMilli: 1000, unitPriceCents: 2000, discountCents: 0, name: 'Sem saldo SINTETICO' }],
      payments: [{ method: 'pix', amountCents: 2000 }], changeCents: 0,
    }));
    expect(pending).toMatchObject({ state: 'pendencia_estoque' });
    await quiet(A, deviceId, terminal);
    await adminCompanyScope(admin, A);
    // Em transação desfeita: se o CHECK deixasse passar (o defeito), nada fica gravado.
    for (const [statement, params, constraint] of [
      ['UPDATE public.pos_devices SET active = false, deactivated_at = now(), deactivated_by = NULL WHERE device_id = $1', [deviceId], 'pos_devices_deactivation_check'],
      ["UPDATE public.pos_offline_sales SET resolution = 'estornada', resolved_at = now(), resolved_by = NULL WHERE id = $1", [pending.offlineSaleId], 'pos_offline_sales_resolution_check'],
    ] as const) {
      await admin.query('BEGIN');
      try {
        await expect(admin.query(statement, [...params]), constraint).rejects.toMatchObject({ code: '23514', constraint });
      } finally {
        await admin.query('ROLLBACK');
      }
    }
    expect(await rows(A, 'SELECT active, deactivated_by FROM public.pos_devices WHERE device_id = $1', [deviceId])).toEqual([{ active: true, deactivated_by: null }]);
    expect(await rows(A, 'SELECT resolution, resolved_by FROM public.pos_offline_sales WHERE id = $1', [pending.offlineSaleId])).toEqual([{ resolution: null, resolved_by: null }]);
  });

  /* ------------------------------------------------------------------------------------------------
   * Guarda do fechamento e late_sync
   * ---------------------------------------------------------------------------------------------- */

  it('guarda real: aparelho com fila recusa o fechamento; forçar fecha; a venda que chega depois entra como late_sync sem mudar o fechamento', async () => {
    // Terminal próprio: só o aparelho deste caso conta na guarda.
    const own = await newTerminal(A, 'D6G');
    const shiftId = await openShift(A, own);
    const deviceId = await freshDevice(A, own);
    await sync.heartbeat(ctx(A), deviceId, { terminalId: own, pendingCount: 1, oldestSoldAt: new Date().toISOString() });
    const preview = await shifts.closingPreview(shiftCtx(A), shiftId);
    expect(preview.guard).toMatchObject({ allowed: false, devices: [expect.objectContaining({ deviceId, pendingCount: 1 })] });
    const informed = preview.lines.map((line) => ({ method: line.method, informedCents: line.expectedCents ?? 0 }));
    expect(await failure(shifts.close(shiftCtx(A), shiftId, { informed, previewHash: preview.previewHash, idempotencyKey: key('fechar') })))
      .toMatchObject({ code: 'POS_SHIFT_HAS_PENDING_SYNC', statusCode: 409 });
    await shifts.forceClose(shiftCtx(A, 'gerente-1'), shiftId, { reason: 'Tablet sem bateria, vendas conferidas', previewHash: preview.forceClosePreviewHash, idempotencyKey: key('forcar'), informed });
    const closingBefore = await rows(A, 'SELECT closing_seq, method, expected_cents::text AS e, informed_cents::text AS i FROM public.pos_shift_closing_lines WHERE register_id = $1 ORDER BY closing_seq, method', [shiftId]);
    const late = await sync.submit(ctx(A), deviceId, sale(deviceId, shiftId, { terminalId: own, offline: { soldAt: new Date(Date.now() - 120_000).toISOString() } }));
    expect(late).toMatchObject({ state: 'aceita', lateSync: true });
    const events = await rows<{ type: string; payload: { vendaId: string; esperadoRecalculado: unknown[] } }>(A,
      "SELECT event_type AS type, payload FROM public.pos_shift_events WHERE register_id = $1 AND event_type = 'venda_apos_fechamento'", [shiftId]);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload.vendaId).toBe(late.saleId);
    expect(events[0]!.payload.esperadoRecalculado).toEqual(expect.arrayContaining([expect.objectContaining({ forma: 'dinheiro' })]));
    expect(await rows(A, 'SELECT closing_seq, method, expected_cents::text AS e, informed_cents::text AS i FROM public.pos_shift_closing_lines WHERE register_id = $1 ORDER BY closing_seq, method', [shiftId])).toEqual(closingBefore);
    const [shift] = await rows<{ status: string }>(A, 'SELECT status FROM public.pos_cash_registers WHERE id = $1', [shiftId]);
    expect(shift!.status).toBe('fechado');
    await quiet(A, deviceId, own);
  });

  it('empresa com offline desligado: a guarda libera e a venda offline é recusada (guardada)', async () => {
    const shiftId = await openShift(A, terminal);
    const deviceId = await freshDevice(A, terminal);
    await sync.heartbeat(ctx(A), deviceId, { terminalId: terminal, pendingCount: 3, oldestSoldAt: new Date().toISOString() });
    await setOffline(A, false);
    try {
      expect((await shifts.closingPreview(shiftCtx(A), shiftId)).guard).toEqual({ allowed: true, devices: [] });
      const refused = await sync.submit(ctx(A), deviceId, sale(deviceId, shiftId));
      expect(refused).toMatchObject({ state: 'recusada', reason: { code: 'POS_OFFLINE_DISABLED' } });
    } finally {
      await setOffline(A, true);
      await quiet(A, deviceId, terminal);
    }
  });

  /* ------------------------------------------------------------------------------------------------
   * Down com dados e nenhuma transação aberta
   * ---------------------------------------------------------------------------------------------- */

  it('down recusa com aparelho e venda offline gravados (em transação, comando a comando e em autocommit) e nada muda', async () => {
    await admin.query('BEGIN');
    try {
      await expect(admin.query(DOWN)).rejects.toMatchObject({ message: expect.stringContaining('DZ23_F5_SINCRONIZACAO_OFFLINE_DOWN_COM_DADOS') });
    } finally {
      await admin.query('ROLLBACK');
    }
    const outside = await runDownStatementByStatement(admin, DOWN);
    expect(outside).toMatchObject({ code: 'P0001', message: 'DZ23_F5_SINCRONIZACAO_OFFLINE_DOWN_NOT_IN_TRANSACTION' });
    const errors = await runDownAutocommitEachStatement(admin, DOWN);
    expect(errors.map((error) => error.message)).toEqual(['DZ23_F5_SINCRONIZACAO_OFFLINE_DOWN_NOT_IN_TRANSACTION']);
    expect(Number(await objects())).toBe(3);
  });

  it('nenhuma transação deste arquivo ficou aberta no servidor', async () => {
    const result = await admin.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND pid <> pg_catalog.pg_backend_pid()`);
    expect(result.rows[0]).toEqual({ n: 0 });
  });
});
