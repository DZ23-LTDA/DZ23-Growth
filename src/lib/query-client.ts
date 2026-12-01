import { QueryClient } from "@tanstack/react-query";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5 * 60_000,
      retry: false,
      refetchOnMount: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
  },
});

/**
 * F1-E2: esvazia o cache por inteiro na troca de empresa.
 *
 * Primeiro cancela o que está em voo (a resposta da empresa anterior não pode cair no cache
 * novo), depois tira consultas e mutações. As chaves do app não carregam a empresa, então
 * não existe "limpar só o da empresa A": tudo sai.
 */
export async function clearCompanyScopedCache(client: QueryClient = queryClient): Promise<void> {
  await client.cancelQueries();
  client.getMutationCache().clear();
  client.clear();
}
