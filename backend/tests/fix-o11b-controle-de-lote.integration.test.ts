import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { CatalogError, CatalogService, postgresCatalogBackend } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { CatalogContext } from '../api/src/catalog/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O11B (REQ-F5-023): ligar/desligar "controla lote" e "controla validade" pelo cadastro do produto no Postgres real
 * (papel dz23_app, RLS forçado), com saldo de verdade lançado pelo razão (F5-B2):
 *   - criar com as marcas grava tracks_lots/tracks_expiry; ler devolve;
 *   - ligar o lote com saldo sem lote → 409 LOT_CONTROL_STOCK_WITHOUT_LOT, nada gravado, sem trilha; zerado o saldo, liga;
 *   - item com variação: o saldo da VARIAÇÃO também conta;
 *   - exigir validade com lote com saldo e sem validade → 409; desligar o lote com saldo em lote → 409; zerado, desliga;
 *   - empresa B não enxerga nem muda o item da A (404).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('FIX-O11B: controle de lote e validade no cadastro do produto (Postgres real, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: CatalogService<DatabaseTransaction>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let location = '';
  const events: AuditEvent[] = [];
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2027-01-11' });
  let sequence = 0;

  const ctx = (scope: EstoqueScope): CatalogContext<DatabaseTransaction> => ({ scope, actorId: 'teste-o11b', audit: async (list) => { events.push(...list); } });
  const post = (scope: EstoqueScope, request: Pick<StockMovementRequest, 'kind' | 'productId' | 'lotId' | 'qtyMilli'> & Partial<StockMovementRequest>) =>
    database.withTenantScope(scope, (tx) => ledger.post(tx, scope, 'teste-o11b', [{
      locationId: location, origin: { kind: 'estoque_manual', id: `o11b-${sequence += 1}` }, effectKey: `teste-o11b:${randomUUID()}`, reason: 'Movimento SINTETICO',
      ...request,
    }]));
  const entry = (productId: string, qtyMilli: number, newLot?: { code: string; expiresOn?: string }) =>
    post(A, { kind: 'entry', productId, lotId: null, ...(newLot ? { newLot } : {}), qtyMilli, valueCents: qtyMilli });
  const output = (productId: string, qtyMilli: number, lotId: string | null = null) => post(A, { kind: 'output', productId, lotId, qtyMilli });
  const flags = async (id: string) => {
    await adminCompanyScope(admin, A);
    return (await admin.query<{ tracks_lots: boolean; tracks_expiry: boolean }>('SELECT tracks_lots, tracks_expiry FROM public.catalog_items WHERE id = $1', [id])).rows[0];
  };
  const lotId = async (productId: string, code: string) => {
    await adminCompanyScope(admin, A);
    return (await admin.query<{ id: string }>('SELECT id::text AS id FROM public.inventory_lots WHERE product_id = $1 AND code = $2', [productId, code])).rows[0]!.id;
  };
  const codeOf = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch (error) {
      if (error instanceof CatalogError) return error.code;
      throw error;
    }
    return 'OK';
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    service = new CatalogService<DatabaseTransaction>({
      backend: postgresCatalogBackend(database),
      fiscal: { hasTable: async () => false, lookup: async () => { throw Object.assign(new Error('fora'), { code: 'FISCAL_CODE_NOT_FOUND' }); } },
      tokenSecret: 'segredo-de-teste-o11b-com-tamanho-suficiente',
    });
    const created = await createTenantWithCompanies(admin, 'o11b', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    await adminCompanyScope(admin, A);
    location = (await admin.query<{ id: string }>(
      `INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, is_default_for_sales, created_by)
       VALUES ($1, $2, 'PRINCIPAL', 'Depósito principal', true, 'teste:fixture') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
  });

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
    await admin.end();
  });

  it('criar com as marcas grava tracks_lots/tracks_expiry; serviço com lote e validade sem lote → 422', async () => {
    const created = await service.create(ctx(A), { type: 'produto', format: 'simples', name: 'Iogurte SINTETICO', sku: `IOG-${randomUUID()}`, unit: 'UN', salePriceCents: 590, tracksLots: true, tracksExpiry: true }, `o11b-${randomUUID()}`);
    expect(created.item).toMatchObject({ tracksLots: true, tracksExpiry: true });
    expect(await flags(created.item.id)).toEqual({ tracks_lots: true, tracks_expiry: true });
    expect((await service.get(A, created.item.id))).toMatchObject({ tracksLots: true, tracksExpiry: true });
    expect(await codeOf(service.create(ctx(A), { type: 'produto', format: 'simples', name: 'X SINTETICO', sku: `X-${randomUUID()}`, unit: 'UN', salePriceCents: 1, tracksExpiry: true }, `o11b-${randomUUID()}`))).toBe('CATALOG_ITEM_INVALID');
  });

  it('ligar o lote com saldo sem lote → 409 (nada gravado, sem trilha); zerado o saldo, liga e a trilha guarda o antes e o depois', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Leite' });
    await entry(product, 2_000);
    const before = events.length;
    expect(await codeOf(service.update(ctx(A), product, { tracksLots: true }))).toBe('LOT_CONTROL_STOCK_WITHOUT_LOT');
    expect(await flags(product)).toEqual({ tracks_lots: false, tracks_expiry: false });
    expect(events.length).toBe(before);

    await output(product, 2_000);
    const result = await service.update(ctx(A), product, { tracksLots: true, tracksExpiry: true });
    expect(result.item).toMatchObject({ tracksLots: true, tracksExpiry: true });
    expect(await flags(product)).toEqual({ tracks_lots: true, tracks_expiry: true });
    const audit = events.filter((event) => event.action === 'catalog.item.update' && event.recordId === product).at(-1);
    expect(audit?.before).toMatchObject({ tracksLots: false, tracksExpiry: false });
    expect(audit?.after).toMatchObject({ tracksLots: true, tracksExpiry: true });
    // Agora a entrada exige lote (o razão lê a marca gravada pelo cadastro).
    await expect(entry(product, 1_000)).rejects.toMatchObject({ code: 'INVENTORY_LOT_REQUIRED' });
  });

  it('item com variação: saldo sem lote na VARIAÇÃO também impede ligar o lote', async () => {
    const created = await service.create(ctx(A), {
      type: 'produto', format: 'com_variacao', name: 'Camiseta SINTETICO', sku: `CAM-${randomUUID()}`, unit: 'UN', salePriceCents: 4990,
      variants: [{ attributes: { Tamanho: 'P' }, sku: `CAM-P-${randomUUID()}` }],
    }, `o11b-${randomUUID()}`);
    const variant = created.item.variants[0]!.id;
    await entry(variant, 1_000);
    expect(await codeOf(service.update(ctx(A), created.item.id, { tracksLots: true }))).toBe('LOT_CONTROL_STOCK_WITHOUT_LOT');
    await output(variant, 1_000);
    expect(await codeOf(service.update(ctx(A), created.item.id, { tracksLots: true }))).toBe('OK');
  });

  it('exigir validade com lote com saldo e sem validade → 409; desligar o lote com saldo em lote → 409; zerado, desliga', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Queijo', tracksLots: true });
    await entry(product, 3_000, { code: 'L-SEM-VALIDADE' });
    const expiry = await codeOf(service.update(ctx(A), product, { tracksExpiry: true }));
    expect(expiry).toBe('EXPIRY_CONTROL_LOTS_WITHOUT_EXPIRY');
    let details: Record<string, unknown> | undefined;
    try {
      await service.update(ctx(A), product, { tracksLots: false });
    } catch (error) {
      expect((error as CatalogError).code).toBe('LOT_CONTROL_LOTS_WITH_STOCK');
      details = (error as CatalogError).details;
    }
    expect(details).toMatchObject({ field: 'tracksLots', lotsWithStock: 1 });
    expect(await flags(product)).toEqual({ tracks_lots: true, tracks_expiry: false });

    await output(product, 3_000, await lotId(product, 'L-SEM-VALIDADE'));
    expect(await codeOf(service.update(ctx(A), product, { tracksExpiry: true }))).toBe('OK');
    expect(await codeOf(service.update(ctx(A), product, { tracksLots: false, tracksExpiry: false }))).toBe('OK');
    expect(await flags(product)).toEqual({ tracks_lots: false, tracks_expiry: false });
  });

  it('empresa B não enxerga nem muda o item da A (404)', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Manteiga' });
    expect(await codeOf(service.update(ctx(B), product, { tracksLots: true }))).toBe('CATALOG_ITEM_NOT_FOUND');
    expect(await flags(product)).toEqual({ tracks_lots: false, tracks_expiry: false });
  });
}, 120_000);
