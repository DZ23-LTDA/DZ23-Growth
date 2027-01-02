/**
 * R27 (REV-B6, achado 5): `GET /api/fiscal/v2/alerts/buyers-to-identify` — clientes com CNPJ e algo em aberto que o cadastro não diz se são
 * particulares ou órgão público. O servidor decide quem entra e quando avisar; a tela mostra e grava a resposta no cadastro.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext } from "react";

import { TenantContext } from "@/contexts/tenant-context";
import { keepWithinCompany } from "@/features/keep-within-company";
import { api } from "@/lib/api";

import { unwrap } from "../api";
import { fiscalKeys } from "../keys";

export interface BuyerToIdentify {
  partyId: string;
  name: string;
  situation: "sem_resposta" | "orgao_publico";
  contracts: number;
  /** Orçamentos e pedidos. */
  quotes: number;
  serviceOrders: number;
  /** Cobranças de contrato que esperam a resposta (a mais antiga de cada contrato). */
  waitingCharges: readonly WaitingCharge[];
}

export interface WaitingCharge {
  contractId: string;
  contractNumber: number;
  /** AAAA-MM */
  competence: string;
  originalDueDate: string;
  /** O vencimento com que ela sai se a resposta for dada hoje. */
  dueDate: string;
}

export interface BuyersToIdentify {
  startsOn: string;
  /** O dia de hoje no fuso da empresa. */
  today: string;
  started: boolean;
  /** O servidor manda avisar agora (sino e faixa). */
  notify: boolean;
  restricted: boolean;
  unanswered: number;
  publicBodies: number;
  total: number;
  limit: number;
  offset: number;
  items: BuyerToIdentify[];
}

export interface BuyersParams { limit: number; offset: number }

/** Só o resumo: o que o sino e a faixa leem, com a mesma chave (um pedido só). */
export const BUYERS_SUMMARY: BuyersParams = { limit: 1, offset: 0 };

export function useBuyersToIdentify(params: BuyersParams, options: { enabled: boolean }) {
  const companyId = useContext(TenantContext)?.tenant?.company?.id ?? "";
  return useQuery({
    queryKey: fiscalKeys.buyersToIdentify(companyId, params),
    queryFn: async () => unwrap<BuyersToIdentify>(await api.get("/api/fiscal/v2/alerts/buyers-to-identify", { query: { ...params }, skipGlobalErrorHandler: true })),
    placeholderData: keepWithinCompany(companyId),
    staleTime: 60_000,
    retry: false,
    enabled: options.enabled && companyId !== "",
  });
}

/** R-R27-B6-06: o vencimento escolhido para a cobrança que espera a resposta. */
export function useWaitingDueDate() {
  return useMutation({
    mutationFn: async ({ contractId, competence, dueDate }: Pick<WaitingCharge, "contractId" | "competence" | "dueDate">) =>
      unwrap<{ dueDate: string }>(await api.post(`/api/sales/contracts/${encodeURIComponent(contractId)}/waiting-charge/due-date`, { competence, dueDate }, { skipGlobalErrorHandler: true })),
  });
}

/** Depois de responder um cliente: relê a lista, a faixa e o sino. */
export function useRefreshBuyers(): () => void {
  const client = useQueryClient();
  const companyId = useContext(TenantContext)?.tenant?.company?.id ?? "";
  return useCallback(() => void client.invalidateQueries({ queryKey: fiscalKeys.buyersToIdentifyAll(companyId) }), [client, companyId]);
}
