import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryStockService } from '../api/src/inventory/index.js';
import {
  PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences,
} from '../api/src/inventory/ledger/index.js';
import { PostgresInventoryLocationRepository } from '../api/src/inventory/locations/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient, PostedMovement, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-B2 — razão de estoque no Postgres real, com DUAS conexões de dz23_app (ADR-0007 §2.9–§2.12):
 *   - duas saídas simultâneas do último item: uma passa, a outra 409 (nunca negativo);
 *   - venda do PDV (caminho antigo delegado) × venda de Vendas (porta) do mesmo par de produtos em ordem inversa: sem impasse;
 *   - entradas e saídas simultâneas: valor final = Σ razão; a conferência (retrato REPEATABLE READ) acha zero divergência;
 *   - idempotência em corrida de duas conexões (mesma chave: uma grava, a outra repete; outro corpo: 409);
 *   - movimento dentro de SAVEPOINT do Drizzle (`tx.transaction`): liberado vale; desfeito não deixa rastro;
 *   - uma conexão só: o razão e o serviço antigo rodam num pool de UMA conexão (segunda conexão travaria e estouraria);
 *   - desativar depósito × entrada simultânea: nunca fica saldo em depósito inativo;
 *   - nenhum caminho de produção do estoque grava movimento legado (sem depósito) depois da B2;
 *   - divergência fabricada pelo caminho antigo: a conferência acusa (empresa × depósitos, empresa × razão, valor) e não corrige;
 *     o razão recusa encadear numa posição divergente. F5-L1: o app não grava mais o caminho antigo (INVENTORY_LOCATION_REQUIRED),
 *     saldo zero com valor é recusado pelo CHECK validado até para o migrador, e a divergência é fabricada pelo migrador.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const ACTOR = 'user-estoque';

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeWithDatabase('F5-B2: razão de estoque com duas conexões (Postgres real, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let single: DatabaseService;
  const repository = new PostgresStockLedgerRepository();
  const ledger = new StockLedgerService<LedgerSqlClient>(repository, { today: () => '2026-12-13' });
  let tenantId = '';
  let scope: EstoqueScope;
  let main = '';
  let back = '';
  const products: Record<'p' | 'q' | 'r' | 's' | 'z', string> = { p: '', q: '', r: '', s: '', z: '' };

  const inTx = <T>(work: (tx: DatabaseTransaction) => Promise<T>, db = database) => db.withTenantScope(scope, work);
  const post = (requests: StockMovementRequest[], db = database) => inTx((tx) => ledger.post(tx, scope, ACTOR, requests), db);
  const entry = (productId: string, qtyMilli: number, valueCents: number, effectKey = `e:${randomUUID()}`, locationId = main): StockMovementRequest => ({
    kind: 'purchase_receipt', productId, locationId, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: effectKey }, effectKey, reason: 'Compra SINTETICO',
  });
  const sale = (productId: string, qtyMilli: number, effectKey = `s:${randomUUID()}`): StockMovementRequest => ({
    kind: 'sale_output', productId, locationId: main, lotId: null, qtyMilli, origin: { kind: 'venda', id: effectKey }, effectKey, reason: 'Venda SINTETICO',
  });
  const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as { code?: string; message: string });

  async function company(productId: string): Promise<{ stock: string; value: string }> {
    await adminCompanyScope(admin, scope);
    const { rows } = await admin.query<{ stock: string; value: string }>(
      'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [scope.tenantId, scope.companyId, productId]);
    return rows[0]!;
  }
  async function ledgerSum(productId: string): Promise<{ q: string; v: string; n: number }> {
    await adminCompanyScope(admin, scope);
    const { rows } = await admin.query<{ q: string; v: string; n: string }>(
      `SELECT COALESCE(SUM(quantity), 0)::numeric(15,3)::text AS q, COALESCE(SUM(value_cents), 0)::text AS v, count(*)::text AS n
         FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3 AND location_id IS NOT NULL`,
      [scope.tenantId, scope.companyId, productId]);
    return { q: rows[0]!.q, v: rows[0]!.v, n: Number(rows[0]!.n) };
  }
  const divergences = async () => findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(scope));

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    single = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '3000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'b2-concorrencia', 1);
    tenantId = created.tenantId;
    scope = created.scopes[0]!;
    products.p = await createCatalogProduct(admin, scope, { name: 'Caneta', salePrice: '5.00' });
    products.q = await createCatalogProduct(admin, scope, { name: 'Lápis', salePrice: '2.00' });
    products.r = await createCatalogProduct(admin, scope, { name: 'Borracha', salePrice: '1.00' });
    products.s = await createCatalogProduct(admin, scope, { name: 'Régua', salePrice: '3.00' });
    products.z = await createCatalogProduct(admin, scope, { name: 'Cola (divergência fabricada)', salePrice: '4.00' });
    main = (await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, scope, ACTOR, null))).id;
    await adminCompanyScope(admin, scope);
    back = (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by)
      VALUES ($1, $2, 'FUNDOS', 'Fundos SINTETICO', 'teste') RETURNING id::text AS id`, [scope.tenantId, scope.companyId])).rows[0]!.id;
  });

  afterAll(async () => {
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [scope.companyId]);
    await database?.shutdown().catch(() => undefined);
    await single?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('duas saídas simultâneas do último item: uma passa, a outra 409', async () => {
    await post([entry(products.p, 1_000, 500)]);
    const gate = deferred();
    const posted = deferred();
    const first = inTx(async (tx) => {
      const result = await ledger.post(tx, scope, ACTOR, [sale(products.p, 1_000)]);
      posted.release();
      await gate.promise;
      return result;
    });
    await posted.promise;
    const second = errorOf(post([sale(products.p, 1_000)]));
    await pause(300);
    gate.release();
    const [winner, loser] = await Promise.all([first, second]);
    expect((winner as PostedMovement[])[0]).toMatchObject({ qtyMilli: 1_000, valueCents: 500, resulting: { companyQtyMilli: 0, companyValueCents: 0 } });
    expect(loser).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    expect(await company(products.p)).toEqual({ stock: '0.000', value: '0' });
  });

  it('venda do PDV e venda de Vendas simultâneas do mesmo produto em ordem inversa de itens não travam (sem impasse)', async () => {
    await post([entry(products.q, 100_000, 100_000), entry(products.r, 100_000, 50_000)]);
    const pdv = new InventoryStockService(database);
    for (let round = 0; round < 15; round += 1) {
      const results = await Promise.allSettled([
        inTx((tx) => ledger.post(tx, scope, ACTOR, [sale(products.q, 1_000), sale(products.r, 1_000)])),
        inTx((tx) => pdv.decrementForPosSale({
          db: tx, ...scope, effectKey: `pdv:${randomUUID()}`, actorId: ACTOR, reason: 'Venda PDV',
          items: [{ productId: products.r, name: 'Borracha', unitPrice: 1, quantity: 1 }, { productId: products.q, name: 'Lápis', unitPrice: 2, quantity: 1 }],
        })),
      ]);
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    }
    expect((await company(products.q)).stock).toBe('70.000');
    expect((await company(products.r)).stock).toBe('70.000');
  });

  it('entrada e saída simultâneas: valor final = Σ razão (e a conferência acha zero divergência)', async () => {
    await post([entry(products.s, 10_000, 10_000)]);
    const work: Array<Promise<unknown>> = [];
    for (let index = 0; index < 10; index += 1) {
      work.push(post([entry(products.s, 1_000, 1_000 + index * 37)]));
      work.push(post([sale(products.s, 700)]));
    }
    await Promise.all(work);
    const now = await company(products.s);
    const sums = await ledgerSum(products.s);
    expect(now.stock).toBe(sums.q);
    expect(now.value).toBe(sums.v);
    expect(now.stock).toBe('13.000');
    expect(await divergences()).toEqual([]);
  });

  it('idempotência em corrida de duas conexões: mesma chave e corpo → uma grava e a outra repete; outro corpo → 409', async () => {
    const request = entry(products.s, 2_000, 900, `corrida:${randomUUID()}`);
    const gate = deferred();
    const posted = deferred();
    const first = inTx(async (tx) => {
      const result = await ledger.post(tx, scope, ACTOR, [request]);
      posted.release();
      await gate.promise;
      return result;
    });
    await posted.promise;
    const sameBody = post([{ ...request, reason: 'outro texto' }]);
    const otherBody = errorOf(post([{ ...request, qtyMilli: 3_000 }]));
    await pause(300);
    gate.release();
    const [a, b, c] = await Promise.all([first, sameBody, otherBody]);
    expect(b[0]).toMatchObject({ id: a[0]!.id, replayed: true });
    expect(c).toMatchObject({ code: 'INVENTORY_IDEMPOTENCY_CONFLICT' });
    await adminCompanyScope(admin, scope);
    expect((await admin.query('SELECT 1 FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND effect_key = $3', [scope.tenantId, scope.companyId, request.effectKey])).rowCount).toBe(1);
  });

  it('movimento dentro de SAVEPOINT do Drizzle: liberado vale no commit; desfeito não deixa rastro nem saldo; o resto da transação vale', async () => {
    const before = await company(products.s);
    const kept = `sp-liberado:${randomUUID()}`;
    await inTx(async (tx) => tx.transaction(async (savepoint) => ledger.post(savepoint, scope, ACTOR, [entry(products.s, 1_000, 100, kept)])));
    const undone = `sp-desfeito:${randomUUID()}`;
    const after = `depois:${randomUUID()}`;
    await inTx(async (tx) => {
      await tx.transaction(async (savepoint) => {
        await ledger.post(savepoint, scope, ACTOR, [entry(products.s, 5_000, 5_000, undone)]);
        throw new Error('desfaz o ponto de salvamento');
      }).catch(() => undefined);
      await ledger.post(tx, scope, ACTOR, [sale(products.s, 500, after)]);
    });
    await adminCompanyScope(admin, scope);
    const keys = (await admin.query<{ effect_key: string }>('SELECT effect_key FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND effect_key = ANY($3)',
      [scope.tenantId, scope.companyId, [kept, undone, after]])).rows.map((row) => row.effect_key).sort();
    expect(keys).toEqual([after, kept].sort());
    expect(Number((await company(products.s)).stock)).toBe(Number(before.stock) + 0.5);
    expect(await divergences()).toEqual([]);
  });

  it('uma conexão por operação: duas transações seguram as DUAS conexões do pool e o razão termina (pedir uma 3ª travaria e estouraria)', async () => {
    // O pool mínimo do app é 2 (env.ts). As duas transações abertas ocupam as duas conexões até as duas terminarem o razão
    // e o serviço antigo: se qualquer função que recebe `tx` pedisse outra conexão, esperaria o pool e estouraria em 3 s.
    let reached = 0;
    const both = deferred();
    // Cada operação no seu produto (as travas de linha não se cruzam; só o pool é disputado).
    const operation = (label: 'a' | 'b') => inTx(async (tx) => {
      const product = label === 'a' ? { id: products.q, name: 'Lápis', price: 2 } : { id: products.r, name: 'Borracha', price: 1 };
      await ledger.post(tx, scope, ACTOR, [entry(product.id, 1_000, 10, `uma-${label}-${randomUUID()}`), sale(product.id, 1_000, `uma-saida-${label}-${randomUUID()}`)]);
      await new InventoryStockService().decrementForPosSale({
        db: tx, ...scope, effectKey: `pdv-uma-${label}:${randomUUID()}`, actorId: ACTOR, reason: 'Venda', items: [{ productId: product.id, name: product.name, unitPrice: product.price, quantity: 1 }],
      });
      await ledger.resolveDefaultSalesLocation(tx, scope, ACTOR, null);
      reached += 1;
      if (reached === 2) both.release();
      await both.promise;
    }, single);
    await Promise.all([operation('a'), operation('b')]);
    expect(await new PostgresInventoryReconciliationSource(single).snapshot(scope).then(findDivergences)).toEqual([]);
  });

  it('desativar depósito × entrada simultânea: nunca fica saldo em depósito inativo', async () => {
    const locations = new PostgresInventoryLocationRepository();
    // (a) a entrada trava o depósito primeiro: a desativação espera e é recusada pelo saldo.
    const gate = deferred();
    const posted = deferred();
    const entering = inTx(async (tx) => {
      const result = await ledger.post(tx, scope, ACTOR, [entry(products.s, 1_000, 100, `fundos:${randomUUID()}`, back)]);
      posted.release();
      await gate.promise;
      return result;
    });
    await posted.promise;
    const deactivating = errorOf(inTx((tx) => locations.update(tx, scope, back, { active: false }, ACTOR)));
    await pause(300);
    gate.release();
    await entering;
    expect(await deactivating).toMatchObject({ code: 'INVENTORY_LOCATION_HAS_STOCK' });
    // Esvazia o depósito (saída pelo razão) para o caso (b).
    await post([{ ...sale(products.s, 1_000), locationId: back }]);
    // (b) a desativação trava primeiro: a entrada espera e vê o depósito inativo.
    const gate2 = deferred();
    const locked = deferred();
    const deactivate = inTx(async (tx) => {
      await locations.update(tx, scope, back, { active: false }, ACTOR);
      locked.release();
      await gate2.promise;
    });
    await locked.promise;
    const late = errorOf(post([entry(products.s, 1_000, 100, `fundos-tarde:${randomUUID()}`, back)]));
    await pause(300);
    gate2.release();
    await deactivate;
    expect(await late).toMatchObject({ code: 'INVENTORY_LOCATION_INACTIVE' });
    await adminCompanyScope(admin, scope);
    const { rows } = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.inventory_location_balances b JOIN public.inventory_locations l ON l.id = b.location_id AND l.tenant_id = b.tenant_id
        WHERE b.tenant_id = $1 AND b.company_id = $2 AND NOT l.active AND b.on_hand > 0`, [scope.tenantId, scope.companyId]);
    expect(rows[0]!.n).toBe('0');
  });

  it('nenhum caminho de produção do estoque grava movimento legado (sem depósito) depois da B2', async () => {
    const pdv = new InventoryStockService(database);
    const saleKey = `pdv-legado-nao:${randomUUID()}`;
    await inTx((tx) => pdv.decrementForPosSale({ db: tx, ...scope, effectKey: saleKey, actorId: ACTOR, reason: 'Venda', items: [{ productId: products.q, name: 'Lápis', unitPrice: 2, quantity: 2 }] }));
    await inTx((tx) => pdv.reversePosSale({ db: tx, ...scope, effectKey: `${saleKey}:estorno`, originalEffectKey: saleKey, actorId: ACTOR, reason: 'Cancelamento', items: [{ productId: products.q, name: 'Lápis', unitPrice: 2, quantity: 2 }] }));
    for (const type of ['entrada', 'saida', 'ajuste'] as const) {
      await pdv.recordManualMovement({ ...scope, productId: products.q, type, quantity: type === 'ajuste' ? 50 : 1, actorId: ACTOR, idempotencyKey: `manual-${type}-${randomUUID()}` });
    }
    await adminCompanyScope(admin, scope);
    const { rows } = await admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND location_id IS NULL', [scope.tenantId, scope.companyId]);
    expect(rows[0]!.n).toBe('0');
    expect(await divergences()).toEqual([]);
  });

  /*
   * F5-L1 (antigo → novo): a divergência era fabricada pelo APP no caminho antigo (saída legada sem depósito que zerava a empresa
   * e deixava o valor velho: "saldo zero com valor"). Desde o corte: (1) o app não grava movimento sem depósito
   * (INVENTORY_LOCATION_REQUIRED) e nada muda; (2) saldo zero com valor não existe mais no banco — o CHECK validado
   * inventory_item_stock_zero_value_check recusa até o migrador (o nível "saldo_zero_com_valor" da conferência segue coberto nos
   * testes de unidade da conferência); (3) a forma legada só entra pelo migrador (manutenção): uma saída legada de 1 (2 → 1) deixa a
   * empresa divergente dos depósitos e do razão, e a garantia original continua — a conferência acusa e não corrige, e o razão
   * recusa encadear nela.
   */
  it('divergência fabricada pelo caminho antigo (só pelo migrador desde a F5-L1): a conferência acusa e não corrige; o razão recusa encadear nela', async () => {
    await post([entry(products.z, 2_000, 2_000)]);
    // Saída legada (sem depósito) de `quantity` sobre o saldo 2, gravada pelo migrador numa transação já aberta.
    const legacyOutput = (quantity: number) => admin.query(
      `INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, effect_key, reason, created_by)
       VALUES ($1, $2, $3, $4, 'output', $5, 2, $6, $7, 'Saída legada SINTETICO', 'teste')`,
      [randomUUID(), scope.tenantId, scope.companyId, products.z, -quantity, 2 - quantity, `legado-${randomUUID()}`]);
    // (1) O app (dz23_app) não grava mais o caminho antigo.
    const refused = await errorOf(inTx(async (tx) => {
      await tx.execute(sql`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, effect_key, reason, created_by)
        VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, ${products.z}::uuid, 'output', -2, 2, 0, ${`legado-${randomUUID()}`}, 'Saída legada SINTETICO', 'teste')`);
      await tx.execute(sql`UPDATE public.inventory_item_stock SET stock = 0 WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND product_id = ${products.z}::uuid`);
    }));
    const messages: string[] = [];
    for (let current = refused as { message?: string; cause?: unknown } | null, depth = 0; current && depth < 5; current = current.cause as typeof current, depth += 1) {
      messages.push(String(current.message));
    }
    expect(messages).toContain('INVENTORY_LOCATION_REQUIRED');
    expect(await company(products.z)).toEqual({ stock: '2.000', value: '2000' });
    expect((await divergences()).filter((divergence) => divergence.productId === products.z)).toEqual([]);
    // (2) Zerar a empresa deixando o valor velho: nem o migrador consegue (CHECK validado na F5-L1).
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      await legacyOutput(2);
      expect(await errorOf(admin.query('UPDATE public.inventory_item_stock SET stock = 0 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
        [scope.tenantId, scope.companyId, products.z]))).toMatchObject({ code: '23514', constraint: 'inventory_item_stock_zero_value_check' });
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await company(products.z)).toEqual({ stock: '2.000', value: '2000' });
    // (3) Caminho antigo pelo migrador (sem depósito, só quantidade, como a F2 gravava): 2 → 1, o valor velho fica.
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      await legacyOutput(1);
      await admin.query('UPDATE public.inventory_item_stock SET stock = 1 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3', [scope.tenantId, scope.companyId, products.z]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    const found = (await divergences()).filter((divergence) => divergence.productId === products.z).map((divergence) => divergence.level);
    expect(found).toEqual(['empresa_x_depositos', 'empresa_x_razao_quantidade']);
    expect(await company(products.z)).toEqual({ stock: '1.000', value: '2000' });
    expect(await errorOf(post([entry(products.z, 1_000, 100)]))).toMatchObject({ code: 'INVENTORY_LEDGER_INCONSISTENT' });
    // Valor ≠ Σ razão: o gatilho só deixa o valor mudar pelo caminho novo; aqui só com os gatilhos desligados (como um defeito
    // ou uma restauração manual faria). A conferência acusa.
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.inventory_item_stock DISABLE TRIGGER trg_inventory_item_stock_ledger');
      await adminCompanyScope(admin, scope, true);
      await admin.query('UPDATE public.inventory_item_stock SET stock_value_cents = 1500 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3', [scope.tenantId, scope.companyId, products.z]);
      await admin.query('ALTER TABLE public.inventory_item_stock ENABLE TRIGGER trg_inventory_item_stock_ledger');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    const levels = (await divergences()).filter((divergence) => divergence.productId === products.z).map((divergence) => divergence.level);
    expect(levels).toContain('empresa_x_razao_valor');
    expect(levels).toContain('empresa_x_depositos');
    expect(await company(products.z)).toEqual({ stock: '1.000', value: '1500' });
  });
});

