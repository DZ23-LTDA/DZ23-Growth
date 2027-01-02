import { useCallback, useMemo } from "react";

import {
  supportsOwnOnly,
  type AccessAction,
  type AccessResource,
  type EffectiveAccess,
} from "../../../backend/shared/src/access-control";
import { useAuthStore } from "@/stores/authStore";

export type { AccessAction, AccessResource, EffectiveAccess } from "../../../backend/shared/src/access-control";

/**
 * F1-C5 — um só controle de acesso no navegador.
 *
 * O servidor decide o acesso (perfis por empresa, F1-C1..C4) e devolve o resultado para quem está
 * logado no `/api/auth/me` (`access: EffectiveAccess`). Aqui só lemos esse resultado para esconder
 * o que o servidor já nega: nenhuma matriz de papel × permissão vive no navegador.
 *
 * O acesso chega junto da sessão (sem chamada extra), então a tela não fica parada em
 * "Carregando permissões" (A07, meta < 2 s).
 */
export type AccessStatus = "loading" | "ready" | "error";

export interface UseAccessResult {
  /** Verdadeiro quando o perfil da pessoa tem a ação no recurso. Sem acesso conhecido, falso. */
  can: (resource: AccessResource, action?: AccessAction) => boolean;
  access: EffectiveAccess | null;
  status: AccessStatus;
}

/**
 * Mesma regra de tela do avaliador do servidor (`decideAccess`, F1-C2): dono pode tudo; os demais,
 * só a ação concedida no recurso. "Só os próprios registros" e os escopos por conta e centro de
 * custo não escondem a tela: o servidor filtra os registros dentro dela. Exceção: nas áreas da empresa inteira (sem
 * dono por registro) a marca "só os próprios" fecha a área, como no servidor.
 */
export function canAccess(
  access: EffectiveAccess | null | undefined,
  resource: AccessResource,
  action: AccessAction = "view",
): boolean {
  if (!access) return false;
  if (access.isOwner) return true;
  return access.grants.some((grant) => grant.resource === resource && grant.actions.includes(action)
    && (!grant.ownOnly || supportsOwnOnly(resource)));
}

/** Empresa em que a pessoa está agora (a do `tenant`, que muda junto com o acesso na troca). */
function currentCompanyId(state: ReturnType<typeof useAuthStore.getState>): string | null {
  const tenantCompanyId = state.tenant?.company.id ?? null;
  if (state.selectedCompanyId && tenantCompanyId && state.selectedCompanyId !== tenantCompanyId) {
    // Troca de empresa em andamento: até o servidor confirmar a nova, nada vale.
    return null;
  }
  return tenantCompanyId ?? state.selectedCompanyId ?? null;
}

export function useAccess(): UseAccessResult {
  const storedAccess = useAuthStore((state) => state.access ?? null);
  const accessCompanyId = useAuthStore((state) => state.accessCompanyId ?? null);
  const companyId = useAuthStore(currentCompanyId);
  const ready = useAuthStore((state) => state.ready);

  const access = storedAccess && companyId && accessCompanyId === companyId ? storedAccess : null;
  // Acesso de outra empresa: o `/me` da empresa nova ainda vai chegar (carregando, nunca o antigo).
  const waitingForCompany = Boolean(storedAccess) && !access;
  const status: AccessStatus = access ? "ready" : ready && companyId && !waitingForCompany ? "error" : "loading";

  const can = useCallback(
    (resource: AccessResource, action: AccessAction = "view") => canAccess(access, resource, action),
    [access],
  );

  return useMemo(() => ({ can, access, status }), [can, access, status]);
}
