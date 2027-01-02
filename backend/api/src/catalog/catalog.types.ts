/**
 * F2-B2: catálogo de produtos, serviços, variações e kits (migração 20261202000500_f2_catalogo.sql).
 *
 * Dinheiro em centavos inteiros (`Cents`); quantidade e peso como texto decimal com ponto e até 4
 * casas (`numeric(14,4)` no banco), sempre na forma mínima ("2", "0.25"). Códigos fiscais só com
 * dígitos (a máscara sai antes de chegar aqui; normalização e conferência contra as tabelas
 * oficiais são da A5/B4).
 */
export type CatalogItemType = 'produto' | 'servico' | 'kit';
export type CatalogFormat = 'simples' | 'com_variacao';
export type CatalogOrigin = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
export type KitPricing = 'soma' | 'fixo';

export const CATALOG_ITEM_TYPES: readonly CatalogItemType[] = ['produto', 'servico', 'kit'];
export const CATALOG_FORMATS: readonly CatalogFormat[] = ['simples', 'com_variacao'];

export interface CatalogFiscal {
  ncm?: string;
  cest?: string;
  /** Origem da mercadoria (tabela A da NF-e, 0 a 8). */
  origin?: CatalogOrigin;
  nbs?: string;
  cClassTrib?: string;
  indOp?: string;
  /** Item da lista de serviços da LC 116/2003, "01.07". */
  serviceCodeLc116?: string;
  /**
   * Código de tributação nacional do ISSQN (cTribNac, 6 dígitos: item e subitem da LC 116 + desdobro nacional; Lista de
   * Serviços Nacional, Anexo B da NFS-e Nacional). Só serviço; os 4 primeiros dígitos = o item da LC 116 do mesmo serviço.
   */
  cTribNac?: string;
}

/** Entrada: a origem chega como número qualquer e a regra confere (0 a 8). */
export type CatalogFiscalInput = Omit<CatalogFiscal, 'origin'> & { origin?: number };

export interface CatalogVariant {
  id: string;
  attributes: Record<string, string>;
  sku: string;
  gtin?: string;
  salePriceCents?: number;
  costPriceCents?: number;
  active: boolean;
}

export interface KitComponent {
  componentItemId: string;
  componentVariantId?: string;
  quantity: string;
  unitPriceCents: number;
}

export interface CatalogKit {
  pricing: KitPricing;
  components: KitComponent[];
}

export interface CatalogItem {
  id: string;
  type: CatalogItemType;
  format: CatalogFormat;
  name: string;
  sku: string;
  gtin?: string;
  unit: string;
  salePriceCents: number;
  costPriceCents?: number;
  categoryId?: string;
  description?: string;
  fiscal: CatalogFiscal;
  grossWeightKg?: string;
  netWeightKg?: string;
  variants: CatalogVariant[];
  kit: CatalogKit | null;
  active: boolean;
  /**
   * FIX-O11B (ADR-0007 §2.7, `catalog_items.tracks_lots`): o produto (e as variações) controla lote — entrada exige lote,
   * saída sem lote sai por FEFO. Só produto.
   */
  tracksLots: boolean;
  /** FIX-O11B (`catalog_items.tracks_expiry`): o lote do produto exige validade. Só com `tracksLots`. */
  tracksExpiry: boolean;
  ownerId: string;
  importBatchId?: string;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
  /** FIX-REV-E: a versão lida (`updated_at` com os microssegundos do banco); volta em `version` ao mudar preço ou custo. */
  version: string;
  /** Quem gravou por último (para dizer quem mudou no 409). */
  updatedBy?: string;
}

export interface CatalogVariantInput {
  /** Variação existente (atualização); sem id, cria. */
  id?: string;
  attributes: Record<string, string>;
  sku: string;
  gtin?: string;
  salePriceCents?: number;
  costPriceCents?: number;
  active?: boolean;
}

export interface CatalogItemInput {
  type: CatalogItemType;
  format: CatalogFormat;
  name: string;
  sku: string;
  gtin?: string;
  unit: string;
  salePriceCents: number;
  costPriceCents?: number;
  categoryId?: string;
  description?: string;
  fiscal?: CatalogFiscalInput;
  grossWeightKg?: string;
  netWeightKg?: string;
  variants?: CatalogVariantInput[];
  kit?: CatalogKit | null;
  active?: boolean;
  /** FIX-O11B: controla lote (só produto; padrão falso). Na edição, mudar passa pela conferência do estoque. */
  tracksLots?: boolean;
  /** FIX-O11B: lote exige validade (só com `tracksLots`; padrão falso). */
  tracksExpiry?: boolean;
  importBatchId?: string;
  isDemo?: boolean;
  /** Origem dos dados copiados de outro lugar (E3: 'workspace'); só gravação, não volta na leitura. */
  legacySource?: string;
}

/** Atualização parcial; `variants` e `kit`, quando vêm, substituem o conjunto inteiro. */
export type CatalogItemPatch = Partial<Omit<CatalogItemInput, 'legacySource'>>;

export type CatalogIssueSeverity = 'error' | 'warning';

export type CatalogIssueCode =
  | 'NAME_REQUIRED'
  | 'NAME_TOO_LONG'
  | 'SKU_REQUIRED'
  | 'SKU_INVALID'
  | 'SKU_DUPLICATE'
  | 'UNIT_INVALID'
  | 'PRICE_INVALID'
  | 'WEIGHT_INVALID'
  | 'DESCRIPTION_TOO_LONG'
  | 'TYPE_INVALID'
  | 'FORMAT_INVALID'
  | 'GTIN_INVALID'
  | 'FISCAL_FORMAT_INVALID'
  | 'VARIANTS_REQUIRED'
  | 'VARIANTS_NOT_ALLOWED'
  | 'VARIANT_ATTRIBUTES_REQUIRED'
  | 'VARIANT_DUPLICATE'
  | 'SERVICE_VARIANT'
  | 'KIT_REQUIRED'
  | 'KIT_NOT_ALLOWED'
  | 'KIT_VARIANT'
  | 'KIT_NESTED'
  | 'KIT_SELF'
  | 'KIT_COMPONENT_DUPLICATE'
  | 'KIT_COMPONENT_NOT_FOUND'
  | 'KIT_COMPONENT_INACTIVE'
  | 'KIT_QUANTITY_INVALID'
  | 'NCM_MISSING'
  | 'SERVICE_CODE_MISSING'
  | 'CTRIBNAC_NOT_SERVICE'
  | 'CTRIBNAC_LC116_MISMATCH'
  | 'LOT_CONTROL_PRODUCT_ONLY'
  | 'EXPIRY_REQUIRES_LOT_CONTROL';

export interface CatalogIssue {
  code: CatalogIssueCode;
  severity: CatalogIssueSeverity;
  /** Caminho do campo no corpo ("sku", "variants.1.gtin", "kit.components.0.quantity"). */
  field?: string;
  message: string;
}

/** O que a regra precisa saber dos componentes de um kit (lido do repositório, só da empresa). */
export interface CatalogComponentInfo {
  type: CatalogItemType;
  active: boolean;
  variantIds?: readonly string[];
}

export interface CatalogRuleContext {
  components?: ReadonlyMap<string, CatalogComponentInfo>;
  /** Id do próprio item (atualização), para recusar kit que contém a si mesmo. */
  selfId?: string;
}

export interface CatalogCategory {
  id: string;
  name: string;
  parentId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CatalogCategoryInput {
  name: string;
  parentId?: string;
}

export type CatalogScope = { tenantId: string; companyId: string };

export interface CatalogListQuery {
  types?: CatalogItemType[];
  search?: string;
  /**
   * F2-FIX14: código exato (leitor do Caixa) — SKU sem diferença de caixa ou GTIN igual, do item ou
   * de uma variação. Diferente de `search`, parte do código não acha.
   */
  code?: string;
  categoryId?: string;
  active?: boolean;
  /** F2-B4: só os itens desta pessoa (perfil com "só os seus" em produtos). */
  ownerId?: string;
  page: number;
  pageSize: number;
}

export interface CatalogListResult {
  items: CatalogItem[];
  total: number;
}

/** F2-B4: opções de criação. `id` fixo = criação idempotente (o mesmo id não cria duas vezes). */
export interface CatalogCreateOptions {
  id?: string;
}

/** F2-B4: filtro do reajuste de preço em lote (todos opcionais; vazio = todos os itens). */
export interface CatalogPriceTargetFilter {
  categoryId?: string;
  itemIds?: readonly string[];
  type?: CatalogItemType;
}

/** F2-B4: o que o reajuste precisa saber de cada item. */
export interface CatalogPriceTarget {
  id: string;
  name: string;
  type: CatalogItemType;
  salePriceCents: number;
  kitPricing: KitPricing | null;
}

export interface CatalogPriceChange {
  id: string;
  beforeCents: number;
  afterCents: number;
}

/**
 * F2-B4: leitura e gravação do reajuste em lote, sem passar item a item pelo `update` (até 5 000
 * itens numa transação). `applySalePrices` só troca o preço que ainda é o `beforeCents` e devolve
 * quantos trocou; quem chama compara com o esperado (preço mudou no meio → desfaz).
 */
export interface CatalogPriceWriter<Tx> {
  listPriceTargets(tx: Tx, scope: CatalogScope, filter: CatalogPriceTargetFilter, options: { limit: number; lock?: boolean }): Promise<CatalogPriceTarget[]>;
  applySalePrices(tx: Tx, scope: CatalogScope, changes: readonly CatalogPriceChange[], actorId: string): Promise<number>;
  /**
   * F2-FIX2: depois de `applySalePrices`, na mesma transação. Componente de kit "soma" que seguia o
   * preço do item reajustado (preço no kit = preço de antes do item, sem variação com preço próprio)
   * passa para o preço novo, e o preço do kit é recalculado (soma de quantidade × preço no kit).
   * Componente com preço negociado no kit fica como está. Devolve quantos kits mudaram de preço.
   */
  recalculateSumKits(tx: Tx, scope: CatalogScope, changes: readonly CatalogPriceChange[], actorId: string): Promise<number>;
}

export interface CatalogSkuMatch {
  itemId: string;
  variantId?: string;
}

/**
 * Contrato do repositório (Postgres e memória). Leituras abrem a própria transação no escopo da
 * empresa; escritas rodam na transação de quem chama (`tx`), junto com a auditoria (B4).
 */
export interface CatalogRepository<Tx> {
  list(scope: CatalogScope, query: CatalogListQuery): Promise<CatalogListResult>;
  get(scope: CatalogScope, id: string): Promise<CatalogItem | null>;
  findBySku(scope: CatalogScope, sku: string): Promise<CatalogSkuMatch | null>;
  /**
   * Vários códigos de uma vez: o item ATIVO de cada GTIN (no item ou numa variação; havendo mais de um, o primeiro da lista do catálogo) e o
   * item vivo dono de cada SKU, pela forma minúscula.
   */
  findByCodes(scope: CatalogScope, codes: { gtins: readonly string[]; skus: readonly string[] }): Promise<{ byGtin: Map<string, CatalogItem>; bySku: Map<string, CatalogItem> }>;
  create(tx: Tx, scope: CatalogScope, input: CatalogItemInput, actorId: string, options?: CatalogCreateOptions): Promise<CatalogItem>;
  update(tx: Tx, scope: CatalogScope, id: string, patch: CatalogItemPatch, actorId: string): Promise<{ before: CatalogItem; after: CatalogItem }>;
  /** F2-FIX2: trava o item vivo na transação (FOR UPDATE) e o devolve; inexistente → CATALOG_ITEM_NOT_FOUND. */
  lock(tx: Tx, scope: CatalogScope, id: string): Promise<CatalogItem>;
  softDelete(tx: Tx, scope: CatalogScope, id: string, actorId: string): Promise<void>;
  /** Componente de kit ativo ou item usado em tabela de preço, venda ou contrato (tabelas futuras toleradas). */
  /**
   * F2-FIX17: com `tx`, roda na transação de quem chama e trava o item vivo antes (FOR UPDATE) — a mesma
   * conferência da exclusão, sem corrida com quem grava uma venda no meio.
   */
  isReferenced(scope: CatalogScope, id: string, tx?: Tx): Promise<boolean>;
  listCategories(scope: CatalogScope): Promise<CatalogCategory[]>;
  createCategory(tx: Tx, scope: CatalogScope, input: CatalogCategoryInput, actorId: string): Promise<CatalogCategory>;
  updateCategory(tx: Tx, scope: CatalogScope, id: string, patch: Partial<CatalogCategoryInput>, actorId: string): Promise<{ before: CatalogCategory; after: CatalogCategory }>;
  softDeleteCategory(tx: Tx, scope: CatalogScope, id: string, actorId: string): Promise<void>;
}
