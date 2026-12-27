import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { keepWithinCompany } from "@/features/keep-within-company";
import { partiesKeys } from "@/features/parties/keys";
import { usePartiesCompanyId } from "@/features/parties/hooks";

import {
  anonymizeParty,
  completeSubjectRequest,
  decideEraseDoubt,
  decideLegalHold,
  listEraseDoubts,
  listLegalHolds,
  listSubjectRequests,
  openLegalHold,
  openSubjectRequest,
  releaseLegalHold,
  refuseSubjectRequest,
  type EraseDoubtDecision,
  type LegalHoldReason,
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

/** A recusa do servidor também relê: ela pode vir de um item que ficou em dúvida, ou de um processo aberto, depois que a tela carregou. */
export function useCloseSubjectRequest() {
  const client = useQueryClient();
  const companyId = usePartiesCompanyId();
  return useMutation({
    mutationFn: (input: { id: string; outcome: "complete" | "refuse"; text: string }) =>
      input.outcome === "complete" ? completeSubjectRequest(input.id, input.text) : refuseSubjectRequest(input.id, input.text),
    onSettled: () => void client.invalidateQueries({ queryKey: privacyKeys.all(companyId) }),
  });
}

export function useLegalHolds(partyId: string) {
  const companyId = usePartiesCompanyId();
  return useQuery({ queryKey: privacyKeys.holds(companyId, partyId), queryFn: () => listLegalHolds(partyId) });
}

export function useOpenLegalHold(partyId: string) {
  const client = useQueryClient();
  const companyId = usePartiesCompanyId();
  return useMutation({
    mutationFn: (input: { reason: LegalHoldReason; reference?: string; previousPhones?: string }) => openLegalHold(partyId, input),
    onSettled: () => void client.invalidateQueries({ queryKey: privacyKeys.all(companyId) }),
  });
}

/** Encerrar o processo ou decidir seguir pode apagar na hora: tudo da pessoa e a fila são relidos. */
function useResuming<Input, Output>(mutationFn: (input: Input) => Promise<Output>) {
  const client = useQueryClient();
  const companyId = usePartiesCompanyId();
  return useMutation({
    mutationFn,
    onSettled: () => {
      void client.invalidateQueries({ queryKey: partiesKeys.all(companyId) });
      void client.invalidateQueries({ queryKey: privacyKeys.all(companyId) });
    },
  });
}

export const useReleaseLegalHold = () => useResuming((id: string) => releaseLegalHold(id));
export const useDecideLegalHold = () => useResuming((input: { requestId: string; reason: string; holdIds: readonly string[] }) => decideLegalHold(input.requestId, input.reason, input.holdIds));

export function useEraseDoubts(requestId: string, enabled: boolean) {
  const companyId = usePartiesCompanyId();
  return useQuery({ queryKey: privacyKeys.doubts(companyId, requestId), queryFn: () => listEraseDoubts(requestId), enabled });
}

export const useDecideEraseDoubt = () => useResuming((input: { requestId: string; doubtId: string; decision: EraseDoubtDecision; phone?: string }) => decideEraseDoubt(input));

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
