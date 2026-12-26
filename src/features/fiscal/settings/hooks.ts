import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";

import { keepWithinCompany } from "@/features/keep-within-company";


import { useFiscalCompanyId } from "../hooks";
import { fiscalKeys } from "../keys";

import {
  activate,
  changeRegime,
  createEstablishment,
  disableAutoIssue,
  enableAutoIssue,
  getAutoIssue,
  getCertificateView,
  getDeliverySettings,
  getFiscalProfile,
  getIcmsBase,
  getReleaseStatus,
  installDefaultRules,
  listAutoIssuePendings,
  listCompanyTaxRules,
  listOperationRules,
  listSettingsEstablishments,
  previewActivation,
  previewAutoIssue,
  putDeliverySettings,
  removeCertificate,
  resolveAutoIssuePending,
  saveIcmsBase,
  saveOperationRule,
  updateEstablishment,
  validateCompanyTaxRule,
  type ActivationInput,
  type AutoIssuePendingsQuery,
  type AutoIssueScope,
  type EstablishmentInput,
  type IbsCbsRegime,
  type OperationRuleSave,
  type RegimeChange,
} from "./api";

/** Refaz tudo o que a área fiscal lê depois de uma configuração mudar (lista de pendências, abas, simulador). */
export function useRefreshFiscalSetup() {
  const companyId = useFiscalCompanyId();
  const client = useQueryClient();
  return useCallback(() => {
    void client.invalidateQueries({ queryKey: ["fiscal", companyId] });
  }, [client, companyId]);
}

export function useSettingsEstablishments() {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: fiscalKeys.settingsEstablishments(companyId), queryFn: listSettingsEstablishments, retry: false });
}

export function useCertificateView(establishmentId: string) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: fiscalKeys.certificateView(companyId, establishmentId), queryFn: () => getCertificateView(establishmentId), retry: false, enabled: establishmentId !== "" });
}

/**
 * `on` é o dia da consulta (o servidor exige). FUSO-TELAS: sem dia ("" = fuso ainda não lido ou com erro) a consulta fica
 * desligada, nunca vai com um dia chutado. Na virada do dia a tela mantém a resposta anterior até a nova chegar (o formulário
 * aberto não some com o que a pessoa digitou).
 */
export function useFiscalProfile(establishmentId: string, on: string) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: fiscalKeys.profile(companyId, establishmentId, on),
    queryFn: () => getFiscalProfile(establishmentId, on),
    retry: false,
    enabled: establishmentId !== "" && on !== "",
    placeholderData: keepWithinCompany(companyId),
  });
}

/** Estado da trava de emissão na data (`option`: "e se", antes de gravar). */
export function useReleaseStatus(establishmentId: string, on: string, option: IbsCbsRegime | null) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: fiscalKeys.releaseStatus(companyId, establishmentId, on, option), queryFn: () => getReleaseStatus(establishmentId, on, option), retry: false, enabled: establishmentId !== "" });
}

export function useOperationRulesList(on: string) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: fiscalKeys.operationRules(companyId, on),
    queryFn: () => listOperationRules(on),
    retry: false,
    enabled: on !== "",
    placeholderData: keepWithinCompany(companyId),
  });
}

export function useDeliverySettings(establishmentId: string, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: fiscalKeys.deliverySettings(companyId, establishmentId), queryFn: () => getDeliverySettings(establishmentId), retry: false, enabled: enabled && establishmentId !== "" });
}

export function useCreateEstablishment() {
  const refresh = useRefreshFiscalSetup();
  return useMutation({
    mutationFn: (input: { data: EstablishmentInput; idempotencyKey: string }) => createEstablishment(input.data, input.idempotencyKey),
    onSuccess: refresh,
  });
}

export function useUpdateEstablishment() {
  const refresh = useRefreshFiscalSetup();
  return useMutation({
    mutationFn: (input: { id: string; data: Partial<EstablishmentInput> }) => updateEstablishment(input.id, input.data),
    onSuccess: refresh,
  });
}

export function useChangeRegime(establishmentId: string) {
  const refresh = useRefreshFiscalSetup();
  return useMutation({
    mutationFn: (input: { data: RegimeChange; idempotencyKey: string }) => changeRegime(establishmentId, input.data, input.idempotencyKey),
    onSuccess: refresh,
  });
}

export function useActivationPreview(establishmentId: string) {
  return useMutation({ mutationFn: (input: ActivationInput) => previewActivation(establishmentId, input) });
}

export function useActivate(establishmentId: string) {
  const refresh = useRefreshFiscalSetup();
  return useMutation({
    mutationFn: (input: { data: ActivationInput & { previewHash: string }; idempotencyKey: string }) => activate(establishmentId, input.data, input.idempotencyKey),
    onSuccess: refresh,
  });
}

export function useInstallDefaultRules() {
  const refresh = useRefreshFiscalSetup();
  return useMutation({ mutationFn: installDefaultRules, onSuccess: refresh });
}

export function useSaveOperationRule() {
  const refresh = useRefreshFiscalSetup();
  return useMutation({
    mutationFn: (input: { data: OperationRuleSave; idempotencyKey: string }) => saveOperationRule(input.data, input.idempotencyKey),
    onSuccess: refresh,
  });
}

export function usePutDeliverySettings(establishmentId: string) {
  const refresh = useRefreshFiscalSetup();
  return useMutation({
    mutationFn: (input: { autoSendCustomer: boolean; autoSendAccountant: boolean; accountantEmail: string | null }) => putDeliverySettings(establishmentId, input),
    onSuccess: refresh,
  });
}

export function useAutoIssue(establishmentId: string, enabled = true) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: fiscalKeys.autoIssue(companyId, establishmentId), queryFn: () => getAutoIssue(establishmentId), retry: false, enabled: enabled && establishmentId !== "" });
}

/** Pendências da emissão automática (`enabled` falso = sem acesso: não pergunta nada). */
export function useAutoIssuePendings(query: AutoIssuePendingsQuery, enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: fiscalKeys.autoIssuePendings(companyId, query), queryFn: () => listAutoIssuePendings(query), retry: false, enabled });
}

export function usePreviewAutoIssue(establishmentId: string) {
  return useMutation({ mutationFn: (scope: AutoIssueScope) => previewAutoIssue(establishmentId, scope) });
}

export function useEnableAutoIssue(establishmentId: string) {
  const refresh = useRefreshFiscalSetup();
  return useMutation({
    mutationFn: (input: Parameters<typeof enableAutoIssue>[1]) => enableAutoIssue(establishmentId, input),
    onSuccess: refresh,
  });
}

export function useDisableAutoIssue(establishmentId: string) {
  const refresh = useRefreshFiscalSetup();
  return useMutation({ mutationFn: () => disableAutoIssue(establishmentId), onSuccess: refresh });
}

export function useResolveAutoIssuePending() {
  const refresh = useRefreshFiscalSetup();
  return useMutation({
    mutationFn: (input: { id: string; resolution: string }) => resolveAutoIssuePending(input.id, input.resolution),
    onSuccess: refresh,
  });
}

export function useRemoveCertificate(establishmentId: string) {
  const refresh = useRefreshFiscalSetup();
  return useMutation({ mutationFn: () => removeCertificate(establishmentId), onSuccess: refresh });
}

export function useCompanyTaxRules() {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: fiscalKeys.companyTaxRules(companyId), queryFn: listCompanyTaxRules, retry: false });
}

export function useIcmsBase() {
  const companyId = useFiscalCompanyId();
  return useQuery({ queryKey: fiscalKeys.icmsBase(companyId), queryFn: getIcmsBase, retry: false });
}

export function useSaveIcmsBase() {
  const refresh = useRefreshFiscalSetup();
  return useMutation({ mutationFn: saveIcmsBase, onSuccess: refresh });
}

export function useValidateTaxRule() {
  const refresh = useRefreshFiscalSetup();
  return useMutation({
    mutationFn: (input: { ruleId: string; expectedVersion: number }) => validateCompanyTaxRule(input.ruleId, input.expectedVersion),
    onSuccess: refresh,
  });
}