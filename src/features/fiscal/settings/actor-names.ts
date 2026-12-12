import { useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { TeamApiClient } from "@/services/team.service";
import { useAuthStore } from "@/stores/authStore";

import { useFiscalCompanyId } from "../hooks";
import { fiscalKeys } from "../keys";

/** Explica por que aparece o identificador no lugar do nome. */
export const ACTOR_NAME_UNAVAILABLE = "O nome não está disponível para o seu perfil de acesso.";

/**
 * As rotas fiscais gravam só o identificador de quem ligou, confirmou ou validou. O nome vem da lista de pessoas da empresa
 * (`GET /api/users`, a mesma da trilha de auditoria) e, para quem está logado, da própria sessão. Sem acesso à lista (ou fora
 * dela), o nome fica `null` e a tela mostra o identificador, sem inventar quem foi.
 */
export function useActorNames(): { nameOf: (id: string) => string | null } {
  const companyId = useFiscalCompanyId();
  const me = useAuthStore((state) => state.user);
  const members = useQuery({
    queryKey: fiscalKeys.members(companyId),
    queryFn: () => TeamApiClient.list(),
    staleTime: 5 * 60_000,
    retry: false,
    enabled: companyId !== "",
  });
  const names = useMemo(() => new Map((members.data ?? []).map((member) => [member.id, member.name] as const)), [members.data]);
  const nameOf = useCallback((id: string): string | null => {
    const listed = names.get(id)?.trim();
    if (listed) return listed;
    return me?.id === id && me.name ? me.name : null;
  }, [names, me?.id, me?.name]);
  return { nameOf };
}