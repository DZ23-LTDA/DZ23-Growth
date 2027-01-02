import { useMutation, useQueries, useQuery } from "@tanstack/react-query";
import { useContext } from "react";

import { TenantContext } from "@/contexts/tenant-context";
import { useAccess } from "@/features/access/useAccess";
import { keepWithinCompany } from "@/features/keep-within-company";

import { AUTO_ISSUE_PENDING_PROBE_LIMIT, buildFiscalAlerts, type FiscalAlert } from "./alerts";
import {
  countRegimeVersions,
  getCertificateStatus,
  getFiscalModels,
  getReceivedCounters,
  getAuthorityDivergences,
  getSalesWithoutDocument,
  listEstablishments,
  listFiscalDocuments,
  requestSelectionDownload,
  type FiscalListParams,
  type FiscalSelectionLink,
} from "./api";
import { triggerDownload } from "./download";
import { fiscalKeys } from "./keys";
import { fiscalSetupLink } from "./paths";
import { listReceivedAlerts } from "./received/api";
import { receivedKeys } from "./received/keys";
import { useCompanyZone } from "@/contexts/company-zone";
import { listAutoIssuePendings } from "./settings/api";
import { BUYERS_SUMMARY, useBuyersToIdentify } from "./buyers/api";
import { YEAR_END_SUMMARY, useYearEndPending } from "./year-end/hooks";

/** Empresa ativa (chave do cache). Fora do provedor (testes isolados) vale "". */
export function useFiscalCompanyId(): string {
  return useContext(TenantContext)?.tenant?.company?.id ?? "";
}

export function useFiscalDocuments(params: FiscalListParams, options: { enabled?: boolean } = {}) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: fiscalKeys.documentsList(companyId, params),
    queryFn: () => listFiscalDocuments(params),
    placeholderData: keepWithinCompany(companyId),
    enabled: options.enabled ?? true,
  });
}

/** Só os contadores das notas (uma nota por pedido): é o que o Início e o sino leem. */
export const COUNTERS_ONLY: FiscalListParams = { limit: 1, offset: 0 };

/** F4-I7: NF-e recebidas a manifestar e a vencer em 7 dias, como o servidor conta. `enabled` falso (sem acesso) não pergunta nada. */
export function useReceivedCounters(enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: fiscalKeys.receivedCounters(companyId),
    queryFn: getReceivedCounters,
    placeholderData: keepWithinCompany(companyId),
    staleTime: 60_000,
    retry: false,
    enabled: enabled && companyId !== "",
  });
}

/** Modelos da empresa: dá as abas principais e o "Mais tipos" do ramo (DEC-63) e diz se o emissor está em simulação. */
/** `enabled` (padrão sim): F4-J2 — quem não vê as notas emitidas não pergunta os modelos (o servidor responderia 403); FIX-J2: conferido aqui. */
export function useFiscalModels(options: { enabled?: boolean } = {}) {
  const { can } = useAccess();
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: fiscalKeys.models(companyId),
    queryFn: () => getFiscalModels(),
    enabled: (options.enabled ?? true) && can("fiscal"),
    staleTime: 60_000,
    retry: false,
    // Com erro, não tenta de novo a cada montagem: a página troca de carregando para a lista e voltaria a montar sem fim.
    retryOnMount: false,
  });
}

export function useFiscalEstablishments(enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: fiscalKeys.establishments(companyId),
    queryFn: listEstablishments,
    staleTime: 60_000,
    retry: false,
    enabled,
  });
}

export interface SetupGap {
  id: string;
  text: string;
  /** Onde a pessoa resolve (a seção certa das Configurações fiscais, já no estabelecimento certo). */
  to: string;
}

const setupLink = fiscalSetupLink;

/**
 * O que falta para a empresa emitir (lista vazia = nada a configurar): emissor desligado, estabelecimento sem dados
 * fiscais, certificado A1 ausente ou vencido e regime tributário sem informar. Só lê o que o servidor diz; um erro ao
 * ler uma parte nunca vira "falta algo" (não afirmamos o que não sabemos).
 */
export function useFiscalSetupGaps(options: { enabled: boolean; canSetup: boolean }): { gaps: SetupGap[]; ready: boolean } {
  const companyId = useFiscalCompanyId();
  const models = useFiscalModels();
  const establishments = useFiscalEstablishments(options.enabled && options.canSetup);
  const active = (establishments.data ?? []).filter((item) => item.active);
  const certificates = useQueries({
    queries: active.map((item) => ({
      queryKey: fiscalKeys.certificate(companyId, item.id),
      queryFn: () => getCertificateStatus(item.id),
      retry: false,
      enabled: options.enabled && options.canSetup,
    })),
  });
  const regimes = useQueries({
    queries: active.map((item) => ({
      queryKey: fiscalKeys.regime(companyId, item.id),
      queryFn: () => countRegimeVersions(item.id),
      retry: false,
      enabled: options.enabled && options.canSetup,
    })),
  });

  const gaps: SetupGap[] = [];
  if (models.data?.provider.mode === "desligado") gaps.push({ id: "emissor", text: "Conecte o emissor de notas fiscais.", to: setupLink("emissor") });
  if (options.canSetup && establishments.isSuccess) {
    if (active.length === 0) gaps.push({ id: "estabelecimento", text: "Cadastre o estabelecimento que vai emitir (CNPJ, inscrições e endereço).", to: setupLink("estabelecimentos") });
    active.forEach((item, index) => {
      if (item.missingFiscalData.length > 0) gaps.push({ id: `dados-${item.id}`, text: `Complete os dados fiscais de ${item.name}.`, to: setupLink("estabelecimentos", item.id) });
      const certificate = certificates[index]?.data;
      if (certificate && certificate.certificate === null) gaps.push({ id: `certificado-${item.id}`, text: `Envie o certificado digital A1 de ${item.name}.`, to: setupLink("certificado", item.id) });
      else if (certificate?.expired) gaps.push({ id: `certificado-vencido-${item.id}`, text: `O certificado digital de ${item.name} está vencido. Envie um novo.`, to: setupLink("certificado", item.id) });
      if (regimes[index]?.data === 0) gaps.push({ id: `regime-${item.id}`, text: `Informe o regime tributário de ${item.name}.`, to: setupLink("regime", item.id) });
    });
  }

  const settled = (query: { isPending: boolean; fetchStatus: string }) => !query.isPending || query.fetchStatus === "idle";
  const ready = settled(models) && settled(establishments) && certificates.every(settled) && regimes.every(settled);
  return { gaps, ready };
}

/**
 * Baixa a seleção num arquivo só: o servidor confere a permissão de cada nota, monta o ZIP (XML, eventos e PDF guardados,
 * com o manifesto e o sha256 de cada arquivo) e devolve um link curto; a tela só abre o link.
 */
export function useSelectionDownload() {
  return useMutation({
    mutationFn: async (documentIds: readonly string[]): Promise<FiscalSelectionLink> => {
      const link = await requestSelectionDownload(documentIds);
      triggerDownload(link.url, "notas-fiscais-selecao.zip");
      return link;
    },
  });
}

/**
 * Pendências abertas da emissão automática: UMA chamada, com o limite máximo da rota (200) para saber o estabelecimento. FIX-O9 (c):
 * o total do aviso é o count do servidor (mesmos filtros, além do limite).
 */
const AUTO_ISSUE_PENDING_PROBE = { status: "aberta", limit: AUTO_ISSUE_PENDING_PROBE_LIMIT } as const;

function useAutoIssuePendingProbe(enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: fiscalKeys.autoIssuePendings(companyId, AUTO_ISSUE_PENDING_PROBE),
    queryFn: () => listAutoIssuePendings(AUTO_ISSUE_PENDING_PROBE),
    placeholderData: keepWithinCompany(companyId),
    staleTime: 60_000,
    retry: false,
    enabled: enabled && companyId !== "",
  });
}

/**
 * Quantos avisos de prazo das recebidas estão ativos: o `count` do servidor (uma nota por pedido, só o total interessa). Só reforça
 * o aviso das recebidas: se a rota falhar, o sino segue com os contadores e não acusa falha.
 */
function useReceivedDeadlineAlertCount(enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: receivedKeys.alerts(companyId, 1),
    queryFn: () => listReceivedAlerts(1),
    placeholderData: keepWithinCompany(companyId),
    staleTime: 60_000,
    retry: false,
    enabled: enabled && companyId !== "",
  });
}

/** F4-PEND-SRV: vendas confirmadas sem nota viva (total e as primeiras), para o aviso do sino; `from` = só as desta data em diante. */
function useSalesWithoutDocument(enabled: boolean, from: string | null) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: fiscalKeys.salesWithoutDocument(companyId, from),
    queryFn: () => getSalesWithoutDocument(from),
    placeholderData: keepWithinCompany(companyId),
    staleTime: 60_000,
    retry: false,
    enabled: enabled && companyId !== "",
  });
}

/** F4-102: notas com valor da autoridade diferente do DZ23, sem conferência. */
function useAuthorityDivergences(enabled: boolean) {
  const companyId = useFiscalCompanyId();
  return useQuery({
    queryKey: fiscalKeys.authorityDivergences(companyId),
    queryFn: getAuthorityDivergences,
    placeholderData: keepWithinCompany(companyId),
    staleTime: 60_000,
    retry: false,
    enabled: enabled && companyId !== "",
  });
}

/** Estabelecimento comum a todas as pendências (`null` = há mais de um, ou pendência sem estabelecimento). */
function commonEstablishment(items: ReadonlyArray<{ establishmentId: string | null }>): string | null {
  const first = items[0]?.establishmentId ?? null;
  return first !== null && items.every((item) => item.establishmentId === first) ? first : null;
}

export interface FiscalAlertsState {
  alerts: FiscalAlert[];
  /** Verdadeiro enquanto alguma fonte ainda não respondeu e não há aviso para mostrar. */
  loading: boolean;
  /** Fontes que falharam (nome curto): o sino diz que não conseguiu ler, nunca "sem avisos". */
  failed: string[];
  refetch: () => void;
}

/**
 * F4-I7: os avisos fiscais do sino, a partir do que o servidor já devolve (contadores das notas e das recebidas, certificado
 * de cada estabelecimento). Cada fonte só é pedida a quem tem acesso a ela; o servidor confere de novo.
 */
export function useFiscalAlerts(options: { enabled: boolean }): FiscalAlertsState {
  const { can } = useAccess();
  const canNotes = options.enabled && can("fiscal", "view");
  const canReceived = options.enabled && can("fiscal_received", "view");
  const canSetup = options.enabled && can("fiscal_setup", "view");
  const companyId = useFiscalCompanyId();
  const zone = useCompanyZone();
  const notes = useFiscalDocuments(COUNTERS_ONLY, { enabled: canNotes });
  const received = useReceivedCounters(canReceived);
  const deadlines = useReceivedDeadlineAlertCount(canReceived);
  const autoIssue = useAutoIssuePendingProbe(canNotes);
  // R27-AVISO: antes da virada, o aviso dela já conta as vendas sem nota (o geral nem é pedido); depois, o geral conta só as novas.
  const yearEnd = useYearEndPending(YEAR_END_SUMMARY, { enabled: canNotes });
  const buyers = useBuyersToIdentify(BUYERS_SUMMARY, { enabled: canNotes });
  const yearEndNotice = yearEnd.data?.notify ? yearEnd.data : null;
  const canSales = canNotes && !yearEnd.isPending && yearEndNotice?.phase !== "antes_da_virada";
  const sales = useSalesWithoutDocument(canSales, yearEndNotice?.startsOn ?? null);
  const divergences = useAuthorityDivergences(canNotes);
  const establishments = useFiscalEstablishments(canSetup);
  const active = (establishments.data ?? []).filter((item) => item.active);
  const certificates = useQueries({
    queries: active.map((item) => ({
      queryKey: fiscalKeys.certificate(companyId, item.id),
      queryFn: () => getCertificateStatus(item.id),
      retry: false,
      enabled: canSetup,
    })),
  });

  const alerts = buildFiscalAlerts({
    rejected: notes.data ? notes.data.counters.rejeitadas : null,
    environment: notes.data?.counters.environment ?? null,
    toManifest: received.data ? received.data.toManifest : null,
    dueIn7Days: received.data ? received.data.dueIn7Days : null,
    deadlineAlerts: deadlines.data ? deadlines.data.count : null,
    autoIssuePending: autoIssue.data && !autoIssue.data.restricted && autoIssue.data.items.length > 0
      ? { establishmentId: commonEstablishment(autoIssue.data.items), count: autoIssue.data.count }
      : null,
    autoIssueDelayedSince: autoIssue.data?.delayedSince ?? null,
    zone,
    salesWithoutDocument: sales.data ?? null,
    yearEnd: yearEnd.data ?? null,
    buyers: buyers.data ?? null,
    authorityDivergences: divergences.data ?? null,
    certificates: active.flatMap((item, index) => {
      const status = certificates[index]?.data;
      return status ? [{ establishmentId: item.id, name: item.name, status }] : [];
    }),
  });
  const failed = [
    ...(canNotes && notes.isError ? ["notas"] : []),
    ...(canReceived && received.isError ? ["notas recebidas"] : []),
    ...(canNotes && autoIssue.isError ? ["emissão automática"] : []),
    ...((canSales && sales.isError) || (canNotes && yearEnd.isError) ? ["vendas sem nota"] : []),
    ...(canNotes && buyers.isError ? ["clientes sem tipo de comprador"] : []),
    ...(canNotes && divergences.isError ? ["valor da nota"] : []),
    ...(canSetup && (establishments.isError || certificates.some((query) => query.isError)) ? ["certificado"] : []),
  ];
  const pending = (canNotes && notes.isPending && notes.fetchStatus !== "idle")
    || (canReceived && received.isPending && received.fetchStatus !== "idle")
    || (canNotes && autoIssue.isPending && autoIssue.fetchStatus !== "idle")
    || (canNotes && yearEnd.isPending && yearEnd.fetchStatus !== "idle")
    || (canNotes && buyers.isPending && buyers.fetchStatus !== "idle")
    || (canSales && sales.isPending && sales.fetchStatus !== "idle")
    || (canNotes && divergences.isPending && divergences.fetchStatus !== "idle")
    || (canSetup && establishments.isPending && establishments.fetchStatus !== "idle")
    || certificates.some((query) => query.isPending && query.fetchStatus !== "idle");
  return {
    alerts,
    loading: pending && alerts.length === 0,
    failed,
    refetch: () => {
      if (canNotes) void notes.refetch();
      if (canReceived) void received.refetch();
      if (canReceived) void deadlines.refetch();
      if (canNotes) void autoIssue.refetch();
      if (canNotes) void yearEnd.refetch();
      if (canNotes) void buyers.refetch();
      if (canSales) void sales.refetch();
      if (canNotes) void divergences.refetch();
      if (canSetup) {
        void establishments.refetch();
        certificates.forEach((query) => void query.refetch());
      }
    },
  };
}
