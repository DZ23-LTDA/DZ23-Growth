import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext } from "react";

import { TenantContext } from "@/contexts/tenant-context";
import { useAccess } from "@/features/access/useAccess";
import { useParty } from "@/features/parties/hooks";
import { keepWithinCompany } from "@/features/keep-within-company";

import {
  cancelInstallments,
  changeRecurrence,
  cloneDocument,
  createCharge,
  createDocument,
  createRecurrence,
  deleteAttachment,
  getAmountDue,
  getDocument,
  getFinanceSettings,
  getInstallmentDunning,
  listBankAccounts,
  listCategories,
  listCostCenters,
  listInstallmentCharges,
  listRecurrences,
  listTitles,
  renegotiate,
  rescheduleInstallment,
  reverseSettlement,
  searchParties,
  settleInstallment,
  suggestCategory,
  updateDocument,
  uploadAttachment,
  type CreateDocumentBody,
  type CreateRecurrenceBody,
  type FinanceDirection,
  type RenegotiateBody,
  type SettleBody,
  type TitleListParams,
  type UpdateDocumentBody,
} from "./api";
import { financeKeys } from "./keys";

/** Empresa ativa (chave do cache). Fora do provedor (testes isolados) vale "". */
export function useFinanceCompanyId(): string {
  return useContext(TenantContext)?.tenant?.company?.id ?? "";
}


export function useTitles(params: TitleListParams, enabled = true) {
  const companyId = useFinanceCompanyId();
  return useQuery({
    queryKey: financeKeys.titlesList(companyId, params),
    queryFn: () => listTitles(params),
    placeholderData: keepWithinCompany(companyId),
    enabled,
  });
}

export function useDocument(id: string | null) {
  const companyId = useFinanceCompanyId();
  return useQuery({
    queryKey: financeKeys.document(companyId, id ?? ""),
    queryFn: () => getDocument(id as string),
    enabled: Boolean(id),
  });
}

/** O servidor calcula multa, juros e desconto da parcela na data (calendário bancário, fuso da empresa). */
export function useAmountDue(installmentId: string | null, payDate: string, enabled = true) {
  const companyId = useFinanceCompanyId();
  return useQuery({
    queryKey: financeKeys.amountDue(companyId, installmentId ?? "", payDate),
    queryFn: () => getAmountDue(installmentId as string, payDate),
    enabled: Boolean(installmentId) && /^\d{4}-\d{2}-\d{2}$/u.test(payDate) && enabled,
    staleTime: 0,
    gcTime: 0,
  });
}

/** Várias parcelas de uma vez ("Marcar como pago" com seleção): o servidor calcula cada uma na mesma data. */
export function useAmountDueMany(installmentIds: readonly string[], payDate: string) {
  const companyId = useFinanceCompanyId();
  const valid = /^\d{4}-\d{2}-\d{2}$/u.test(payDate);
  return useQueries({
    queries: installmentIds.map((installmentId) => ({
      queryKey: financeKeys.amountDue(companyId, installmentId, payDate),
      queryFn: () => getAmountDue(installmentId, payDate),
      enabled: valid,
      staleTime: 0,
      gcTime: 0,
    })),
  });
}

export function useCategories(options: { enabled?: boolean } = {}) {
  const companyId = useFinanceCompanyId();
  return useQuery({ queryKey: financeKeys.categories(companyId), queryFn: listCategories, staleTime: 60_000, enabled: options.enabled ?? true });
}

export function useCostCenters() {
  const companyId = useFinanceCompanyId();
  return useQuery({ queryKey: financeKeys.costCenters(companyId), queryFn: listCostCenters, staleTime: 60_000 });
}

/** FIX-J2: quem não vê contas bancárias não pede a lista (403); a tela mostra o motivo no lugar do campo. */
export function useBankAccounts() {
  const companyId = useFinanceCompanyId();
  const { can } = useAccess();
  return useQuery({ queryKey: financeKeys.bankAccounts(companyId), queryFn: listBankAccounts, staleTime: 60_000, enabled: can("bank_accounts") });
}

/** Pessoa do título. FIX-J2: só para quem vê clientes ou fornecedores (a rota aceita qualquer um dos dois). */
export function useTitleParty(id: string | null) {
  const { can } = useAccess();
  return useParty(can("customers") || can("suppliers") ? id : null);
}

export function useFinanceSettings() {
  const companyId = useFinanceCompanyId();
  return useQuery({ queryKey: financeKeys.settings(companyId), queryFn: getFinanceSettings, staleTime: 60_000 });
}

/** Quem se busca em cada direção: cliente na conta a receber, fornecedor na conta a pagar. */
export const partyResource = (direction: FinanceDirection) => (direction === "receber" ? "customers" : "suppliers");

/** Busca de pessoas só com 2 caracteres ou mais (e só para quem vê o cadastro dela). */
export function usePartySearch(direction: FinanceDirection, q: string) {
  const companyId = useFinanceCompanyId();
  const term = q.trim();
  const { can } = useAccess();
  return useQuery({
    queryKey: financeKeys.parties(companyId, direction, term),
    queryFn: () => searchParties(direction, term),
    enabled: can(partyResource(direction)) && term.length >= 2,
    staleTime: 30_000,
  });
}

/** Categoria mais usada com a pessoa (ou a regra de conciliação). Só sugestão: nada é gravado. */
export function useCategorySuggestion(direction: FinanceDirection, partyId: string, enabled: boolean) {
  const companyId = useFinanceCompanyId();
  return useQuery({
    queryKey: financeKeys.suggestion(companyId, direction, partyId),
    queryFn: () => suggestCategory({ direction, partyId }),
    enabled: enabled && Boolean(partyId),
    staleTime: 60_000,
    retry: false,
  });
}

/** `direction`: pede só a direção que o perfil vê (o servidor também filtra; aqui o pedido já sai certo). */
export function useRecurrences(enabled = true, direction?: FinanceDirection) {
  const companyId = useFinanceCompanyId();
  return useQuery({ queryKey: [...financeKeys.recurrences(companyId), direction ?? "todas"], queryFn: () => listRecurrences(direction), enabled });
}

export function useInstallmentCharges(installmentId: string, enabled: boolean) {
  const companyId = useFinanceCompanyId();
  return useQuery({ queryKey: financeKeys.charges(companyId, installmentId), queryFn: () => listInstallmentCharges(installmentId), enabled, retry: false });
}

export function useInstallmentDunning(installmentId: string, enabled: boolean) {
  const companyId = useFinanceCompanyId();
  return useQuery({ queryKey: financeKeys.dunning(companyId, installmentId), queryFn: () => getInstallmentDunning(installmentId), enabled, retry: false });
}

/** Depois de qualquer escrita, listas, totais e detalhes são pedidos de novo (o servidor é a verdade). */
function useRefreshFinance() {
  const client = useQueryClient();
  const companyId = useFinanceCompanyId();
  return () => client.invalidateQueries({ queryKey: financeKeys.all(companyId) });
}

export function useCreateDocument() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (body: CreateDocumentBody) => createDocument(body), onSuccess: refresh });
}

export function useUpdateDocument() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (input: { id: string; body: UpdateDocumentBody }) => updateDocument(input.id, input.body), onSuccess: refresh });
}

export function useCloneDocument() {
  return useMutation({ mutationFn: (id: string) => cloneDocument(id) });
}

export function useSettle() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (input: { installmentId: string; body: SettleBody }) => settleInstallment(input.installmentId, input.body), onSuccess: refresh });
}

export function useReverseSettlement() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (input: { settlementId: string; reason: string; idempotencyKey: string }) => reverseSettlement(input.settlementId, { reason: input.reason, idempotencyKey: input.idempotencyKey }), onSuccess: refresh });
}

export function useReschedule() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (input: { installmentId: string; dueDate: string; reason: string }) => rescheduleInstallment(input.installmentId, { dueDate: input.dueDate, reason: input.reason }), onSuccess: refresh });
}

export function useCancelInstallments() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (input: { installmentIds: string[]; reason: string }) => cancelInstallments(input), onSuccess: refresh });
}

export function useRenegotiate() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (body: RenegotiateBody) => renegotiate(body), onSuccess: refresh });
}

export function useUploadAttachment() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (input: { documentId: string; file: File }) => uploadAttachment(input.documentId, input.file), onSuccess: refresh });
}

export function useDeleteAttachment() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (input: { documentId: string; attachmentId: string }) => deleteAttachment(input.documentId, input.attachmentId), onSuccess: refresh });
}

export function useCreateCharge() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (input: { installmentId: string; kind: import("./api").ChargeKind; idempotencyKey: string }) => createCharge(input.installmentId, { kind: input.kind, idempotencyKey: input.idempotencyKey }), onSuccess: refresh });
}

export function useCreateRecurrence() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (body: CreateRecurrenceBody) => createRecurrence(body), onSuccess: refresh });
}

export function useChangeRecurrence() {
  const refresh = useRefreshFinance();
  return useMutation({ mutationFn: (input: { id: string; action: "pause" | "resume" | "end" }) => changeRecurrence(input.id, input.action), onSuccess: refresh });
}

/** Resultado da busca de pessoas no formato do `SearchPicker` (com o tipo, para o teto de multa da pessoa física). */
function pickerResults(query: ReturnType<typeof usePartySearch>) {
  return {
    data: query.data?.map((party) => ({ id: party.id, label: party.label, kind: party.kind })),
    isFetching: query.isFetching,
    isError: query.isError,
    isSuccess: query.isSuccess,
  };
}
const useCustomerResults = (term: string) => pickerResults(usePartySearch("receber", term));
const useSupplierResults = (term: string) => pickerResults(usePartySearch("pagar", term));

/** O gancho de busca do `SearchPicker` para a direção (cliente na conta a receber, fornecedor na a pagar). */
export function partyResultsHook(direction: FinanceDirection) {
  return direction === "receber" ? useCustomerResults : useSupplierResults;
}
