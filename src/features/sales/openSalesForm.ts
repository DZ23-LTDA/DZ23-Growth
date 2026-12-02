import type { SalesFormKind } from "./sales-form.schema";

/**
 * F2-G3 — abrir o formulário único já no tipo certo.
 *
 * Endereços aceitos (atalhos N O, N V e N K da F1, menu "Novo", missões e links):
 * - `?novo=orcamento | venda | contrato` (formato da F2; `recorrente` também vale);
 * - `?novo=1&tipo=orcamento | venda | contrato` (formato do `newRecordHref` da F1);
 * - `?novo=1` sem tipo abre uma venda.
 */
export const SALES_FORM_PATH = "/dashboard/vendas/novo";

const KIND_BY_PARAM: Record<string, SalesFormKind> = {
  orcamento: "orcamento",
  venda: "venda",
  contrato: "recorrente",
  recorrente: "recorrente",
};

const PARAM_BY_KIND: Record<SalesFormKind, string> = { orcamento: "orcamento", venda: "venda", recorrente: "contrato" };

export function salesFormKindFromSearch(search: URLSearchParams | string): SalesFormKind | null {
  const params = typeof search === "string" ? new URLSearchParams(search) : search;
  const novo = params.get("novo");
  if (!novo) return null;
  if (novo === "1") {
    const tipo = params.get("tipo");
    if (!tipo) return "venda";
    return KIND_BY_PARAM[tipo] ?? null;
  }
  return KIND_BY_PARAM[novo] ?? null;
}

export function salesFormHref(kind: SalesFormKind, basePath: string = SALES_FORM_PATH): string {
  return `${basePath}?novo=${PARAM_BY_KIND[kind]}`;
}

/** Navega para o formulário no tipo pedido (quem chama passa o `navigate` do react-router). */
export function openSalesForm(kind: SalesFormKind, navigate: (to: string) => void, basePath?: string): void {
  navigate(salesFormHref(kind, basePath));
}
