import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { OfflineSyncService, postgresOfflineSyncBackend } from '../api/src/pos/offline-sync/index.js';
import { ReceiptService, postgresReceiptReader } from '../api/src/pos/receipt/index.js';
import { SaleV2Service, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { cleanupTenant } from './helpers/f6-risco-limpeza.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { OfflineSaleInput } from '../api/src/pos/offline-sync/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-F6-RISCO (item a): registro do aparelho, subida da venda sem internet e comprovante do caixa, no Postgres real e com duas
 * conexões. A trilha roda dentro da transação, com as travas seguras: a primeira operação para nela até a segunda esperar a trava (vista
 * em pg_locks) ou terminar. Dados SINTETICO.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
type Outcome<T> = { ok: true; value: T } | { ok: false; code: string };

describeWithDatabase('FIX-F6-RISCO: aparelho, venda sem internet e comprovante em corrida (PostgreSQL, duas conexões)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let sync: OfflineSyncService<DatabaseTransaction>;
  let sales: SaleV2Service<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let receipts: ReceiptService<DatabaseTransaction>;
  const ledger = new StockLedgerService(new PostgresStockLedgerRepository());
  let tenantId = '';
  let A: EstoqueScope;
  let terminal = '';
  let other = '';
  let shiftId = '';
  let pen = '';

  const scope = () => ({ ...A, businessUnitIds: [] as string[] });
  const ctx = (audit: SaleV2ActorContext['audit'] = async () => undefined): SaleV2ActorContext => ({ scope: scope(), actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found', audit });
  const viewer = { access: { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: PRESET_PROFILES.dono.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all' as const, costCenterIds: 'all' as const } } };
  const outcome = <T>(work: Promise<T>): Promise<Outcome<T>> => work.then((value) => ({ ok: true as const, value }),
    (error: { code?: string; message?: string }) => ({ ok: false as const, code: String(error.code ?? error.message) }));

  async function rows<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, A);
    return (await admin.query(text, params)).rows as T[];
  }
  const waiting = async () => (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_stat_activity AS a ON a.pid = l.pid
    WHERE NOT l.granted AND a.datname = pg_catalog.current_database()`))[0]!.n > 0;

  /** `first` recebe a trilha que a segura aberta; `second` começa e espera a trava ou termina; `first` confirma. */
  async function race<X, Y>(first: (audit: SaleV2ActorContext['audit']) => Promise<X>, second: () => Promise<Y>): Promise<[Outcome<X>, Outcome<Y>]> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const ready = new Promise<void>((resolve) => { reached = resolve; });
    const a = outcome(first(async () => { reached(); await gate; }));
    await Promise.race([ready, a]);
    let finished = false;
    const b = outcome(second()).then((value) => { finished = true; return value; });
    const limit = Date.now() + 10_000;
    while (!finished && Date.now() < limit && !(await waiting())) await new Promise((resolve) => { setTimeout(resolve, 20); });
    release();
    return Promise.all([a, b]);
  }

  async function newTerminal(code: string): Promise<string> {
    const id = randomUUID();
    await rows(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, 'teste', 'teste')`,
      [id, A.tenantId, A.companyId, `Terminal ${code} SINTETICO`, `${code}-${id.slice(0, 6).toUpperCase()}`]);
    return id;
  }
  async function entry(productId: string, qtyMilli: number, valueCents: number): Promise<void> {
    await database.withTenantScope(scope(), async (tx) => {
      const location = await ledger.resolveDefaultSalesLocation(tx, scope(), 'dono', null);
      await ledger.post(tx, scope(), 'dono', [{ kind: 'entry', productId, locationId: location.id, lotId: null, qtyMilli, valueCents,
        origin: { kind: 'teste', id: randomUUID(), lineId: productId }, effectKey: `risco:${randomUUID()}`, reason: 'Entrada SINTETICO' }]);
    });
  }
  const stockOf = async (productId: string) => (await rows<{ stock: string }>('SELECT stock::text AS stock FROM public.inventory_item_stock WHERE product_id = $1', [productId]))[0]?.stock ?? '0.000';
  const deviceRow = async (deviceId: string) => (await rows<{ terminal: string; pending: number }>('SELECT terminal_id::text AS terminal, pending_count::int AS pending FROM public.pos_devices WHERE device_id = $1', [deviceId]))[0]!;
  async function device(): Promise<string> {
    const deviceId = randomUUID();
    await sync.registerDevice(ctx(), { deviceId, terminalId: terminal });
    return deviceId;
  }
  const offlineSale = (deviceId: string, productId: string, extra: Partial<OfflineSaleInput> = {}): OfflineSaleInput => ({
    deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId, items: [{ productId, qtyMilli: 1000, unitPriceCents: 3000, discountCents: 0, name: 'Item SINTETICO' }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: 3000 }], changeCents: 0, offline: { soldAt: new Date().toISOString() }, ...extra,
  });
  /** Venda sem internet que entrou sem saldo; depois o saldo (5 un.) chega. */
  async function pending() {
    const productId = await createCatalogProduct(admin, A, { name: `Raro ${randomUUID().slice(0, 6)}`, salePrice: '30.00', costPrice: '8.00' });
    const deviceId = await device();
    const sent = await sync.submit(ctx(), deviceId, offlineSale(deviceId, productId));
    expect(sent.state).toBe('pendencia_estoque');
    await entry(productId, 5_000, 40_000);
    return { productId, offlineSaleId: sent.offlineSaleId, saleId: sent.saleId!, preview: await sync.resolvePreview(ctx(), sent.offlineSaleId) };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    sync = new OfflineSyncService(postgresOfflineSyncBackend(database));
    const backend = postgresSaleV2Backend(database);
    sales = new SaleV2Service(backend);
    receipts = new ReceiptService(backend, postgresReceiptReader());
    shifts = new ShiftService(postgresShiftBackend(database));
    const created = await createTenantWithCompanies(admin, 'risco-caixa', 1);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    pen = await createCatalogProduct(admin, A, { name: 'Caneta', salePrice: '30.00', costPrice: '10.00' });
    await entry(pen, 100_000, 1_000_000);
    terminal = await newTerminal('RA');
    other = await newTerminal('RB');
    await rows("INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, created_by) VALUES ($1, $2, true, 'teste')", [A.tenantId, A.companyId]);
    shiftId = (await shifts.open({ scope: scope(), actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found' }, { terminalId: terminal, initialAmountCents: 10_000, operator: 'Ana SINTETICO' }, `abrir-${randomUUID()}`)).shift.id;
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await cleanupTenant(admin, tenantId, [A.companyId], ['pos_offline_sales', 'pos_devices']);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('aparelho novo em duas abas no mesmo terminal: um registro e uma linha na trilha; a outra aba é repetição', async () => {
    const deviceId = randomUUID();
    let extra = 0;
    const [first, second] = await race((audit) => sync.registerDevice(ctx(audit), { deviceId, terminalId: terminal }),
      () => sync.registerDevice(ctx(async () => { extra += 1; }), { deviceId, terminalId: terminal }));
    expect(first).toMatchObject({ ok: true, value: { replayed: false } });
    expect(second).toMatchObject({ ok: true, value: { replayed: true } });
    expect(extra).toBe(0);
  });

  it('aparelho novo em duas abas com terminais diferentes: quem recebeu sucesso ficou com o terminal que pediu', async () => {
    const deviceId = randomUUID();
    const trail: unknown[] = [];
    const [, second] = await race((audit) => sync.registerDevice(ctx(audit), { deviceId, terminalId: terminal }),
      () => sync.registerDevice(ctx(async (event) => { trail.push([event.before, event.after]); }), { deviceId, terminalId: other }));
    expect(second).toMatchObject({ ok: true, value: { device: { terminalId: other }, replayed: false } });
    expect((await deviceRow(deviceId)).terminal).toBe(other);
    expect(trail).toEqual([[{ terminalId: terminal }, { terminalId: other }]]);
  });

  it('troca de terminal × sinal de vida com fila: a fila não vai parar no terminal errado (o fechamento lê a fila por terminal)', async () => {
    const deviceId = await device();
    const [moved, beat] = await race((audit) => sync.registerDevice(ctx(audit), { deviceId, terminalId: other }),
      () => sync.heartbeat(ctx(), deviceId, { terminalId: terminal, pendingCount: 3, oldestSoldAt: new Date().toISOString() }));
    expect(moved.ok).toBe(true);
    expect(beat).toEqual({ ok: false, code: 'POS_DEVICE_TERMINAL_MISMATCH' });
    expect(await deviceRow(deviceId)).toEqual({ terminal: other, pending: 0 });
  });

  it('desativar × sinal de vida: o aparelho fica sabendo que foi desativado', async () => {
    const deviceId = await device();
    const [, beat] = await race((audit) => sync.deactivateDevice(ctx(audit), deviceId, { reason: 'Tablet perdido SINTETICO' }),
      () => sync.heartbeat(ctx(), deviceId, { terminalId: terminal, pendingCount: 1, oldestSoldAt: new Date().toISOString() }));
    expect(beat).toEqual({ ok: false, code: 'POS_DEVICE_DEACTIVATED' });
  });

  it('a mesma venda sem internet enviada ao mesmo tempo com conteúdos diferentes: a primeira vale, uma venda e uma baixa', async () => {
    const deviceId = await device();
    const before = Number(await stockOf(pen));
    const one = offlineSale(deviceId, pen);
    const two = { ...one, items: [{ ...one.items[0]!, qtyMilli: 2000 }], payments: [{ method: 'dinheiro' as const, amountCents: 6000 }] };
    const [first, second] = await race((audit) => sync.submit(ctx(audit), deviceId, one), () => sync.submit(ctx(), deviceId, two));
    expect(first).toMatchObject({ ok: true, value: { state: 'aceita' } });
    expect(second).toMatchObject({ ok: true, value: { state: 'recusada', saleId: null, reason: { code: 'POS_IDEMPOTENCY_CONFLICT' } } });
    expect(before - Number(await stockOf(pen))).toBe(1);
  });

  it('a venda com internet que demorou × a mesma venda reenviada pela fila: uma venda, uma baixa e um dinheiro no caixa', async () => {
    const deviceId = await device();
    const before = Number(await stockOf(pen));
    const queued = offlineSale(deviceId, pen);
    const { offline: _offline, ...rest } = queued;
    const online = { ...rest, items: rest.items.map(({ name: _name, ...item }) => item) };
    const [first, second] = await race((audit) => sales.finalize(ctx(audit), online), () => sync.submit(ctx(), deviceId, queued));
    if (!first.ok || !second.ok) throw new Error(JSON.stringify([first, second]));
    expect(second.value.saleId).toBe(first.value.id);
    expect(before - Number(await stockOf(pen))).toBe(1);
    expect(await rows('SELECT count(*)::int AS n FROM public.pos_finance_ledger_entries WHERE sale_id = $1', [first.value.id])).toEqual([{ n: 1 }]);
  });

  it('"baixar agora" duas vezes ao mesmo tempo: uma baixa só', async () => {
    const work = await pending();
    const lower = (audit?: SaleV2ActorContext['audit']) => sync.resolvePending(ctx(audit), work.offlineSaleId, { kind: 'baixar_agora' }, work.preview.stockNowPreviewHash!);
    const [first, second] = await race(lower, () => lower());
    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, code: 'POS_OFFLINE_SALE_NOT_PENDING' });
    expect(await stockOf(work.productId)).toBe('4.000');
  });

  it('"baixar agora" × "estornar": o estorno devolve exatamente a baixa que acabou de sair, uma vez', async () => {
    const work = await pending();
    const [first, second] = await race((audit) => sync.resolvePending(ctx(audit), work.offlineSaleId, { kind: 'baixar_agora' }, work.preview.stockNowPreviewHash!),
      () => sync.resolvePending(ctx(), work.offlineSaleId, { kind: 'estornar', reason: 'Cliente desistiu SINTETICO' }, work.preview.cancelPreview!.previewHash));
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(await stockOf(work.productId)).toBe('5.000');
    expect(await rows('SELECT stock_value_cents::int AS value FROM public.inventory_item_stock WHERE product_id = $1', [work.productId])).toEqual([{ value: 40_000 }]);
    expect(await rows('SELECT status FROM public.pos_sales WHERE id = $1', [work.saleId])).toEqual([{ status: 'cancelada' }]);
  });

  it('"estornar" × "baixar agora": a venda já estornada não baixa o estoque', async () => {
    const work = await pending();
    const [first, second] = await race((audit) => sync.resolvePending(ctx(audit), work.offlineSaleId, { kind: 'estornar', reason: 'Cliente desistiu SINTETICO' }, work.preview.cancelPreview!.previewHash),
      () => sync.resolvePending(ctx(), work.offlineSaleId, { kind: 'baixar_agora' }, work.preview.stockNowPreviewHash!));
    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: false, code: 'POS_OFFLINE_SALE_NOT_PENDING' });
    expect(await stockOf(work.productId)).toBe('5.000');
  });

  it('R-F6-57: a lista do turno devolve a hora em que a venda sem internet foi feita; venda com internet não tem essa hora', async () => {
    const deviceId = await device();
    const queued = offlineSale(deviceId, pen);
    const sent = await sync.submit(ctx(), deviceId, queued);
    const online = await sales.finalize(ctx(), { deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId: terminal, shiftId, items: [{ productId: pen, qtyMilli: 1000, unitPriceCents: 3000, discountCents: 0 }],
      discountCents: 0, payments: [{ method: 'dinheiro', amountCents: 3000 }], changeCents: 0 });
    const listed = (await sales.list(ctx(), { shiftId, limit: 200 })).items;
    expect(listed.find((sale) => sale.id === sent.saleId)).toMatchObject({ soldOfflineAt: queued.offline.soldAt });
    expect(listed.find((sale) => sale.id === online.id)).toMatchObject({ soldOfflineAt: null });
    expect(await sales.get(ctx(), sent.saleId!)).toMatchObject({ soldOfflineAt: queued.offline.soldAt });
  });

  it('cancelar a venda × imprimir o comprovante: o papel que sai depois do cancelamento já diz que ela foi cancelada', async () => {
    const sale = await sales.finalize(ctx(), { deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId: terminal, shiftId, items: [{ productId: pen, qtyMilli: 1000, unitPriceCents: 3000, discountCents: 0 }],
      discountCents: 0, payments: [{ method: 'dinheiro', amountCents: 3000 }], changeCents: 0 });
    const preview = await sales.cancelPreview(ctx(), sale.id);
    const [first, second] = await race((audit) => sales.cancel(ctx(audit), sale.id, { reason: 'Venda trocada SINTETICO', previewHash: preview.previewHash, idempotencyKey: `cancela-${randomUUID()}` }),
      () => receipts.registerPrint(ctx(), sale.id, { printId: randomUUID(), paper: '80mm' }, viewer));
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: true, value: { copy: 1, receipt: { status: 'cancelada', canceled: { reason: 'Venda trocada SINTETICO' } } } });
  });
});