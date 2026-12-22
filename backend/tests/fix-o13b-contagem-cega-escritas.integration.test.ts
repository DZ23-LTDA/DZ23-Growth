import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryCountService, postgresCountBackend } from '../api/src/inventory/counts/index.js';
import { InventoryLedgerError, PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { postgresProductionBackend } from '../api/src/inventory/production/index.js';
import { postgresHoldBackend } from '../api/src/inventory/reservations/index.js';
import { InventoryTransferService, postgresTransferBackend } from '../api/src/inventory/transfers/index.js';
import { NO_BLIND_SCOPE, blindPreviewLine, blindScopeOf, blindShortage, withBlindShortage } from '../api/src/plugins/inventory-blind-count.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';

import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O13B (R2-M-02) no Postgres real (banco descartável dz23_o13b*, dz23_app com RLS): com a contagem cega aberta, as portas
 * `blindCounts` dos backends Postgres da transferência, da produção e das reservas leem a contagem; o 409 de falta de estoque
 * do razão (gravado de verdade e desfeito) vira o genérico, sem o disponível, para quem não aprova; a prévia da transferência
 * perde o disponível da linha em contagem; o produto fora da contagem e quem aprova seguem com o número; cancelada a contagem,
 * nada some. O corte nas rotas (quem pede, falha fechada) está provado em memória em fix-o13b-contagem-cega-escritas.test.ts.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const KEY = (label: string) => `chave-o13b-cega-${label}-${randomUUID()}`;

describeWithDatabase('FIX-O13B R2-M-02: contagem cega nas escritas e prévias do estoque (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-13' });
  let counts: InventoryCountService<LedgerSqlClient>;
  let A: EstoqueScope;
  let main = '';
  let back = '';
  let counted = '';
  let other = '';

  const inTx = <T>(work: (tx: LedgerSqlClient) => Promise<T>) => database.withTenantScope(A, work);
  const entry = (productId: string, qtyMilli: number): StockMovementRequest => {
    const key = `e:${randomUUID()}`;
    return { kind: 'purchase_receipt', productId, locationId: main, lotId: null, qtyMilli, valueCents: qtyMilli, origin: { kind: 'teste', id: key }, effectKey: key, reason: 'Compra SINTETICO' };
  };
  const output = (productId: string, qtyMilli: number): StockMovementRequest => {
    const key = `s:${randomUUID()}`;
    return { kind: 'output', productId, locationId: main, lotId: null, qtyMilli, origin: { kind: 'estoque_manual', id: key, lineId: productId }, effectKey: key, reason: 'Saída SINTETICO' };
  };
  const ctx = (actorId: string): InventoryActorContext => ({ scope: A, actorId, audit: async () => undefined });
  /** O recorte de quem não aprova, lido pela porta do backend Postgres (todos os depósitos da empresa). */
  const blindVia = async (reader: (tx: LedgerSqlClient, scope: EstoqueScope, ids: readonly string[]) => Promise<Array<{ locationId: string; productIds: string[] | null }>>) =>
    blindScopeOf(await inTx((tx) => reader(tx, A, [main, back])));
  /** Saída maior que o saldo no razão de verdade: o 409 com o disponível, e nada gravado. */
  const shortage = async (productId: string) => {
    try {
      await inTx((tx) => ledger.post(tx, A, 'estoquista-o13b', [output(productId, 999_999_000)]));
    } catch (error) {
      return error;
    }
    throw new Error('a saída maior que o saldo deveria falhar');
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    counts = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(database));
    [A] = (await createTenantWithCompanies(admin, 'o13b-contagem-cega', 1)).scopes as [EstoqueScope];
    await adminCompanyScope(admin, A);
    const location = async (code: string) => (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'Depósito SINTETICO O13B', 'teste:o13b') RETURNING id::text AS id",
      [A.tenantId, A.companyId, code])).rows[0]!.id;
    main = await location('CEGA-O13B');
    back = await location('FUNDOS-O13B');
    counted = await createCatalogProduct(admin, A, { name: 'Peça SINTETICO em contagem cega O13B' });
    other = await createCatalogProduct(admin, A, { name: 'Peça SINTETICO fora da contagem O13B' });
    await inTx((tx) => ledger.post(tx, A, 'semeio', [entry(counted, 37_000), entry(other, 5_000)]));
  }, 120_000);

  afterAll(async () => {
    await database?.shutdown();
    await admin.end();
  });

  it('com a contagem cega aberta: o 409 do razão vira o genérico para quem não aprova; prévia da transferência sem o disponível; cancelada, nada some', async () => {
    const { count } = await counts.open(ctx('estoquista-o13b'), { locationId: main, blind: true, productIds: [counted] }, KEY('abre'), TODA_A_EMPRESA);
    const transfers = postgresTransferBackend(database);
    // As três portas Postgres (transferência, produção, reservas/bloqueios) leem a mesma contagem.
    for (const reader of [transfers.blindCounts, postgresProductionBackend(database).blindCounts, postgresHoldBackend(database).blindCounts]) {
      expect(await inTx((tx) => reader(tx, A, [main, back]))).toEqual([{ locationId: main, productIds: [counted] }]);
    }
    const blind = await blindVia(transfers.blindCounts);

    // (b) O 409 do razão de verdade traz o disponível; para quem conta, o mesmo código, sem número.
    const raw = await shortage(counted);
    expect(raw).toBeInstanceOf(InventoryLedgerError);
    expect((raw as InventoryLedgerError).details?.availableQtyMilli).toBe(37_000);
    const hidden = blindShortage(raw, blind) as InventoryLedgerError;
    expect(hidden.code).toBe('INVENTORY_INSUFFICIENT_STOCK');
    expect(hidden.statusCode).toBe(409);
    expect(hidden.details).toMatchObject({ productId: counted, locationId: main, blindCount: true, requestedQtyMilli: 999_999_000 });
    expect(hidden.details?.availableQtyMilli).toBeUndefined();
    expect(hidden.message).toMatch(/contagem cega/u);
    expect(hidden.message).not.toMatch(/37/u);
    // Pelo envoltório da rota: a escrita desfeita e o recorte lido numa transação nova.
    await expect(withBlindShortage(() => inTx((tx) => ledger.post(tx, A, 'estoquista-o13b', [output(counted, 999_999_000)])), () => blindVia(transfers.blindCounts)))
      .rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { blindCount: true } });
    // Fora da contagem e quem aprova (NO_BLIND_SCOPE): o original, com o número.
    expect(blindShortage(await shortage(other), blind)).toMatchObject({ details: { availableQtyMilli: 5_000 } });
    expect(blindShortage(raw, NO_BLIND_SCOPE)).toBe(raw);
    expect(await inTx((tx) => ledger.position(tx, A, counted))).toMatchObject({ qtyMilli: 37_000 });

    // (a) Prévia da transferência no Postgres: a linha em contagem perde o disponível e o "suficiente".
    const service = new InventoryTransferService<LedgerSqlClient>(transfers);
    const { transfer } = await service.create(ctx('estoquista-o13b'), { fromLocationId: main, toLocationId: back, items: [{ productId: counted, lotId: null, qtyMilli: 1_000 }, { productId: other, lotId: null, qtyMilli: 1_000 }] }, KEY('transf'));
    const preview = await service.preview(A, transfer.id);
    const lineOf = (productId: string) => blindPreviewLine(preview.lines.find((line) => line.productId === productId)!, preview.transfer.fromLocationId, blind).line as Record<string, unknown>;
    expect(lineOf(counted)).toMatchObject({ blindCount: true, qtyMilli: 1_000 });
    expect(lineOf(counted).availableQtyMilli).toBeUndefined();
    expect(lineOf(counted).sufficient).toBeUndefined();
    expect(lineOf(other)).toMatchObject({ availableQtyMilli: 5_000, sufficient: true });

    await counts.cancel(ctx('gerente-o13b'), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
    const after = await blindVia(transfers.blindCounts);
    expect(after.active).toBe(false);
    expect(blindShortage(await shortage(counted), after)).toMatchObject({ details: { availableQtyMilli: 37_000 } });
  });

  it('contagem cega do depósito inteiro: o 409 de qualquer produto dele vem sem número', async () => {
    const { count } = await counts.open(ctx('estoquista-o13b'), { locationId: main, blind: true }, KEY('abre-inteiro'), TODA_A_EMPRESA);
    const blind = await blindVia(postgresHoldBackend(database).blindCounts);
    const hidden = blindShortage(await shortage(other), blind) as InventoryLedgerError;
    expect(hidden.details?.availableQtyMilli).toBeUndefined();
    expect(hidden.details?.blindCount).toBe(true);
    await counts.cancel(ctx('gerente-o13b'), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
  });
});
