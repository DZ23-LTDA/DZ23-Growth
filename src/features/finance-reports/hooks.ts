import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useAccess } from "@/features/access/useAccess";
import { useTenant } from "@/hooks/useTenant";

import {
  deleteDreLayout,
  duplicateDreLayout,
  getCashFlow,
  getCompanyToday,
  getDre,
  listDreLayouts,
  updateDreLayout,
  type CashFlowParams,
  type DreLayoutPatch,
  type DreParams,
} from "./api";
import { reportsKeys } from "./keys";

/** Empresa ativa (chave do cache). Fora do provedor (testes isolados) vale "". */
export function useReportsCompanyId(): string {
  return useTenant().tenant?.company?.id ?? "";
}

/** "Hoje" no fuso da empresa (vem do servidor). Nunca falha: sem resposta vale o dia de Brasília. */
export function useCompanyToday() {
  const companyId = useReportsCompanyId();
  const { can } = useAccess();
  const canReadBalances = can("bank_accounts", "view");
  return useQuery({ queryKey: reportsKeys.today(companyId), queryFn: () => getCompanyToday(canReadBalances), staleTime: 5 * 60_000 });
}

export function useCashFlow(params: CashFlowParams | null) {
  const companyId = useReportsCompanyId();
  return useQuery({
    queryKey: reportsKeys.cashFlow(companyId, params ?? { from: "", to: "", granularity: "mes" }),
    queryFn: () => getCashFlow(params as CashFlowParams),
    enabled: params !== null,
    retry: false,
  });
}

export function useDre(params: DreParams | null) {
  const companyId = useReportsCompanyId();
  return useQuery({
    queryKey: reportsKeys.dre(companyId, params ?? { from: "", to: "", basis: "competencia" }),
    queryFn: () => getDre(params as DreParams),
    enabled: params !== null,
    retry: false,
  });
}

export function useDreLayouts() {
  const companyId = useReportsCompanyId();
  return useQuery({ queryKey: reportsKeys.layouts(companyId), queryFn: listDreLayouts, staleTime: 30_000, retry: false });
}

/** Qualquer escrita nos modelos muda a lista e o DRE: recarrega o que é da empresa. */
function useRefresh() {
  const queryClient = useQueryClient();
  const companyId = useReportsCompanyId();
  return () => queryClient.invalidateQueries({ queryKey: reportsKeys.all(companyId) });
}

export function useDuplicateDreLayout() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (input: { id: string; name: string; idempotencyKey: string }) => duplicateDreLayout(input.id, input.name, input.idempotencyKey),
    onSuccess: refresh,
  });
}

export function useUpdateDreLayout() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (input: { id: string; patch: DreLayoutPatch }) => updateDreLayout(input.id, input.patch),
    onSuccess: refresh,
  });
}

export function useDeleteDreLayout() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (id: string) => deleteDreLayout(id), onSuccess: refresh });
}
