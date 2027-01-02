import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import { useAccess } from "@/features/access/useAccess";
import { findCatalogProductByCode, searchCatalogProducts, useCatalogProducts, useCatalogProductSearch } from "@/features/catalog/lookups";
import { keepWithinCompany } from "@/features/keep-within-company";
import { useTenant } from "@/hooks/useTenant";

import {
  approveCount,
  cancelCount,
  cancelProduction,
  closeCount,
  completePendingSaleOutput,
  completeProduction,
  createBom,
  createProductionOrder,
  getAbc,
  getCount,
  getProductionOrder,
  getReplenishment,
  getTurnover,
  listBoms,
  listCounts,
  listProductionOrders,
  openCount,
  previewProduction,
  previewProductionReverse,
  recordCount,
  reverseProduction,
  reviewCount,
  type AnalyticsFilters,
  type BomBody,
  type CountRecordItem,
  type CountStatus,
  type OpenCountBody,
  type ProductionOrderBody,
  type ProductionStatus,
  cancelTransfer,
  completeTransfer,
  createBlock,
  createLocation,
  createMovement,
  createReservation,
  createTransfer,
  getInventorySettings,
  getTransfer,
  listBalances,
  listBlocks,
  listBusinessUnits,
  listLocations,
  listLots,
  listMovements,
  listPendingSaleOutputs,
  listPendingSaleReturns,
  completePendingSaleReturn,
  listReservations,
  listTransfers,
  previewReverse,
  previewTransfer,
  releaseBlock,
  releaseReservation,
  reverseMovement,
  updateInventorySettings,
  updateLocation,
  type BalanceFilters,
  type InventorySettings,
  type InventorySettingsBody,
  type BlockBody,
  type BlockFilters,
  type LocationCreateBody,
  type LotFilters,
  type MovementBody,
  type MovementFilters,
  type PendingSaleReturnKey,
  type ReservationFilters,
  type ReserveBody,
  type TransferBody,
  type TransferFilters,
} from "./api";
import { inventoryKeys } from "./keys";

/** Empresa ativa (chave do cache). Fora do provedor (testes isolados) vale "". */
export function useInventoryCompanyId(): string {
  return useTenant().tenant?.company?.id ?? "";
}

export function useLocations(enabled = true) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.locations(companyId), queryFn: listLocations, enabled });
}

/** PEND-278: só lê quando a pessoa pede (`enabled`). */
export function usePendingSaleOutputs(after: string | null, enabled: boolean) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.pendingSaleOutputs(companyId, after), queryFn: () => listPendingSaleOutputs(after), enabled, staleTime: 0, gcTime: 0, retry: false });
}

export function useCompletePendingSaleOutput() {
  const onSettled = useRefresh();
  return useMutation({ mutationFn: completePendingSaleOutput, onSettled });
}

export function usePendingSaleReturns(after: PendingSaleReturnKey | null, enabled: boolean) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.pendingSaleReturns(companyId, after ? `${after.returnId}:${after.saleId}` : null), queryFn: () => listPendingSaleReturns(after), enabled, staleTime: 0, gcTime: 0, retry: false });
}

export function useCompletePendingSaleReturn() {
  const onSettled = useRefresh();
  return useMutation({ mutationFn: completePendingSaleReturn, onSettled });
}

export function useBalances(filters: BalanceFilters) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.balances(companyId, filters), queryFn: () => listBalances(filters), placeholderData: keepWithinCompany(companyId) });
}

export function useMovements(filters: Omit<MovementFilters, "cursor">) {
  const companyId = useInventoryCompanyId();
  return useInfiniteQuery({
    queryKey: inventoryKeys.movements(companyId, filters),
    queryFn: ({ pageParam }) => listMovements({ ...filters, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

export function useLots(filters: LotFilters, enabled = true) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.lots(companyId, filters), queryFn: () => listLots(filters), enabled, placeholderData: keepWithinCompany(companyId) });
}

export function useReservations(filters: ReservationFilters) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.reservations(companyId, filters), queryFn: () => listReservations(filters), placeholderData: keepWithinCompany(companyId) });
}

export function useBlocks(filters: BlockFilters) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.blocks(companyId, filters), queryFn: () => listBlocks(filters), placeholderData: keepWithinCompany(companyId) });
}

export function useTransfers(filters: TransferFilters) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.transfers(companyId, filters), queryFn: () => listTransfers(filters), placeholderData: keepWithinCompany(companyId) });
}

/** Prévias nunca vêm do cache: valem só para o que a pessoa está vendo agora (e o servidor confere o hash na confirmação). */
export function useReversePreview(movementId: string | null) {
  const companyId = useInventoryCompanyId();
  return useQuery({
    queryKey: inventoryKeys.reversePreview(companyId, movementId ?? ""),
    queryFn: () => previewReverse(movementId as string),
    enabled: Boolean(movementId),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

export function useTransferPreview(transferId: string | null) {
  const companyId = useInventoryCompanyId();
  return useQuery({
    queryKey: inventoryKeys.transferPreview(companyId, transferId ?? ""),
    queryFn: () => previewTransfer(transferId as string),
    enabled: Boolean(transferId),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

/**
 * Qualquer escrita aqui muda saldo, extrato, reserva ou bloqueio: recarrega o que é da empresa. As prévias ficam de fora:
 * recarregar a prévia de uma transferência já concluída daria erro de estado.
 */
function refresh(queryClient: QueryClient, companyId: string) {
  return queryClient.invalidateQueries({
    queryKey: inventoryKeys.all(companyId),
    predicate: (query) => !PREVIEW_KEYS.has(String(query.queryKey[2])),
  });
}

/** Prévias que não se recarregam sozinhas depois de uma escrita (a do item concluído daria erro de estado). */
const PREVIEW_KEYS = new Set(["reverse-preview", "transfer-preview", "count-review", "production-preview", "production-reverse-preview"]);

function useRefresh() {
  const queryClient = useQueryClient();
  const companyId = useInventoryCompanyId();
  return () => refresh(queryClient, companyId);
}

export function useCreateMovement() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (body: MovementBody) => createMovement(body), onSuccess });
}

export function useReverseMovement() {
  const onSuccess = useRefresh();
  return useMutation({
    mutationFn: (input: { id: string; idempotencyKey: string; previewHash: string; reason: string }) =>
      reverseMovement(input.id, { idempotencyKey: input.idempotencyKey, previewHash: input.previewHash, reason: input.reason }),
    onSuccess,
  });
}

export function useCreateLocation() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (body: LocationCreateBody) => createLocation(body), onSuccess });
}

export function useUpdateLocation() {
  const onSuccess = useRefresh();
  return useMutation({
    mutationFn: (input: { id: string; patch: { name?: string; active?: boolean; isDefaultForSales?: boolean } }) => updateLocation(input.id, input.patch),
    onSuccess,
  });
}

export function useCreateReservation() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (body: ReserveBody) => createReservation(body), onSuccess });
}

export function useReleaseReservation() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (input: { id: string; reason: string }) => releaseReservation(input.id, input.reason), onSuccess });
}

export function useCreateBlock() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (body: BlockBody) => createBlock(body), onSuccess });
}

export function useReleaseBlock() {
  const onSuccess = useRefresh();
  return useMutation({
    mutationFn: (input: { id: string; idempotencyKey: string; reason: string }) => releaseBlock(input.id, { idempotencyKey: input.idempotencyKey, reason: input.reason }),
    onSuccess,
  });
}

export function useCreateTransfer() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (body: TransferBody) => createTransfer(body), onSuccess });
}

export function useCompleteTransfer() {
  const onSuccess = useRefresh();
  return useMutation({
    mutationFn: (input: { id: string; idempotencyKey: string; previewHash: string }) =>
      completeTransfer(input.id, { idempotencyKey: input.idempotencyKey, previewHash: input.previewHash }),
    onSuccess,
  });
}

export function useCancelTransfer() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (input: { id: string; reason: string }) => cancelTransfer(input.id, input.reason), onSuccess });
}

/* ------------------------------------------------------------------------------------------------
 * F5-F3 — inventário, ficha técnica, produção e indicadores
 * ---------------------------------------------------------------------------------------------- */

export function useCounts(filters: { status?: CountStatus; page?: number; pageSize?: number }) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.counts(companyId, filters), queryFn: () => listCounts(filters), placeholderData: keepWithinCompany(companyId) });
}

/** Um inventário pelo id (link `?contagem=<id>` do extrato); `null` não busca. */
export function useCount(countId: string | null) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.count(companyId, countId ?? ""), queryFn: () => getCount(countId as string), enabled: Boolean(countId), retry: false });
}

/** Prévia do ajuste: nunca do cache (o servidor confere o `previewHash` na aprovação). */
export function useCountReview(countId: string | null) {
  const companyId = useInventoryCompanyId();
  return useQuery({
    queryKey: inventoryKeys.countReview(companyId, countId ?? ""),
    queryFn: () => reviewCount(countId as string),
    enabled: Boolean(countId),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

export function useOpenCount() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (body: OpenCountBody) => openCount(body), onSuccess });
}

export function useRecordCount() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (input: { id: string; items: CountRecordItem[] }) => recordCount(input.id, input.items), onSuccess });
}

export function useCloseCount() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (id: string) => closeCount(id), onSuccess });
}

export function useCancelCount() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (input: { id: string; reason: string }) => cancelCount(input.id, input.reason), onSuccess });
}

export function useApproveCount() {
  const onSuccess = useRefresh();
  return useMutation({
    mutationFn: (input: { id: string; idempotencyKey: string; previewHash: string }) => approveCount(input.id, { idempotencyKey: input.idempotencyKey, previewHash: input.previewHash }),
    onSuccess,
  });
}

export function useBoms(filters: { productId?: string; page?: number; pageSize?: number }) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.boms(companyId, filters), queryFn: () => listBoms(filters), placeholderData: keepWithinCompany(companyId) });
}

export function useCreateBom() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (body: BomBody) => createBom(body), onSuccess });
}

export function useProductionOrders(filters: { status?: ProductionStatus; page?: number; pageSize?: number }) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.productionOrders(companyId, filters), queryFn: () => listProductionOrders(filters), placeholderData: keepWithinCompany(companyId) });
}

/** Uma ordem de produção pelo id (link `?ordem=<id>` do extrato); `null` não busca. */
export function useProductionOrder(orderId: string | null) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.productionOrder(companyId, orderId ?? ""), queryFn: () => getProductionOrder(orderId as string), enabled: Boolean(orderId), retry: false });
}

export function useProductionPreview(orderId: string | null, extraCostCents: number) {
  const companyId = useInventoryCompanyId();
  return useQuery({
    queryKey: inventoryKeys.productionPreview(companyId, orderId ?? "", extraCostCents),
    queryFn: () => previewProduction(orderId as string, extraCostCents),
    enabled: Boolean(orderId),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

export function useCreateProductionOrder() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (body: ProductionOrderBody) => createProductionOrder(body), onSuccess });
}

export function useCompleteProduction() {
  const onSuccess = useRefresh();
  return useMutation({
    mutationFn: (input: { id: string; idempotencyKey: string; previewHash: string; extraCostCents: number }) =>
      completeProduction(input.id, { idempotencyKey: input.idempotencyKey, previewHash: input.previewHash, extraCostCents: input.extraCostCents }),
    onSuccess,
  });
}

export function useCancelProduction() {
  const onSuccess = useRefresh();
  return useMutation({ mutationFn: (input: { id: string; reason: string }) => cancelProduction(input.id, input.reason), onSuccess });
}

/** FIX-O8 P-F3-c: prévia do estorno; nunca do cache e só quando a pessoa pede o estorno (`null` não busca). */
export function useProductionReversePreview(orderId: string | null) {
  const companyId = useInventoryCompanyId();
  return useQuery({
    queryKey: inventoryKeys.productionReversePreview(companyId, orderId ?? ""),
    queryFn: () => previewProductionReverse(orderId as string),
    enabled: Boolean(orderId),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

export function useReverseProduction() {
  const onSuccess = useRefresh();
  return useMutation({
    mutationFn: (input: { id: string; idempotencyKey: string; previewHash: string; reason: string }) =>
      reverseProduction(input.id, { idempotencyKey: input.idempotencyKey, previewHash: input.previewHash, reason: input.reason }),
    onSuccess,
  });
}

export function useAbc(filters: AnalyticsFilters) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.abc(companyId, filters), queryFn: () => getAbc(filters), placeholderData: keepWithinCompany(companyId), retry: false });
}

export function useTurnover(filters: AnalyticsFilters) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.turnover(companyId, filters), queryFn: () => getTurnover(filters), placeholderData: keepWithinCompany(companyId), retry: false });
}

export function useReplenishment(filters: AnalyticsFilters & { onlySuggested?: boolean }) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.replenishment(companyId, filters), queryFn: () => getReplenishment(filters), placeholderData: keepWithinCompany(companyId), retry: false });
}

/** FIX-O7 P-e: uma transferência pelo id (link `?transferencia=<id>`); `null` não busca. */
export function useTransfer(transferId: string | null) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.transfer(companyId, transferId ?? ""), queryFn: () => getTransfer(transferId as string), enabled: Boolean(transferId), retry: false });
}

/** FIX-O7 P-e: configurações do estoque da empresa (reservar no pedido de venda, dias de alerta de validade). */
export function useInventorySettings() {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.settings(companyId), queryFn: getInventorySettings });
}

/** Grava com a versão lida; o que o servidor devolve (com a versão nova) vira o dado da tela. */
export function useSaveInventorySettings() {
  const queryClient = useQueryClient();
  const companyId = useInventoryCompanyId();
  return useMutation({
    mutationFn: (body: InventorySettingsBody) => updateInventorySettings(body),
    onSuccess: (saved: InventorySettings) => queryClient.setQueryData(inventoryKeys.settings(companyId), saved),
  });
}

/** Unidades de negócio ativas da empresa (só para dar nome aos ids). Sem a lista, a tela usa um texto neutro. */
export function useBusinessUnits(enabled: boolean) {
  const companyId = useInventoryCompanyId();
  return useQuery({ queryKey: inventoryKeys.businessUnits(companyId), queryFn: listBusinessUnits, enabled, retry: false, staleTime: 5 * 60_000 });
}

/**
 * FIX-O7 P-e: nome de cada unidade que a pessoa JÁ VÊ (as unidades dos depósitos que o servidor devolveu, na ordem em que
 * aparecem). Nunca acrescenta unidade: o nome vem de `GET /api/business-units`; sem ele (erro ou ainda carregando), "Unidade N".
 */
export function useUnitLabels(visibleUnitIds: readonly string[]): (unitId: string) => string {
  const units = useBusinessUnits(visibleUnitIds.length > 0);
  const names = useMemo(() => new Map((units.data ?? []).map((unit) => [unit.id, unit.name])), [units.data]);
  return (unitId) => names.get(unitId) ?? `Unidade ${visibleUnitIds.indexOf(unitId) + 1}`;
}

/* ------------------------------------------------------------------------------------------------
 * Nomes (o estoque devolve ids de produto; o nome vem do catálogo) e busca de produto
 * ---------------------------------------------------------------------------------------------- */

/**
 * FIX-O7 P-e: unidade de medida do produto, do catálogo (`skillFields.unidade`). O estoque devolve só milésimos; sem o produto
 * na lista, a quantidade aparece sem unidade (nunca uma unidade inventada).
 */
export function useProductUnits(): (productId: string) => string | undefined {
  const products = useCatalogProducts({ enabled: useAccess().can("products"), type: [...STOCKED] });
  const units = useMemo(
    () => new Map((products.data ?? []).flatMap((product) => (product.skillFields?.unidade ? [[product.id, product.skillFields.unidade] as const] : []))),
    [products.data],
  );
  return (productId) => units.get(productId);
}

const STOCKED = ["produto"] as const;

/**
 * Nome do produto por id, do catálogo. Sem o produto na lista, a tela mostra "Produto" (nunca o id cru). FIX-J2: quem não vê
 * produtos não pede o catálogo (o servidor responderia 403); a tela de Estoque avisa por que os nomes não aparecem.
 */
export function useProductNames(): (productId: string) => string {
  const products = useCatalogProducts({ enabled: useAccess().can("products"), type: [...STOCKED] });
  const names = useMemo(() => new Map((products.data ?? []).map((product) => [product.id, product.name])), [products.data]);
  return (productId) => names.get(productId) ?? "Produto";
}

export interface ProductOption {
  id: string;
  label: string;
  detail?: string;
}

/** Busca de produto por nome, SKU ou código de barras no servidor (para o seletor de produto). */
export function useProductSearch(term: string) {
  const search = useCatalogProductSearch(term, { enabled: useAccess().can("products"), type: [...STOCKED] });
  const data = useMemo<ProductOption[] | undefined>(
    () => search.data?.map((product) => ({ id: product.id, label: product.name, ...(product.sku ? { detail: product.sku } : {}) })),
    [search.data],
  );
  return { data, isFetching: search.isFetching, isError: search.isError, isSuccess: search.isSuccess };
}

/**
 * FIX-O8 G-18: o produto lido pelo leitor (ou digitado) na hora do Enter, esperando a resposta do servidor: primeiro a busca
 * exata por código (SKU ou código de barras, a mesma do Caixa); sem ela, o primeiro achado por nome. Nunca o resultado de uma
 * busca de tecla anterior, que pode ainda não ter chegado.
 */
export async function findStockProduct(term: string): Promise<ProductOption | null> {
  const exact = await findCatalogProductByCode(term, [...STOCKED]);
  const product = exact ?? (await searchCatalogProducts(term, [...STOCKED]))[0] ?? null;
  return product ? { id: product.id, label: product.name, ...(product.sku ? { detail: product.sku } : {}) } : null;
}

/** Nome do depósito por id; depósito desconhecido vira "Outro depósito" e sem depósito vira "—". */
export function useLocationLabel(): (locationId: string | null) => string {
  const locations = useLocations();
  const byId = useMemo(() => new Map((locations.data ?? []).map((location) => [location.id, location.name])), [locations.data]);
  return (locationId) => (locationId ? (byId.get(locationId) ?? "Outro depósito") : "—");
}

/** Código do lote por id (dos lotes com saldo); lote fora da lista vira "Lote". */
export function useLotCode(): (lotId: string | null) => string {
  const lots = useLots({ pageSize: 200 });
  const byId = useMemo(() => new Map((lots.data?.items ?? []).map((lot) => [lot.id, lot.code])), [lots.data]);
  return (lotId) => (lotId ? (byId.get(lotId) ?? "Lote") : "—");
}

/** Opções de depósito (ativos; o escolhido aparece mesmo desativado) para um `<select>`. */
export function useLocationOptions(selectedId?: string): Array<{ id: string; label: string }> {
  const locations = useLocations();
  return (locations.data ?? [])
    .filter((location) => location.active || location.id === selectedId)
    .map((location) => ({ id: location.id, label: location.active ? location.name : `${location.name} (desativado)` }));
}
