import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext } from "react";

import { TenantContext } from "@/contexts/tenant-context";
import { keepWithinCompany } from "@/features/keep-within-company";

import {
  createParty,
  deleteParty,
  getParty,
  getPartySummary,
  listCreditChecks,
  listParties,
  listPartySales,
  listPriceLists,
  listSalespeople,
  requestCreditCheck,
  serverCodeOf,
  updateParty,
  type Party,
  type PartyListParams,
  type PartyWriteBody,
} from "./api";
import { partiesKeys } from "./keys";

/**
 * Empresa ativa (chave do cache). Fora do provedor (testes isolados) vale "".
 * Nova tentativa: a do app (`retry: false` no React Query; o cliente HTTP já repete GET em falha
 * passageira) — 403/404 aparecem na hora.
 */
export function usePartiesCompanyId(): string {
  return useContext(TenantContext)?.tenant?.company?.id ?? "";
}

export function useParties(params: PartyListParams) {
  const companyId = usePartiesCompanyId();
  return useQuery({
    queryKey: partiesKeys.list(companyId, params),
    queryFn: () => listParties(params),
    placeholderData: keepWithinCompany(companyId),
  });
}

export function useParty(id: string | null) {
  const companyId = usePartiesCompanyId();
  return useQuery({
    queryKey: partiesKeys.detail(companyId, id ?? ""),
    queryFn: () => getParty(id as string),
    enabled: Boolean(id),
  });
}

export function usePartySummary(id: string, enabled = true) {
  const companyId = usePartiesCompanyId();
  return useQuery({
    queryKey: partiesKeys.summary(companyId, id),
    queryFn: () => getPartySummary(id),
    enabled,
  });
}

export function useCreditChecks(id: string, enabled: boolean) {
  const companyId = usePartiesCompanyId();
  return useQuery({
    queryKey: partiesKeys.creditChecks(companyId, id),
    queryFn: () => listCreditChecks(id),
    enabled,
  });
}

export function usePartySales(id: string, enabled: boolean) {
  const companyId = usePartiesCompanyId();
  return useQuery({
    queryKey: partiesKeys.sales(companyId, id),
    queryFn: () => listPartySales(id),
    enabled,
  });
}

export function usePriceLists(enabled: boolean) {
  const companyId = usePartiesCompanyId();
  return useQuery({
    queryKey: partiesKeys.priceLists(companyId),
    queryFn: listPriceLists,
    enabled,
    retry: false,
    staleTime: 60_000,
  });
}

export function useSalespeople(enabled: boolean) {
  const companyId = usePartiesCompanyId();
  return useQuery({
    queryKey: partiesKeys.salespeople(companyId),
    queryFn: listSalespeople,
    enabled,
    retry: false,
    staleTime: 60_000,
  });
}

export function useSaveParty() {
  const client = useQueryClient();
  const companyId = usePartiesCompanyId();
  return useMutation({
    mutationFn: (input: { id?: string; body: PartyWriteBody }): Promise<Party> =>
      input.id ? updateParty(input.id, input.body) : createParty(input.body),
    onSuccess: (party) => {
      client.setQueryData(partiesKeys.detail(companyId, party.id), party);
      void client.invalidateQueries({ queryKey: partiesKeys.lists(companyId) });
      // F2-FIX14: o seletor de cliente/fornecedor (Caixa, Vendas, Agenda…) também mostra o nome novo.
      void client.invalidateQueries({ queryKey: partiesKeys.lookups(companyId) });
      void client.invalidateQueries({ queryKey: partiesKeys.summary(companyId, party.id) });
    },
    onError: (error, input) => {
      // F2-FIX7: anonimizado em outra tela (409 PARTY_ANONYMIZED) — relê a ficha para mostrar o aviso da LGPD.
      if (input.id && serverCodeOf(error) === "PARTY_ANONYMIZED") {
        void client.invalidateQueries({ queryKey: partiesKeys.detail(companyId, input.id) });
        void client.invalidateQueries({ queryKey: partiesKeys.summary(companyId, input.id) });
        void client.invalidateQueries({ queryKey: partiesKeys.lists(companyId) });
        void client.invalidateQueries({ queryKey: partiesKeys.lookups(companyId) });
      }
    },
  });
}

export function useDeleteParty() {
  const client = useQueryClient();
  const companyId = usePartiesCompanyId();
  return useMutation({
    mutationFn: (id: string) => deleteParty(id),
    onSuccess: (_data, id) => {
      client.removeQueries({ queryKey: partiesKeys.detail(companyId, id) });
      void client.invalidateQueries({ queryKey: partiesKeys.lists(companyId) });
      void client.invalidateQueries({ queryKey: partiesKeys.lookups(companyId) });
    },
  });
}

export function useRequestCreditCheck(partyId: string) {
  const client = useQueryClient();
  const companyId = usePartiesCompanyId();
  return useMutation({
    mutationFn: (input: { force?: boolean; idempotencyKey: string }) => requestCreditCheck(partyId, input),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: partiesKeys.creditChecks(companyId, partyId) });
      void client.invalidateQueries({ queryKey: partiesKeys.detail(companyId, partyId) });
      void client.invalidateQueries({ queryKey: partiesKeys.summary(companyId, partyId) });
      void client.invalidateQueries({ queryKey: partiesKeys.lists(companyId) });
    },
  });
}
