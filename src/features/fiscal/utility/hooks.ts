import { useMutation, useQuery } from "@tanstack/react-query";

import { useRefreshFiscalViews } from "../detail/hooks";
import { useFiscalCompanyId } from "../hooks";

import { issueUtility, previewUtility, type CycleRef, type UtilityModel } from "./api";

/**
 * Prévia dos impostos do ciclo. É uma leitura (nada é gravado), mas vai por POST: por isso nunca é refeita sozinha — só quando a
 * pessoa pede (`nonce` novo) — e a chave de cache some assim que a tela fecha. Fica FORA de `["fiscal", empresa]`: a emissão que
 * falha ou termina atualiza as listas, mas nunca refaz a prévia que a pessoa está conferindo (o `previewHash` que ela confirma
 * tem de ser o da prévia que ela viu).
 */
export function useUtilityPreview(model: UtilityModel, cycle: CycleRef, nonce: number) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: ["fiscal-utility-preview", companyId, model, cycle.contractId, cycle.cycleId, cycle.establishmentId, nonce] as const,
    queryFn: () => previewUtility(model, cycle),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

/** Depois de emitir (ou de falhar sem saber), as telas de notas são lidas de novo. */
export function useIssueUtility(model: UtilityModel) {
  const refresh = useRefreshFiscalViews();
  return useMutation({
    mutationFn: (input: CycleRef & { previewHash: string; idempotencyKey: string }) => issueUtility(model, input),
    onSettled: refresh,
  });
}
