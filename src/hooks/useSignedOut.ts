import { useAuthStore } from "@/stores/authStore";

/**
 * FIX-J2 (J2-D2): verdadeiro quando a sessão acabou (saída, sessão vencida ou revogada). Ao sair, o cache é limpo e a empresa ainda fica
 * no provedor por um instante: a leitura que continua na tela pediria tudo de novo sem sessão. Quem lê do servidor soma
 * `enabled: !signedOut`. Antes de a sessão ser conferida (`ready` falso) não diz que saiu.
 */
export function useSignedOut(): boolean {
  return useAuthStore((state) => state.ready && !state.accessToken && !state.user);
}