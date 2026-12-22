import type { CatalogIssue } from './catalog.types.js';

export type CatalogErrorCode =
  | 'CATALOG_ITEM_INVALID'
  | 'CATALOG_ITEM_NOT_FOUND'
  | 'CATALOG_ITEM_IN_USE'
  | 'CATALOG_ITEM_ID_TAKEN'
  | 'SKU_DUPLICATE'
  | 'TYPE_IMMUTABLE'
  | 'VARIANT_NOT_FOUND'
  | 'VARIANT_IN_USE'
  | 'CATEGORY_INVALID'
  | 'CATEGORY_NOT_FOUND'
  | 'CATEGORY_DUPLICATE'
  | 'CATEGORY_IN_USE'
  | 'CATEGORY_CYCLE'
  | 'CATALOG_QUERY_INVALID'
  | 'CATALOG_SCOPE_REQUIRED'
  | 'LOT_CONTROL_STOCK_WITHOUT_LOT'
  | 'LOT_CONTROL_LOTS_WITH_STOCK'
  | 'EXPIRY_CONTROL_LOTS_WITHOUT_EXPIRY';

const messages: Record<CatalogErrorCode, string> = {
  CATALOG_ITEM_INVALID: 'Há campos para corrigir no item. Veja a lista e tente de novo.',
  CATALOG_ITEM_NOT_FOUND: 'Item não encontrado nesta empresa. Atualize a lista.',
  CATALOG_ITEM_IN_USE: 'Este item está em uso (kit, tabela de preço, venda ou contrato). Inative em vez de excluir.',
  CATALOG_ITEM_ID_TAKEN: 'Esta chave de criação já foi usada para um item que foi excluído. Envie o cadastro de novo com outra chave.',
  SKU_DUPLICATE: 'Este código (SKU) já está em uso nesta empresa. Use outro código.',
  TYPE_IMMUTABLE: 'O tipo do item não muda depois de criado. Duplique o item com o tipo certo.',
  VARIANT_NOT_FOUND: 'Variação não encontrada neste item. Atualize a tela e tente de novo.',
  VARIANT_IN_USE: 'Esta variação já foi usada (venda, orçamento, contrato, PDV, compra, tabela de preço, kit ou estoque). Inative a variação em vez de excluir.',
  CATEGORY_INVALID: 'Informe um nome de categoria com até 80 caracteres (e uma categoria-pai diferente dela).',
  CATEGORY_NOT_FOUND: 'Categoria não encontrada nesta empresa. Escolha outra categoria.',
  CATEGORY_DUPLICATE: 'Já existe uma categoria com este nome. Use outro nome.',
  CATEGORY_IN_USE: 'Há itens ou subcategorias nesta categoria. Mova-os antes de excluir.',
  CATEGORY_CYCLE: 'A categoria-pai escolhida fica dentro desta categoria (formaria um ciclo). Escolha outra categoria-pai.',
  CATALOG_QUERY_INVALID: 'Filtro inválido. Use página a partir de 1 e até 200 itens por página.',
  CATALOG_SCOPE_REQUIRED: 'Empresa não identificada. Entre de novo e escolha a empresa.',
  LOT_CONTROL_STOCK_WITHOUT_LOT: 'Este produto tem saldo em estoque sem lote. Para ligar o controle de lote, zere esse saldo (saída ou ajuste em Estoque) e depois dê entrada informando o lote.',
  LOT_CONTROL_LOTS_WITH_STOCK: 'Este produto tem saldo em lote. Para desligar o controle de lote, primeiro zere o saldo dos lotes (saída ou ajuste em Estoque).',
  EXPIRY_CONTROL_LOTS_WITHOUT_EXPIRY: 'Há lote deste produto com saldo e sem validade (a validade não muda depois do primeiro movimento). Para exigir validade, zere o saldo desses lotes e dê entrada de novo informando a validade.',
};

/**
 * Erro de domínio do catálogo: `{ code, message }` com próxima ação; `issues` traz os erros de regra
 * campo a campo (CATALOG_ITEM_INVALID) e `details` o que ajuda a tela (SKU repetido: o campo e o
 * item que já usa o código).
 */
export class CatalogError extends Error {
  readonly issues: CatalogIssue[];
  readonly details?: Record<string, unknown>;

  constructor(readonly code: CatalogErrorCode, options: { issues?: CatalogIssue[]; details?: Record<string, unknown> } = {}) {
    super(messages[code]);
    this.name = 'CatalogError';
    this.issues = options.issues ?? [];
    if (options.details) this.details = options.details;
  }
}
