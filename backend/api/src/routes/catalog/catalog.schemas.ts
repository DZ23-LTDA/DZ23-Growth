import { z } from 'zod';

import { CATALOG_FORMATS, CATALOG_ITEM_TYPES } from '../../catalog/catalog.types.js';
import { versionSchema } from '../../database/row-version.js';

/**
 * F2-B4: validação dos corpos e filtros da API do catálogo (zod, estrito: campo desconhecido → 400).
 *
 * Os limites aqui são só de tamanho (proteção); as regras de negócio (SKU, unidade, preço, GTIN,
 * variação, kit, formato fiscal) ficam no catálogo (B2) e voltam como 422 CATALOG_ITEM_INVALID
 * com a lista campo a campo. Campos do servidor (dono, lote de importação, demonstração, origem)
 * não entram pela API.
 */
const shortText = (max: number) => z.string().max(max);
const amount = z.number();
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');

export const idempotencyKeySchema = z.string().trim().min(8).max(200);

const fiscalSchema = z.object({
  ncm: shortText(32).optional(),
  cest: shortText(32).optional(),
  origin: z.number().optional(),
  nbs: shortText(32).optional(),
  cClassTrib: shortText(32).optional(),
  indOp: shortText(40).optional(),
  serviceCodeLc116: shortText(16).optional(),
  cTribNac: shortText(16).optional(),
}).strict();

const variantSchema = z.object({
  id: uuid.optional(),
  attributes: z.record(z.string().max(120), z.string().max(120)),
  sku: shortText(200),
  gtin: shortText(32).optional(),
  salePriceCents: amount.optional(),
  costPriceCents: amount.optional(),
  active: z.boolean().optional(),
}).strict();

const kitSchema = z.object({
  pricing: z.enum(['soma', 'fixo']),
  components: z.array(z.object({
    componentItemId: uuid,
    componentVariantId: uuid.optional(),
    quantity: shortText(32),
    unitPriceCents: amount,
  }).strict()).max(200),
}).strict();

const itemFields = {
  type: z.enum(CATALOG_ITEM_TYPES as [string, ...string[]]),
  format: z.enum(CATALOG_FORMATS as [string, ...string[]]).optional(),
  name: shortText(500),
  sku: shortText(200),
  gtin: shortText(32).optional(),
  unit: shortText(16),
  salePriceCents: amount,
  costPriceCents: amount.optional(),
  categoryId: uuid.optional(),
  description: shortText(20_000).optional(),
  fiscal: fiscalSchema.optional(),
  grossWeightKg: shortText(32).optional(),
  netWeightKg: shortText(32).optional(),
  variants: z.array(variantSchema).max(500).optional(),
  kit: kitSchema.nullable().optional(),
  active: z.boolean().optional(),
  // FIX-O11B (ADR-0007 §2.7): controle de lote e de validade (só produto; validade exige lote).
  tracksLots: z.boolean().optional(),
  tracksExpiry: z.boolean().optional(),
};

export const createCatalogItemBodySchema = z.object({ ...itemFields, idempotencyKey: idempotencyKeySchema }).strict();

export const updateCatalogItemBodySchema = z.object({
  ...itemFields,
  // Na edição a categoria sai com string vazia.
  categoryId: z.union([uuid, z.literal('')]).optional(),
  // FIX-REV-E: a versão lida do item.
  version: versionSchema('do item').optional(),
}).partial().strict();

export const duplicateCatalogItemBodySchema = z.object({ idempotencyKey: idempotencyKeySchema.optional() }).strict();

export const catalogCategoryBodySchema = z.object({
  name: shortText(200),
  parentId: z.union([uuid, z.literal('')]).optional(),
}).strict();

export const catalogCategoryPatchSchema = catalogCategoryBodySchema.partial().strict();

export const applyPriceAdjustmentBodySchema = z.object({
  previewToken: z.string().min(1).max(1_000_000),
  idempotencyKey: idempotencyKeySchema,
}).strict();

const booleanText = z.enum(['true', 'false']).transform((value) => value === 'true');

export const catalogListQuerySchema = z.object({
  type: z.string().max(40).optional().transform((value, context) => {
    if (value === undefined || value.trim() === '') return undefined;
    const types = [...new Set(value.split(',').map((part) => part.trim()))];
    if (types.some((type) => !(CATALOG_ITEM_TYPES as readonly string[]).includes(type))) {
      context.addIssue({ code: 'custom', message: 'Use type = produto, servico ou kit (separados por vírgula).' });
      return z.NEVER;
    }
    return types as Array<(typeof CATALOG_ITEM_TYPES)[number]>;
  }).describe('Um ou mais tipos separados por vírgula: produto, servico, kit.'),
  q: z.string().max(200).optional(),
  // F2-FIX14: código exato (SKU sem caixa ou GTIN) do item ou da variação.
  code: z.string().max(200).optional(),
  categoryId: uuid.optional(),
  active: booleanText.optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

export type CreateCatalogItemBody = z.infer<typeof createCatalogItemBodySchema>;
export type UpdateCatalogItemBody = z.infer<typeof updateCatalogItemBodySchema>;

/** Envelope de erro (OpenAPI): `{ success: false, error: { code, message, details } }`. */
function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${description} (HTTP ${status}).`,
    type: 'object',
    additionalProperties: true,
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: {
          code: { type: 'string', enum: [...codes] },
          message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
        },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ACCESS_CODES = ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'] as const;

const common = {
  400: errorEnvelope(400, ['VALIDATION_ERROR', 'CATALOG_QUERY_INVALID', 'PRICE_ADJUSTMENT_TOKEN_INVALID', 'CATALOG_VERSION_REQUIRED'], 'Pedido inválido'),
  401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
  403: errorEnvelope(403, ACCESS_CODES, 'O perfil de acesso não permite esta ação em produtos'),
} as const;

const writeErrors = {
  ...common,
  404: errorEnvelope(404, ['CATALOG_ITEM_NOT_FOUND', 'CATEGORY_NOT_FOUND'], 'Item ou categoria não encontrado nesta empresa'),
  409: errorEnvelope(409, ['SKU_DUPLICATE', 'CATALOG_ITEM_IN_USE', 'VARIANT_IN_USE', 'CATALOG_ITEM_ID_TAKEN', 'CATALOG_ITEM_CHANGED', 'CATEGORY_DUPLICATE', 'CATEGORY_IN_USE', 'CATEGORY_CYCLE', 'PRICE_ADJUSTMENT_STALE', 'PRICE_ADJUSTMENT_EXPIRED',
    'LOT_CONTROL_STOCK_WITHOUT_LOT', 'LOT_CONTROL_LOTS_WITH_STOCK', 'EXPIRY_CONTROL_LOTS_WITHOUT_EXPIRY'], 'Conflito com o que já está gravado (inclusive o estoque do produto ao mudar o controle de lote/validade)'),
  422: errorEnvelope(422, ['CATALOG_ITEM_INVALID', 'FISCAL_CODE_UNKNOWN', 'TYPE_IMMUTABLE', 'VARIANT_NOT_FOUND', 'CATEGORY_INVALID', 'CATEGORY_NOT_FOUND', 'PRICE_ADJUSTMENT_INVALID', 'PRICE_ADJUSTMENT_NEGATIVE', 'PRICE_ADJUSTMENT_OUT_OF_RANGE', 'PRICE_ADJUSTMENT_TOO_LARGE'], 'Regra do catálogo ou código fiscal fora da tabela oficial'),
  503: errorEnvelope(503, ['AUDIT_WRITE_FAILED', 'CATALOG_FISCAL_UNAVAILABLE'], 'A trilha de auditoria ou a tabela fiscal não respondeu; nada foi gravado'),
} as const;

const tags = ['Catalog'];
const security = [{ bearerAuth: [] }];
const ITEM_FIELDS_DOC = 'Corpo: type (produto | servico | kit), format (simples | com_variacao), name, sku, gtin, unit (UN, KG, L, CX, H…), '
  + 'salePriceCents e costPriceCents (centavos inteiros), categoryId, description, fiscal { ncm, cest, nbs, cClassTrib (com ou sem máscara; '
  + 'conferidos na tabela oficial), origin (0–8), indOp, serviceCodeLc116 ("01.07"), cTribNac (só serviço: código de tributação nacional, "01.07.01" ou 6 dígitos, '
  + 'conferido na tabela oficial e com os 4 primeiros dígitos = o item da LC 116) }, grossWeightKg/netWeightKg ("0.25"), '
  + 'variants [{ id?, attributes, sku, gtin?, salePriceCents?, costPriceCents?, active? }], kit { pricing: soma | fixo, components '
  + '[{ componentItemId, componentVariantId?, quantity ("2"), unitPriceCents }] }, active, tracksLots e tracksExpiry (FIX-O11B, ADR-0007 §2.7: '
  + 'só produto controla lote — entrada exige lote, saída sem lote sai por FEFO; tracksExpiry exige tracksLots — o lote exige validade; '
  + 'fora disso 422 CATALOG_ITEM_INVALID com LOT_CONTROL_PRODUCT_ONLY ou EXPIRY_REQUIRES_LOT_CONTROL; padrão falso).';

/** FIX-O11B: o que a edição confere no estoque ao mudar as marcas de lote/validade (409, nada gravado). */
const INVENTORY_CONTROL_DOC = ' Mudar tracksLots/tracksExpiry confere o estoque do item e das variações, com o saldo travado: ligar o lote com saldo '
  + 'sem lote → 409 LOT_CONTROL_STOCK_WITHOUT_LOT; desligar o lote com saldo em lote → 409 LOT_CONTROL_LOTS_WITH_STOCK '
  + '(details.lotsWithStock); exigir validade com lote com saldo e sem validade → 409 EXPIRY_CONTROL_LOTS_WITHOUT_EXPIRY '
  + '(details.lotCodes); details.field aponta o campo. A trilha (catalog.item.update) grava o antes e o depois.';

/** F5-J2D (triagem I2, R-F5-08): o custo cadastrado só sai para quem pode ver custo; para os outros a chave some. */
const COST_DOC = ' Custo (R-F5-08): costPriceCents do item e das variações só vem para quem pode ver custo (dono, inventory.edit, purchases.view, '
  + 'leitura do financeiro sem "só os seus" ou products.edit); para os outros a chave é omitida (nem null).';

export const catalogRouteSchemas = {
  listItems: {
    tags, security,
    summary: 'Lista itens do catálogo (produtos, serviços e kits)',
    description: 'Query: type (produto,servico,kit), q (nome, SKU, GTIN, NCM; sem acento), code (SKU sem caixa ou GTIN exato, do item ou da variação), categoryId, active (true|false), page (1…), pageSize (1–200, padrão 50). Exige produtos: ver.' + COST_DOC,
    response: common,
  },
  getItem: { tags, security, summary: 'Detalhe de um item do catálogo', description: `Exige produtos: ver.${COST_DOC}`, response: { ...common, 404: writeErrors[404] } },
  createItem: {
    tags, security,
    summary: 'Cadastra item do catálogo (idempotente)',
    description: `${ITEM_FIELDS_DOC} idempotencyKey (8–200) obrigatória: repetir devolve o mesmo item. Resposta 201 { item, warnings } (avisos: NCM_MISSING, SERVICE_CODE_MISSING, FISCAL_CODES_UNVERIFIED, FISCAL_CODE_NOT_VALID_ON — código que existe mas não vale hoje no fuso da empresa: o item é salvo e a emissão é que bloqueia;FISCAL_WARNINGS_UNAVAILABLE quando a tabela fiscal não respondeu depois de gravar — o item foi salvo). Exige produtos: criar.${COST_DOC}`,
    response: writeErrors,
  },
  updateItem: {
    tags, security,
    summary: 'Altera item do catálogo',
    description: `Atualização parcial dos campos de ${ITEM_FIELDS_DOC} variants, kit e fiscal, quando vêm, substituem o conjunto inteiro. salePriceCents, costPriceCents, variants e kit exigem version (campo version do item lido; sem ela 400 CATALOG_VERSION_REQUIRED); se o item mudou desde então: 409 CATALOG_ITEM_CHANGED (details.changedBy e details.current) e nada é gravado. Só o código fiscal que mudou é reconferido.${INVENTORY_CONTROL_DOC} Exige produtos: editar.`,
    response: writeErrors,
  },
  deleteItem: { tags, security, summary: 'Exclui item do catálogo (409 se em uso: inative)', description: 'Exige produtos: excluir. 204 sem corpo.', response: writeErrors },
  duplicateItem: {
    tags, security,
    summary: 'Duplica item do catálogo',
    description: 'Corpo opcional { idempotencyKey }. Cria cópia com nome "(cópia)", SKU livre (-COPIA, -COPIA-2…) no item e nas variações e sem GTIN. Exige produtos: criar.' + COST_DOC,
    response: writeErrors,
  },
  listCategories: { tags, security, summary: 'Lista categorias do catálogo', response: common },
  createCategory: { tags, security, summary: 'Cria categoria do catálogo', description: 'Corpo { name, parentId? }. Exige produtos: criar.', response: writeErrors },
  updateCategory: { tags, security, summary: 'Altera categoria do catálogo', description: 'Corpo { name?, parentId? ("" tira a categoria-pai) }. Exige produtos: editar.', response: writeErrors },
  deleteCategory: { tags, security, summary: 'Exclui categoria vazia', description: 'Exige produtos: excluir. 409 CATEGORY_IN_USE com itens ou subcategorias.', response: writeErrors },
  previewPriceAdjustment: {
    tags, security,
    summary: 'Prévia do reajuste de preço em lote (nada muda)',
    description: 'Corpo { filter: { categoryId?, itemIds?, type? }, mode: percentual (pontos-base, 1000 = 10 %) | somar (centavos) | definir (centavos > 0), value, rounding: nenhum | final_90 | final_99 | inteiro }. '
      + 'Resposta { previewToken (vale 10 min, só para quem gerou), rows: [{ id, name, beforeCents, afterCents }], count, expiresAt }. Até 5 000 itens; kit com preço "soma" fica de fora. Exige produtos: editar.',
    response: writeErrors,
  },
  applyPriceAdjustment: {
    tags, security,
    summary: 'Aplica o reajuste de preço em lote da prévia (idempotente)',
    description: 'Corpo { previewToken, idempotencyKey }. Resposta { updated }. A mesma chave devolve o mesmo resultado sem reaplicar; preço mudado depois da prévia → 409 PRICE_ADJUSTMENT_STALE. Kit com preço "soma" cujo componente seguia o preço do item reajustado é recalculado na mesma transação (preço negociado no kit não muda). Exige produtos: editar.',
    response: writeErrors,
  },
} as const;
