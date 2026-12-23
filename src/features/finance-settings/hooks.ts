import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext } from "react";

import { TenantContext } from "@/contexts/tenant-context";
import { financeKeys } from "@/features/finance/keys";
import { keepWithinCompany } from "@/features/keep-within-company";
import { CompanySettingsApiClient } from "@/services/company-settings.service";

import {
  createCategory,
  createCostCenter,
  deactivateCategory,
  deactivateCostCenter,
  getApprovalPolicies,
  getDunningPolicy,
  getLegacyReport,
  getManualCollection,
  getSettings,
  getWhatsappConsent,
  listBankAccountOptions,
  listCategories,
  listCostCenters,
  putApprovalPolicies,
  putDunningPolicy,
  reactivateCostCenter,
  updateCategory,
  updateCostCenter,
  updateSettings,
  type ApprovalPolicy,
  type CategoryBody,
  type DunningPolicy,
  type FinanceSettingsPatch,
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

export function useWhatsappConsent() {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: financeSettingsKeys.whatsappConsent(companyId), queryFn: getWhatsappConsent, placeholderData: keepWithinCompany(companyId) });
}

export function useManualCollection(enabled: boolean) {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({ queryKey: financeSettingsKeys.manualCollection(companyId), queryFn: getManualCollection, enabled, placeholderData: keepWithinCompany(companyId) });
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
 */
export function useCompanyTimezone(enabled: boolean) {
  const companyId = useFinanceSettingsCompanyId();
  return useQuery({
    queryKey: financeSettingsKeys.timezone(companyId),
    queryFn: async () => (await CompanySettingsApiClient.get(companyId)).businessTimezone ?? null,
    enabled: enabled && companyId !== "",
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

export function useCreateCategory() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (body: CategoryBody & { name: string; idempotencyKey: string }) => createCategory(body),
    onSuccess: () => refresh("categories"),
  });
}

export function useUpdateCategory() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: CategoryBody }) => updateCategory(id, body),
    onSuccess: () => refresh("categories"),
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

export function useSaveDunningPolicy() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (policy: DunningPolicy) => putDunningPolicy(policy), onSuccess: () => refresh("dunning") });
}

export function useSaveApprovalPolicies() {
  const refresh = useRefresh();
  return useMutation({ mutationFn: (policies: ApprovalPolicy[]) => putApprovalPolicies(policies), onSuccess: () => refresh("approvals") });
}
