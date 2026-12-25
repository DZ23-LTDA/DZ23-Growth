import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import { useAccess } from "@/features/access/useAccess";
import { listCatalogItems, type CatalogItem, type CatalogItemType } from "@/features/catalog/api";
import { keepWithinCompany } from "@/features/keep-within-company";
import { useCustomerSearch, usePartyNames, useSalesCompanyId } from "@/features/sales/hooks";
import type { SearchPickerOption } from "@/features/sales/SearchPicker";

import {
  acceptServiceOrder,
  addServiceOrderPhoto,
  answerChecklist,
  billServiceOrder,
  cancelLabor,
  createChecklistTemplate,
  cancelServiceOrder,
  getAcceptancePreview,
  getAttachmentLink,
  getBillingPreview,
  getProductUnit,
  getServiceOrder,
  listChecklistTemplates,
  listLabor,
  listServiceOrderEvents,
  listServiceOrderParts,
  listServiceOrders,
  listTechnicians,
  manualLabor,
  openServiceOrder,
  removeServiceOrderPhoto,
  returnServiceOrderPart,
  scheduleServiceOrder,
  startLabor,
  stopLabor,
  transitionServiceOrder,
  updateChecklistTemplate,
  updateServiceOrder,
  type AcceptanceInput,
  type ChecklistTemplateBody,
  type ChecklistTemplatePatch,
  type PartReturnInput,
  type PaymentTerms,
  type ScheduleInput,
  type ServiceOrderBody,
  type ServiceOrderListParams,
  type TransitionTarget,
  type UploadablePhoto,
} from "./api";
import { serviceOrderKeys } from "./keys";

/** Id da empresa ativa (chave das consultas; o mesmo de Vendas e do catálogo). */
export const useOsCompanyId = useSalesCompanyId;
/** Nome do cliente pelo id (a OS guarda só o id). FIX-J2: sem ver clientes nem fornecedores, nenhum nome é pedido. */
export function useCustomerNames(ids: readonly string[]): Map<string, string> {
  const { can } = useAccess();
  return usePartyNames(can("customers") || can("suppliers") ? ids : []);
}

export function useServiceOrders(params: ServiceOrderListParams, enabled: boolean) {
  const companyId = useOsCompanyId();
  return useQuery({
    queryKey: serviceOrderKeys.list(companyId, params),
    queryFn: () => listServiceOrders(params),
    placeholderData: keepWithinCompany(companyId),
    retry: false,
    enabled,
  });
}

export function useServiceOrder(id: string, enabled: boolean) {
  const companyId = useOsCompanyId();
  return useQuery({ queryKey: serviceOrderKeys.detail(companyId, id), queryFn: () => getServiceOrder(id), retry: false, enabled });
}

export function useServiceOrderEvents(id: string, enabled: boolean) {
  const companyId = useOsCompanyId();
  return useQuery({ queryKey: serviceOrderKeys.events(companyId, id), queryFn: () => listServiceOrderEvents(id), retry: false, enabled });
}

export function useChecklistTemplates(enabled: boolean) {
  const companyId = useOsCompanyId();
  return useQuery({ queryKey: serviceOrderKeys.templates(companyId), queryFn: listChecklistTemplates, staleTime: 60_000, retry: false, enabled });
}

export function useLabor(id: string, enabled: boolean) {
  const companyId = useOsCompanyId();
  return useQuery({ queryKey: serviceOrderKeys.labor(companyId, id), queryFn: () => listLabor(id), retry: false, enabled });
}

/** A prévia do aceite nasce com o diálogo e só muda quando a pessoa pede ("Ver o resumo de novo"): `nonce`. */
export function useAcceptancePreview(id: string, nonce: number) {
  const companyId = useOsCompanyId();
  return useQuery({
    queryKey: serviceOrderKeys.acceptancePreview(companyId, id, nonce),
    queryFn: () => getAcceptancePreview(id),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
}

/** Prévia do faturamento; `fiscalOperationRuleId` ("" = nenhuma) é a natureza da operação da peça escolhida (entra no hash). */
export function useBillingPreview(id: string, terms: PaymentTerms, nonce: number, enabled = true, fiscalOperationRuleId = "") {
  const companyId = useOsCompanyId();
  return useQuery({
    queryKey: serviceOrderKeys.billingPreview(companyId, id, terms, nonce, fiscalOperationRuleId),
    queryFn: () => getBillingPreview(id, terms, fiscalOperationRuleId || undefined),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    enabled,
  });
}

/** A venda de uma OS já faturada (o servidor devolve em `billedSale` da prévia; só quem aprova lê). */
export function useBilledSale(id: string, enabled: boolean) {
  const companyId = useOsCompanyId();
  return useQuery({
    queryKey: serviceOrderKeys.billedSale(companyId, id),
    queryFn: async () => (await getBillingPreview(id, {})).billedSale,
    retry: false,
    enabled,
  });
}

/**
 * Perfil "só os seus" nas ordens de serviço (técnico, vendedor): o servidor não deixa trocar o técnico de uma OS existente nem
 * apontar a mão de obra de outro técnico. A tela só esconde o que o servidor já recusa.
 */
export function useOwnOnlyServiceOrders(): boolean {
  const { access } = useAccess();
  return Boolean(access && !access.isOwner && access.grants.find((grant) => grant.resource === "service_orders")?.ownOnly);
}

/** Técnicos da empresa (id e nome) para os seletores. */
export function useTechnicians(enabled = true) {
  const companyId = useOsCompanyId();
  return useQuery({ queryKey: serviceOrderKeys.technicians(companyId), queryFn: listTechnicians, staleTime: 60_000, retry: false, enabled });
}

/** Nome do técnico pelo id (lista do servidor); `undefined` enquanto não se sabe. */
export function useTechnicianNames(enabled = true): (id: string) => string | undefined {
  const technicians = useTechnicians(enabled);
  const byId = useMemo(() => new Map((technicians.data ?? []).map((technician) => [technician.id, technician.name])), [technicians.data]);
  return (id) => byId.get(id);
}

export function useServiceOrderParts(id: string, enabled: boolean) {
  const companyId = useOsCompanyId();
  return useQuery({ queryKey: serviceOrderKeys.parts(companyId, id), queryFn: () => listServiceOrderParts(id), retry: false, enabled });
}

/** Unidade de cada produto (catálogo), para mostrar "2 UN". Sem acesso ao catálogo ou em erro, a quantidade fica sem unidade. */
export function useProductUnits(productIds: readonly string[], enabled: boolean): (productId: string) => string | null {
  const companyId = useOsCompanyId();
  const ids = useMemo(() => [...new Set(productIds)].sort(), [productIds]);
  const results = useQueries({
    queries: ids.map((productId) => ({
      queryKey: serviceOrderKeys.productUnit(companyId, productId),
      queryFn: () => getProductUnit(productId),
      staleTime: 5 * 60_000,
      retry: false,
      enabled,
    })),
  });
  const units = new Map(ids.map((productId, index) => [productId, results[index]?.data ?? null]));
  return (productId) => units.get(productId) ?? null;
}

function useOsMutation<TInput, TResult>(mutationFn: (input: TInput) => Promise<TResult>) {
  const queryClient = useQueryClient();
  const companyId = useOsCompanyId();
  return useMutation({ mutationFn, onSuccess: () => queryClient.invalidateQueries({ queryKey: serviceOrderKeys.all(companyId) }) });
}

export const useOpenServiceOrder = () =>
  useOsMutation((input: { body: ServiceOrderBody; idempotencyKey: string }) => openServiceOrder(input.body, input.idempotencyKey));

export const useUpdateServiceOrder = (id: string) =>
  useOsMutation((input: { patch: Partial<ServiceOrderBody>; expectedVersion: number }) => updateServiceOrder(id, input.patch, input.expectedVersion));

export const useTransitionServiceOrder = (id: string) =>
  useOsMutation((input: { to: TransitionTarget; reason?: string; expectedVersion: number; idempotencyKey: string }) => transitionServiceOrder(id, input));

export const useCancelServiceOrder = (id: string) =>
  useOsMutation((input: { reason: string; expectedVersion: number; idempotencyKey: string }) => cancelServiceOrder(id, input));

export const useAnswerChecklist = (id: string) =>
  useOsMutation((input: { templateId: string; answers: Array<{ itemKey: string; value: boolean | string }>; expectedVersion: number }) => answerChecklist(id, input));

/** FIX-O11C: modelos de checklist (criar, editar, reordenar, desativar). Só o servidor decide; a lista de modelos é refeita ao gravar. */
export const useCreateChecklistTemplate = () => useOsMutation((body: ChecklistTemplateBody) => createChecklistTemplate(body));

export const useUpdateChecklistTemplate = () =>
  useOsMutation((input: { id: string; patch: ChecklistTemplatePatch }) => updateChecklistTemplate(input.id, input.patch));

export const useAddPhoto = (id: string) => useOsMutation((photo: UploadablePhoto) => addServiceOrderPhoto(id, photo));

export const useRemovePhoto = (id: string) => useOsMutation((attachmentId: string) => removeServiceOrderPhoto(id, attachmentId));

export const useAcceptServiceOrder = (id: string) => useOsMutation((input: AcceptanceInput) => acceptServiceOrder(id, input));

export const useScheduleServiceOrder = (id: string) => useOsMutation((input: ScheduleInput) => scheduleServiceOrder(id, input));

export const useStartLabor = (id: string) =>
  useOsMutation((input: { technicianMemberId?: string | null; serviceProductId: string; idempotencyKey: string }) => startLabor(id, input));

export const useManualLabor = (id: string) =>
  useOsMutation((input: { technicianMemberId?: string | null; serviceProductId: string; startedAt: string; endedAt: string; idempotencyKey: string }) => manualLabor(id, input));

export const useStopLabor = (id: string) => useOsMutation((input: { entryId: string; idempotencyKey: string }) => stopLabor(id, input.entryId, input.idempotencyKey));

export const useCancelLabor = (id: string) =>
  useOsMutation((input: { entryId: string; reason: string; idempotencyKey: string }) => cancelLabor(id, input.entryId, { reason: input.reason, idempotencyKey: input.idempotencyKey }));

export const useReturnPart = (id: string) => useOsMutation((input: PartReturnInput) => returnServiceOrderPart(id, input));

export const useBillServiceOrder = (id: string) =>
  useOsMutation((input: Parameters<typeof billServiceOrder>[1]) => billServiceOrder(id, input));

/** Link curto (assinado) de uma foto: abre em outra aba. */
export function useOpenAttachment(id: string) {
  return useMutation({ mutationFn: async (attachmentId: string) => (await getAttachmentLink(id, attachmentId)).url });
}

/* ------------------------------------------------------------------------------------------------
 * Busca (cliente e catálogo) para o `SearchPicker`
 * ---------------------------------------------------------------------------------------------- */

/** Opção do catálogo: o preço de venda vem junto só para preencher o campo (o servidor reconfere ao salvar). */
export type CatalogOption = SearchPickerOption & { salePriceCents: number; unit: string };

const optionOf = (item: CatalogItem): CatalogOption => ({ id: item.id, label: item.name, detail: item.sku, salePriceCents: item.salePriceCents, unit: item.unit });

function useCatalogSearch(kind: CatalogItemType, term: string) {
  const companyId = useOsCompanyId();
  const typed = term.trim();
  const { can } = useAccess();
  return useQuery({
    queryKey: serviceOrderKeys.catalog(companyId, kind, typed),
    queryFn: async () => (await listCatalogItems({ type: kind, q: typed, active: true, pageSize: 20 })).items,
    enabled: can("products") && typed.length >= 2,
    staleTime: 30_000,
    retry: false,
  });
}

export function useServiceSearch(term: string) {
  const query = useCatalogSearch("servico", term);
  return { ...query, data: query.data?.map(optionOf) };
}

export function usePartSearch(term: string) {
  const query = useCatalogSearch("produto", term);
  return { ...query, data: query.data?.map(optionOf) };
}

export function useCustomerOptions(term: string) {
  const { can } = useAccess();
  const query = useCustomerSearch(can("customers") ? term : "");
  return { ...query, data: query.data?.map((customer): SearchPickerOption => ({ id: customer.id, label: customer.tradeName || customer.name })) };
}
