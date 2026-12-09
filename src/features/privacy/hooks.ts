import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { keepWithinCompany } from "@/features/keep-within-company";
import { partiesKeys } from "@/features/parties/keys";
import { usePartiesCompanyId } from "@/features/parties/hooks";

import {
  anonymizeParty,
  completeSubjectRequest,
  listSubjectRequests,
  openSubjectRequest,
  refuseSubjectRequest,
  type OpenSubjectRequestInput,
  type SubjectRequestListParams,
} from "./api";
import { privacyKeys } from "./keys";

export function useSubjectRequests(params: SubjectRequestListParams, enabled = true) {
  const companyId = usePartiesCompanyId();
  return useQuery({
    queryKey: privacyKeys.list(companyId, params),
    queryFn: () => listSubjectRequests(params),
    placeholderData: keepWithinCompany(companyId),
    enabled,
  });
}

export function useOpenSubjectRequest() {
  const client = useQueryClient();
  const companyId = usePartiesCompanyId();
  return useMutation({
    mutationFn: (input: OpenSubjectRequestInput) => openSubjectRequest(input),
    onSuccess: () => void client.invalidateQueries({ queryKey: privacyKeys.lists(companyId) }),
  });
}

export function useCloseSubjectRequest() {
  const client = useQueryClient();
  const companyId = usePartiesCompanyId();
  return useMutation({
    mutationFn: (input: { id: string; outcome: "complete" | "refuse"; text: string }) =>
      input.outcome === "complete" ? completeSubjectRequest(input.id, input.text) : refuseSubjectRequest(input.id, input.text),
    onSuccess: () => void client.invalidateQueries({ queryKey: privacyKeys.lists(companyId) }),
  });
}

/** Depois de anonimizar, tudo da pessoa (ficha, resumo, listas, busca) e a fila são relidos. */
export function useAnonymizeParty() {
  const client = useQueryClient();
  const companyId = usePartiesCompanyId();
  return useMutation({
    mutationFn: (input: { partyId: string; requestId: string }) => anonymizeParty(input.partyId, input.requestId),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: partiesKeys.all(companyId) });
      void client.invalidateQueries({ queryKey: privacyKeys.lists(companyId) });
    },
  });
}
