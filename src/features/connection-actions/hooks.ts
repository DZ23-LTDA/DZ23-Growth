import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { keepWithinCompany } from "@/features/keep-within-company";
import { usePartiesCompanyId } from "@/features/parties/hooks";

import { getAiRequest, listAiRequests, resolveAiRequest, type AiRequestView } from "./api";

/** Sempre com a empresa: trocar de empresa nunca mostra o que ficou guardado da outra. */
const keys = {
  all: (companyId: string) => ["ai-requests", companyId] as const,
  list: (companyId: string, view: AiRequestView, limit: number) => ["ai-requests", companyId, "list", view, limit] as const,
  one: (companyId: string, id: string) => ["ai-requests", companyId, "one", id] as const,
};

export function useAiRequests(view: AiRequestView, limit: number, options: { enabled?: boolean; staleTime?: number } = {}) {
  const companyId = usePartiesCompanyId();
  return useQuery({
    queryKey: keys.list(companyId, view, limit), queryFn: () => listAiRequests(view, limit), retry: false, ...options,
    // "Mostrar mais" não pisca; trocar de aba não mostra a lista da outra.
    placeholderData: (previous, query) => (query?.queryKey[3] === view ? keepWithinCompany(companyId)(previous, query) : undefined),
  });
}

export function useAiRequest(id: string | null) {
  const companyId = usePartiesCompanyId();
  return useQuery({
    queryKey: keys.one(companyId, id ?? ""), queryFn: () => getAiRequest(id ?? ""), enabled: id !== null, retry: false,
    // Enquanto a ação puder estar rodando, a tela pergunta de novo: quem diz que já pode é o relógio do servidor.
    refetchInterval: (query) => (query.state.data?.naoAconteceuApos ? 15_000 : false),
  });
}

export function useResolveAiRequest(id: string) {
  const client = useQueryClient();
  const companyId = usePartiesCompanyId();
  return useMutation({
    mutationFn: (answer: { aconteceu: boolean; motivo: string }) => resolveAiRequest(id, answer),
    onSuccess: (saved) => client.setQueryData(keys.one(companyId, id), saved),
    // Também depois de uma recusa: o pedido pode ter sido resolvido por outra pessoa.
    onSettled: () => client.invalidateQueries({ queryKey: keys.all(companyId) }),
  });
}
