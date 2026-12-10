import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useAccess } from "@/features/access/useAccess";

import { checkProvider, fetchProviderStatuses, type ProviderStatusList } from "./api";
import { integrationHealthKeys } from "./keys";

/** F3-F1 — cartões de provedor da empresa (só para quem tem `settings.view`). */
export function useProviderStatuses() {
  const { can } = useAccess();
  const allowed = can("settings", "view");
  const query = useQuery({
    queryKey: integrationHealthKeys.providers,
    queryFn: fetchProviderStatuses,
    enabled: allowed,
    retry: false,
    staleTime: 60_000,
  });
  return { allowed, canEdit: can("settings", "edit"), query };
}

/** "Verificar agora": troca o cartão na lista com o resultado do servidor. */
export function useCheckProvider() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: checkProvider,
    onSuccess: (card) => {
      client.setQueryData<ProviderStatusList>(integrationHealthKeys.providers, (current) => current
        ? { ...current, items: current.items.map((item) => (item.id === card.id ? card : item)) }
        : current);
    },
  });
}
