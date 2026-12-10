import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTenant } from "@/hooks/useTenant";
import { listInvoices, type Invoice, type InvoiceList } from "@/features/finance/invoice-view";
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

  const query = useQuery({
    enabled,
    queryKey,
    queryFn: listInvoices,
    placeholderData: EMPTY,
    select: (data: InvoiceList): Invoice[] => (enabled ? data.items : []),
  });
  // F3-FIX12: `data` continua sendo a lista de parcelas; `truncated` (lido do mesmo cache, que muda junto com
  // `data`) avisa que a leitura parou no teto (1.000 por direção) e que as somas da tela podem estar incompletas.
  const truncated = enabled && (queryClient.getQueryData<InvoiceList>(queryKey)?.truncated ?? false);
  return Object.assign(query, { truncated });
}

const EMPTY: InvoiceList = { items: [], truncated: false };
