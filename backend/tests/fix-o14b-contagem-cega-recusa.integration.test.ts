import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryCountService, postgresCountBackend } from '../api/src/inventory/counts/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { postgresHoldBackend } from '../api/src/inventory/reservations/index.js';
import { InventoryTransferService, postgresTransferBackend } from '../api/src/inventory/transfers/index.js';
import { blindScopeFor, blindWriteGuard, postgresBlindScopeSource, refuseDuringBlindCount } from '../api/src/plugins/inventory-blind-count.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O14B (R3-B-02/R3-B-03, Ruling R-O14B-01) no Postgres real (banco descartável dz23_o14b*, dz23_app com RLS): com a
 * contagem cega ABERTA de verdade, a conferência das escritas lê a contagem pelas portas Postgres e RECUSA a quem não aprova
 * inventário — antes de gravar — a reserva/bloqueio/movimento (recorte do depósito) e a conclusão da transferência (origem ou
 * destino em contagem): 409 INVENTORY_COUNT_IN_PROGRESS, nada gravado, transferência segue em rascunho. Quem aprova conclui; o
 * produto fora da contagem passa; a fonte da OS (`postgresBlindScopeSource`) enxerga a mesma contagem. Cancelada a contagem,
 * nada é recusado. As rotas (quem pede, falha fechada) estão provadas em memória em fix-o14b-contagem-cega-recusa.test.ts.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const KEY = (label: string) => `chave-o14b-cega-${label}-${randomUUID()}`;
const access = (approve: boolean): EffectiveAccess => ({
  profileId: approve ? 'test:aprova' : 'test:conta', profileName: 'Estoque SINTETICO', isOwner: false,
  grants: [{ resource: 'inventory', actions: approve ? ['view', 'create', 'edit', 'approve'] : ['view', 'create', 'edit'], ownOnly: false }],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
/** Quem pede (só o que o recorte lê: o perfil de acesso e o ator). */
const requestOf = (actorId: string, approve: boolean) =>
  ({ actor: { id: actorId }, server: { access: { forRequest: async () => access(approve) } } }) as unknown as FastifyRequest;

describeWithDatabase('FIX-O14B R3-B-03: escrita recusada durante a contagem cega (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-20' });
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
  const ctx = (actorId: string): InventoryActorContext => ({ scope: A, actorId, audit: async () => undefined });
  const counter = requestOf('estoquista-o14b', false);
  const approver = requestOf('gerente-o14b', true);

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    counts = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(database));
    [A] = (await createTenantWithCompanies(admin, 'o14b-contagem-cega', 1)).scopes as [EstoqueScope];
    await adminCompanyScope(admin, A);
    const location = async (code: string) => (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'Depósito SINTETICO O14B', 'teste:o14b') RETURNING id::text AS id",
      [A.tenantId, A.companyId, code])).rows[0]!.id;
    main = await location('CEGA-O14B');
    back = await location('FUNDOS-O14B');
    counted = await createCatalogProduct(admin, A, { name: 'Peça SINTETICO em contagem cega O14B' });
    other = await createCatalogProduct(admin, A, { name: 'Peça SINTETICO fora da contagem O14B' });
    await inTx((tx) => ledger.post(tx, A, 'semeio', [entry(counted, 37_000), entry(other, 5_000)]));
  }, 120_000);

  afterAll(async () => {
    await database?.shutdown();
    await admin.end();
  });

  it('contagem cega aberta: quem não aprova é recusado antes de gravar (reserva e transferência); quem aprova conclui; cancelada, nada é recusado', async () => {
    const { count } = await counts.open(ctx('estoquista-o14b'), { locationId: main, blind: true, productIds: [counted] }, KEY('abre'), TODA_A_EMPRESA);
    const holds = postgresHoldBackend(database);

    // Reserva/bloqueio/movimento: o recorte do depósito lido pela porta Postgres (RLS) recusa o produto em contagem.
    const guardFor = (request: FastifyRequest, productId: string) =>
      inTx(async (tx) => refuseDuringBlindCount(await blindScopeFor(request, holds.blindCounts, tx, A, [main]), main, [productId]));
    await expect(guardFor(counter, counted)).rejects.toMatchObject({
      code: 'INVENTORY_COUNT_IN_PROGRESS', statusCode: 409, details: { locationId: main, productIds: [counted], blindCount: true },
    });
    await expect(guardFor(counter, other)).resolves.toBeUndefined();
    await expect(guardFor(approver, counted)).resolves.toBeUndefined();

    // A fonte da OS (R3-B-02) enxerga a mesma contagem; para quem aprova, nada some.
    const source = postgresBlindScopeSource(database);
    const seenByCounter = await source(counter, A);
    expect(seenByCounter.hides(main, counted)).toBe(true);
    expect(seenByCounter.hides(main, other)).toBe(false);
    expect((await source(approver, A)).active).toBe(false);

    // Transferência: a conclusão de quem conta é recusada DENTRO da transação, antes do razão — nada sai, segue em rascunho.
    const transfers = postgresTransferBackend(database);
    const service = new InventoryTransferService<LedgerSqlClient>(transfers);
    const { transfer } = await service.create(ctx('estoquista-o14b'), { fromLocationId: main, toLocationId: back, items: [{ productId: counted, lotId: null, qtyMilli: 1_000 }] }, KEY('transf'));
    const { previewHash } = await service.preview(A, transfer.id);
    await expect(service.complete(ctx('estoquista-o14b'), transfer.id, { previewHash, idempotencyKey: KEY('concluir') }, { beforePost: blindWriteGuard(counter, transfers.blindCounts, A) }))
      .rejects.toMatchObject({ code: 'INVENTORY_COUNT_IN_PROGRESS', details: { locationId: main, productIds: [counted] } });
    expect(await inTx((tx) => ledger.position(tx, A, counted))).toMatchObject({ qtyMilli: 37_000 });
    expect((await service.get(A, transfer.id)).status).toBe('rascunho');

    // Quem aprova conclui a mesma transferência durante a contagem (é quem confere a diferença).
    const done = await service.complete(ctx('gerente-o14b'), transfer.id, { previewHash, idempotencyKey: KEY('concluir-gerente') }, { beforePost: blindWriteGuard(approver, transfers.blindCounts, A) });
    expect(done.transfer.status).toBe('concluida');

    await counts.cancel(ctx('gerente-o14b'), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
    await expect(guardFor(counter, counted)).resolves.toBeUndefined();
    expect((await source(counter, A)).active).toBe(false);
  });

  it('contagem cega do DESTINO: a transferência de quem não aprova para o depósito em contagem também é recusada', async () => {
    const { count } = await counts.open(ctx('estoquista-o14b'), { locationId: back, blind: true }, KEY('abre-destino'), TODA_A_EMPRESA);
    const transfers = postgresTransferBackend(database);
    const service = new InventoryTransferService<LedgerSqlClient>(transfers);
    const { transfer } = await service.create(ctx('estoquista-o14b'), { fromLocationId: main, toLocationId: back, items: [{ productId: other, lotId: null, qtyMilli: 1_000 }] }, KEY('transf-destino'));
    const { previewHash } = await service.preview(A, transfer.id);
    await expect(service.complete(ctx('estoquista-o14b'), transfer.id, { previewHash, idempotencyKey: KEY('concluir-destino') }, { beforePost: blindWriteGuard(counter, transfers.blindCounts, A) }))
      .rejects.toMatchObject({ code: 'INVENTORY_COUNT_IN_PROGRESS', details: { locationId: back, productIds: [other] } });
    expect(await inTx((tx) => ledger.position(tx, A, other))).toMatchObject({ qtyMilli: 5_000 });
    await counts.cancel(ctx('gerente-o14b'), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
  });
});
