import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import { useCatalogCompanyId } from "@/features/catalog/hooks";
import { keepWithinCompany } from "@/features/keep-within-company";
import { getParty } from "@/features/parties/api";

import {
  activateContract,
  cancelSalesDocument,
  convertSalesDocument,
  createContract,
  createCustomerQuick,
  createSalesDocument,
  duplicateSalesDocument,
  editContractAdjustment,
  getContract,
  getSalesDocument,
  getSalesSettings,
  invoiceSalesOrder,
  listContractAdjustments,
  listContracts,
  listCostCenters,
  listFinanceCategories,
  listPriceLists,
  listSalesDocuments,
  listSalespeople,
  previewContract,
  rejectContractAdjustment,
  revokeQuoteShare,
  searchCustomers,
  searchSellableItems,
  sendQuoteEmail,
  setQuoteStatus,
  shareQuote,
  updateSalesDocument,
  type ContractBody,
  type ContractStatus,
  type ConvertInput,
  type SalesDocumentBody,
  type SalesDocumentPatch,
  type SalesListParams,
} from "./api";
import { salesKeys } from "./keys";

/** Id da empresa ativa (chave das consultas; o mesmo do catálogo). */
export const useSalesCompanyId = useCatalogCompanyId;

const LOOKUP_STALE_MS = 60_000;

export function useSalesSettings() {
  const companyId = useSalesCompanyId();
  return useQuery({ queryKey: salesKeys.settings(companyId), queryFn: getSalesSettings, staleTime: LOOKUP_STALE_MS });
}

export function useSalespeople() {
  const companyId = useSalesCompanyId();
  return useQuery({ queryKey: salesKeys.salespeople(companyId), queryFn: listSalespeople, staleTime: LOOKUP_STALE_MS });
}

export function usePriceLists() {
  const companyId = useSalesCompanyId();
  return useQuery({ queryKey: salesKeys.priceLists(companyId), queryFn: listPriceLists, staleTime: LOOKUP_STALE_MS });
}

export function useFinanceCategories() {
  const companyId = useSalesCompanyId();
  return useQuery({ queryKey: salesKeys.financeCategories(companyId), queryFn: listFinanceCategories, staleTime: LOOKUP_STALE_MS, retry: false });
}

export function useCostCenters() {
  const companyId = useSalesCompanyId();
  return useQuery({ queryKey: salesKeys.costCenters(companyId), queryFn: listCostCenters, staleTime: LOOKUP_STALE_MS, retry: false });
}

/** Busca de clientes: só com 2 caracteres ou mais. */
export function useCustomerSearch(q: string) {
  const companyId = useSalesCompanyId();
  const term = q.trim();
  return useQuery({
    queryKey: salesKeys.customers(companyId, term),
    queryFn: () => searchCustomers(term),
    enabled: term.length >= 2,
    staleTime: 30_000,
  });
}

export function useSellableItemSearch(q: string) {
  const companyId = useSalesCompanyId();
  const term = q.trim();
  return useQuery({
    queryKey: salesKeys.sellableItems(companyId, term),
    queryFn: () => searchSellableItems(term),
    enabled: term.length >= 2,
    staleTime: 30_000,
  });
}

function useInvalidateSales() {
  const queryClient = useQueryClient();
  const companyId = useSalesCompanyId();
  return () => queryClient.invalidateQueries({ queryKey: salesKeys.all(companyId) });
}

export function useCreateSalesDocument() {
  const invalidate = useInvalidateSales();
  return useMutation({
    mutationFn: (input: { body: SalesDocumentBody; idempotencyKey: string }) => createSalesDocument(input.body, input.idempotencyKey),
    onSuccess: () => invalidate(),
  });
}

export function useSendQuote() {
  const invalidate = useInvalidateSales();
  return useMutation({ mutationFn: (id: string) => setQuoteStatus(id, "enviado"), onSuccess: () => invalidate() });
}

export function useCreateContract() {
  const invalidate = useInvalidateSales();
  return useMutation({
    mutationFn: (input: { body: ContractBody; idempotencyKey: string }) => createContract(input.body, input.idempotencyKey),
    onSuccess: () => invalidate(),
  });
}

export function useActivateContract() {
  const invalidate = useInvalidateSales();
  return useMutation({ mutationFn: (id: string) => activateContract(id), onSuccess: () => invalidate() });
}

export function useCreateCustomerQuick() {
  const queryClient = useQueryClient();
  const companyId = useSalesCompanyId();
  return useMutation({
    mutationFn: (input: { name: string; kind: "pf" | "pj"; idempotencyKey: string }) => createCustomerQuick(input, input.idempotencyKey),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [...salesKeys.all(companyId), "customers"] }),
  });
}

/* ------------------------------------------------------------------------------------------------
 * F2-G5 — página Vendas: listas, detalhe, ações e contratos.
 * ---------------------------------------------------------------------------------------------- */

export function useSalesDocuments(params: SalesListParams, options: { enabled?: boolean } = {}) {
  const companyId = useSalesCompanyId();
  return useQuery({
    queryKey: salesKeys.documentList(companyId, params),
    queryFn: () => listSalesDocuments(params),
    placeholderData: keepWithinCompany(companyId),
    enabled: options.enabled ?? true,
  });
}

export function useSalesDocument(id: string | null) {
  const companyId = useSalesCompanyId();
  return useQuery({
    queryKey: salesKeys.document(companyId, id ?? ""),
    queryFn: () => getSalesDocument(id!),
    enabled: Boolean(id),
  });
}

/** Nomes dos clientes da lista (a API de vendas guarda só o id). Sem nome, a tela mostra "Cliente". */
export function usePartyNames(ids: readonly string[]): Map<string, string> {
  const companyId = useSalesCompanyId();
  const key = [...new Set(ids.filter(Boolean))].sort().join("|");
  const unique = useMemo(() => (key ? key.split("|") : []), [key]);
  return useQueries({
    queries: unique.map((id) => ({
      queryKey: salesKeys.partyName(companyId, id),
      queryFn: async () => (await getParty(id)).name,
      staleTime: 5 * 60_000,
      retry: false,
    })),
    combine: (results) => {
      const names = new Map<string, string>();
      results.forEach((result, index) => {
        const id = unique[index];
        if (id && typeof result.data === "string") names.set(id, result.data);
      });
      return names;
    },
  });
}

/** Nome de um cliente (mesma chave de `usePartyNames`): a edição espera o nome antes de montar o formulário. */
export function usePartyName(id: string | undefined) {
  const companyId = useSalesCompanyId();
  return useQuery({
    queryKey: salesKeys.partyName(companyId, id ?? ""),
    queryFn: async () => (await getParty(id!)).name,
    enabled: Boolean(id),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** Depois de qualquer ação: listas, detalhe e contratos da empresa são lidos de novo. */
function useSalesMutation<TInput, TResult>(mutationFn: (input: TInput) => Promise<TResult>) {
  const invalidate = useInvalidateSales();
  return useMutation({ mutationFn, onSuccess: () => invalidate() });
}

export function useConvertSalesDocument() {
  return useSalesMutation((input: { id: string } & ConvertInput) => convertSalesDocument(input.id, input));
}

export function useInvoiceSalesOrder() {
  return useSalesMutation((input: { id: string; idempotencyKey: string; overrideCreditLimit?: boolean }) => invoiceSalesOrder(input.id, input));
}

export function useCancelSalesDocument() {
  return useSalesMutation((input: { id: string; reason: string }) => cancelSalesDocument(input.id, input.reason));
}

export function useDuplicateSalesDocument() {
  return useSalesMutation((input: { id: string; idempotencyKey: string }) => duplicateSalesDocument(input.id, input.idempotencyKey));
}

export function useUpdateSalesDocument() {
  return useSalesMutation((input: { id: string; patch: SalesDocumentPatch }) => updateSalesDocument(input.id, input.patch));
}

export function useShareQuote() {
  return useSalesMutation((id: string) => shareQuote(id));
}

export function useRevokeQuoteShare() {
  return useSalesMutation((id: string) => revokeQuoteShare(id));
}

export function useSendQuoteEmail() {
  return useMutation({
    mutationFn: (input: { id: string; to: string; url: string; message?: string; idempotencyKey: string }) => sendQuoteEmail(input.id, input),
  });
}

export function useContracts(params: { status?: ContractStatus; q?: string } = {}, options: { enabled?: boolean } = {}) {
  const companyId = useSalesCompanyId();
  return useQuery({
    queryKey: salesKeys.contractList(companyId, params),
    queryFn: () => listContracts(params),
    placeholderData: keepWithinCompany(companyId),
    enabled: options.enabled ?? true,
  });
}

export function useContract(id: string | null) {
  const companyId = useSalesCompanyId();
  return useQuery({ queryKey: salesKeys.contract(companyId, id ?? ""), queryFn: () => getContract(id!), enabled: Boolean(id) });
}

export function useContractPreview(id: string | null, enabled = true) {
  const companyId = useSalesCompanyId();
  return useQuery({
    queryKey: salesKeys.contractPreview(companyId, id ?? ""),
    queryFn: () => previewContract(id!, 12),
    enabled: Boolean(id) && enabled,
    retry: false,
  });
}

export function useContractAdjustments(id: string | null) {
  const companyId = useSalesCompanyId();
  return useQuery({
    queryKey: salesKeys.contractAdjustments(companyId, id ?? ""),
    queryFn: () => listContractAdjustments(id!),
    enabled: Boolean(id),
    retry: false,
  });
}

export function useRejectAdjustment() {
  return useSalesMutation((input: { contractId: string; adjustmentId: string }) => rejectContractAdjustment(input.contractId, input.adjustmentId));
}

export function useEditAdjustment() {
  return useSalesMutation((input: { contractId: string; adjustmentId: string; percentBp: number }) =>
    editContractAdjustment(input.contractId, input.adjustmentId, input.percentBp));
}
