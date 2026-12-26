/** F7-C2: produtos, serviços e kits da API v1, pelos manipuladores do catálogo. O custo só vem para quem o vê na tela. */
import { z } from 'zod';

import { versionSchema } from '../../../database/row-version.js';
import { catalogAccessFirst, createCatalogItemRecord, handleGetCatalogItem, handleListCatalogItems, handleUpdateCatalogItem } from '../../../routes/catalog/catalog.handlers.js';
import { screenInput } from '../serializers.js';
import { cents, flag, pageQuery, positiveCents, uuid } from '../spec.js';
import { asMissing, idOf, onScreen, paged } from './route.js';

import type { PublicApiRouteSpec } from '../spec.js';
import type { V1Call, V1Routes } from './route.js';

const TYPES = ['produto', 'servico', 'kit'] as const;
const FORMATS = ['simples', 'com_variacao'] as const;
const PRICING = ['soma', 'fixo'] as const;
const text = z.string().nullable().default(null);
const cost = cents.optional().describe('Só para quem pode ver custo; para os outros o campo não vem.');
const attributes = z.record(z.string(), z.string());
const product = z.object({
  id: z.string(), type: z.enum(TYPES), format: z.enum(FORMATS), name: z.string(), sku: z.string(), gtin: text, unit: z.string(),
  sale_price_cents: cents, cost_price_cents: cost, category_id: text, description: text,
  fiscal: z.object({ ncm: text, cest: text, origin: z.number().int().nullable().default(null), nbs: text, c_class_trib: text, ind_op: text, service_code_lc116: text, c_trib_nac: text }),
  gross_weight_kg: text, net_weight_kg: text,
  variants: z.array(z.object({ id: z.string(), attributes, sku: z.string(), gtin: text, sale_price_cents: cents.nullable().default(null), cost_price_cents: cost, active: z.boolean() })),
  kit: z.object({ pricing: z.enum(PRICING), components: z.array(z.object({ component_item_id: z.string(), component_variant_id: text, quantity: z.string(), unit_price_cents: cents })) }).nullable().default(null),
  active: z.boolean(), tracks_lots: z.boolean(), tracks_expiry: z.boolean(), version: z.string().describe('A versão lida. Mande de volta em version ao alterar; se o registro mudou desde então, a alteração é recusada (409).'), created_at: z.string(), updated_at: z.string(),
});

const short = (max: number) => z.string().max(max);
const fields = {
  type: z.enum(TYPES), format: z.enum(FORMATS).optional(), name: short(500), sku: short(200), gtin: short(32).optional(), unit: short(16), sale_price_cents: positiveCents, cost_price_cents: positiveCents.optional(),
  description: short(20_000).optional(),
  fiscal: z.strictObject({ ncm: short(32), cest: short(32), origin: z.int().min(0).max(8), nbs: short(32), c_class_trib: short(32), ind_op: short(40), service_code_lc116: short(16), c_trib_nac: short(16) }).partial().optional(),
  gross_weight_kg: short(32).optional(), net_weight_kg: short(32).optional(),
  variants: z.array(z.strictObject({
    id: uuid.optional(), attributes: z.record(short(120), short(120)), sku: short(200), gtin: short(32).optional(), sale_price_cents: positiveCents.optional(), cost_price_cents: positiveCents.optional(), active: z.boolean().optional(),
  })).max(500).optional(),
  kit: z.strictObject({
    pricing: z.enum(PRICING), components: z.array(z.strictObject({ component_item_id: uuid, component_variant_id: uuid.optional(), quantity: short(32), unit_price_cents: positiveCents })).max(200),
  }).nullable().optional(),
  active: z.boolean().optional(), tracks_lots: z.boolean().optional(), tracks_expiry: z.boolean().optional(),
};
const createBody = z.strictObject({ ...fields, category_id: uuid.optional() });
const updateBody = z.strictObject({ ...fields, category_id: uuid.nullable(),
  version: versionSchema('do item').describe('A versão lida do item. Obrigatória para mudar sale_price_cents, cost_price_cents, variants ou kit.'),
}).partial();

const tag = 'Produtos';
export const PRODUCT_SPECS = {
  list: {
    method: 'GET', url: '/api/v1/products', scope: 'products:read', action: 'view', tag, summary: 'Lista produtos, serviços e kits',
    query: pageQuery({ type: z.enum(TYPES).optional(), q: short(200).optional(), code: short(200).optional().describe('SKU ou GTIN exato, do item ou da variação.'), category_id: uuid.optional(), active: flag.optional() }), item: product, shape: 'pagina',
  },
  get: { method: 'GET', url: '/api/v1/products/:id', scope: 'products:read', action: 'view', tag, summary: 'Um item do catálogo', item: product, shape: 'registro' },
  create: { method: 'POST', url: '/api/v1/products', scope: 'products:write', readScope: 'products:read', action: 'create', tag, summary: 'Cadastra um item', body: createBody, item: product, shape: 'registro' },
  update: { method: 'PATCH', url: '/api/v1/products/:id', scope: 'products:write', readScope: 'products:read', action: 'edit', tag, summary: 'Altera um item', description: 'Campo ausente fica como está; variants, kit e fiscal substituem o conjunto inteiro; category_id null tira a categoria.', body: updateBody, item: product, shape: 'registro' },
} as const satisfies Record<string, PublicApiRouteSpec>;

export const productRoutes: V1Routes = ({ products }) => {
  const read = async ({ request }: V1Call) => (await asMissing(() => onScreen(request, { params: { id: idOf(request) } }, (screen) => handleGetCatalogItem(screen, products)))).item;
  return [
    { spec: PRODUCT_SPECS.list, guard: catalogAccessFirst('view'), read: ({ request, query, page }) => onScreen(request, { query: { ...screenInput(query), ...paged(page) } }, (screen) => handleListCatalogItems(screen, products)) },
    { spec: PRODUCT_SPECS.get, guard: catalogAccessFirst('view'), read },
    {
      spec: PRODUCT_SPECS.create, guard: catalogAccessFirst('create'), read,
      write: async ({ request, body, serviceKey }) => (await onScreen(request, { body: { ...screenInput(body), idempotencyKey: serviceKey } }, (screen) => createCatalogItemRecord(screen, products))).item.id,
    },
    {
      spec: PRODUCT_SPECS.update, guard: catalogAccessFirst('edit'), read,
      write: async (call) => {
        const id = idOf(call.request);
        await read(call);
        // Na tela a categoria sai com texto vazio.
        const body = call.body.category_id === null ? { ...call.body, category_id: '' } : call.body;
        await onScreen(call.request, { params: { id }, body: screenInput(body) }, (screen) => handleUpdateCatalogItem(screen, products));
        return id;
      },
    },
  ];
};
