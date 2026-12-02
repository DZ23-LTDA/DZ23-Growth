/**
 * F2-G6 — chaves do TanStack Query das comissões. Tudo leva o id da empresa: trocar de empresa não
 * mostra dado da anterior.
 */
export interface CommissionListKeyParams {
  from: string;
  to: string;
  salespersonId: string;
  status: string;
  page: number;
  pageSize: number;
}

export const commissionKeys = {
  all: (companyId: string) => ["commissions", companyId] as const,
  list: (companyId: string, params: CommissionListKeyParams) => ["commissions", companyId, "list", params] as const,
  summary: (companyId: string, period: { from: string; to: string }) => ["commissions", companyId, "summary", period] as const,
};
