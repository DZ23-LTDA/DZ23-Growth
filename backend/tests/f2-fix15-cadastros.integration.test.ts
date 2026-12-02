import { randomInt, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CatalogError, DrizzleCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PartiesService, drizzlePartiesStore } from '../api/src/parties/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { CatalogItemInput } from '../api/src/catalog/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { DrizzlePartiesRepository, Party, PartyWriteContext } from '../api/src/parties/index.js';

/*
 * F2-FIX15 no Postgres real (banco descartável dz23_f2_fix15), como dz23_app (RLS da empresa):
 *   - item 25: pessoa em uso conferida dentro da transação da exclusão, com duas transações ao mesmo
 *     tempo nos dois sentidos (venda antes da exclusão, exclusão antes da venda): nunca sobra pessoa
 *     excluída com venda nova; o banco também recusa excluir pessoa com venda viva;
 *   - item 28: variação usada (linha de venda, componente de kit) não sai do item (VARIANT_IN_USE);
 *   - item 29: categoria com ciclo A→B→A e A→B→C→A recusada pela API e pelo banco (gatilho), inclusive
 *     com duas trocas cruzadas ao mesmo tempo.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = `tenant-fix15-${randomUUID()}`;
const scope = { tenantId, companyId: `empresa-${randomUUID()}` };
const actor = 'user-fix15';

type PgFailure = { code?: string; constraint?: string; message?: string; cause?: PgFailure };

function pgFailure(error: unknown): PgFailure {
  let current = error as PgFailure | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return {};
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Estado de uma promessa sem esperar por ela. */
function track<T>(promise: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let settled = false;
  const tracked = promise.finally(() => { settled = true; });
  tracked.catch(() => undefined);
  return { promise: tracked, settled: () => settled };
}

function writeContext(): PartyWriteContext {
  return { scope, actorId: actor, audit: async () => undefined, canSee: () => true, canSeeDocument: () => true };
}

/** Orçamento com uma linha (o banco exige linhas que somem o total) do item ou da variação pedidos. */
async function insertQuote(tx: DatabaseTransaction, partyId: string, line: { itemId: string; variantId?: string }): Promise<string> {
  const result = await tx.execute(sql`
    INSERT INTO public.sales_documents (tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, created_by, updated_by)
    VALUES (${scope.tenantId}, ${scope.companyId}, 'orcamento', ${randomInt(1, 2_000_000_000)}, 'rascunho', ${partyId}::uuid, CURRENT_DATE, 10, 10, ${actor}, ${actor}, ${actor})
    RETURNING id::text AS id
  `);
  const documentId = String((result.rows[0] as { id: string }).id);
  await tx.execute(sql`
    INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, position, item_id, variant_id, description, quantity, unit_price, line_total)
    VALUES (${scope.tenantId}, ${scope.companyId}, ${documentId}::uuid, 1, ${line.itemId}::uuid, ${line.variantId ?? null}::uuid, 'Linha FIX15', 1, 10, 10)
  `);
  return documentId;
}

function product(overrides: Partial<CatalogItemInput> = {}): CatalogItemInput {
  return { type: 'produto', format: 'simples', name: 'Item FIX15', sku: `FIX15-${randomUUID().slice(0, 8)}`, unit: 'UN', salePriceCents: 1000, fiscal: { ncm: '10063021' }, ...overrides };
}

describeWithDatabase('F2-FIX15: integridade dos cadastros no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let parties: DrizzlePartiesRepository;
  let service: PartiesService;
  let catalog: DrizzleCatalogRepository;
  let plainItemId: string;

  async function cleanup(): Promise<void> {
    for (const table of ['sales_document_items', 'sales_documents', 'catalog_kit_components', 'catalog_item_variants', 'catalog_items', 'catalog_categories', 'party_addresses', 'party_contacts', 'parties']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
  }

  async function newParty(name: string): Promise<Party> {
    return database.withTenantScope(scope, (tx) => parties.create(tx, scope, { kind: 'pj', roles: ['customer'], name }, actor));
  }

  /** Pessoas excluídas desta empresa que têm venda viva: tem de ser sempre 0. */
  async function deletedWithSales(): Promise<number> {
    const result = await admin.query(`
      SELECT count(*)::int AS total FROM public.parties p
       WHERE p.tenant_id = $1 AND p.deleted_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.sales_documents d WHERE d.tenant_id = p.tenant_id AND d.company_id = p.company_id AND d.party_id = p.id AND d.deleted_at IS NULL)
    `, [tenantId]);
    return Number(result.rows[0].total);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '6',
      DATABASE_CONNECTION_TIMEOUT: '10000',
      DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    const store = drizzlePartiesStore(database);
    parties = store.repository as DrizzlePartiesRepository;
    service = new PartiesService(store);
    catalog = new DrizzleCatalogRepository(database);
    await cleanup();
    plainItemId = (await database.withTenantScope(scope, (tx) => catalog.create(tx, scope, product({ name: 'Item Simples FIX15' }), actor))).id;
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  describe('item 25: pessoa em uso sob concorrência', () => {
    it('venda gravada antes (sem commit) e exclusão depois: a exclusão espera a venda e devolve 409 PARTY_IN_USE', async () => {
      const party = await newParty('Cliente Corrida 1');
      const inserted = deferred();
      const release = deferred();
      const sale = database.withTenantScope(scope, async (tx) => {
        await insertQuote(tx, party.id, { itemId: plainItemId });
        inserted.resolve();
        await release.promise;
      });
      await inserted.promise;
      const removal = track(service.remove(writeContext(), party, () => undefined));
      await sleep(400);
      // A exclusão está esperando a trava da venda (a venda ainda não terminou).
      expect(removal.settled()).toBe(false);
      release.resolve();
      await sale;
      await expect(removal.promise).rejects.toMatchObject({ code: 'PARTY_IN_USE', statusCode: 409 });
      expect(await parties.get(scope, party.id)).not.toBeNull();
      expect(await deletedWithSales()).toBe(0);
    });

    it('exclusão em andamento (sem commit) e venda depois: a venda espera e é recusada (pessoa excluída)', async () => {
      const party = await newParty('Cliente Corrida 2');
      const locked = deferred();
      const release = deferred();
      const removal = database.withTenantScope(scope, async (tx) => {
        await parties.update(tx, scope, party.id, {}, actor); // trava a linha (FOR UPDATE), como o serviço
        await parties.softDelete(tx, scope, party.id, actor);
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const sale = track(database.withTenantScope(scope, (tx) => insertQuote(tx, party.id, { itemId: plainItemId })));
      await sleep(400);
      expect(sale.settled()).toBe(false);
      release.resolve();
      await removal;
      const failure = await sale.promise.then(() => null, (error: unknown) => pgFailure(error));
      expect(failure).toMatchObject({ code: '23503', constraint: 'sales_documents_party_fkey' });
      expect(await parties.get(scope, party.id)).toBeNull();
      expect(await deletedWithSales()).toBe(0);
    });

    it('o banco recusa excluir (lógico) pessoa com venda viva, mesmo sem a conferência da API', async () => {
      const party = await newParty('Cliente Com Venda');
      await database.withTenantScope(scope, (tx) => insertQuote(tx, party.id, { itemId: plainItemId }));
      const failure = await database.withTenantScope(scope, (tx) => tx.execute(sql`
        UPDATE public.parties SET deleted_at = pg_catalog.now() WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${party.id}::uuid
      `)).then(() => null, (error: unknown) => pgFailure(error));
      expect(failure).toMatchObject({ code: '23503', message: 'PARTY_IN_USE' });
      // Pelo repositório (o desfazer da importação usa softDelete direto): erro de domínio, não 500.
      await expect(database.withTenantScope(scope, (tx) => parties.softDelete(tx, scope, party.id, actor))).rejects.toMatchObject({ code: 'PARTY_IN_USE' });
      expect(await parties.get(scope, party.id)).not.toBeNull();
    });

    it('pessoa sem venda continua sendo excluída normalmente', async () => {
      const party = await newParty('Cliente Sem Venda');
      await service.remove(writeContext(), party, () => undefined);
      expect(await parties.get(scope, party.id)).toBeNull();
    });
  });

  describe('item 28: variação em uso', () => {
    it('variação numa linha de venda não sai do item (VARIANT_IN_USE); a não usada sai', async () => {
      const party = await newParty('Cliente Variação');
      const shirt = await database.withTenantScope(scope, (tx) => catalog.create(tx, scope, product({
        name: 'Camiseta FIX15', format: 'com_variacao',
        variants: [{ attributes: { Tamanho: 'P' }, sku: `FIX15-P-${randomUUID().slice(0, 6)}` }, { attributes: { Tamanho: 'M' }, sku: `FIX15-M-${randomUUID().slice(0, 6)}` }],
      }), actor));
      const [small, medium] = shirt.variants;
      await database.withTenantScope(scope, (tx) => insertQuote(tx, party.id, { itemId: shirt.id, variantId: medium!.id }));
      const keepSmall = { variants: [{ id: small!.id, attributes: small!.attributes, sku: small!.sku }] };
      const failure = await database.withTenantScope(scope, (tx) => catalog.update(tx, scope, shirt.id, keepSmall, actor)).then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(CatalogError);
      expect(failure).toMatchObject({ code: 'VARIANT_IN_USE' });
      const keepMedium = { variants: [{ id: medium!.id, attributes: medium!.attributes, sku: medium!.sku }] };
      const { after } = await database.withTenantScope(scope, (tx) => catalog.update(tx, scope, shirt.id, keepMedium, actor));
      expect(after.variants.map((variant) => variant.id)).toEqual([medium!.id]);
    });

    it('variação usada como componente de kit não sai do item (VARIANT_IN_USE)', async () => {
      const mug = await database.withTenantScope(scope, (tx) => catalog.create(tx, scope, product({
        name: 'Caneca FIX15', format: 'com_variacao',
        variants: [{ attributes: { Cor: 'Azul' }, sku: `FIX15-AZ-${randomUUID().slice(0, 6)}`, salePriceCents: 1500 }, { attributes: { Cor: 'Preta' }, sku: `FIX15-PR-${randomUUID().slice(0, 6)}`, salePriceCents: 1500 }],
      }), actor));
      const [blue, black] = mug.variants;
      await database.withTenantScope(scope, (tx) => catalog.create(tx, scope, product({
        type: 'kit', name: 'Kit Caneca FIX15', salePriceCents: 1500, fiscal: { ncm: '10063021' },
        kit: { pricing: 'fixo', components: [{ componentItemId: mug.id, componentVariantId: blue!.id, quantity: '1', unitPriceCents: 1500 }] },
      } as Partial<CatalogItemInput>), actor));
      const failure = await database.withTenantScope(scope, (tx) => catalog.update(tx, scope, mug.id, { variants: [{ id: black!.id, attributes: black!.attributes, sku: black!.sku, salePriceCents: 1500 }] }, actor))
        .then(() => null, (error: unknown) => error);
      expect(failure).toMatchObject({ code: 'VARIANT_IN_USE' });
    });
  });

  describe('item 29: categoria sem ciclo', () => {
    it('A→B→A e A→B→C→A recusados pela API com CATEGORY_CYCLE; pai válido continua aceito', async () => {
      const create = (name: string, parentId?: string) => database.withTenantScope(scope, (tx) => catalog.createCategory(tx, scope, { name, ...(parentId ? { parentId } : {}) }, actor));
      const a = await create(`A-${randomUUID().slice(0, 6)}`);
      const b = await create(`B-${randomUUID().slice(0, 6)}`, a.id);
      const c = await create(`C-${randomUUID().slice(0, 6)}`, b.id);
      const move = (id: string, parentId: string) => database.withTenantScope(scope, (tx) => catalog.updateCategory(tx, scope, id, { parentId }, actor));
      await expect(move(a.id, b.id)).rejects.toMatchObject({ code: 'CATEGORY_CYCLE' });
      await expect(move(a.id, c.id)).rejects.toMatchObject({ code: 'CATEGORY_CYCLE' });
      const d = await create(`D-${randomUUID().slice(0, 6)}`);
      const { after } = await move(a.id, d.id);
      expect(after.parentId).toBe(d.id);
    });

    it('o banco recusa o ciclo mesmo sem a conferência da API (UPDATE direto)', async () => {
      const a = await database.withTenantScope(scope, (tx) => catalog.createCategory(tx, scope, { name: `DA-${randomUUID().slice(0, 6)}` }, actor));
      const b = await database.withTenantScope(scope, (tx) => catalog.createCategory(tx, scope, { name: `DB-${randomUUID().slice(0, 6)}`, parentId: a.id }, actor));
      const failure = await database.withTenantScope(scope, (tx) => tx.execute(sql`
        UPDATE public.catalog_categories SET parent_id = ${b.id}::uuid WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${a.id}::uuid
      `)).then(() => null, (error: unknown) => pgFailure(error));
      expect(failure).toMatchObject({ code: '23514', message: 'CATEGORY_CYCLE' });
    });

    it('duas trocas cruzadas ao mesmo tempo (A sob B e B sob A): uma passa, a outra é recusada', async () => {
      const a = await database.withTenantScope(scope, (tx) => catalog.createCategory(tx, scope, { name: `XA-${randomUUID().slice(0, 6)}` }, actor));
      const b = await database.withTenantScope(scope, (tx) => catalog.createCategory(tx, scope, { name: `XB-${randomUUID().slice(0, 6)}` }, actor));
      const moved = deferred();
      const release = deferred();
      const first = database.withTenantScope(scope, async (tx) => {
        await tx.execute(sql`UPDATE public.catalog_categories SET parent_id = ${b.id}::uuid WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${a.id}::uuid`);
        moved.resolve();
        await release.promise;
      });
      await moved.promise;
      const second = track(database.withTenantScope(scope, (tx) => tx.execute(sql`
        UPDATE public.catalog_categories SET parent_id = ${a.id}::uuid WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${b.id}::uuid
      `)));
      await sleep(400);
      release.resolve();
      await first;
      const failure = await second.promise.then(() => null, (error: unknown) => pgFailure(error));
      expect(failure).toMatchObject({ code: '23514', message: 'CATEGORY_CYCLE' });
      const rows = await admin.query('SELECT id::text, parent_id::text FROM public.catalog_categories WHERE id = ANY($1::uuid[]) ORDER BY name', [[a.id, b.id]]);
      expect(rows.rows).toEqual([{ id: a.id, parent_id: b.id }, { id: b.id, parent_id: null }]);
    });
  });
});
