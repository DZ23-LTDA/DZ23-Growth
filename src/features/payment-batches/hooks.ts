import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useAccess } from "@/features/access/useAccess";
import { financeKeys } from "@/features/finance/keys";
import { keepWithinCompany } from "@/features/keep-within-company";
import { useTenant } from "@/hooks/useTenant";

import {
  approveBatch,
  cancelBatch,
  cancelScheduledBatchItem,
  createBatch,
  editBatchItems,
  getBatch,
  ignoreDda,
  launchDda,
  linkDda,
  listApprovalPolicies,
  listBatches,
  listDda,
  listPayableInstallments,
  rejectBatch,
  resolveBatchItem,
  sendBatch,
  submitBatch,
  syncDda,
  type BatchItemInput,
  type BatchStatus,
  type CreateBatchInput,
  type DdaStatus,
  type LaunchDdaInput,
  type PaymentBatchDetail,
  type ResolveItemInput,
} from "./api";
import { batchKeys } from "./keys";

/** Empresa ativa (chave do cache). Fora do provedor (testes isolados) vale "". */
export function useBatchesCompanyId(): string {
  return useTenant().tenant?.company?.id ?? "";
}

export function usePaymentBatches(status: BatchStatus | "") {
  const companyId = useBatchesCompanyId();
  return useQuery({
    queryKey: batchKeys.list(companyId, status),
    queryFn: () => listBatches(status),
    placeholderData: keepWithinCompany(companyId),
  });
}

export function usePaymentBatch(id: string | null) {
  const companyId = useBatchesCompanyId();
  return useQuery({
    queryKey: batchKeys.detail(companyId, id ?? ""),
    queryFn: () => getBatch(id as string),
    enabled: id !== null,
  });
}

/** Alçadas (payment_batches.create, rota própria do lote): só para dizer "Precisa de N aprovações" antes de enviar. Sem acesso, a tela não inventa. */
export function useApprovalPolicies(enabled: boolean) {
  const companyId = useBatchesCompanyId();
  return useQuery({ queryKey: batchKeys.policies(companyId), queryFn: listApprovalPolicies, enabled, staleTime: 60_000, retry: false });
}

/** Contas a pagar em aberto. FIX-J2: só para quem vê contas a pagar. */
export function usePayables(q: string, enabled = true) {
  const companyId = useBatchesCompanyId();
  const { can } = useAccess();
  const term = q.trim();
  return useQuery({
    queryKey: batchKeys.payables(companyId, term),
    queryFn: () => listPayableInstallments(term),
    placeholderData: keepWithinCompany(companyId),
    enabled: enabled && can("finance_payables"),
    staleTime: 15_000,
  });
}

/** Grava o lote que o servidor devolveu no cache do detalhe e pede as listas de novo. O servidor é a verdade. */
function useStoreDetail() {
  const client = useQueryClient();
  const companyId = useBatchesCompanyId();
  return (detail: PaymentBatchDetail) => {
    client.setQueryData(batchKeys.detail(companyId, detail.batch.id), detail);
    void client.invalidateQueries({ queryKey: batchKeys.lists(companyId) });
  };
}

function useInvalidateFinance() {
  const client = useQueryClient();
  const companyId = useBatchesCompanyId();
  return () => client.invalidateQueries({ queryKey: financeKeys.all(companyId) });
}

export function useCreateBatch() {
  const store = useStoreDetail();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: (input: CreateBatchInput) => createBatch(input),
    onSuccess: (detail) => { store(detail); void invalidateFinance(); },
  });
}

export function useEditBatchItems() {
  const store = useStoreDetail();
  return useMutation({
    mutationFn: (input: { id: string; items: BatchItemInput[]; scheduledFor?: string }) => editBatchItems(input.id, { items: input.items, ...(input.scheduledFor ? { scheduledFor: input.scheduledFor } : {}) }),
    onSuccess: store,
  });
}

export function useSubmitBatch() {
  const store = useStoreDetail();
  return useMutation({ mutationFn: (id: string) => submitBatch(id), onSuccess: store });
}

export function useApproveBatch() {
  const store = useStoreDetail();
  return useMutation({ mutationFn: (input: { id: string; itemsHash: string }) => approveBatch(input.id, { itemsHash: input.itemsHash }), onSuccess: store });
}

export function useRejectBatch() {
  const store = useStoreDetail();
  return useMutation({ mutationFn: (input: { id: string; reason: string; itemsHash: string }) => rejectBatch(input.id, { reason: input.reason, itemsHash: input.itemsHash }), onSuccess: store });
}

export function useSendBatch() {
  const store = useStoreDetail();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: (id: string) => sendBatch(id),
    onSuccess: (result) => { store(result.detail); void invalidateFinance(); },
  });
}

export function useCancelBatch() {
  const store = useStoreDetail();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: (input: { id: string; reason: string }) => cancelBatch(input.id, input.reason),
    onSuccess: (detail) => { store(detail); void invalidateFinance(); },
  });
}

export function useResolveItem() {
  const store = useStoreDetail();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: (input: { id: string; line: number } & ResolveItemInput) => resolveBatchItem(input.id, input.line, { outcome: input.outcome, reason: input.reason, ...(input.providerPaymentId ? { providerPaymentId: input.providerPaymentId } : {}) }),
    onSuccess: (detail) => { store(detail); void invalidateFinance(); },
  });
}

/** F3-FIX16: "Cancelar pagamento agendado" (o lote volta com o item cancelado; a conta a pagar fica livre). */
export function useCancelScheduledItem() {
  const store = useStoreDetail();
  const invalidateFinance = useInvalidateFinance();
  return useMutation({
    mutationFn: (input: { id: string; line: number; reason: string }) => cancelScheduledBatchItem(input.id, input.line, input.reason),
    onSuccess: (detail) => { store(detail); void invalidateFinance(); },
  });
}

/* ---------------------------------- DDA ---------------------------------- */

export function useDda(status: DdaStatus | "", enabled = true) {
  const companyId = useBatchesCompanyId();
  return useQuery({
    queryKey: batchKeys.dda(companyId, status),
    queryFn: () => listDda(status),
    placeholderData: keepWithinCompany(companyId),
    enabled,
    retry: false,
  });
}

function useInvalidateDda() {
  const client = useQueryClient();
  const companyId = useBatchesCompanyId();
  const invalidateFinance = useInvalidateFinance();
  return (touchesTitles: boolean) => {
    void client.invalidateQueries({ queryKey: batchKeys.ddaAll(companyId) });
    if (touchesTitles) void invalidateFinance();
  };
}

export function useSyncDda() {
  const invalidate = useInvalidateDda();
  return useMutation({ mutationFn: syncDda, onSuccess: () => invalidate(false) });
}

export function useLaunchDda() {
  const invalidate = useInvalidateDda();
  return useMutation({ mutationFn: (input: { id: string } & LaunchDdaInput) => launchDda(input.id, { categoryId: input.categoryId, ...(input.costCenterId ? { costCenterId: input.costCenterId } : {}), ...(input.description ? { description: input.description } : {}) }), onSuccess: () => invalidate(true) });
}

export function useLinkDda() {
  const invalidate = useInvalidateDda();
  return useMutation({ mutationFn: (input: { id: string; installmentId: string }) => linkDda(input.id, input.installmentId), onSuccess: () => invalidate(true) });
}

export function useIgnoreDda() {
  const invalidate = useInvalidateDda();
  return useMutation({ mutationFn: (input: { id: string; reason: string }) => ignoreDda(input.id, input.reason), onSuccess: () => invalidate(false) });
}
