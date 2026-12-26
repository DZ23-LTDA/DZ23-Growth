import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { usePartiesCompanyId } from "@/features/parties/hooks";

import { getAiRequest, listAiRequests, resolveAiRequest, type AiRequestView } from "./api";

/** Sempre com a empresa: trocar de empresa nunca mostra o que ficou guardado da outra. */
const keys = {
  all: (companyId: string) => ["ai-requests", companyId] as const,
  list: (companyId: string, view: AiRequestView, limit: number) => ["ai-requests", companyId, "list", view, limit] as const,
  pages: (companyId: string, view: AiRequestView, limit: number) => ["ai-requests", companyId, "pages", view, limit] as const,
  one: (companyId: string, id: string) => ["ai-requests", companyId, "one", id] as const,
};

/** Enquanto alguma ação ainda puder terminar, pergunta de novo: é assim que o sino avisa que ela terminou. */
const WATCH_MS = 60_000;

/** Os primeiros, para o sino. */
export function useAiRequests(view: AiRequestView, limit: number, options: { enabled?: boolean; staleTime?: number } = {}) {
  const companyId = usePartiesCompanyId();
  return useQuery({
    queryKey: keys.list(companyId, view, limit), queryFn: () => listAiRequests(view, limit), retry: false, ...options,
    refetchInterval: (query) => (query.state.data?.itens.some(({ naoAconteceuApos }) => naoAconteceuApos !== null) ? WATCH_MS : false),
  });
}

/** A lista inteira, uma página por vez. Um pedido que mudou de lugar entre duas páginas aparece uma vez só. */
export function useAiRequestPages(view: AiRequestView, limit: number) {
  const companyId = usePartiesCompanyId();
  return useInfiniteQuery({
    queryKey: keys.pages(companyId, view, limit), queryFn: ({ pageParam }) => listAiRequests(view, limit, pageParam), retry: false,
    initialPageParam: undefined as string | undefined, getNextPageParam: ({ proxima }) => proxima ?? undefined,
    select: ({ pages }) => [...new Map(pages.flatMap(({ itens }) => itens).map((item) => [item.pedido, item])).values()],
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
