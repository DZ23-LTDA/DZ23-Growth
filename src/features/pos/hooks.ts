import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useCatalogCompanyId } from "@/features/catalog/hooks";
import { keepWithinCompany } from "@/features/keep-within-company";
import { posService } from "@/services/pos.service";

import {
  acceptDivergence,
  cancelClosing,
  cancelSale,
  closeShift,
  createTerminal,
  forceCloseShift,
  getClosingPreview,
  getCurrentShift,
  getOfflineResolvePreview,
  getReceipt,
  getSaleCancelPreview,
  getShift,
  getShiftHistory,
  getPosSettings,
  getTefConnection,
  getTefShiftSummary,
  approveOfflineSale,
  contestOfflineSale,
  listOfflineApprovals,
  listOfflineSales,
  listOfflineUnusual,
  listShiftSales,
  listTefTransactions,
  listTerminals,
  openShift,
  previewSale,
  registerCashMovement,
  registerReceiptPrint,
  reopenShift,
  reverseOfflineSale,
  startClosing,
  stockNow,
  updatePosSettings,
  updateTerminal,
  type InformedLine,
  type PosReceipt,
  type PosSettingsInput,
  type ReceiptPaper,
  type SaleItemInput,
} from "./api";
import { posKeys } from "./keys";

/** Id da empresa ativa (chave das consultas; o mesmo do catálogo). */
export const usePosCompanyId = useCatalogCompanyId;

/** A prévia só muda quando a pessoa pede de novo: nada de refazer sozinha por baixo do que ela confere. */
const PREVIEW_OPTIONS = { staleTime: Infinity, gcTime: 0, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;

/* Consultas */

export function useTerminals(enabled = true) {
  const companyId = usePosCompanyId();
  return useQuery({ queryKey: posKeys.terminals(companyId), queryFn: listTerminals, enabled, retry: false, placeholderData: keepWithinCompany(companyId) });
}

export function useCurrentShift(terminalId: string | null) {
  const companyId = usePosCompanyId();
  return useQuery({ queryKey: posKeys.current(companyId, terminalId ?? ""), queryFn: () => getCurrentShift(terminalId as string), enabled: terminalId !== null, retry: false });
}

export function useShiftDetail(shiftId: string | null) {
  const companyId = usePosCompanyId();
  return useQuery({ queryKey: posKeys.shift(companyId, shiftId ?? ""), queryFn: () => getShift(shiftId as string), enabled: shiftId !== null, retry: false });
}

export function useShiftHistory(shiftId: string | null) {
  const companyId = usePosCompanyId();
  return useQuery({ queryKey: posKeys.history(companyId, shiftId ?? ""), queryFn: () => getShiftHistory(shiftId as string), enabled: shiftId !== null, retry: false });
}

export function useClosingPreview(shiftId: string, enabled: boolean, nonce: number) {
  const companyId = usePosCompanyId();
  return useQuery({ queryKey: posKeys.closingPreview(companyId, shiftId, nonce), queryFn: () => getClosingPreview(shiftId), enabled, ...PREVIEW_OPTIONS });
}

/** Prévia da venda a cada mudança do carrinho (só com internet; sem ela, a tela mostra a estimativa offline). */
export function useSalePreview(input: { terminalId: string; shiftId: string; items: SaleItemInput[]; discountCents: number; clientId?: string }, enabled: boolean) {
  const companyId = usePosCompanyId();
  return useQuery({
    queryKey: posKeys.salePreview(companyId, input),
    queryFn: () => previewSale(input),
    enabled: enabled && input.items.length > 0,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

/** P-D7-d — vendas do turno página a página (`nextCursor` do servidor); "Carregar mais vendas" busca a próxima. */
export function useShiftSales(shiftId: string | null) {
  const companyId = usePosCompanyId();
  return useInfiniteQuery({
    queryKey: posKeys.sales(companyId, shiftId ?? ""),
    queryFn: ({ pageParam }) => listShiftSales(shiftId as string, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled: shiftId !== null,
    retry: false,
  });
}

export function useSaleCancelPreview(saleId: string | null, nonce: number) {
  const companyId = usePosCompanyId();
  return useQuery({ queryKey: posKeys.cancelPreview(companyId, saleId ?? "", nonce), queryFn: () => getSaleCancelPreview(saleId as string), enabled: saleId !== null, ...PREVIEW_OPTIONS });
}

/** De onde vem o comprovante: do servidor, ou deste aparelho enquanto a venda não foi enviada. */
export type ReceiptSource = { kind: "venda"; saleId: string } | { kind: "aparelho"; clientSaleId: string };
type ReceiptView = PosReceipt & { pendingSend?: boolean };

const receiptKeyOf = (companyId: string, source: ReceiptSource) => posKeys.receipt(companyId, source.kind === "venda" ? source.saleId : `aparelho:${source.clientSaleId}`);

/** FIX-F6-FINAL: o comprovante. O do aparelho lê do IndexedDB: roda também sem internet. */
export function useReceipt(source: ReceiptSource) {
  const companyId = usePosCompanyId();
  return useQuery<ReceiptView | null>({
    queryKey: receiptKeyOf(companyId, source),
    queryFn: () => (source.kind === "venda" ? getReceipt(source.saleId) : posService.offline.deviceReceipt(source.clientSaleId)),
    networkMode: source.kind === "aparelho" ? "always" : "online",
    retry: false,
    staleTime: 0,
  });
}

/** Registra a via antes de imprimir e deixa a tela com a contagem nova. */
export function useRegisterReceiptPrint(source: ReceiptSource) {
  const client = useQueryClient();
  const companyId = usePosCompanyId();
  return async (printId: string, paper: ReceiptPaper): Promise<{ copy: number; receipt: ReceiptView | null }> => {
    const key = receiptKeyOf(companyId, source);
    if (source.kind === "venda") {
      const { copy, receipt } = await registerReceiptPrint(source.saleId, { printId, paper });
      client.setQueryData(key, receipt);
      return { copy, receipt };
    }
    const copy = await posService.offline.registerDevicePrint(source.clientSaleId, printId, paper);
    const receipt = client.getQueryData<ReceiptView | null>(key) ?? null;
    const updated = receipt && { ...receipt, prints: Math.max(receipt.prints, copy) };
    client.setQueryData(key, updated);
    return { copy, receipt: updated };
  };
}

export function useTefConnection(enabled = true) {
  const companyId = usePosCompanyId();
  return useQuery({ queryKey: posKeys.tefConnection(companyId), queryFn: getTefConnection, enabled, retry: false, staleTime: 60_000 });
}

export function useApprovedCardCharges(shiftId: string, enabled: boolean) {
  const companyId = usePosCompanyId();
  return useQuery({ queryKey: posKeys.tefApproved(companyId, shiftId), queryFn: () => listTefTransactions({ shiftId, status: "aprovada" }), enabled, retry: false });
}

/** P-D7-b — resumo da maquininha no turno (quantidade e valor aprovados por forma, em aberto, aprovadas sem venda). */
export function useTefShiftSummary(shiftId: string, enabled: boolean) {
  const companyId = usePosCompanyId();
  return useQuery({ queryKey: posKeys.tefSummary(companyId, shiftId), queryFn: () => getTefShiftSummary(shiftId), enabled, retry: false });
}

/** P-D7-c — Configurações › Caixa (empresa inteira). */
export function usePosSettings(enabled = true) {
  const companyId = usePosCompanyId();
  return useQuery({ queryKey: posKeys.settings(companyId), queryFn: getPosSettings, enabled, retry: false });
}

export function useUpdatePosSettings() {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: (input: PosSettingsInput) => updatePosSettings(input), onSuccess: invalidate });
}

export function useOfflineSales(enabled = true) {
  const companyId = usePosCompanyId();
  return useInfiniteQuery({
    queryKey: posKeys.offlineSales(companyId),
    queryFn: ({ pageParam }) => listOfflineSales(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled,
    retry: false,
  });
}

export function useOfflineApprovals(enabled: boolean) {
  const companyId = usePosCompanyId();
  return useInfiniteQuery({
    queryKey: posKeys.offlineApprovals(companyId),
    queryFn: ({ pageParam }) => listOfflineApprovals(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled,
    retry: false,
  });
}

export function useOfflineUnusual(enabled: boolean) {
  const companyId = usePosCompanyId();
  return useInfiniteQuery({
    queryKey: posKeys.offlineUnusual(companyId),
    queryFn: ({ pageParam }) => listOfflineUnusual(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled,
    retry: false,
  });
}

export function useOfflineResolvePreview(offlineSaleId: string | null, nonce: number) {
  const companyId = usePosCompanyId();
  return useQuery({
    queryKey: posKeys.resolvePreview(companyId, offlineSaleId ?? "", nonce),
    queryFn: () => getOfflineResolvePreview(offlineSaleId as string),
    enabled: offlineSaleId !== null,
    ...PREVIEW_OPTIONS,
  });
}

/** Fila deste aparelho (IndexedDB) e o resumo do selo: da fila real (D6), relida a cada 15 s. */
export function useLocalQueue() {
  const companyId = usePosCompanyId();
  return useQuery({
    queryKey: posKeys.queue(companyId),
    queryFn: async () => {
      const [items, summary] = await Promise.all([posService.offline.list(), posService.offline.summary()]);
      return { items, summary };
    },
    retry: false,
    refetchInterval: 15_000,
    // F5-J2-FIX: a fila é do aparelho (IndexedDB), não da rede: sem internet a leitura tem de rodar (o padrão "online" do TanStack
    // pausava a consulta e o selo ficava em "Sem internet" sem a contagem da fila).
    networkMode: "always",
  });
}

/* Mutações (cada uma refaz as listas do caixa da empresa) */

function useInvalidatePos() {
  const client = useQueryClient();
  const companyId = usePosCompanyId();
  return () => client.invalidateQueries({ queryKey: posKeys.all(companyId) });
}

export function useOpenShift() {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: openShift, onSuccess: invalidate });
}

export function useCashMovement(shiftId: string) {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: (input: Parameters<typeof registerCashMovement>[1]) => registerCashMovement(shiftId, input), onSuccess: invalidate });
}

export function useStartClosing() {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: (input: { shiftId: string; idempotencyKey: string }) => startClosing(input.shiftId, input.idempotencyKey), onSuccess: invalidate });
}

export function useCancelClosing() {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: (input: { shiftId: string; idempotencyKey: string }) => cancelClosing(input.shiftId, input.idempotencyKey), onSuccess: invalidate });
}

export function useCloseShift(shiftId: string) {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: (input: { idempotencyKey: string; previewHash: string; informed: InformedLine[] }) => closeShift(shiftId, input), onSuccess: invalidate });
}

export function useForceClose(shiftId: string) {
  const invalidate = useInvalidatePos();
  return useMutation({
    mutationFn: (input: { idempotencyKey: string; previewHash: string; reason: string; informed: InformedLine[] }) => forceCloseShift(shiftId, input),
    onSuccess: invalidate,
  });
}

export function useReopenShift(shiftId: string) {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: (input: { idempotencyKey: string; previewHash: string; reason: string }) => reopenShift(shiftId, input), onSuccess: invalidate });
}

export function useAcceptDivergence(shiftId: string) {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: (input: { idempotencyKey: string; previewHash: string; reason: string }) => acceptDivergence(shiftId, input), onSuccess: invalidate });
}

export function useCancelSale(saleId: string) {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: (input: { idempotencyKey: string; previewHash: string; reason: string }) => cancelSale(saleId, input), onSuccess: invalidate });
}

export function useStockNow() {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: (input: { id: string; previewHash: string }) => stockNow(input.id, input.previewHash), onSuccess: invalidate });
}

export function useReverseOfflineSale() {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: (input: { id: string; previewHash: string; reason: string }) => reverseOfflineSale(input.id, { previewHash: input.previewHash, reason: input.reason }), onSuccess: invalidate });
}

/** Aprovar (sem motivo) ou contestar (com motivo) a venda abaixo da alçada. */
export function useDecideOfflineApproval() {
  const invalidate = useInvalidatePos();
  return useMutation({
    mutationFn: (input: { id: string; reason: string | null }) => (input.reason === null ? approveOfflineSale(input.id) : contestOfflineSale(input.id, input.reason)),
    onSuccess: invalidate,
  });
}

export function useSyncNow() {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: () => posService.syncOffline(), onSuccess: invalidate });
}

export function useCreateTerminal() {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: createTerminal, onSuccess: invalidate });
}

export function useUpdateTerminal() {
  const invalidate = useInvalidatePos();
  return useMutation({ mutationFn: (input: { id: string; patch: { name?: string; active?: boolean } }) => updateTerminal(input.id, input.patch), onSuccess: invalidate });
}
