import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useTenant } from "@/hooks/useTenant";

import type { FiscalCodeType } from "../../../backend/shared/src/fiscal-codes";
import {
  createCatalogCategory,
  createCatalogItem,
  deleteCatalogCategory,
  deleteCatalogItem,
  duplicateCatalogItem,
  getCatalogItem,
  getPriceTaxMode,
  listCatalogCategories,
  listCatalogItems,
  searchFiscalCodes,
  updateCatalogItem,
  type CatalogItemBody,
  type CatalogItemPatch,
  type CatalogListParams,
} from "./api";
import { catalogKeys } from "./keys";

/** Id da empresa ativa (chave das consultas). */
export function useCatalogCompanyId(): string {
  const { tenant } = useTenant();
  return tenant?.company?.id ?? "";
}

export function useCatalogItems(params: CatalogListParams, options: { enabled?: boolean } = {}) {
  const companyId = useCatalogCompanyId();
  return useQuery({
    queryKey: catalogKeys.items(companyId, params),
    queryFn: () => listCatalogItems(params),
    enabled: options.enabled ?? true,
  });
}

export function useCatalogItem(id: string | null | undefined) {
  const companyId = useCatalogCompanyId();
  return useQuery({
    queryKey: catalogKeys.item(companyId, id ?? ""),
    queryFn: () => getCatalogItem(id ?? ""),
    enabled: Boolean(id),
  });
}

/** R27-C6: rótulo do campo de preço. */
export function usePriceWithoutTax(enabled: boolean): boolean {
  const companyId = useCatalogCompanyId();
  return useQuery({ queryKey: catalogKeys.priceTaxMode(companyId), queryFn: getPriceTaxMode, enabled, retry: false }).data === "sem";
}

/** FIX-REV-E: relê o item do servidor (nunca do cache) depois de um 409, para mostrar o que vale agora e usar a versão nova. */
export function useReloadCatalogItem() {
  const queryClient = useQueryClient();
  const companyId = useCatalogCompanyId();
  return async (id: string) => (await queryClient.fetchQuery({ queryKey: catalogKeys.item(companyId, id), queryFn: () => getCatalogItem(id), staleTime: 0 })).item;
}

export function useCatalogCategories() {
  const companyId = useCatalogCompanyId();
  return useQuery({
    queryKey: catalogKeys.categories(companyId),
    queryFn: listCatalogCategories,
    staleTime: 60_000,
  });
}

/** Busca na tabela fiscal: só com 2 caracteres ou mais (regra da API) e com cache de 5 min. */
export function useFiscalCodeSearch(type: FiscalCodeType, q: string) {
  const term = q.trim();
  return useQuery({
    queryKey: catalogKeys.fiscalSearch(type, term),
    queryFn: () => searchFiscalCodes(type, term),
    enabled: term.length >= 2,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

function useInvalidateCatalog() {
  const queryClient = useQueryClient();
  const companyId = useCatalogCompanyId();
  return () => queryClient.invalidateQueries({ queryKey: catalogKeys.all(companyId) });
}

export function useSaveCatalogItem() {
  const invalidate = useInvalidateCatalog();
  return useMutation({
    mutationFn: (input: { id?: string; body: CatalogItemBody | CatalogItemPatch; idempotencyKey: string }) =>
      input.id
        ? updateCatalogItem(input.id, input.body as CatalogItemPatch)
        : createCatalogItem(input.body as CatalogItemBody, input.idempotencyKey),
    onSuccess: () => invalidate(),
  });
}

export function useDeleteCatalogItem() {
  const invalidate = useInvalidateCatalog();
  return useMutation({ mutationFn: (id: string) => deleteCatalogItem(id), onSuccess: () => invalidate() });
}

export function useDuplicateCatalogItem() {
  const invalidate = useInvalidateCatalog();
  return useMutation({
    mutationFn: (input: { id: string; idempotencyKey: string }) => duplicateCatalogItem(input.id, input.idempotencyKey),
    onSuccess: () => invalidate(),
  });
}

export function useCreateCatalogCategory() {
  const invalidate = useInvalidateCatalog();
  return useMutation({ mutationFn: (name: string) => createCatalogCategory(name), onSuccess: () => invalidate() });
}

export function useDeleteCatalogCategory() {
  const invalidate = useInvalidateCatalog();
  return useMutation({ mutationFn: (id: string) => deleteCatalogCategory(id), onSuccess: () => invalidate() });
}

export function useInvalidateCatalogQueries() {
  return useInvalidateCatalog();
}
