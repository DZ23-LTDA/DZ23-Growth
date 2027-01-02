/**
 * F02-FIX4 item 1 — um único ponto que esvazia o cache quando a sessão acaba.
 *
 * As chaves do React Query só carregam o id da empresa. Sem esta limpeza, outra pessoa da mesma
 * empresa que entrasse no mesmo navegador dentro do `staleTime` veria as listas da anterior
 * (inclusive o que estava fora do "só os seus" dela).
 *
 * Todos os caminhos de fim de sessão passam por aqui:
 *   - saída manual: chega ao `authStore.clear()`; renovação recusada, sessão revogada ou expirada: ao `authStore.endedByServer()`;
 *   - modo de desenvolvimento: o `HttpAuthBridge` espelha a saída no `authStore.clear()`;
 *   - troca de usuário sem sair: o `authStore` passa a ter outro `user.id`;
 *   - 401 que a renovação não resolveu: o cliente HTTP emite o erro global `unauthorized`.
 */

import type { QueryClient } from "@tanstack/react-query";
import { clearDrafts, followDraft, keepDraftsOf, lockDrafts, purgeExpiredDrafts } from "@/features/drafts/draft-storage";
import { onGlobalApiError } from "@/lib/http/errorEvents";
import { queryClient as defaultQueryClient } from "@/lib/query-client";
import { SIGNED_OUT_KEY, useAuthStore } from "@/stores/authStore";

interface SessionIdentity {
  userId: string | null;
  hasSession: boolean;
}

function identityOf(state: ReturnType<typeof useAuthStore.getState>): SessionIdentity {
  const userId = state.user?.id ?? null;
  return { userId, hasSession: Boolean(userId || state.sessionId || state.accessToken) };
}

/**
 * Tira tudo do cache: consultas (as que estão em voo são canceladas antes, para a resposta da
 * sessão anterior não cair de volta) e mutações. Síncrono de propósito: quando a função volta,
 * o cache já está vazio.
 */
export function purgeSessionCache(client: QueryClient = defaultQueryClient): void {
  void client.cancelQueries();
  client.getMutationCache().clear();
  client.clear();
}

let uninstallInstalled: (() => void) | null = null;

/**
 * Liga o guarda. Idempotente para o cliente padrão (recarga a quente, testes que importam o
 * AppProviders mais de uma vez). Devolve a função que desliga.
 */
export function installSessionCacheGuard(client: QueryClient = defaultQueryClient): () => void {
  const isDefault = client === defaultQueryClient;
  if (isDefault && uninstallInstalled) return uninstallInstalled;

  // Vencido sai mesmo que ninguém entre: ao abrir o sistema e de hora em hora.
  purgeExpiredDrafts();
  const purge = window.setInterval(purgeExpiredDrafts, 60 * 60 * 1000);

  const stopStore = useAuthStore.subscribe((next, prev) => {
    const before = identityOf(prev);
    const after = identityOf(next);
    const sessionEnded = before.hasSession && !after.hasSession;
    const userChanged = Boolean(before.userId && after.userId && before.userId !== after.userId);
    // Rascunho de outra pessoa (sessão que o servidor encerrou) não espera por ninguém neste navegador.
    if (!before.userId && after.userId) keepDraftsOf(after.userId);
    if (!sessionEnded && !userChanged) return;
    purgeSessionCache(client);
    lockDrafts();
    // `clear()` já apaga os rascunhos; na troca direta de usuário nada mais apagaria.
    if (userChanged) clearDrafts();
  });

  const stopApiErrors = onGlobalApiError((error) => {
    if (error.code === "unauthorized") purgeSessionCache(client);
  });

  // Saiu por conta própria em outra aba: esta também não guarda rascunho.
  const onStorage = (event: StorageEvent) => {
    if (event.key === SIGNED_OUT_KEY && event.newValue) clearDrafts();
    else if (event.key) followDraft(event.key, event.newValue);
  };
  window.addEventListener("storage", onStorage);

  const uninstall = () => {
    window.clearInterval(purge);
    stopStore();
    stopApiErrors();
    window.removeEventListener("storage", onStorage);
    if (isDefault && uninstallInstalled === uninstall) uninstallInstalled = null;
  };
  if (isDefault) uninstallInstalled = uninstall;
  return uninstall;
}
