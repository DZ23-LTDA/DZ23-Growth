import { useQuery } from "@tanstack/react-query";

import { useTenant } from "@/hooks/useTenant";
import { areaNames, closedByOwnOnly } from "@/pages/settings/access-profiles-model";
import { AccessProfilesApiClient } from "@/services/access-profiles.service";

import { useAccess } from "./useAccess";

export const ACCESS_PROFILES_ROUTE = "/dashboard/configuracoes/usuarios-e-perfis";

/**
 * Aviso do sino para quem administra perfis: um perfil guardou "só os próprios" numa área que é da empresa inteira, e ela está
 * fechada até alguém escolher. Um aviso por perfil; some quando o perfil é salvo com a escolha.
 */
export function useClosedAreaAlerts(options: { enabled: boolean }) {
  const { can } = useAccess();
  const { tenant } = useTenant();
  const companyId = tenant?.company?.id ?? "";
  const enabled = options.enabled && can("users", "edit") && companyId !== "";
  const query = useQuery({ queryKey: ["access-profiles", companyId], queryFn: () => AccessProfilesApiClient.list(), enabled, retry: false, staleTime: 5 * 60_000 });
  const profiles = enabled && Array.isArray(query.data) ? query.data : [];
  const alerts = profiles.flatMap((profile) => {
    const closed = closedByOwnOnly(profile.grants);
    return closed.length === 0 ? [] : [{
      id: `perfil-area-fechada:${profile.id}`,
      title: `O perfil "${profile.name}" precisa da sua escolha`,
      detail: `Estas áreas são da empresa inteira e não aceitam "só os próprios": ${areaNames(closed)}. Quem usa o perfil não as vê até você escolher.`,
      to: ACCESS_PROFILES_ROUTE,
      actionLabel: "Abrir usuários e perfis",
    }];
  });
  return {
    alerts,
    loading: enabled && query.isPending && query.fetchStatus !== "idle" && alerts.length === 0,
    failed: enabled && query.isError ? ["perfis de acesso"] : [],
    refetch: () => { if (enabled) void query.refetch(); },
  };
}
