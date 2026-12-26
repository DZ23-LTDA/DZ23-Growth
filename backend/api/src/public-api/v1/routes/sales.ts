/**
 * F7-C2: vendas da API v1. Lê orçamento, pedido e venda; cria e altera SÓ orçamento e pedido. Não existe rota para confirmar, faturar, cancelar,
 * cobrar, passar do limite de crédito nem trocar o dono: isso continua com uma pessoa, na tela.
 */
import { z } from 'zod';

import { PAYMENT_METHODS, SALES_DOCUMENT_KINDS, SALES_LIMITS } from '../../../../../shared/src/sales.js';
import { versionSchema } from '../../../database/row-version.js';
import { createSalesDocumentRecord, handleGetSalesDocument, handleListSalesDocuments, handleUpdateSalesDocument, salesAccessFirst } from '../../../routes/sales/sales.handlers.js';
import { PublicApiError } from '../errors.js';
import { screenInput } from '../serializers.js';
import { cents, date, pageQuery, positiveCents, uuid } from '../spec.js';
import { asMissing, idOf, onScreen, paged } from './route.js';

import type { SalesDiscount } from '../../../../../shared/src/sales.js';
import type { PublicApiRouteSpec } from '../spec.js';
import type { V1Call, V1Routes } from './route.js';

const text = z.string().nullable().default(null);
const discount = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('valor'), amount_cents: positiveCents }),
  z.strictObject({ type: z.literal('percentual'), percent_bp: z.int().min(0).max(10_000).describe('Pontos-base: 1000 = 10%.') }),
]);
const summary = z.object({
  id: z.string(), kind: z.enum(SALES_DOCUMENT_KINDS), number: z.number().int(), status: z.string(), contact_id: z.string(), salesperson_id: text, price_list_id: text,
  issue_date: z.string(), valid_until: text, delivery_date: text, discount, freight_cents: cents, other_costs_cents: cents,
  totals: z.object({ items_cents: cents, discount_cents: cents, freight_cents: cents, other_costs_cents: cents, total_cents: cents }),
  notes: text, origin: z.string(), source_document_id: text, version: z.string().describe('A versão lida. Mande de volta em version ao alterar; se o registro mudou desde então, a alteração é recusada (409).'), created_at: z.string(), updated_at: z.string(),
});
const sale = summary.extend({
  items: z.array(z.object({
    id: z.string(), product_id: z.string(), variant_id: text, description: z.string(), quantity: z.string(), unit_price_cents: cents, discount_cents: cents.default(0),
    cost_cents: cents.optional().describe('Só para quem pode ver custo; para os outros o campo não vem.'), line_total_cents: cents,
  })),
  installments: z.array(z.object({ number: z.number().int(), due_date: z.string(), amount_cents: cents, method: z.string() })),
});

const reference = z.string().trim().min(1).max(100);
const items = z.array(z.strictObject({
  product_id: uuid, variant_id: uuid.optional(), description: z.string().max(SALES_LIMITS.maxDescriptionLength).optional(), quantity: z.string().trim().min(1).max(20).describe('Texto decimal, ex.: "1.5".'),
  unit_price_cents: positiveCents.optional(), discount_cents: positiveCents.optional(),
})).min(1).max(SALES_LIMITS.maxItems);
const installments = z.array(z.strictObject({ number: z.int().min(1).max(SALES_LIMITS.maxInstallments), due_date: date, amount_cents: positiveCents, method: z.enum(PAYMENT_METHODS) })).max(SALES_LIMITS.maxInstallments);
const notes = z.string().max(SALES_LIMITS.maxNotesLength);
const createBody = z.strictObject({
  kind: z.enum(['orcamento', 'pedido']), contact_id: uuid, items, salesperson_id: reference.optional(), price_list_id: uuid.optional(), issue_date: date.optional(), valid_until: date.optional(), delivery_date: date.optional(),
  discount: discount.optional(), freight_cents: positiveCents.optional(), other_costs_cents: positiveCents.optional(), installments: installments.optional(), notes: notes.optional(),
});
const updateBody = z.strictObject({
  contact_id: uuid.optional(), items: items.optional(), salesperson_id: reference.nullish(), price_list_id: uuid.nullish(), issue_date: date.optional(), valid_until: date.nullish(), delivery_date: date.nullish(),
  discount: discount.nullish(), freight_cents: positiveCents.optional(), other_costs_cents: positiveCents.optional(), installments: installments.optional(), notes: notes.nullish(),
  version: versionSchema('do documento').optional().describe('A versão lida do documento. Obrigatória para mudar items, discount, freight_cents, other_costs_cents ou installments.'),
});

const tag = 'Vendas';
export const SALE_SPECS = {
  list: {
    method: 'GET', url: '/api/v1/sales', scope: 'sales:read', action: 'view', tag, summary: 'Lista orçamentos, pedidos e vendas', description: 'Sem itens nem parcelas: eles vêm no detalhe.',
    query: pageQuery({ kind: z.enum(SALES_DOCUMENT_KINDS).optional(), status: z.string().max(200).optional().describe('Um ou mais, separados por vírgula.'), contact_id: uuid.optional(), salesperson_id: reference.optional(), from: date.optional(), to: date.optional(), q: z.string().trim().max(200).optional() }),
    item: summary, shape: 'pagina',
  },
  get: { method: 'GET', url: '/api/v1/sales/:id', scope: 'sales:read', action: 'view', tag, summary: 'Um orçamento, pedido ou venda', item: sale, shape: 'registro' },
  create: { method: 'POST', url: '/api/v1/sales', scope: 'sales:write', readScope: 'sales:read', action: 'create', tag, summary: 'Cria um orçamento ou pedido', description: 'Confirmar a venda, faturar e cobrar só na tela do DZ23.', body: createBody, item: sale, shape: 'registro' },
  update: { method: 'PATCH', url: '/api/v1/sales/:id', scope: 'sales:write', readScope: 'sales:read', action: 'edit', tag, summary: 'Altera um orçamento ou pedido', description: 'Campo ausente fica como está; null limpa; items e installments substituem a lista inteira.', body: updateBody, item: sale, shape: 'registro' },
} as const satisfies Record<string, PublicApiRouteSpec>;

type Discount = z.output<typeof discount>;
const publicDiscount = ({ type, value }: SalesDiscount): Discount => (type === 'valor' ? { type, amount_cents: value } : { type, percent_bp: value });
const screenDiscount = (value: Discount): SalesDiscount => (value.type === 'valor' ? { type: value.type, value: value.amount_cents } : { type: value.type, value: value.percent_bp });

function publicSale<T extends { partyId: string; discount: SalesDiscount }>(doc: T) {
  return { ...doc, contactId: doc.partyId, discount: publicDiscount(doc.discount) };
}

function screenSale({ contact_id, items: lines, discount: reduction, ...rest }: Record<string, unknown>): Record<string, unknown> {
  return {
    ...screenInput(rest),
    ...(contact_id === undefined ? {} : { partyId: contact_id }),
    ...(lines === undefined ? {} : { items: (lines as z.output<typeof items>).map(({ product_id, ...line }) => ({ ...screenInput(line), itemId: product_id })) }),
    ...(reduction === undefined ? {} : { discount: reduction === null ? null : screenDiscount(reduction as Discount) }),
  };
}

export const saleRoutes: V1Routes = ({ sales }) => {
  const read = async ({ request }: V1Call) => {
    const doc = await asMissing(() => onScreen(request, { params: { id: idOf(request) } }, (screen) => handleGetSalesDocument(screen, sales)));
    return { ...publicSale(doc), items: doc.items.map((item) => ({ ...item, productId: item.itemId })) };
  };
  return [
    {
      spec: SALE_SPECS.list, guard: salesAccessFirst('view'),
      read: async ({ request, query: { contact_id, ...query }, page }) => {
        const found = await onScreen(request, { query: { ...screenInput(query), ...(contact_id === undefined ? {} : { partyId: contact_id }), ...paged(page) } }, (screen) => handleListSalesDocuments(screen, sales));
        return { items: found.items.map(publicSale), total: found.total };
      },
    },
    { spec: SALE_SPECS.get, guard: salesAccessFirst('view'), read },
    {
      spec: SALE_SPECS.create, guard: salesAccessFirst('create'), read,
      write: async ({ request, body, serviceKey }) => (await onScreen(request, { body: { ...screenSale(body), idempotencyKey: serviceKey } }, (screen) => createSalesDocumentRecord(screen, sales))).id,
    },
    {
      spec: SALE_SPECS.update, guard: salesAccessFirst('edit'), read,
      write: async (call) => {
        const id = idOf(call.request);
        if ((await read(call)).kind === 'venda') throw new PublicApiError('PUBLIC_API_KIND_NOT_ALLOWED');
        await onScreen(call.request, { params: { id }, body: screenSale(call.body) }, (screen) => handleUpdateSalesDocument(screen, sales));
        return id;
      },
    },
  ];
};
