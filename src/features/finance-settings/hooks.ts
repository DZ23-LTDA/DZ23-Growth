import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext } from "react";

import { TenantContext } from "@/contexts/tenant-context";
import { bankingKeys } from "@/features/banking/keys";
import { reportsKeys as financeReportsKeys } from "@/features/finance-reports/keys";
import { financeKeys } from "@/features/finance/keys";
import { homeKeys } from "@/features/home/keys";
import { keepWithinCompany } from "@/features/keep-within-company";
import { reportsKeys } from "@/features/reports/keys";
import { useSignedOut } from "@/hooks/useSignedOut";
import { CompanySettingsApiClient } from "@/services/company-settings.service";
import { queryKeys } from "@/services/queryKeys";

import {
  changePeriod,
  chargeUncollectedTaxes,
  createCategory,
  createCostCenter,
  deactivateCategory,
  deactivateCostCenter,
  findUncollectedTaxes,
  fixCancelledReturns,
  getApprovalPolicies,
  getCancelledReturns,
  getDunningPolicy,
  getLegacyReport,
  getPeriodLock,
  getSettings,
  listBankAccountOptions,
  listCategories,
  listCostCenters,
  listLateFacts,
  previewPeriod,
  putApprovalPolicies,
  putDunningPolicy,
  reactivateCostCenter,
  resolveLateFact,
  updateCategory,
  updateCostCenter,
  updateSettings,
  type ApprovalPolicy,
  type CategoryBody,
  type FinanceSettingsPatch,
  type PeriodAction,
  type PeriodChange,
  type SavedDunningPolicy,
} from "./api";
import { financeSettingsKeys } from "./keys";

/** Empresa ativa (chave do cache). Fora do provedor (testes isolados) vale "". */
export function useFinanceSettingsCompanyId(): string {
  return useContext(TenantContext)?.tenant?.company?.id ?? "";
}

export function useCompanyName(): string {
  return useContext(TenantContext)?.tenant?.company?.name ?? "";
}

export function useCategories() {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: financeSettingsKeys.categories(companyId), queryFn: listCategories, placeholderData: keepWithinCompany(companyId) });
}

export function useCostCenters() {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: financeSettingsKeys.costCenters(companyId), queryFn: listCostCenters, placeholderData: keepWithinCompany(companyId) });
}

export function useFinanceDefaults() {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: financeSettingsKeys.settings(companyId), queryFn: getSettings, placeholderData: keepWithinCompany(companyId) });
}

export function useAccountOptions(enabled: boolean) {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: financeSettingsKeys.accounts(companyId), queryFn: listBankAccountOptions, enabled });
}

export function useDunningPolicy() {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: financeSettingsKeys.dunning(companyId), queryFn: getDunningPolicy, placeholderData: keepWithinCompany(companyId) });
}

export function useApprovalPolicies() {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: financeSettingsKeys.approvals(companyId), queryFn: getApprovalPolicies, placeholderData: keepWithinCompany(companyId) });
}

export function useLegacyReport(enabled: boolean) {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: financeSettingsKeys.legacy(companyId), queryFn: getLegacyReport, enabled, staleTime: 5 * 60_000 });
}

/**
 * Fuso da empresa (só leitura). A rota `GET /api/companies/:id/settings` é de qualquer membro (só o `PATCH` pede
 * `settings.edit`), então quem chama pode passar `enabled = true` sem checar permissão. Erro ou resposta sem fuso
 * deixam `data` vazio: quem chama cai no texto genérico (régua) ou em Brasília (relatórios, saúde do cliente).
 * Depois de sair não pergunta nada: esta leitura fica no provedor do app inteiro (J2-D2).
 */
export function useCompanyTimezone(enabled: boolean) {
  const companyId = useFinanceSettingsCompanyId();
  const signedOut = useSignedOut();
  return useQuery({
    queryKey: financeSettingsKeys.timezone(companyId),
    queryFn: () => CompanySettingsApiClient.get(companyId),
    select: (settings) => settings.businessTimezone ?? null,
    enabled: enabled && companyId !== "" && !signedOut,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** Depois de gravar, as listas das outras telas do financeiro (formulário do título, etc.) também se refazem. */
function useRefresh() {
  const client = useQueryClient();
  const companyId = useFinanceSettingsCompanyId();
  return (part: "categories" | "cost-centers" | "settings" | "dunning" | "approvals") => {
    const own = {
      categories: financeSettingsKeys.categories(companyId),
      "cost-centers": financeSettingsKeys.costCenters(companyId),
      settings: financeSettingsKeys.settings(companyId),
      dunning: financeSettingsKeys.dunning(companyId),
      approvals: financeSettingsKeys.approvals(companyId),
    }[part];
    void client.invalidateQueries({ queryKey: own });
    const shared = { categories: financeKeys.categories, "cost-centers": financeKeys.costCenters, settings: financeKeys.settings }[part as "categories" | "cost-centers" | "settings"];
    if (shared) void client.invalidateQueries({ queryKey: shared(companyId) });
  };
}

/** R27 DIN-1: tudo o que mostra número do financeiro (títulos, saldos, DRE, relatórios, Início) e a situação do fechamento. */
function useRefreshNumbers() {
  const client = useQueryClient();
  const companyId = useFinanceSettingsCompanyId();
  return () => Promise.all([financeSettingsKeys.period, financeKeys.all, financeReportsKeys.all, reportsKeys.all, homeKeys.all, bankingKeys.all, queryKeys.dashboard]
    .map((key) => client.invalidateQueries({ queryKey: key(companyId) })));
}

export function useCreateCategory() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (body: CategoryBody & { name: string; idempotencyKey: string }) => createCategory(body),
    onSuccess: () => refresh("categories"),
  });
}

export function useUpdateCategory() {
  const refresh = useRefresh();
  const refreshNumbers = useRefreshNumbers();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: CategoryBody }) => updateCategory(id, body),
    onSuccess: (_saved, { body }) => {
      refresh("categories");
      if (body.dreGroup !== undefined) void refreshNumbers();
    },
  });
}

export function useDeactivateCategory() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (id: string) => deactivateCategory(id), onSuccess: () => refresh("categories") });
}

export function useReactivateCategory() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (id: string) => updateCategory(id, { active: true }), onSuccess: () => refresh("categories") });
}

export function useCreateCostCenter() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (body: { name: string; code: string | null; idempotencyKey: string }) => createCostCenter(body),
    onSuccess: () => refresh("cost-centers"),
  });
}

export function useUpdateCostCenter() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: { name?: string; code?: string | null } }) => updateCostCenter(id, body),
    onSuccess: () => refresh("cost-centers"),
  });
}

export function useToggleCostCenter() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) => (active ? reactivateCostCenter(id) : deactivateCostCenter(id)),
    onSuccess: () => refresh("cost-centers"),
  });
}

export function useSaveDefaults() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (patch: FinanceSettingsPatch) => updateSettings(patch), onSuccess: () => refresh("settings") });
}

/** FIX-REV-E: a régua gravada (com a versão nova) entra no cache antes de a tela voltar a ler dele. */
export function useSaveDunningPolicy() {
  const client = useQueryClient();
  const companyId = useFinanceSettingsCompanyId();
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (policy: SavedDunningPolicy) => putDunningPolicy(policy),
    onSuccess: (saved) => {
      client.setQueryData(financeSettingsKeys.dunning(companyId), saved);
      refresh("dunning");
    },
  });
}

/** Relê do servidor (nunca do cache) depois de um 409. */
export function useReloadDunningPolicy() {
  const client = useQueryClient();
  const companyId = useFinanceSettingsCompanyId();
  return () => client.fetchQuery({ queryKey: financeSettingsKeys.dunning(companyId), queryFn: getDunningPolicy, staleTime: 0 });
}

export function useSaveApprovalPolicies() {
  const client = useQueryClient();
  const companyId = useFinanceSettingsCompanyId();
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ policies, version }: { policies: ApprovalPolicy[]; version?: string }) => putApprovalPolicies(policies, version),
    onSuccess: (saved) => {
      client.setQueryData(financeSettingsKeys.approvals(companyId), saved);
      refresh("approvals");
    },
  });
}

/** Relê do servidor (nunca do cache) depois de um 409. */
export function useReloadApprovalPolicies() {
  const client = useQueryClient();
  const companyId = useFinanceSettingsCompanyId();
  return () => client.fetchQuery({ queryKey: financeSettingsKeys.approvals(companyId), queryFn: getApprovalPolicies, staleTime: 0 });
}

/* R27 DIN-1: fechar o mês */

export function usePeriodLock(enabled = true) {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: [...financeSettingsKeys.period(companyId), "state"], queryFn: getPeriodLock, enabled });
}

/** Prévia sempre nova ao abrir o painel ou trocar o mês. */
export function usePeriodPreview(action: PeriodAction | null, closedThrough: string | null | undefined) {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({
    queryKey: [...financeSettingsKeys.period(companyId), "preview", action, closedThrough],
    queryFn: () => previewPeriod(action!, closedThrough ?? null),
    enabled: action !== null && closedThrough !== undefined,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

export function useLateFacts(page: number, pageSize: number) {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: [...financeSettingsKeys.period(companyId), "late-facts", page, pageSize], queryFn: () => listLateFacts(page, pageSize) });
}

export function useChangePeriod() {
  const refreshNumbers = useRefreshNumbers();
  return useMutation({
    mutationFn: ({ action, body }: { action: PeriodAction; body: PeriodChange }) => changePeriod(action, body),
    onSuccess: refreshNumbers,
  });
}

/** Notas de devolução canceladas que ainda pesam no financeiro (só para quem aprova). */
export function useCancelledReturns(enabled: boolean) {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: [...financeSettingsKeys.period(companyId), "cancelled-returns"], queryFn: getCancelledReturns, enabled, staleTime: 0 });
}

/** Com ou sem sucesso, a prévia e as pendências são lidas de novo. */
export function useFixCancelledReturns() {
  const refreshNumbers = useRefreshNumbers();
  return useMutation({
    mutationFn: (previewHash: string) => fixCancelledReturns(previewHash),
    onSettled: refreshNumbers,
  });
}

/** R27 (PEND-146): só procura quando a pessoa pede (`enabled`). */
export function useUncollectedTaxes(after: string | null, enabled: boolean) {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: [...financeSettingsKeys.period(companyId), "uncollected-taxes", after], queryFn: () => findUncollectedTaxes(after), enabled, staleTime: 0 });
}

/** Com ou sem sucesso, a prévia é lida de novo. */
export function useChargeUncollectedTaxes() {
  const refreshNumbers = useRefreshNumbers();
  return useMutation({ mutationFn: chargeUncollectedTaxes, onSettled: refreshNumbers });
}

export function useResolveLateFact() {
  const client = useQueryClient();
  const companyId = useFinanceSettingsCompanyId();
  return useMutation({
    mutationFn: ({ id, note }: { id: string; note: string }) => resolveLateFact(id, note),
    onSuccess: () => client.invalidateQueries({ queryKey: [...financeSettingsKeys.period(companyId), "late-facts"] }),
  });
}
