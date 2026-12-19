import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import { useCatalogProducts, useCatalogProductSearch } from "@/features/catalog/lookups";
import { keepWithinCompany } from "@/features/keep-within-company";
import { useTenant } from "@/hooks/useTenant";

import {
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
    predicate: (query) => query.queryKey[2] !== "reverse-preview" && query.queryKey[2] !== "transfer-preview",
  });
}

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
  const products = useCatalogProducts({ type: [...STOCKED] });
  const units = useMemo(
    () => new Map((products.data ?? []).flatMap((product) => (product.skillFields?.unidade ? [[product.id, product.skillFields.unidade] as const] : []))),
    [products.data],
  );
  return (productId) => units.get(productId);
}

const STOCKED = ["produto"] as const;

/** Nome do produto por id, do catálogo. Sem o produto na lista, a tela mostra "Produto" (nunca o id cru). */
export function useProductNames(): (productId: string) => string {
  const products = useCatalogProducts({ type: [...STOCKED] });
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
  const search = useCatalogProductSearch(term, { type: [...STOCKED] });
  const data = useMemo<ProductOption[] | undefined>(
    () => search.data?.map((product) => ({ id: product.id, label: product.name, ...(product.sku ? { detail: product.sku } : {}) })),
    [search.data],
  );
  return { data, isFetching: search.isFetching, isError: search.isError, isSuccess: search.isSuccess };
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
