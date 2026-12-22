import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { CatalogService, postgresCatalogBackend } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { CatalogContext } from '../api/src/catalog/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * JUNCAO-O11 (risco registrado pela FIX-O11B, REQ-F5-023): o razão lia `tracks_lots`/`tracks_expiry` do produto SEM trava e só
 * depois travava a T3. Quem liga o controle de lote pelo cadastro trava o item (FOR UPDATE), confere o saldo e grava; um
 * lançamento que leu a marca antiga no meio (produto ainda sem linha de saldo: nada para a edição esperar) entrava SEM lote
 * depois da edição — saldo sem lote num produto que controla lote.
 *
 * Correção: o razão RELÊ as marcas com a T3 travada (a linha que falta é criada pelo razão com a FK para o item, que espera a
 * edição em andamento; a que existe a edição trava FOR UPDATE) e, se mudaram, recusa 409 INVENTORY_CONCURRENT_UPDATE (nada gravado); a nova tentativa segue a regra nova
 * (sem lote → INVENTORY_LOT_REQUIRED). Com o lançamento em andamento, a edição espera e vê o saldo. (Uma 1ª versão travava o item
 * do catálogo FOR KEY SHARE no razão: deu impasse com a C4/PDV/OS na corrida da f5-juncao-o5 e foi trocada.) Prova com Postgres
 * real, papel dz23_app, a edição pausada DENTRO da transação (na trilha, depois de gravar as marcas) enquanto o lançamento corre.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('JUNCAO-O11: o razão lê a marca de lote sob trava (corrida com o cadastro, Postgres real, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let service: CatalogService<DatabaseTransaction>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let location = '';
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2027-01-11' });

  const entryWithoutLot = (productId: string, qtyMilli: number) => database.withTenantScope(A, (tx) => ledger.post(tx, A, 'teste-juncao-o11', [{
    kind: 'entry', productId, lotId: null, locationId: location, qtyMilli, valueCents: qtyMilli,
    origin: { kind: 'estoque_manual', id: `juncao-o11-${randomUUID()}` }, effectKey: `juncao-o11:${randomUUID()}`, reason: 'Entrada SINTETICO sem lote',
  }]));
  const movement = (productId: string, kind: 'entry' | 'output', qtyMilli: number) => database.withTenantScope(A, (tx) => ledger.post(tx, A, 'teste-juncao-o11', [{
    kind, productId, lotId: null, locationId: location, qtyMilli, ...(kind === 'entry' ? { valueCents: qtyMilli } : {}),
    origin: { kind: 'estoque_manual', id: `juncao-o11-${randomUUID()}` }, effectKey: `juncao-o11:${randomUUID()}`, reason: 'Movimento SINTETICO',
  }]));
  const waitingLocks = async () => (await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_catalog.pg_locks WHERE NOT granted')).rows[0]!.n;
  const settled = <T>(work: Promise<T>) => {
    const state = { done: false };
    const tracked = work.then((value) => { state.done = true; return value; }, (error: unknown) => { state.done = true; throw error; });
    tracked.catch(() => undefined);
    return { state, tracked };
  };
  const unlottedStock = async (productId: string) => {
    await adminCompanyScope(admin, A);
    return (await admin.query<{ n: string }>(
      'SELECT COALESCE(sum(on_hand), 0)::text AS n FROM public.inventory_location_balances WHERE product_id = $1 AND lot_id IS NULL', [productId])).rows[0]!.n;
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    service = new CatalogService<DatabaseTransaction>({
      backend: postgresCatalogBackend(database),
      fiscal: { hasTable: async () => false, lookup: async () => { throw Object.assign(new Error('fora'), { code: 'FISCAL_CODE_NOT_FOUND' }); } },
      tokenSecret: 'segredo-de-teste-juncao-o11-com-tamanho-suficiente',
    });
    const created = await createTenantWithCompanies(admin, 'jo11', 2);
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

  it('ligar o lote com um lançamento sem lote correndo no meio: o lançamento espera a edição, é recusado (409) e a nova tentativa pede o lote (nenhum saldo sem lote)', async () => {
    for (let round = 1; round <= 3; round += 1) {
      const product = await createCatalogProduct(admin, A, { name: `Leite corrida ${round}` });
      let race: ReturnType<typeof settled<unknown>> | undefined;
      let blocked = false;
      const ctx: CatalogContext<DatabaseTransaction> = {
        scope: A,
        actorId: 'teste-juncao-o11',
        // A trilha roda na transação da edição, depois da conferência e da gravação das marcas: o lançamento começa aqui.
        audit: async () => {
          race = settled(entryWithoutLot(product, 1_000));
          const deadline = Date.now() + 5_000;
          while (!race.state.done && Date.now() < deadline) {
            if ((await waitingLocks()) > 0) { blocked = true; break; }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        },
      };
      const edited = await service.update(ctx, product, { tracksLots: true });
      expect(edited.item).toMatchObject({ tracksLots: true });
      expect(blocked).toBe(true);
      await expect(race!.tracked).rejects.toMatchObject({ code: 'INVENTORY_CONCURRENT_UPDATE' });
      await expect(entryWithoutLot(product, 1_000)).rejects.toMatchObject({ code: 'INVENTORY_LOT_REQUIRED' });
      expect(await unlottedStock(product)).toMatch(/^0(\.000)?$/u);
    }
  });

  it('lançamento em andamento primeiro: a edição espera o fim dele, vê o saldo sem lote e recusa (409)', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Queijo corrida' });
    // O lançamento trava o item (FOR KEY SHARE) e fica parado na T3 que o admin segura; a edição espera o item.
    // A linha da T3 já existe (entrada e saída de 1,000): a edição tem o que travar e o lançamento tem onde esperar.
    await movement(product, 'entry', 1_000);
    await movement(product, 'output', 1_000);
    await adminCompanyScope(admin, A);
    await admin.query('BEGIN');
    await admin.query('SELECT 1 FROM public.inventory_item_stock WHERE product_id = $1 FOR UPDATE', [product]);
    const posting = settled(entryWithoutLot(product, 2_000));
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (await waitingLocks()) === 0) await new Promise((resolve) => setTimeout(resolve, 25));
    const editing = settled(service.update({ scope: A, actorId: 'teste-juncao-o11', audit: async () => undefined }, product, { tracksLots: true }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(editing.state.done).toBe(false);
    await admin.query('COMMIT');
    await posting.tracked;
    await expect(editing.tracked).rejects.toMatchObject({ code: 'LOT_CONTROL_STOCK_WITHOUT_LOT' });
    expect(await unlottedStock(product)).toBe('2.000');
  });
}, 120_000);
