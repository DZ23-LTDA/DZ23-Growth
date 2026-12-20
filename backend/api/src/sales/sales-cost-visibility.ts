import { canViewCatalogCost } from '../inventory/ledger/cost-visibility.js';

import type { EffectiveAccess } from '../access-control/access.types.js';

/**
 * FIX-O10A (M-02 da revisão independente da F5-J3): cada item do documento de venda (orçamento, pedido, venda — inclusive a
 * venda espelho do PDV e a venda faturada da OS, que são documentos de venda) leva `costCents`, o custo CADASTRADO do
 * catálogo copiado na hora da venda (margem e comissão sobre lucro). É o mesmo custo que a F5-J2D cortou das rotas do
 * catálogo: só sai para quem pode ver o custo do catálogo (`canViewCatalogCost`: dono, concessões da R-F5-08 — a leitura
 * do financeiro só sem "só os seus", R-F5-20 — ou `products.edit`). O vendedor pronto (vendas "só os seus", produtos só
 * ver) não recebe a chave. O SERVIDOR omite (não é a tela que esconde); o valor gravado não muda.
 *
 * Toda resposta HTTP que devolve documento de venda passa por aqui (rotas de Vendas e o orçamento criado pelo funil).
 */
export function salesCostVisible(access: Pick<EffectiveAccess, 'isOwner' | 'grants'> | null | undefined): boolean {
  return canViewCatalogCost(access);
}

type WithItemCost = { items?: ReadonlyArray<{ costCents?: number | undefined }> | undefined };

/**
 * Cópia do documento sem `costCents` nos itens quando a pessoa não pode ver custo. Sem itens (o resumo da lista, por
 * exemplo): devolve como veio — aceita qualquer objeto para que um resumo que um dia ganhe itens também passe por aqui.
 */
export function salesDocumentForViewer<T extends object>(document: T, costVisible: boolean): T {
  const { items: source } = document as WithItemCost;
  if (costVisible || !Array.isArray(source)) return document;
  const items = source.map((item) => {
    const { costCents: _cost, ...rest } = item;
    return rest;
  });
  return { ...document, items } as T;
}
