/**
 * F2-C1: tabelas de preço, vendedores e regras de comissão (domínio `pricing`).
 *
 * Dinheiro em centavos inteiros (`Cents`), percentuais em pontos-base inteiros (`Bp`; 525 = 5,25 %),
 * datas de validade em `AAAA-MM-DD` (inclusivas nas duas pontas). No banco: `numeric(14,2)` e `date`
 * (migração 20261202000600_f2_precos_vendedores_regras.sql).
 *
 * Acesso (aplicado pela API da C3, não aqui): listas de preço e vendedores pelo recurso `sales`/
 * `products` (leitura) e `settings` (escrita); regras de comissão pelo recurso `commissions` da A2 —
 * o vendedor com `commissions.view` ownOnly vê só as regras dele e as de todos
 * (`commissionRulesVisibleTo` / `listCommissionRules({ visibleToSalespersonIds })`).
 */

export const PRICE_LIST_KINDS = ['percentual', 'fixa'] as const;
export type PriceListKind = (typeof PRICE_LIST_KINDS)[number];

export const PRICE_LIST_APPLIES_TO = ['produtos', 'servicos', 'todos'] as const;
export type PriceListAppliesTo = (typeof PRICE_LIST_APPLIES_TO)[number];

export const COMMISSION_RULE_SCOPES = ['geral', 'categoria', 'item'] as const;
export type CommissionRuleScope = (typeof COMMISSION_RULE_SCOPES)[number];

export const COMMISSION_BASES = ['faturamento', 'recebimento'] as const;
export type CommissionBase = (typeof COMMISSION_BASES)[number];

/** Itens por lista num lote (C3: `/api/price-lists/:id/items`, até 5 000 linhas). */
export const MAX_PRICE_LIST_ITEMS = 5000;
/** Ajuste da lista percentual: acima de −100 % (preço zero ou negativo não faz sentido) e até +1000 %. */
export const MIN_ADJUSTMENT_BP_EXCLUSIVE = -10000;
export const MAX_ADJUSTMENT_BP = 100000;
/** Comissão de 0 % a 100 %. */
export const MAX_COMMISSION_BP = 10000;

export interface PriceListItem { itemId: string; variantId?: string; priceCents: number }

export interface PriceList {
  id: string;
  name: string;
  kind: PriceListKind;
  /** Só na lista percentual: −1000 = −10 %. */
  adjustmentBp?: number;
  appliesTo: PriceListAppliesTo;
  validFrom?: string;
  validTo?: string;
  active: boolean;
  items: PriceListItem[];
  /** FIX-REV-E: a versão lida (`updated_at` com os microssegundos do banco; trocar os itens também a muda); volta em `version` ao gravar. */
  version: string;
  /** Quem gravou por último (para dizer quem mudou no 409). */
  updatedBy?: string;
}

export type PriceListSummary = Omit<PriceList, 'items'> & { itemCount: number; createdAt: string; updatedAt: string };

export interface Salesperson {
  id: string;
  name: string;
  /** Membro da empresa vinculado (a C3 confere que é membro ativo). */
  userId?: string;
  email?: string;
  defaultCommissionBp?: number;
  active: boolean;
  legacySource?: string;
}

export interface CommissionRule {
  id: string;
  /** `null` = vale para todos os vendedores. */
  salespersonId: string | null;
  scope: CommissionRuleScope;
  categoryId?: string;
  itemId?: string;
  percentBp: number;
  base: CommissionBase;
  validFrom?: string;
  validTo?: string;
  active: boolean;
  legacySource?: string;
}

/**
 * O que a resolução de preço precisa do item do catálogo. Estruturalmente compatível com o
 * `CatalogItem` da B2 (que roda em paralelo): `kit` conta como produto para `appliesTo`.
 * Para kit com preço "soma", quem chama passa em `salePriceCents` o `kitPriceCents` do catálogo.
 */
export interface PricingCatalogItem {
  id: string;
  type: 'produto' | 'servico' | 'kit';
  salePriceCents: number;
  categoryId?: string;
  variants: ReadonlyArray<{ id: string; salePriceCents?: number }>;
}

/** Campos opcionais aceitam `null` na atualização (= limpar). */
type Nullable<T> = { [K in keyof T]?: T[K] | null };

/** O que a regra de preço usa da tabela (quem só calcula não lê a versão). */
export type PriceListRule = Omit<PriceList, 'version' | 'updatedBy'>;

export type PriceListInput = Omit<PriceListRule, 'id' | 'items'> & { id?: string; items?: PriceListItem[] };
export type PriceListPatch = Partial<Pick<PriceList, 'name' | 'kind' | 'appliesTo' | 'active'>>
  & Nullable<Pick<PriceList, 'adjustmentBp' | 'validFrom' | 'validTo'>>;

export type SalespersonInput = Omit<Salesperson, 'id'> & { id?: string };
export type SalespersonPatch = Partial<Pick<Salesperson, 'name' | 'active'>>
  & Nullable<Pick<Salesperson, 'userId' | 'email' | 'defaultCommissionBp'>>;

export type CommissionRuleInput = Omit<CommissionRule, 'id'> & { id?: string };
export type CommissionRulePatch = Partial<Pick<CommissionRule, 'salespersonId' | 'scope' | 'percentBp' | 'base' | 'active'>>
  & Nullable<Pick<CommissionRule, 'categoryId' | 'itemId' | 'validFrom' | 'validTo'>>;

export type PricingErrorCode =
  | 'PRICING_DATE_INVALID'
  | 'PRICING_VALIDITY_INVALID'
  | 'PRICING_VARIANT_NOT_FOUND'
  | 'PRICING_ITEM_NOT_FOUND'
  | 'PRICING_CATEGORY_NOT_FOUND'
  | 'PRICING_ID_INVALID'
  | 'PRICING_ID_DUPLICATE'
  | 'PRICE_LIST_INVALID'
  | 'PRICE_LIST_NOT_FOUND'
  | 'PRICE_LIST_NAME_DUPLICATE'
  | 'PRICE_LIST_ITEM_DUPLICATE'
  | 'PRICE_LIST_TOO_MANY_ITEMS'
  | 'SALESPERSON_INVALID'
  | 'SALESPERSON_NOT_FOUND'
  | 'SALESPERSON_USER_DUPLICATE'
  | 'COMMISSION_RULE_INVALID'
  | 'COMMISSION_RULE_NOT_FOUND'
  | 'COMMISSION_RULE_SALESPERSON_NOT_FOUND';

const messages: Record<PricingErrorCode, string> = {
  PRICING_DATE_INVALID: 'Data inválida. Use o formato AAAA-MM-DD com um dia que exista.',
  PRICING_VALIDITY_INVALID: 'O fim da validade vem antes do início. Corrija as datas.',
  PRICING_VARIANT_NOT_FOUND: 'Essa variação não é deste item. Escolha uma variação do item ou nenhuma.',
  PRICING_ITEM_NOT_FOUND: 'Item não encontrado no catálogo desta empresa (ou foi excluído). Escolha um item da lista.',
  PRICING_CATEGORY_NOT_FOUND: 'Categoria não encontrada no catálogo desta empresa (ou foi excluída). Escolha uma categoria da lista.',
  PRICING_ID_INVALID: 'Identificador inválido. Use um UUID.',
  PRICING_ID_DUPLICATE: 'Já existe um registro com esse identificador. Gere outro.',
  PRICE_LIST_INVALID: 'Tabela de preço inválida: dê um nome, use ajuste só na tabela percentual (acima de −100 %) e preços em centavos sem valor negativo.',
  PRICE_LIST_NOT_FOUND: 'Tabela de preço não encontrada. Atualize a lista e tente de novo.',
  PRICE_LIST_NAME_DUPLICATE: 'Já existe uma tabela de preço com esse nome. Escolha outro nome.',
  PRICE_LIST_ITEM_DUPLICATE: 'O mesmo item (e variação) aparece mais de uma vez na tabela. Deixe um preço por item.',
  PRICE_LIST_TOO_MANY_ITEMS: 'A tabela aceita até 5.000 itens por envio. Divida o arquivo e envie em partes.',
  SALESPERSON_INVALID: 'Vendedor inválido: dê um nome e use comissão padrão entre 0 % e 100 %.',
  SALESPERSON_NOT_FOUND: 'Vendedor não encontrado. Atualize a lista e tente de novo.',
  SALESPERSON_USER_DUPLICATE: 'Esse usuário já está vinculado a outro vendedor. Desvincule o outro antes.',
  COMMISSION_RULE_INVALID: 'Regra de comissão inválida: a regra geral não tem item nem categoria, a de categoria tem só a categoria, a de item tem só o item, e o percentual fica entre 0 % e 100 %.',
  COMMISSION_RULE_NOT_FOUND: 'Regra de comissão não encontrada. Atualize a lista e tente de novo.',
  COMMISSION_RULE_SALESPERSON_NOT_FOUND: 'O vendedor da regra não existe nesta empresa. Escolha um vendedor da lista ou "todos".',
};

/** Erro de domínio: `{ code, message }` com próxima ação, para a rota (C3) responder 404/409/422. */
export class PricingError extends Error {
  constructor(readonly code: PricingErrorCode) {
    super(messages[code]);
    this.name = 'PricingError';
  }
}
