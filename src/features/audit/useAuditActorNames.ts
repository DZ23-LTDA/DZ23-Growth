import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { useTenant } from "@/hooks/useTenant";
import { TeamApiClient } from "@/services/team.service";
import { useAuthStore } from "@/stores/authStore";

import { resolveActorName, type AuditActorRef } from "./audit-format";

/**
 * F1-D4 — a trilha traz só o id de quem fez (`actorId`). O nome vem da lista de pessoas da empresa
 * que o front já usa (`GET /api/users`) e da própria sessão (quem está logado sempre se reconhece,
 * mesmo sem acesso à lista). Id que não está na lista: "Usuário removido". Se a lista não veio
 * (perfil sem acesso a usuários, erro), o nome fica "Nome indisponível" em vez de afirmar que saiu.
 */
export function useAuditActorNames(enabled = true) {
  const { tenant } = useTenant();
  const companyId = tenant?.company?.id ?? "";
  const me = useAuthStore((state) => state.user);
  const membersQuery = useQuery({
    queryKey: ["audit", companyId, "members"],
    queryFn: () => TeamApiClient.list(),
    enabled,
    staleTime: 5 * 60 * 1000,
  });

  const names = useMemo(() => {
    if (!membersQuery.data) return null;
    const map = new Map(membersQuery.data.map((member) => [member.id, member.name] as const));
    if (me?.id && me.name && !map.has(me.id)) map.set(me.id, me.name);
    return map;
  }, [membersQuery.data, me?.id, me?.name]);

  const nameOf = useCallback(
    (actor: AuditActorRef) => {
      if (!names && me?.id && actor.actorId === me.id && me.name) return me.name;
      return resolveActorName(actor, names);
    },
    [names, me?.id, me?.name],
  );

  return { nameOf, members: membersQuery.data ?? [], ready: !membersQuery.isPending || !enabled };
}
