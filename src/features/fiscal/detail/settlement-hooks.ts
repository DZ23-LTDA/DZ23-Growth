import { useQuery } from "@tanstack/react-query";

import { useFiscalCompanyId } from "../hooks";

import { detailKeys } from "./keys";
import { listSettlementLinks } from "./settlement-api";

/**
 * Vínculo da nota emitida com a liquidação (bloco "Recebimento"). Sem nova tentativa: o 403 do perfil "só os seus" e o 409 de
 * contrato desconhecido são respostas definitivas, não falha de rede.
 */
export function useSettlementLinks(id: string, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: detailKeys.settlement(companyId, id),
    queryFn: () => listSettlementLinks(id),
    enabled,
    retry: false,
  });
}