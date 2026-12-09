import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTenant } from "@/hooks/useTenant";
import { listInvoices, type Invoice } from "@/features/finance/invoice-view";
import { queryKeys } from "@/services/queryKeys";

export type { Invoice };

/**
 * F3-C6: leitura resumida do financeiro para Painel, Relatórios, Sofia e Saúde da carteira. Vem das parcelas do
 * financeiro novo (`/api/finance/titles`). A chave começa por `["finance", empresa]`, então qualquer escrita das
 * telas novas (que invalida `financeKeys.all`) também atualiza esta lista. Desligada, não guarda nem mostra dado.
 */
export function useFinance(options: { enabled?: boolean } = {}) {
  const tid = useTenant().tenant.company.id;
  const queryClient = useQueryClient();
  const enabled = options.enabled ?? true;
  const queryKey = queryKeys.finance(tid);

  useEffect(() => {
    if (!enabled) queryClient.removeQueries({ queryKey, exact: true });
  }, [enabled, queryClient, queryKey]);

  return useQuery({
    enabled,
    queryKey,
    queryFn: listInvoices,
    placeholderData: [] as Invoice[],
    select: (data) => (enabled ? data : []),
  });
}
