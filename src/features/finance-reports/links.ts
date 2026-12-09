/**
 * F3-I5 — "de onde veio": links para as contas a receber e a pagar (F3-I1) já filtradas. O Financeiro lê estes parâmetros
 * do endereço (junção descrita em `evidencias/F03/I5/juncoes.md`): `aba`, `situacao`, `competencia`, `categoria`.
 */
export interface FinanceLinkFilters {
  aba: "receber" | "pagar";
  situacao?: "vencida" | "aberta";
  /** `AAAA-MM`. */
  competencia?: string;
  categoria?: string;
}

export function financeLink(filters: FinanceLinkFilters): string {
  const params = new URLSearchParams({ aba: filters.aba });
  if (filters.situacao) params.set("situacao", filters.situacao);
  if (filters.competencia) params.set("competencia", filters.competencia);
  if (filters.categoria) params.set("categoria", filters.categoria);
  return `/dashboard/financeiro?${params.toString()}`;
}
