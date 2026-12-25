import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { listAllCatalogItems } from "@/features/catalog/lookups";
import { useCatalogCompanyId } from "@/features/catalog/hooks";
import { keepWithinCompany } from "@/features/keep-within-company";
import { listAllParties } from "@/features/parties/lookups";

import {
  approveOrder,
  cancelOrder,
  cancelQuotation,
  cancelReceipt,
  chooseQuotation,
  confirmReceipt,
  confirmReturn,
  confirmXmlEntry,
  createOrder,
  createQuotation,
  dismissReceiptNote,
  getApprovalRule,
  getOrder,
  getOrderPreview,
  getOrderTimeline,
  getQuotation,
  getQuotationComparison,
  getReceipt,
  getReceiptPreview,
  getReturn,
  getXmlEntryStatus,
  linkReceiptNote,
  listEnterableNotes,
  listLocations,
  listOrders,
  listQuotations,
  listReceipts,
  listReturns,
  previewReturn,
  previewXmlEntry,
  recordProposal,
  rejectOrder,
  saveApprovalRule,
  saveReceiptLines,
  startReceipt,
  submitOrder,
  updateOrder,
  type OrderListParams,
  type OrderPatchBody,
  type ProposalBody,
  type QuotationChooseBody,
  type QuotationStatus,
  type ReceiptLinesBody,
  type ReceiptStatus,
  type ReturnLineBody,
  type XmlEntryInput,
} from "./api";
import { purchasesKeys } from "./keys";

/** Id da empresa ativa (chave das consultas; o mesmo do catálogo). */
export const usePurchasesCompanyId = useCatalogCompanyId;

const LOOKUP_STALE_MS = 60_000;
/** A prévia só muda quando a pessoa pede de novo: nada de refazer sozinha por baixo do que ela confere. */
const PREVIEW_OPTIONS = { staleTime: Infinity, gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

/* Consultas */

export function useOrders(params: OrderListParams = {}, options: { enabled?: boolean } = {}) {
  const companyId = usePurchasesCompanyId();
  return useQuery({
    queryKey: purchasesKeys.orders(companyId, params),
    queryFn: () => listOrders(params),
    placeholderData: keepWithinCompany(companyId),
    retry: false,
    enabled: options.enabled ?? true,
  });
}

export function useOrder(id: string | null) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.order(companyId, id ?? ""), queryFn: () => getOrder(id as string), enabled: id !== null, retry: false });
}

export function useOrderPreview(id: string, enabled: boolean, nonce: number) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.orderPreview(companyId, id, nonce), queryFn: () => getOrderPreview(id), enabled, ...PREVIEW_OPTIONS });
}

export function useOrderTimeline(id: string) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.timeline(companyId, id), queryFn: () => getOrderTimeline(id), retry: false });
}

export function useApprovalRule(enabled: boolean) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.rule(companyId), queryFn: getApprovalRule, enabled, staleTime: LOOKUP_STALE_MS, retry: false });
}

export function useApprovalRuleEditor(enabled: boolean) {
  const companyId = usePurchasesCompanyId();
  // No formulário, a alçada é lida de novo a cada abertura (a versão que vai no PUT é a que a pessoa viu agora).
  return useQuery({ queryKey: purchasesKeys.rule(companyId), queryFn: getApprovalRule, enabled, staleTime: 0, retry: false });
}

export function useQuotations(status: QuotationStatus | undefined, options: { enabled?: boolean; offset?: number } = {}) {
  const companyId = usePurchasesCompanyId();
  const offset = options.offset ?? 0;
  return useQuery({
    queryKey: purchasesKeys.quotations(companyId, status, offset),
    queryFn: () => listQuotations({ ...(status ? { status } : {}), offset }),
    placeholderData: keepWithinCompany(companyId),
    retry: false,
    enabled: options.enabled ?? true,
  });
}

export function useQuotation(id: string | null) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.quotation(companyId, id ?? ""), queryFn: () => getQuotation(id as string), enabled: id !== null, retry: false });
}

export function useQuotationComparison(id: string, version: number, enabled: boolean) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.comparison(companyId, id, version), queryFn: () => getQuotationComparison(id), enabled, retry: false });
}

export function useReceipts(status: ReceiptStatus | undefined, options: { enabled?: boolean; offset?: number; withoutNote?: boolean } = {}) {
  const companyId = usePurchasesCompanyId();
  const offset = options.offset ?? 0;
  return useQuery({
    queryKey: purchasesKeys.receipts(companyId, options.withoutNote ? "sem_nota" : status, offset),
    queryFn: () => listReceipts({ ...(status ? { status } : {}), ...(options.withoutNote ? { withoutNote: true } : {}), offset }),
    placeholderData: keepWithinCompany(companyId),
    retry: false,
    enabled: options.enabled ?? true,
  });
}

export function useReceipt(id: string | null) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.receipt(companyId, id ?? ""), queryFn: () => getReceipt(id as string), enabled: id !== null, retry: false });
}

export function useReceiptPreview(id: string, version: number, enabled: boolean, nonce: number) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.receiptPreview(companyId, id, version, nonce), queryFn: () => getReceiptPreview(id), enabled, ...PREVIEW_OPTIONS });
}

export function useXmlEntryStatus(receivedDocumentId: string | null) {
  const companyId = usePurchasesCompanyId();
  return useQuery({
    queryKey: purchasesKeys.xmlStatus(companyId, receivedDocumentId ?? ""),
    queryFn: () => getXmlEntryStatus(receivedDocumentId as string),
    enabled: receivedDocumentId !== null,
    retry: false,
  });
}

export function useXmlEntryPreview(input: XmlEntryInput | null, nonce: number) {
  const companyId = usePurchasesCompanyId();
  return useQuery({
    queryKey: purchasesKeys.xmlPreview(companyId, input ?? { receivedDocumentId: "", locationId: "" }, nonce),
    queryFn: () => previewXmlEntry(input as XmlEntryInput),
    enabled: input !== null,
    // Enquanto a prévia nova chega, a tela segue mostrando a anterior (sem piscar); os botões ficam travados (`isFetching`).
    // G-01: só dentro da MESMA empresa — trocar de empresa nunca mostra a prévia (estoque, custo) da anterior.
    placeholderData: keepWithinCompany(companyId),
    ...PREVIEW_OPTIONS,
  });
}

export function useReturns(options: { enabled?: boolean; offset?: number } = {}) {
  const companyId = usePurchasesCompanyId();
  const offset = options.offset ?? 0;
  return useQuery({
    queryKey: purchasesKeys.returns(companyId, offset),
    queryFn: () => listReturns({ offset }),
    placeholderData: keepWithinCompany(companyId),
    retry: false,
    enabled: options.enabled ?? true,
  });
}

export function useReturn(id: string | null) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.returnDetail(companyId, id ?? ""), queryFn: () => getReturn(id as string), enabled: id !== null, retry: false });
}

export function useEnterableNotes(offset: number) {
  const companyId = usePurchasesCompanyId();
  return useQuery({
    queryKey: purchasesKeys.receivedNotes(companyId, offset),
    queryFn: () => listEnterableNotes({ offset }),
    placeholderData: keepWithinCompany(companyId),
    retry: false,
  });
}

/* Cadastros que os formulários usam (só pedidos quando a pessoa pode ver) */

export function useSupplierLookup(enabled: boolean) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.suppliers(companyId), queryFn: () => listAllParties("supplier"), enabled, staleTime: LOOKUP_STALE_MS, retry: false });
}

export function useProductLookup(enabled: boolean) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.products(companyId), queryFn: () => listAllCatalogItems(["produto"]), enabled, staleTime: LOOKUP_STALE_MS, retry: false });
}

export function useLocationLookup(enabled: boolean) {
  const companyId = usePurchasesCompanyId();
  return useQuery({ queryKey: purchasesKeys.locations(companyId), queryFn: listLocations, enabled, staleTime: LOOKUP_STALE_MS, retry: false });
}

/* Ações: depois de cada uma, as listas e os detalhes da empresa são refeitos */

function usePurchaseAction<Input, Output>(run: (input: Input) => Promise<Output>) {
  const queryClient = useQueryClient();
  const companyId = usePurchasesCompanyId();
  return useMutation({
    mutationFn: run,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: purchasesKeys.all(companyId) }),
  });
}

export const useCreateOrder = () => usePurchaseAction(createOrder);
export const useUpdateOrder = () => usePurchaseAction((input: { id: string; body: OrderPatchBody }) => updateOrder(input.id, input.body));
export const useSubmitOrder = () => usePurchaseAction((id: string) => submitOrder(id));
export const useApproveOrder = () => usePurchaseAction((input: { id: string; previewHash: string; idempotencyKey: string }) => approveOrder(input.id, { previewHash: input.previewHash, idempotencyKey: input.idempotencyKey }));
export const useRejectOrder = () => usePurchaseAction((input: { id: string; reason: string }) => rejectOrder(input.id, input.reason));
export const useCancelOrder = () => usePurchaseAction((input: { id: string; reason: string }) => cancelOrder(input.id, input.reason));
export const useSaveApprovalRule = () => usePurchaseAction(saveApprovalRule);

export const useCreateQuotation = () => usePurchaseAction(createQuotation);
export const useRecordProposal = () => usePurchaseAction((input: { id: string; body: ProposalBody }) => recordProposal(input.id, input.body));
export const useChooseQuotation = () => usePurchaseAction((input: { id: string; body: QuotationChooseBody }) => chooseQuotation(input.id, input.body));
export const useCancelQuotation = () => usePurchaseAction((input: { id: string; reason: string }) => cancelQuotation(input.id, input.reason));

export const useStartReceipt = () => usePurchaseAction(startReceipt);
export const useSaveReceiptLines = () => usePurchaseAction((input: { id: string; body: ReceiptLinesBody }) => saveReceiptLines(input.id, input.body));
export const useConfirmReceipt = () => usePurchaseAction(({ id, ...body }: { id: string; previewHash: string; idempotencyKey: string; acceptedDivergenceIds: string[]; chargedCents?: number }) => (
  confirmReceipt(id, body)
));
export const useCancelReceipt = () => usePurchaseAction((input: { id: string; reason: string }) => cancelReceipt(input.id, input.reason));

export const useConfirmXmlEntry = () => usePurchaseAction(confirmXmlEntry);
/** FIX-O10B (M-03): ligar a nota ao recebimento manual e "é outra compra". */
export const useLinkReceiptNote = () => usePurchaseAction(linkReceiptNote);
export const useDismissReceiptNote = () => usePurchaseAction(dismissReceiptNote);

/** A prévia da devolução é um POST (leva as linhas): vira ação, não consulta. Não grava nada. */
export function usePreviewReturn() {
  return useMutation({ mutationFn: (input: { receiptId: string; lines: ReturnLineBody[] }) => previewReturn(input) });
}
export const useConfirmReturn = () => usePurchaseAction(confirmReturn);
