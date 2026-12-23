import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useMemo } from "react";

import { TenantContext } from "@/contexts/tenant-context";
import { useAccess } from "@/features/access/useAccess";
import { keepWithinCompany } from "@/features/keep-within-company";
import { createIdempotencyKeeper, type IdempotencyKeeper } from "@/lib/idempotency";

import {
  applySuggestionRequest,
  changeRuleAction,
  confirmBatch,
  confirmReconciliation,
  createTitleFromLine,
  deactivateRule,
  discardStatementPdf,
  getReconciliationSummary,
  getStatementPdf,
  ignoreLine,
  listBankAccountOptions,
  listCategoryOptions,
  listOpenTitles,
  listReconciliationLines,
  listRules,
  listStatementImports,
  listStatementPdfs,
  reconcileTransfer,
  reviewStatementPdf,
  undoReconciliation,
  type Direction,
  type LineStatus,
  type OpenTitle,
  type ReconciliationLine,
  type Suggestion,
} from "./api";
import { reconciliationKeys } from "./keys";

export const RECONCILIATION_PAGE_SIZE = 50;

/** Empresa ativa (chave do cache). Fora do provedor (testes isolados) vale "". */
export function useReconciliationCompanyId(): string {
  return useContext(TenantContext)?.tenant?.company?.id ?? "";
}

/** Recurso que libera os títulos da direção (o servidor responde 403 sem ele). */
export const titleResource = (direction: Direction) => (direction === "receber" ? "finance_receivables" : "finance_payables");

/** FIX-J2: as leituras de outros cadastros só saem para quem vê aquele cadastro. */
export function useBankAccountOptions() {
  const companyId = useReconciliationCompanyId();
  const { can } = useAccess();
  return useQuery({ queryKey: reconciliationKeys.accounts(companyId), queryFn: listBankAccountOptions, enabled: can("bank_accounts") });
}

/** As categorias abrem para quem vê contas a receber, a pagar ou as configurações do financeiro. */
export function useCanSeeCategories(): boolean {
  const { can } = useAccess();
  return can("finance_receivables") || can("finance_payables") || can("finance_setup");
}

export function useCategoryOptions(enabled = true) {
  const companyId = useReconciliationCompanyId();
  const allowed = useCanSeeCategories();
  return useQuery({ queryKey: reconciliationKeys.categories(companyId), queryFn: listCategoryOptions, enabled: enabled && allowed, staleTime: 60_000 });
}


export function useReconciliationLines(bankAccountId: string, status: LineStatus, page: number) {
  const companyId = useReconciliationCompanyId();
  return useQuery({
    queryKey: reconciliationKeys.lines(companyId, bankAccountId, status, page),
    queryFn: () => listReconciliationLines({ bankAccountId, status, page, pageSize: RECONCILIATION_PAGE_SIZE }),
    enabled: Boolean(bankAccountId),
    placeholderData: keepWithinCompany(companyId),
  });
}

export function useReconciliationSummary(bankAccountId: string) {
  const companyId = useReconciliationCompanyId();
  return useQuery({
    queryKey: reconciliationKeys.summary(companyId, bankAccountId),
    queryFn: () => getReconciliationSummary(bankAccountId),
    enabled: Boolean(bankAccountId),
  });
}

export function useRules(enabled = true) {
  const companyId = useReconciliationCompanyId();
  return useQuery({ queryKey: reconciliationKeys.rules(companyId), queryFn: listRules, enabled });
}

/**
 * Parcelas em aberto (abertas e parciais) de uma direção, por id: explica a sugestão ("Boleto da Maria, venc. 05/12").
 * Sem a lista (sem permissão no financeiro, erro) a sugestão continua com o texto do servidor.
 */
export function useOpenInstallments(direction: Direction | null) {
  const companyId = useReconciliationCompanyId();
  const { can } = useAccess();
  const enabled = direction !== null && can(titleResource(direction));
  const open = useQuery({
    queryKey: reconciliationKeys.openTitles(companyId, direction ?? "receber", "aberta", ""),
    queryFn: () => listOpenTitles({ direction: direction as Direction, status: "aberta" }),
    enabled,
    staleTime: 30_000,
  });
  const partial = useQuery({
    queryKey: reconciliationKeys.openTitles(companyId, direction ?? "receber", "parcial", ""),
    queryFn: () => listOpenTitles({ direction: direction as Direction, status: "parcial" }),
    enabled,
    staleTime: 30_000,
  });
  return useMemo(() => {
    const map = new Map<string, OpenTitle>();
    for (const row of [...(open.data ?? []), ...(partial.data ?? [])]) map.set(row.installmentId, row);
    return map;
  }, [open.data, partial.data]);
}

export function useOpenTitleSearch(direction: Direction, q: string, enabled: boolean) {
  const companyId = useReconciliationCompanyId();
  const { can } = useAccess();
  return useQuery({
    queryKey: reconciliationKeys.openTitles(companyId, direction, "busca", q),
    queryFn: async () => {
      const [open, partial] = await Promise.all([
        listOpenTitles({ direction, status: "aberta", q: q || undefined, pageSize: 50 }),
        listOpenTitles({ direction, status: "parcial", q: q || undefined, pageSize: 50 }),
      ]);
      return [...open, ...partial].sort((left, right) => (left.dueDate < right.dueDate ? -1 : left.dueDate > right.dueDate ? 1 : 0));
    },
    enabled: enabled && can(titleResource(direction)),
  });
}

export function useStatementImports(bankAccountId: string, enabled = true) {
  const companyId = useReconciliationCompanyId();
  return useQuery({
    queryKey: reconciliationKeys.imports(companyId, bankAccountId),
    queryFn: () => listStatementImports(bankAccountId),
    enabled: enabled && Boolean(bankAccountId),
  });
}

export function useStatementPdfs(bankAccountId: string) {
  const companyId = useReconciliationCompanyId();
  return useQuery({
    queryKey: reconciliationKeys.pdfBatches(companyId, bankAccountId),
    queryFn: () => listStatementPdfs(bankAccountId),
    enabled: Boolean(bankAccountId),
  });
}

export function useStatementPdf(bankAccountId: string, batchId: string) {
  const companyId = useReconciliationCompanyId();
  return useQuery({
    queryKey: reconciliationKeys.pdfBatch(companyId, bankAccountId, batchId),
    queryFn: () => getStatementPdf(bankAccountId, batchId),
    enabled: Boolean(bankAccountId && batchId),
  });
}

/**
 * Mutação que, ao dar certo, refaz as listas, o resumo e as regras da empresa. F3-J2: `refetchType: "all"` também
 * refaz as listas das abas fechadas — o app desliga `refetchOnMount`, então só marcar como velha deixava "A conciliar"
 * sem a linha desfeita ao voltar da aba "Conciliadas".
 */
function useReconciliationMutation<TVars, TData>(run: (vars: TVars) => Promise<TData>) {
  const client = useQueryClient();
  const companyId = useReconciliationCompanyId();
  return useMutation({
    mutationFn: run,
    onSuccess: () => client.invalidateQueries({ queryKey: reconciliationKeys.all(companyId), refetchType: "all" }),
  });
}

export const useApplySuggestionMutation = () =>
  useReconciliationMutation((vars: { line: Pick<ReconciliationLine, "id">; suggestion: Suggestion; idempotencyKey: string }) =>
    applySuggestionRequest(vars.line, vars.suggestion, vars.idempotencyKey));
export const useConfirmMutation = () => useReconciliationMutation(confirmReconciliation);
export const useCreateTitleMutation = () => useReconciliationMutation(createTitleFromLine);
export const useTransferMutation = () => useReconciliationMutation(reconcileTransfer);
export const useIgnoreMutation = () => useReconciliationMutation(ignoreLine);
export const useBatchMutation = () => useReconciliationMutation(confirmBatch);
export const useUndoMutation = () => useReconciliationMutation((vars: { id: string; reason: string }) => undoReconciliation(vars.id, vars.reason));
export const useChangeRuleMutation = () => useReconciliationMutation((vars: { id: string; action: "sugerir" | "conciliar_automatico" }) => changeRuleAction(vars.id, vars.action));
export const useDeactivateRuleMutation = () => useReconciliationMutation(deactivateRule);
export const useReviewPdfMutation = (bankAccountId: string, batchId: string) =>
  useReconciliationMutation((body: Parameters<typeof reviewStatementPdf>[2]) => reviewStatementPdf(bankAccountId, batchId, body));
export const useDiscardPdfMutation = (bankAccountId: string, batchId: string) =>
  useReconciliationMutation(() => discardStatementPdf(bankAccountId, batchId));

/** Uma chave de idempotência por operação (muda só quando a operação muda; reinicia depois do sucesso). */
export function useIdempotencyKeeper(prefix: string): IdempotencyKeeper {
  return useMemo(() => createIdempotencyKeeper(prefix), [prefix]);
}
