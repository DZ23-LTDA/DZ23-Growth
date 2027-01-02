import { sql } from 'drizzle-orm';

import { versionOf } from '../database/row-version.js';
import { escapeLikePattern } from '../search/search-text.js';
import { CatalogError } from './catalog.errors.js';
import {
  assertListQuery,
  assertScope,
  assertVariantIds,
  centsToNumeric,
  mergeCatalogPatch,
  normalizeDecimal,
  numericToCents,
  prepareCatalogItem,
  prepareCategory,
  skusToCheck,
} from './catalog-prepare.js';
import { catalogIssue, kitPriceCents } from './catalog-rules.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { PreparedCatalogItem } from './catalog-prepare.js';
import type {
  CatalogCategory,
  CatalogCategoryInput,
  CatalogComponentInfo,
  CatalogCreateOptions,
  CatalogFiscal,
  CatalogItem,
  CatalogItemInput,
  CatalogItemPatch,
  CatalogListQuery,
  CatalogListResult,
  CatalogOrigin,
  CatalogPriceChange,
  CatalogPriceTarget,
  CatalogPriceTargetFilter,
  CatalogPriceWriter,
  CatalogRepository,
  CatalogScope,
  CatalogSkuMatch,
  CatalogVariant,
  KitComponent,
  KitPricing,
} from './catalog.types.js';

/**
 * Tabelas de outras tarefas que apontam para o item (`item_id`). A consulta é tolerante: só olha a
 * tabela/coluna que já existe no banco (C1 tabela de preço, C2 itens da venda, D1 itens do
 * contrato). Se a tarefa dona usar outro nome de coluna, ela acrescenta aqui.
 */
const FUTURE_ITEM_REFERENCES: ReadonlyArray<{ table: string; column: string }> = [
  { table: 'price_list_items', column: 'item_id' },
  { table: 'sales_document_items', column: 'item_id' },
  { table: 'sales_contract_items', column: 'item_id' },
];

/**
 * F2-FIX15 (item 28): onde uma VARIAÇÃO é usada — linha de venda/orçamento/pedido (o PDV espelha em
 * Vendas), item de contrato, tabela de preço, saldo de estoque e componente de kit. Compras e linha do
 * PDV ainda não guardam variação (tabelas futuras: só contam se a coluna existir). Variação usada não
 * sai do item (VARIANT_IN_USE): inativa-se.
 */
const VARIANT_REFERENCES: ReadonlyArray<{ table: string; column: string }> = [
  { table: 'sales_document_items', column: 'variant_id' },
  { table: 'sales_contract_items', column: 'variant_id' },
  { table: 'price_list_items', column: 'variant_id' },
  { table: 'inventory_item_stock', column: 'variant_id' },
  { table: 'catalog_kit_components', column: 'component_variant_id' },
  { table: 'pos_sale_items', column: 'variant_id' },
  { table: 'purchase_order_items', column: 'variant_id' },
];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

type Row = Record<string, unknown>;

/**
 * F2-B2: catálogo no Postgres. Leituras abrem `withTenantScope` (o RLS da empresa decide) e ainda
 * filtram tenant_id/company_id; escritas rodam na transação de quem chama, que já está no escopo da
 * empresa (B4 junta a auditoria na mesma transação). O banco é a última linha de defesa (SKU único
 * entre itens e variações sob trava, kit sem kit, tipo imutável): o erro dele vira o mesmo
 * CatalogError da conferência prévia.
 */
export class DrizzleCatalogRepository implements CatalogRepository<DatabaseTransaction>, CatalogPriceWriter<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  async list(scope: CatalogScope, query: CatalogListQuery): Promise<CatalogListResult> {
    const checked = assertScope(scope);
    assertListQuery(query);
    if (query.categoryId !== undefined && !UUID_PATTERN.test(query.categoryId)) return { items: [], total: 0 };
    return this.database.withTenantScope(checked, async (tx) => {
      const filters: SQL[] = [sql`i.tenant_id = ${checked.tenantId}`, sql`i.company_id = ${checked.companyId}`, sql`i.deleted_at IS NULL`];
      if (query.types?.length) filters.push(sql`i.type IN (${sql.join(query.types.map((type) => sql`${type}`), sql`, `)})`);
      if (query.categoryId !== undefined) filters.push(sql`i.category_id = ${query.categoryId}::uuid`);
      if (query.active !== undefined) filters.push(sql`i.active = ${query.active}`);
      if (query.ownerId !== undefined) filters.push(sql`i.owner_id = ${query.ownerId}`);
      const term = query.search?.trim();
      if (term) {
        const escaped = escapeLikePattern(term);
        filters.push(sql`(
          i.search_text LIKE ('%' || dz23_private.search_normalize(${escaped}) || '%')
          OR EXISTS (
            SELECT 1 FROM public.catalog_item_variants v
             WHERE v.tenant_id = i.tenant_id AND v.company_id = i.company_id AND v.item_id = i.id AND v.deleted_at IS NULL
               AND (pg_catalog.lower(v.sku) LIKE ('%' || pg_catalog.lower(${escaped}) || '%') OR v.gtin LIKE ('%' || ${escaped} || '%'))
          ))`);
      }
      // F2-FIX14: código exato do leitor do Caixa — SKU sem caixa ou GTIN igual, no item ou numa variação.
      const code = query.code?.trim();
      if (code) {
        filters.push(sql`(
          pg_catalog.lower(i.sku) = pg_catalog.lower(${code}) OR i.gtin = ${code}
          OR EXISTS (
            SELECT 1 FROM public.catalog_item_variants v
             WHERE v.tenant_id = i.tenant_id AND v.company_id = i.company_id AND v.item_id = i.id AND v.deleted_at IS NULL
               AND (pg_catalog.lower(v.sku) = pg_catalog.lower(${code}) OR v.gtin = ${code})
          ))`);
      }
      const result = await tx.execute(sql`
        SELECT i.id::text AS id, pg_catalog.count(*) OVER () AS total
          FROM public.catalog_items i
         WHERE ${sql.join(filters, sql` AND `)}
         ORDER BY dz23_private.search_normalize(i.name), pg_catalog.lower(i.sku), i.id
         LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}
      `);
      const rows = result.rows as Row[];
      let total = rows.length > 0 ? Number(rows[0]!.total) : 0;
      if (rows.length === 0 && query.page > 1) {
        const counted = await tx.execute(sql`SELECT pg_catalog.count(*) AS total FROM public.catalog_items i WHERE ${sql.join(filters, sql` AND `)}`);
        total = Number((counted.rows[0] as Row | undefined)?.total ?? 0);
      }
      const items = await this.loadItems(tx, checked, rows.map((row) => String(row.id)));
      return { items, total };
    });
  }

  async get(scope: CatalogScope, id: string): Promise<CatalogItem | null> {
    const checked = assertScope(scope);
    if (!UUID_PATTERN.test(id)) return null;
    return this.database.withTenantScope(checked, async (tx) => (await this.loadItems(tx, checked, [id]))[0] ?? null);
  }

  async findBySku(scope: CatalogScope, sku: string): Promise<CatalogSkuMatch | null> {
    const checked = assertScope(scope);
    return this.database.withTenantScope(checked, async (tx) => {
      const owners = await this.skuOwners(tx, checked, [sku], null);
      return owners[0] ? (owners[0].variantId ? { itemId: owners[0].itemId, variantId: owners[0].variantId } : { itemId: owners[0].itemId }) : null;
    });
  }

  async findByCodes(scope: CatalogScope, codes: { gtins: readonly string[]; skus: readonly string[] }): Promise<{ byGtin: Map<string, CatalogItem>; bySku: Map<string, CatalogItem> }> {
    const checked = assertScope(scope);
    return this.database.withTenantScope(checked, async (tx) => {
      const owners = new Map<string, string>();
      // A ordem de `skuOwners` põe o item antes da variação: vale o primeiro dono.
      for (const owner of await this.skuOwners(tx, checked, codes.skus, null)) if (!owners.has(owner.sku)) owners.set(owner.sku, owner.itemId);
      const gtins = [...new Set(codes.gtins)];
      const found = gtins.length === 0 ? [] : (await tx.execute(sql`
        SELECT DISTINCT ON (code.gtin) code.gtin, i.id::text AS id
          FROM pg_catalog.jsonb_array_elements_text(${JSON.stringify(gtins)}::jsonb) AS code(gtin)
         CROSS JOIN LATERAL (
            SELECT own.id FROM public.catalog_items own WHERE own.tenant_id = ${checked.tenantId} AND own.company_id = ${checked.companyId} AND own.gtin = code.gtin
             UNION
            SELECT v.item_id FROM public.catalog_item_variants v WHERE v.tenant_id = ${checked.tenantId} AND v.company_id = ${checked.companyId} AND v.gtin = code.gtin AND v.deleted_at IS NULL
          ) AS owner
          JOIN public.catalog_items i ON i.tenant_id = ${checked.tenantId} AND i.company_id = ${checked.companyId} AND i.id = owner.id
         WHERE i.deleted_at IS NULL AND i.active
         ORDER BY code.gtin, dz23_private.search_normalize(i.name), pg_catalog.lower(i.sku), i.id
      `)).rows as Row[];
      const items = new Map((await this.loadItems(tx, checked, [...new Set([...owners.values(), ...found.map((row) => String(row.id))])])).map((item) => [item.id, item]));
      const pick = (pairs: ReadonlyArray<readonly [string, string]>) => new Map(pairs.flatMap(([code, id]) => (items.has(id) ? [[code, items.get(id)!] as const] : [])));
      return { byGtin: pick(found.map((row) => [String(row.gtin), String(row.id)])), bySku: pick([...owners]) };
    });
  }

  async create(tx: DatabaseTransaction, scope: CatalogScope, input: CatalogItemInput, actorId: string, options: CatalogCreateOptions = {}): Promise<CatalogItem> {
    const checked = assertScope(scope);
    if (options.id !== undefined && !UUID_PATTERN.test(options.id)) throw new Error('CATALOG_ITEM_ID_INVALID');
    const prepared = prepareCatalogItem(input, { components: await this.componentInfo(tx, checked, input) });
    await this.assertReferences(tx, checked, prepared, null);
    const id = await mapDatabaseError(async () => {
      // F2-B4: id fixo (criação idempotente) ou o padrão do banco (gen_random_uuid()).
      const inserted = await tx.execute(sql`
        INSERT INTO public.catalog_items (
          id, tenant_id, company_id, type, format, name, sku, gtin, unit, sale_price, cost_price, category_id, description,
          ncm, cest, origin, nbs, cclasstrib, ind_op, service_code_lc116, ctribnac, gross_weight_kg, net_weight_kg, kit_pricing,
          active, owner_id, import_batch_id, is_demo, legacy_source, created_by, updated_by, tracks_lots, tracks_expiry
        ) VALUES (
          COALESCE(${options.id ?? null}::uuid, pg_catalog.gen_random_uuid()), ${checked.tenantId}, ${checked.companyId}, ${prepared.type}, ${prepared.format}, ${prepared.name}, ${prepared.sku},
          ${prepared.gtin ?? null}, ${prepared.unit}, ${centsToNumeric(prepared.salePriceCents)}::numeric,
          ${optionalMoney(prepared.costPriceCents)}::numeric, ${prepared.categoryId ?? null}::uuid, ${prepared.description ?? null},
          ${prepared.fiscal.ncm ?? null}, ${prepared.fiscal.cest ?? null}, ${prepared.fiscal.origin ?? null}::smallint,
          ${prepared.fiscal.nbs ?? null}, ${prepared.fiscal.cClassTrib ?? null}, ${prepared.fiscal.indOp ?? null},
          ${prepared.fiscal.serviceCodeLc116 ?? null}, ${prepared.fiscal.cTribNac ?? null}, ${prepared.grossWeightKg ?? null}::numeric, ${prepared.netWeightKg ?? null}::numeric,
          ${prepared.kit?.pricing ?? null}, ${prepared.active}, ${actorId}, ${prepared.importBatchId ?? null}::uuid, ${prepared.isDemo},
          ${prepared.legacySource ?? null}, ${actorId}, ${actorId}, ${prepared.tracksLots}, ${prepared.tracksExpiry}
        ) RETURNING id::text AS id
      `);
      const newId = String((inserted.rows[0] as Row).id);
      await this.insertVariants(tx, checked, newId, prepared.variants, actorId);
      await this.insertComponents(tx, checked, newId, prepared.kit?.components ?? [], actorId);
      return newId;
    });
    return (await this.loadItems(tx, checked, [id]))[0]!;
  }

  async update(tx: DatabaseTransaction, scope: CatalogScope, id: string, patch: CatalogItemPatch, actorId: string): Promise<{ before: CatalogItem; after: CatalogItem }> {
    const checked = assertScope(scope);
    const before = await this.lockItem(tx, checked, id);
    const input = mergeCatalogPatch(before, patch);
    const prepared = prepareCatalogItem(input, { components: await this.componentInfo(tx, checked, input), selfId: id });
    assertVariantIds(before, prepared);
    await this.assertReferences(tx, checked, prepared, id);
    await mapDatabaseError(async () => {
      // Ordem: remove (lógico) as variações que saíram, atualiza o item e as variações que ficaram e
      // cria as novas — assim o SKU e a combinação de uma variação removida já estão livres.
      const kept = new Set(prepared.variants.flatMap((variant) => (variant.id ? [variant.id] : [])));
      const removed = before.variants.filter((variant) => !kept.has(variant.id)).map((variant) => variant.id);
      if (removed.length > 0) {
        if (await this.variantsInUse(tx, checked, id, removed)) throw new CatalogError('VARIANT_IN_USE');
        await tx.execute(sql`
          UPDATE public.catalog_item_variants SET deleted_at = pg_catalog.now(), updated_by = ${actorId}
           WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND item_id = ${id}::uuid
             AND id IN (${sql.join(removed.map((variantId) => sql`${variantId}::uuid`), sql`, `)})
        `);
      }
      await tx.execute(sql`
        UPDATE public.catalog_items SET
          format = ${prepared.format}, name = ${prepared.name}, sku = ${prepared.sku}, gtin = ${prepared.gtin ?? null}, unit = ${prepared.unit},
          sale_price = ${centsToNumeric(prepared.salePriceCents)}::numeric, cost_price = ${optionalMoney(prepared.costPriceCents)}::numeric,
          category_id = ${prepared.categoryId ?? null}::uuid, description = ${prepared.description ?? null},
          ncm = ${prepared.fiscal.ncm ?? null}, cest = ${prepared.fiscal.cest ?? null}, origin = ${prepared.fiscal.origin ?? null}::smallint,
          nbs = ${prepared.fiscal.nbs ?? null}, cclasstrib = ${prepared.fiscal.cClassTrib ?? null}, ind_op = ${prepared.fiscal.indOp ?? null},
          service_code_lc116 = ${prepared.fiscal.serviceCodeLc116 ?? null}, ctribnac = ${prepared.fiscal.cTribNac ?? null},
          gross_weight_kg = ${prepared.grossWeightKg ?? null}::numeric, net_weight_kg = ${prepared.netWeightKg ?? null}::numeric,
          kit_pricing = ${prepared.kit?.pricing ?? null}, active = ${prepared.active},
          tracks_lots = ${prepared.tracksLots}, tracks_expiry = ${prepared.tracksExpiry},
          import_batch_id = ${prepared.importBatchId ?? null}::uuid, is_demo = ${prepared.isDemo}, updated_by = ${actorId}
        WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND id = ${id}::uuid AND deleted_at IS NULL
      `);
      for (const [position, variant] of prepared.variants.entries()) {
        if (!variant.id) continue;
        await tx.execute(sql`
          UPDATE public.catalog_item_variants SET
            attributes = ${JSON.stringify(variant.attributes)}::jsonb, sku = ${variant.sku}, gtin = ${variant.gtin ?? null},
            sale_price = ${optionalMoney(variant.salePriceCents)}::numeric, cost_price = ${optionalMoney(variant.costPriceCents)}::numeric,
            active = ${variant.active}, position = ${position}, updated_by = ${actorId}
           WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND item_id = ${id}::uuid AND id = ${variant.id}::uuid
        `);
      }
      await this.insertVariants(tx, checked, id, prepared.variants, actorId, true);
      if (before.type === 'kit') {
        await tx.execute(sql`
          DELETE FROM public.catalog_kit_components
           WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND kit_item_id = ${id}::uuid
        `);
        await this.insertComponents(tx, checked, id, prepared.kit?.components ?? [], actorId);
      }
    });
    const after = (await this.loadItems(tx, checked, [id]))[0]!;
    return { before, after };
  }

  async softDelete(tx: DatabaseTransaction, scope: CatalogScope, id: string, actorId: string): Promise<void> {
    const checked = assertScope(scope);
    await this.lockItem(tx, checked, id);
    if (await this.usedInKit(tx, checked, id) || await this.referencedElsewhere(tx, id)) throw new CatalogError('CATALOG_ITEM_IN_USE');
    await tx.execute(sql`
      UPDATE public.catalog_item_variants SET deleted_at = pg_catalog.now(), updated_by = ${actorId}
       WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND item_id = ${id}::uuid AND deleted_at IS NULL
    `);
    await tx.execute(sql`
      UPDATE public.catalog_items SET deleted_at = pg_catalog.now(), updated_by = ${actorId}
       WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND id = ${id}::uuid AND deleted_at IS NULL
    `);
  }

  async isReferenced(scope: CatalogScope, id: string, transaction?: DatabaseTransaction): Promise<boolean> {
    const checked = assertScope(scope);
    if (!UUID_PATTERN.test(id)) return false;
    const check = async (tx: DatabaseTransaction) => await this.usedInKit(tx, checked, id) || this.referencedElsewhere(tx, id);
    if (!transaction) return this.database.withTenantScope(checked, check);
    // F2-FIX17: na transação de quem chama (desfazer importação), trava o item vivo antes de conferir —
    // a mesma ordem da exclusão (softDelete), então a resposta vale até o fim da transação.
    const locked = await transaction.execute(sql`
      SELECT id FROM public.catalog_items
       WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND id = ${id}::uuid AND deleted_at IS NULL
       FOR UPDATE
    `);
    if (locked.rows.length === 0) return false;
    return check(transaction);
  }

  /**
   * F2-B4: itens do reajuste em lote, na transação de quem chama. Com `lock`, trava as linhas
   * (FOR UPDATE): a aplicação confere o hash dos preços e grava sem ninguém mudar no meio.
   */
  async listPriceTargets(tx: DatabaseTransaction, scope: CatalogScope, filter: CatalogPriceTargetFilter, options: { limit: number; lock?: boolean }): Promise<CatalogPriceTarget[]> {
    const checked = assertScope(scope);
    const filters: SQL[] = [sql`tenant_id = ${checked.tenantId}`, sql`company_id = ${checked.companyId}`, sql`deleted_at IS NULL`];
    if (filter.categoryId !== undefined) {
      if (!UUID_PATTERN.test(filter.categoryId)) return [];
      filters.push(sql`category_id = ${filter.categoryId}::uuid`);
    }
    if (filter.type !== undefined) filters.push(sql`type = ${filter.type}`);
    if (filter.itemIds !== undefined) {
      const ids = filter.itemIds.filter((id) => UUID_PATTERN.test(id));
      if (ids.length === 0) return [];
      filters.push(sql`id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`);
    }
    const limit = Math.max(0, Math.trunc(options.limit));
    const result = await tx.execute(sql`
      SELECT id::text AS id, name, type, sale_price::text AS sale_price, kit_pricing
        FROM public.catalog_items
       WHERE ${sql.join(filters, sql` AND `)}
       ORDER BY dz23_private.search_normalize(name), id
       LIMIT ${limit}
       ${options.lock ? sql`FOR UPDATE` : sql``}
    `);
    return (result.rows as Row[]).map((row) => ({
      id: String(row.id),
      name: String(row.name),
      type: row.type as CatalogItem['type'],
      salePriceCents: numericToCents(String(row.sale_price)),
      kitPricing: (row.kit_pricing ?? null) as KitPricing | null,
    }));
  }

  /** F2-B4: um UPDATE por bloco; só troca a linha cujo preço ainda é o de antes. Devolve quantas trocou. */
  async applySalePrices(tx: DatabaseTransaction, scope: CatalogScope, changes: readonly CatalogPriceChange[], actorId: string): Promise<number> {
    const checked = assertScope(scope);
    const valid = changes.filter((change) => UUID_PATTERN.test(change.id));
    let updated = 0;
    // Blocos de 1 000 linhas: 3 parâmetros por linha, longe do limite de 65 535 do protocolo.
    for (let start = 0; start < valid.length; start += 1000) {
      const chunk = valid.slice(start, start + 1000);
      const values = sql.join(chunk.map((change) => sql`(${change.id}::uuid, ${centsToNumeric(change.beforeCents)}::numeric, ${centsToNumeric(change.afterCents)}::numeric)`), sql`, `);
      const result = await tx.execute(sql`
        UPDATE public.catalog_items AS i SET sale_price = v.after_price, updated_by = ${actorId}
          FROM (VALUES ${values}) AS v(id, before_price, after_price)
         WHERE i.tenant_id = ${checked.tenantId} AND i.company_id = ${checked.companyId} AND i.id = v.id
           AND i.deleted_at IS NULL AND i.sale_price = v.before_price
        RETURNING i.id
      `);
      updated += result.rows.length;
    }
    return updated;
  }

  /** F2-FIX2: kits "soma" que seguiam o preço dos itens reajustados (ver o contrato em catalog.types.ts). */
  async recalculateSumKits(tx: DatabaseTransaction, scope: CatalogScope, changes: readonly CatalogPriceChange[], actorId: string): Promise<number> {
    const checked = assertScope(scope);
    const valid = changes.filter((change) => UUID_PATTERN.test(change.id) && change.afterCents !== change.beforeCents);
    const kitIds = new Set<string>();
    for (let start = 0; start < valid.length; start += 1000) {
      const chunk = valid.slice(start, start + 1000);
      const values = sql.join(chunk.map((change) => sql`(${change.id}::uuid, ${centsToNumeric(change.beforeCents)}::numeric, ${centsToNumeric(change.afterCents)}::numeric)`), sql`, `);
      // Só o componente que estava com o preço de antes do item (seguia o item) e sem variação com
      // preço próprio; o kit precisa ser "soma", vivo e desta empresa.
      const result = await tx.execute(sql`
        UPDATE public.catalog_kit_components AS c SET unit_price = v.after_price, updated_by = ${actorId}
          FROM (VALUES ${values}) AS v(id, before_price, after_price), public.catalog_items AS k
         WHERE c.tenant_id = ${checked.tenantId} AND c.company_id = ${checked.companyId} AND c.deleted_at IS NULL
           AND c.component_item_id = v.id AND c.unit_price = v.before_price
           AND k.tenant_id = c.tenant_id AND k.company_id = c.company_id AND k.id = c.kit_item_id
           AND k.deleted_at IS NULL AND k.type = 'kit' AND k.kit_pricing = 'soma'
           AND (c.component_variant_id IS NULL OR EXISTS (
             SELECT 1 FROM public.catalog_item_variants cv
              WHERE cv.tenant_id = c.tenant_id AND cv.company_id = c.company_id AND cv.item_id = c.component_item_id
                AND cv.id = c.component_variant_id AND cv.sale_price IS NULL))
        RETURNING c.kit_item_id::text AS kit_item_id
      `);
      for (const row of result.rows as Row[]) kitIds.add(String(row.kit_item_id));
    }
    if (kitIds.size === 0) return 0;
    const ids = [...kitIds].sort();
    // Trava os kits (ordem estável) e recalcula pelo mesmo cálculo da criação/edição (kitPriceCents).
    await tx.execute(sql`
      SELECT id FROM public.catalog_items
       WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND deleted_at IS NULL
         AND id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
       ORDER BY id
       FOR UPDATE
    `);
    let recalculated = 0;
    for (const kit of await this.loadItems(tx, checked, ids)) {
      if (kit.type !== 'kit' || kit.kit?.pricing !== 'soma') continue;
      const next = kitPriceCents(kit);
      if (next === kit.salePriceCents) continue;
      await tx.execute(sql`
        UPDATE public.catalog_items SET sale_price = ${centsToNumeric(next)}::numeric, updated_by = ${actorId}
         WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND id = ${kit.id}::uuid AND deleted_at IS NULL
      `);
      recalculated += 1;
    }
    return recalculated;
  }

  /** F2-FIX2: item vivo travado na transação de quem chama (reconferência de acesso pelo dono). */
  lock(tx: DatabaseTransaction, scope: CatalogScope, id: string): Promise<CatalogItem> {
    return this.lockItem(tx, assertScope(scope), id);
  }

  async listCategories(scope: CatalogScope): Promise<CatalogCategory[]> {
    const checked = assertScope(scope);
    return this.database.withTenantScope(checked, async (tx) => {
      const result = await tx.execute(sql`
        SELECT id::text AS id, name, parent_id::text AS parent_id, created_at, updated_at FROM public.catalog_categories
         WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND deleted_at IS NULL
         ORDER BY dz23_private.search_normalize(name), id
      `);
      return (result.rows as Row[]).map(toCategory);
    });
  }

  async createCategory(tx: DatabaseTransaction, scope: CatalogScope, input: CatalogCategoryInput, actorId: string): Promise<CatalogCategory> {
    const checked = assertScope(scope);
    const prepared = prepareCategory(input);
    await this.assertCategory(tx, checked, prepared, null);
    return mapDatabaseError(async () => {
      const result = await tx.execute(sql`
        INSERT INTO public.catalog_categories (tenant_id, company_id, name, parent_id, created_by, updated_by)
        VALUES (${checked.tenantId}, ${checked.companyId}, ${prepared.name}, ${prepared.parentId ?? null}::uuid, ${actorId}, ${actorId})
        RETURNING id::text AS id, name, parent_id::text AS parent_id, created_at, updated_at
      `);
      return toCategory(result.rows[0] as Row);
    });
  }

  async updateCategory(tx: DatabaseTransaction, scope: CatalogScope, id: string, patch: Partial<CatalogCategoryInput>, actorId: string): Promise<{ before: CatalogCategory; after: CatalogCategory }> {
    const checked = assertScope(scope);
    const before = await this.lockCategory(tx, checked, id);
    const prepared = prepareCategory(patch, { name: before.name, ...(before.parentId ? { parentId: before.parentId } : {}) });
    await this.assertCategory(tx, checked, prepared, id);
    const after = await mapDatabaseError(async () => {
      const result = await tx.execute(sql`
        UPDATE public.catalog_categories SET name = ${prepared.name}, parent_id = ${prepared.parentId ?? null}::uuid, updated_by = ${actorId}
         WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND id = ${id}::uuid AND deleted_at IS NULL
        RETURNING id::text AS id, name, parent_id::text AS parent_id, created_at, updated_at
      `);
      return toCategory(result.rows[0] as Row);
    });
    return { before, after };
  }

  async softDeleteCategory(tx: DatabaseTransaction, scope: CatalogScope, id: string, actorId: string): Promise<void> {
    const checked = assertScope(scope);
    await this.lockCategory(tx, checked, id);
    const inUse = await tx.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM public.catalog_items
         WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND category_id = ${id}::uuid AND deleted_at IS NULL
      ) OR EXISTS (
        SELECT 1 FROM public.catalog_categories
         WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND parent_id = ${id}::uuid AND deleted_at IS NULL
      ) AS in_use
    `);
    if ((inUse.rows[0] as Row).in_use === true) throw new CatalogError('CATEGORY_IN_USE');
    await tx.execute(sql`
      UPDATE public.catalog_categories SET deleted_at = pg_catalog.now(), updated_by = ${actorId}
       WHERE tenant_id = ${checked.tenantId} AND company_id = ${checked.companyId} AND id = ${id}::uuid
    `);
  }

  private async lockItem(tx: DatabaseTransaction, scope: CatalogScope, id: string): Promise<CatalogItem> {
    if (!UUID_PATTERN.test(id)) throw new CatalogError('CATALOG_ITEM_NOT_FOUND');
    const locked = await tx.execute(sql`
      SELECT id FROM public.catalog_items
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND deleted_at IS NULL
       FOR UPDATE
    `);
    if (locked.rows.length === 0) throw new CatalogError('CATALOG_ITEM_NOT_FOUND');
    return (await this.loadItems(tx, scope, [id]))[0]!;
  }

  private async lockCategory(tx: DatabaseTransaction, scope: CatalogScope, id: string): Promise<CatalogCategory> {
    if (!UUID_PATTERN.test(id)) throw new CatalogError('CATEGORY_NOT_FOUND');
    const result = await tx.execute(sql`
      SELECT id::text AS id, name, parent_id::text AS parent_id, created_at, updated_at FROM public.catalog_categories
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND deleted_at IS NULL
       FOR UPDATE
    `);
    const row = result.rows[0] as Row | undefined;
    if (!row) throw new CatalogError('CATEGORY_NOT_FOUND');
    return toCategory(row);
  }

  private async loadItems(tx: DatabaseTransaction, scope: CatalogScope, ids: readonly string[]): Promise<CatalogItem[]> {
    const valid = ids.filter((id) => UUID_PATTERN.test(id));
    if (valid.length === 0) return [];
    const idList = sql.join(valid.map((id) => sql`${id}::uuid`), sql`, `);
    const scopeFilter = sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
    const items = await tx.execute(sql`
      SELECT id::text AS id, type, format, name, sku, gtin, unit, sale_price::text AS sale_price, cost_price::text AS cost_price,
             category_id::text AS category_id, description, ncm, cest, origin, nbs, cclasstrib, ind_op, service_code_lc116, ctribnac,
             gross_weight_kg::text AS gross_weight_kg, net_weight_kg::text AS net_weight_kg, kit_pricing, active, owner_id,
             import_batch_id::text AS import_batch_id, is_demo, tracks_lots, tracks_expiry, created_at, updated_at,
             updated_by, ${versionOf(sql`updated_at`)} AS version
        FROM public.catalog_items
       WHERE ${scopeFilter} AND deleted_at IS NULL AND id IN (${idList})
    `);
    const variants = await tx.execute(sql`
      SELECT id::text AS id, item_id::text AS item_id, attributes, sku, gtin, sale_price::text AS sale_price, cost_price::text AS cost_price, active
        FROM public.catalog_item_variants
       WHERE ${scopeFilter} AND deleted_at IS NULL AND item_id IN (${idList})
       ORDER BY position, created_at, id
    `);
    const components = await tx.execute(sql`
      SELECT kit_item_id::text AS kit_item_id, component_item_id::text AS component_item_id, component_variant_id::text AS component_variant_id,
             quantity::text AS quantity, unit_price::text AS unit_price
        FROM public.catalog_kit_components
       WHERE ${scopeFilter} AND deleted_at IS NULL AND kit_item_id IN (${idList})
       ORDER BY position, id
    `);
    const variantsByItem = groupBy(variants.rows as Row[], 'item_id');
    const componentsByKit = groupBy(components.rows as Row[], 'kit_item_id');
    const byId = new Map((items.rows as Row[]).map((row) => {
      const id = String(row.id);
      return [id, toItem(row, variantsByItem.get(id) ?? [], componentsByKit.get(id) ?? [])] as const;
    }));
    return valid.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
  }

  private async insertVariants(tx: DatabaseTransaction, scope: CatalogScope, itemId: string, variants: PreparedCatalogItem['variants'], actorId: string, onlyNew = false): Promise<void> {
    for (const [position, variant] of variants.entries()) {
      if (onlyNew && variant.id) continue;
      await tx.execute(sql`
        INSERT INTO public.catalog_item_variants (tenant_id, company_id, item_id, attributes, sku, gtin, sale_price, cost_price, active, position, created_by, updated_by)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${itemId}::uuid, ${JSON.stringify(variant.attributes)}::jsonb, ${variant.sku}, ${variant.gtin ?? null},
                ${optionalMoney(variant.salePriceCents)}::numeric, ${optionalMoney(variant.costPriceCents)}::numeric, ${variant.active}, ${position}, ${actorId}, ${actorId})
      `);
    }
  }

  private async insertComponents(tx: DatabaseTransaction, scope: CatalogScope, kitId: string, components: readonly KitComponent[], actorId: string): Promise<void> {
    for (const [position, component] of components.entries()) {
      await tx.execute(sql`
        INSERT INTO public.catalog_kit_components (tenant_id, company_id, kit_item_id, component_item_id, component_variant_id, quantity, unit_price, position, created_by, updated_by)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${kitId}::uuid, ${component.componentItemId}::uuid, ${component.componentVariantId ?? null}::uuid,
                ${component.quantity}::numeric, ${centsToNumeric(component.unitPriceCents)}::numeric, ${position}, ${actorId}, ${actorId})
      `);
    }
  }

  private async componentInfo(tx: DatabaseTransaction, scope: CatalogScope, input: CatalogItemInput): Promise<Map<string, CatalogComponentInfo>> {
    const ids = [...new Set((input.kit?.components ?? []).map((component) => String(component.componentItemId ?? '').trim()).filter((id) => UUID_PATTERN.test(id)))];
    const info = new Map<string, CatalogComponentInfo>();
    if (ids.length === 0) return info;
    const result = await tx.execute(sql`
      SELECT i.id::text AS id, i.type, i.active,
             COALESCE(pg_catalog.array_agg(v.id::text) FILTER (WHERE v.id IS NOT NULL), ARRAY[]::text[]) AS variant_ids
        FROM public.catalog_items i
        LEFT JOIN public.catalog_item_variants v
          ON v.tenant_id = i.tenant_id AND v.company_id = i.company_id AND v.item_id = i.id AND v.deleted_at IS NULL
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.deleted_at IS NULL
         AND i.id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
       GROUP BY i.id, i.type, i.active
    `);
    for (const row of result.rows as Row[]) {
      info.set(String(row.id), { type: row.type as CatalogItem['type'], active: row.active === true, variantIds: toTextArray(row.variant_ids) });
    }
    return info;
  }

  private async assertReferences(tx: DatabaseTransaction, scope: CatalogScope, prepared: PreparedCatalogItem, selfId: string | null): Promise<void> {
    if (prepared.categoryId !== undefined) {
      const found = UUID_PATTERN.test(prepared.categoryId) ? await tx.execute(sql`
        SELECT 1 FROM public.catalog_categories
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${prepared.categoryId}::uuid AND deleted_at IS NULL
      `) : { rows: [] };
      if (found.rows.length === 0) throw new CatalogError('CATEGORY_NOT_FOUND');
    }
    const wanted = skusToCheck(prepared);
    const owners = await this.skuOwners(tx, scope, wanted.map((entry) => entry.sku), selfId);
    for (const entry of wanted) {
      const owner = owners.find((candidate) => candidate.sku === entry.sku.toLowerCase());
      if (owner) throw new CatalogError('SKU_DUPLICATE', { details: { field: entry.field, sku: entry.sku, existingItemId: owner.itemId } });
    }
  }

  private async skuOwners(tx: DatabaseTransaction, scope: CatalogScope, skus: readonly string[], exceptItemId: string | null): Promise<Array<{ sku: string; itemId: string; variantId?: string }>> {
    const lowered = [...new Set(skus.map((sku) => sku.trim().toLowerCase()).filter(Boolean))];
    if (lowered.length === 0) return [];
    const list = sql.join(lowered.map((sku) => sql`${sku}`), sql`, `);
    const except = exceptItemId ?? '00000000-0000-0000-0000-000000000000';
    const result = await tx.execute(sql`
      SELECT * FROM (
        SELECT 0 AS kind, pg_catalog.lower(i.sku) AS sku, i.id::text AS item_id, NULL::text AS variant_id
          FROM public.catalog_items i
         WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.deleted_at IS NULL
           AND pg_catalog.lower(i.sku) IN (${list}) AND i.id <> ${except}::uuid
        UNION ALL
        SELECT 1 AS kind, pg_catalog.lower(v.sku) AS sku, v.item_id::text AS item_id, v.id::text AS variant_id
          FROM public.catalog_item_variants v
         WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId} AND v.deleted_at IS NULL
           AND pg_catalog.lower(v.sku) IN (${list}) AND v.item_id <> ${except}::uuid
      ) owners ORDER BY kind, item_id
    `);
    return (result.rows as Row[]).map((row) => ({
      sku: String(row.sku),
      itemId: String(row.item_id),
      ...(row.variant_id ? { variantId: String(row.variant_id) } : {}),
    }));
  }

  private async usedInKit(tx: DatabaseTransaction, scope: CatalogScope, id: string): Promise<boolean> {
    const result = await tx.execute(sql`
      SELECT EXISTS (
        SELECT 1 FROM public.catalog_kit_components c
          JOIN public.catalog_items k ON k.tenant_id = c.tenant_id AND k.company_id = c.company_id AND k.id = c.kit_item_id
         WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.component_item_id = ${id}::uuid
           AND c.deleted_at IS NULL AND k.deleted_at IS NULL
      ) AS used
    `);
    return (result.rows[0] as Row).used === true;
  }

  /** Tabelas de outras tarefas (se já existirem no banco) que guardam o item; o RLS delas limita à empresa. */
  private async referencedElsewhere(tx: DatabaseTransaction, id: string): Promise<boolean> {
    const existing = await tx.execute(sql`
      SELECT c.relname AS table_name, a.attname AS column_name
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
         AND (c.relname, a.attname) IN (${sql.join(FUTURE_ITEM_REFERENCES.map((ref) => sql`(${ref.table}, ${ref.column})`), sql`, `)})
    `);
    for (const row of existing.rows as Row[]) {
      const reference = FUTURE_ITEM_REFERENCES.find((ref) => ref.table === row.table_name && ref.column === row.column_name);
      if (!reference) continue;
      const found = await tx.execute(sql`SELECT 1 FROM ${sql.identifier('public')}.${sql.identifier(reference.table)} WHERE ${sql.identifier(reference.column)} = ${id}::uuid LIMIT 1`);
      if (found.rows.length > 0) return true;
    }
    return false;
  }

  /**
   * F2-FIX15: alguma das variações (do item travado) está em uso? Trava as linhas das variações antes
   * (FOR UPDATE): gravação concorrente que já apontou para elas termina antes e é vista aqui.
   */
  private async variantsInUse(tx: DatabaseTransaction, scope: CatalogScope, itemId: string, variantIds: readonly string[]): Promise<boolean> {
    const ids = variantIds.filter((variantId) => UUID_PATTERN.test(variantId));
    if (ids.length === 0) return false;
    const idList = sql.join(ids.map((variantId) => sql`${variantId}::uuid`), sql`, `);
    await tx.execute(sql`
      SELECT id FROM public.catalog_item_variants
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND item_id = ${itemId}::uuid AND id IN (${idList})
       FOR UPDATE
    `);
    const existing = await tx.execute(sql`
      SELECT c.relname AS table_name, a.attname AS column_name
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped
       WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
         AND (c.relname, a.attname) IN (${sql.join(VARIANT_REFERENCES.map((ref) => sql`(${ref.table}, ${ref.column})`), sql`, `)})
    `);
    for (const row of existing.rows as Row[]) {
      const reference = VARIANT_REFERENCES.find((ref) => ref.table === row.table_name && ref.column === row.column_name);
      if (!reference) continue;
      // Nomes da lista fixa acima (nunca da requisição); o RLS de cada tabela restringe à empresa.
      const found = await tx.execute(sql`
        SELECT 1 FROM ${sql.identifier('public')}.${sql.identifier(reference.table)}
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND ${sql.identifier(reference.column)} IN (${idList}) LIMIT 1
      `);
      if (found.rows.length > 0) return true;
    }
    return false;
  }

  private async assertCategory(tx: DatabaseTransaction, scope: CatalogScope, prepared: CatalogCategoryInput, selfId: string | null): Promise<void> {
    if (prepared.parentId !== undefined) {
      if (prepared.parentId === selfId) throw new CatalogError('CATEGORY_INVALID');
      const parent = UUID_PATTERN.test(prepared.parentId) ? await tx.execute(sql`
        SELECT 1 FROM public.catalog_categories
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${prepared.parentId}::uuid AND deleted_at IS NULL
      `) : { rows: [] };
      if (parent.rows.length === 0) throw new CatalogError('CATEGORY_NOT_FOUND');
      if (selfId !== null) {
        // F2-FIX15 (item 29): a categoria-pai não pode estar dentro desta (A>B>A, A>B>C>A). O gatilho
        // trg_catalog_categories_cycle_guard confere de novo no banco, sob trava por empresa.
        const cycle = await tx.execute(sql`
          WITH RECURSIVE ancestors(id, depth) AS (
            SELECT parent_id, 1 FROM public.catalog_categories
             WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${prepared.parentId}::uuid
            UNION
            SELECT c.parent_id, a.depth + 1 FROM public.catalog_categories c JOIN ancestors a ON c.id = a.id
             WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND a.depth < 10000
          )
          SELECT 1 FROM ancestors WHERE id = ${selfId}::uuid LIMIT 1
        `);
        if (cycle.rows.length > 0) throw new CatalogError('CATEGORY_CYCLE');
      }
    }
    const duplicate = await tx.execute(sql`
      SELECT 1 FROM public.catalog_categories
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL
         AND pg_catalog.lower(name) = pg_catalog.lower(${prepared.name})
         AND id <> ${selfId ?? '00000000-0000-0000-0000-000000000000'}::uuid
    `);
    if (duplicate.rows.length > 0) throw new CatalogError('CATEGORY_DUPLICATE');
  }
}

/** Erro do banco (corrida que a conferência prévia não pegou) → o mesmo erro de domínio. */
async function mapDatabaseError<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const pg = postgresError(error);
    if (!pg) throw error;
    const text = `${pg.message ?? ''} ${pg.constraint ?? ''}`;
    if (pg.code === '23505' && /CATALOG_SKU_DUPLICATE|uq_catalog_items_sku|uq_catalog_item_variants_sku/u.test(text)) {
      throw new CatalogError('SKU_DUPLICATE', { details: { field: 'sku' } });
    }
    if (pg.code === '23505' && /uq_catalog_item_variants_combination/u.test(text)) {
      throw new CatalogError('CATALOG_ITEM_INVALID', { issues: [catalogIssue('VARIANT_DUPLICATE', 'variants')] });
    }
    if (pg.code === '23505' && /uq_catalog_categories_name/u.test(text)) throw new CatalogError('CATEGORY_DUPLICATE');
    if (pg.code === '23505' && /catalog_items_pkey/u.test(text)) throw new CatalogError('CATALOG_ITEM_ID_TAKEN');
    if (/KIT_NESTED/u.test(text)) throw new CatalogError('CATALOG_ITEM_INVALID', { issues: [catalogIssue('KIT_NESTED', 'kit.components')] });
    if (pg.code === '23503' && /catalog_kit_components_(component|variant)_fkey/u.test(text)) {
      throw new CatalogError('CATALOG_ITEM_INVALID', { issues: [catalogIssue('KIT_COMPONENT_NOT_FOUND', 'kit.components')] });
    }
    if (pg.code === '23503' && /catalog_items_category_fkey|catalog_categories_parent_fkey/u.test(text)) throw new CatalogError('CATEGORY_NOT_FOUND');
    if (/CATALOG_TYPE_IMMUTABLE/u.test(text)) throw new CatalogError('TYPE_IMMUTABLE');
    if (pg.code === '23514' && /CATEGORY_CYCLE/u.test(text)) throw new CatalogError('CATEGORY_CYCLE');
    throw error;
  }
}

type PostgresError = { code?: string; message?: string; constraint?: string };

function postgresError(error: unknown): PostgresError | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const candidate = current as PostgresError & { cause?: unknown };
    if (typeof candidate.code === 'string' && /^[0-9A-Z]{5}$/u.test(candidate.code)) return candidate;
    current = candidate.cause;
  }
  return null;
}

function toItem(row: Row, variantRows: readonly Row[], componentRows: readonly Row[]): CatalogItem {
  const fiscal: CatalogFiscal = {};
  if (row.ncm) fiscal.ncm = String(row.ncm);
  if (row.cest) fiscal.cest = String(row.cest);
  if (row.origin !== null && row.origin !== undefined) fiscal.origin = Number(row.origin) as CatalogOrigin;
  if (row.nbs) fiscal.nbs = String(row.nbs);
  if (row.cclasstrib) fiscal.cClassTrib = String(row.cclasstrib);
  if (row.ind_op) fiscal.indOp = String(row.ind_op);
  if (row.service_code_lc116) fiscal.serviceCodeLc116 = String(row.service_code_lc116);
  if (row.ctribnac) fiscal.cTribNac = String(row.ctribnac);
  const variants: CatalogVariant[] = variantRows.map((variant) => ({
    id: String(variant.id),
    attributes: (typeof variant.attributes === 'string' ? JSON.parse(variant.attributes) : variant.attributes) as Record<string, string>,
    sku: String(variant.sku),
    ...(variant.gtin ? { gtin: String(variant.gtin) } : {}),
    ...(variant.sale_price !== null && variant.sale_price !== undefined ? { salePriceCents: numericToCents(String(variant.sale_price)) } : {}),
    ...(variant.cost_price !== null && variant.cost_price !== undefined ? { costPriceCents: numericToCents(String(variant.cost_price)) } : {}),
    active: variant.active === true,
  }));
  const kitPricing = row.kit_pricing ? (String(row.kit_pricing) as KitPricing) : null;
  return {
    id: String(row.id),
    type: row.type as CatalogItem['type'],
    format: row.format as CatalogItem['format'],
    name: String(row.name),
    sku: String(row.sku),
    ...(row.gtin ? { gtin: String(row.gtin) } : {}),
    unit: String(row.unit),
    salePriceCents: numericToCents(String(row.sale_price)),
    ...(row.cost_price !== null && row.cost_price !== undefined ? { costPriceCents: numericToCents(String(row.cost_price)) } : {}),
    ...(row.category_id ? { categoryId: String(row.category_id) } : {}),
    ...(row.description ? { description: String(row.description) } : {}),
    fiscal,
    ...(row.gross_weight_kg !== null && row.gross_weight_kg !== undefined ? { grossWeightKg: normalizeDecimal(String(row.gross_weight_kg)) } : {}),
    ...(row.net_weight_kg !== null && row.net_weight_kg !== undefined ? { netWeightKg: normalizeDecimal(String(row.net_weight_kg)) } : {}),
    variants,
    kit: kitPricing
      ? {
          pricing: kitPricing,
          components: componentRows.map((component) => ({
            componentItemId: String(component.component_item_id),
            ...(component.component_variant_id ? { componentVariantId: String(component.component_variant_id) } : {}),
            quantity: normalizeDecimal(String(component.quantity)),
            unitPriceCents: numericToCents(String(component.unit_price)),
          })),
        }
      : null,
    active: row.active === true,
    tracksLots: row.tracks_lots === true,
    tracksExpiry: row.tracks_expiry === true,
    ownerId: String(row.owner_id),
    ...(row.import_batch_id ? { importBatchId: String(row.import_batch_id) } : {}),
    isDemo: row.is_demo === true,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    version: String(row.version),
    ...(row.updated_by ? { updatedBy: String(row.updated_by) } : {}),
  };
}

function toCategory(row: Row): CatalogCategory {
  return {
    id: String(row.id),
    name: String(row.name),
    ...(row.parent_id ? { parentId: String(row.parent_id) } : {}),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function groupBy(rows: readonly Row[], key: string): Map<string, Row[]> {
  const grouped = new Map<string, Row[]>();
  for (const row of rows) {
    const value = String(row[key]);
    grouped.set(value, [...(grouped.get(value) ?? []), row]);
  }
  return grouped;
}

function toTextArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') return value.replace(/^\{|\}$/gu, '').split(',').filter(Boolean);
  return [];
}

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function optionalMoney(cents: number | undefined): string | null {
  return cents === undefined ? null : centsToNumeric(cents);
}
