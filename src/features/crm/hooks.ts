import { useQueries, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { useAccess } from "@/features/access/useAccess";
import { useTenant } from "@/hooks/useTenant";
import { useAuthStore } from "@/stores/authStore";

import { getPartyName, listSalespeopleOptions, type CrmOpportunity } from "./api";
import { crmKeys } from "./keys";

/** Empresa ativa: chave do cache do funil. */
export function useCrmCompanyId(): string {
  const { tenant } = useTenant();
  return tenant?.company?.id ?? "";
}

export interface CrmPermissions {
  canView: boolean;
  canCreate: boolean;
  canEdit: boolean;
  canDelete: boolean;
  /** Funis e etapas: configurações › editar (o servidor confere de novo). */
  canEditStages: boolean;
  /** Perfil "só os seus" em vendas (o servidor já filtra; a tela avisa e não oferece mexer no alheio). */
  ownOnly: boolean;
  canMove: (opportunity: CrmOpportunity) => boolean;
}

/**
 * O que a tela oferece. Só esconde o que o servidor negaria: lista, totais e "só os seus" quem
 * decide é a C7. Cartão de colega (que só chegaria por engano) não ganha alça de arrastar.
 */
export function useCrmPermissions(): CrmPermissions {
  const { can, access } = useAccess();
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const grant = access?.grants.find((candidate) => candidate.resource === "sales");
  const ownOnly = Boolean(access && !access.isOwner && grant?.ownOnly);
  const canEdit = can("sales", "edit");
  const canMove = useCallback(
    (opportunity: CrmOpportunity) => canEdit && (!ownOnly || (userId !== null && opportunity.ownerId === userId)),
    [canEdit, ownOnly, userId],
  );
  return {
    canView: can("sales", "view"),
    canCreate: can("sales", "create"),
    canEdit,
    canDelete: can("sales", "delete"),
    canEditStages: can("settings", "edit"),
    ownOnly,
    canMove,
  };
}

/** Vendedores da empresa (nome no cartão e no formulário). Sem acesso, lista vazia. */
export function useSalespeopleOptions() {
  const companyId = useCrmCompanyId();
  return useQuery({
    queryKey: crmKeys.salespeople(companyId),
    queryFn: listSalespeopleOptions,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** Até 60 clientes distintos por tela; o resto mostra "Cliente vinculado" (nunca um id). */
const MAX_PARTY_LOOKUPS = 60;

/**
 * Nome de cada cliente dos cartões. A C7 devolve só `partyId`; cada nome é uma leitura de
 * `/api/parties/:id`, guardada no cache (cliente repetido não repete a chamada). Sem acesso a
 * clientes, não chama: o cartão mostra "Cliente vinculado".
 */
export function usePartyNames(partyIds: readonly string[], enabled: boolean): (id: string | undefined) => string | undefined {
  const companyId = useCrmCompanyId();
  const unique = useMemo(() => [...new Set(partyIds)].slice(0, MAX_PARTY_LOOKUPS), [partyIds]);
  const results = useQueries({
    queries: unique.map((id) => ({
      queryKey: crmKeys.partyName(companyId, id),
      queryFn: () => getPartyName(id),
      enabled,
      staleTime: 5 * 60_000,
      retry: false,
    })),
  });
  const names = new Map<string, string>();
  unique.forEach((id, index) => {
    const name = results[index]?.data;
    if (name) names.set(id, name);
  });
  return (id: string | undefined) => (id ? names.get(id) : undefined);
}
