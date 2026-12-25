/**
 * F6-F2 — relatórios personalizados e visões salvas no SERVIDOR (`/api/reports/datasets|definitions|views`, rotas da D1). Aqui só HTTP,
 * conferência de formato, leituras e o que a tela pode mostrar. Nada é somado nem recalculado no navegador: o relatório que volta
 * (linhas, totais, comparação, conferência) vem pronto, no mesmo formato do visualizador da F1. Resposta fora do contrato vira erro
 * com "Tentar de novo", nunca um zero inventado.
 *
 * Quem pode o quê: o SERVIDOR decide (A1, R-F6-01) e diz na resposta (JUNCAO-W6): cada item traz `capabilities` (editar, arquivar,
 * compartilhar) e cada lista diz se a pessoa cria e se salva visão. A tela só mostra o botão que veio `true`; nenhuma regra de papel ou
 * de perfil é refeita aqui. O servidor confere de novo em toda rota; um 403 mesmo assim vira texto claro em `builderErrorMessage`.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { useAccess } from "@/features/access/useAccess";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { isReportResult, type ComparisonMode, type PeriodPreset, type ReportQuery, type ReportResult } from "./api";
import { formatDateBR } from "./format";
import { useReportsCompanyId } from "./hooks";
import { reportsKeys } from "./keys";
import { PERIOD_PRESET_LABELS, type PeriodValue } from "./PeriodPicker";

/* ------------------------------------------------------------------------------------------------
 * Formatos (o mesmo envelope das rotas da D1)
 * ---------------------------------------------------------------------------------------------- */

export type ReportVisibility = "privada" | "empresa";

export interface DatasetDimensionInfo { key: string; label: string; kind: string }
export interface DatasetMeasureInfo { key: string; label: string; kind: string; metricKey: string }
export interface DatasetFilterInfo { key: string; label: string; kind: "em_lista" | "igual" | "intervalo_data" | "texto_contem"; valueType: "uuid" | "lista_fechada" | "data" | "texto"; allowedValues?: string[] }

/** Conjunto de dados que o servidor liberou para esta pessoa (nada de SQL). */
export interface DatasetSummary {
  key: string;
  label: string;
  module: string;
  periodBasis: string;
  periodGrain: "dia" | "mes";
  dimensions: DatasetDimensionInfo[];
  measures: DatasetMeasureInfo[];
  filters: DatasetFilterInfo[];
  limitations: string[];
}

export type DefinitionFilter =
  | { key: string; op: "em_lista"; values: string[] }
  | { key: string; op: "igual"; value: string }
  | { key: string; op: "intervalo_data"; from: string; to: string }
  | { key: string; op: "texto_contem"; text: string };

export type DefinitionPeriod = { preset: Exclude<PeriodPreset, "personalizado"> } | { from: string; to: string };

/** A definição como o servidor guarda (JSON estrito, listas fechadas do conjunto). */
export interface ReportDefinitionBody {
  dataset: string;
  dimensions: string[];
  measures: string[];
  filters: DefinitionFilter[];
  sort: Array<{ key: string; direction: "asc" | "desc" }>;
  period: DefinitionPeriod;
  comparison: ComparisonMode;
}

/** O que esta pessoa pode fazer com o item AGORA, dito pelo servidor com as regras das rotas. `open`: abre (e exporta) os dados do relatório. */
export interface ItemCapabilities { open: boolean; edit: boolean; archive: boolean; share: boolean }
export interface ListCapabilities { create: boolean; saveView: boolean }
/** Lista com o que a pessoa pode criar. `createBlocked`: ela criaria, mas não tem nenhuma fonte de dados ao alcance. */
export interface ItemList<T> { items: T[]; capabilities: ListCapabilities; createBlocked?: "sem_fonte" }

/** O que a edição faz com os envios agendados do relatório compartilhado (ele volta a privado). A conta e o texto são do servidor. */
export interface DefinitionSendImpact { schedules: number; recipients: number; suspended: number; message: string }

export interface DefinitionView {
  id: string;
  name: string;
  description: string | null;
  dataset: string;
  definition: ReportDefinitionBody;
  version: number;
  visibility: ReportVisibility;
  ownerId: string;
  isMine: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  capabilities: ItemCapabilities;
  /** Só na leitura de um relatório (`getDefinition`): `null` = nenhum envio agendado a avisar. */
  sendImpact?: DefinitionSendImpact | null;
}

export interface DefinitionSharePreview {
  definitionId: string;
  version: number;
  name: string;
  description: string | null;
  dataset: string;
  datasetLabel: string;
  dimensions: string[];
  measures: string[];
  filters: string[];
  period: unknown;
  comparison: ComparisonMode;
  audience: "empresa";
  notice: string;
}

export type ViewTarget = { kind: "biblioteca"; reportKey: string } | { kind: "personalizado"; definitionId: string };

export interface SavedView {
  id: string;
  name: string;
  target: ViewTarget;
  /** Biblioteca: `{ preset, from?, to?, ...filtros do relatório }`. Personalizado: `{ period? }`. */
  filters: Record<string, unknown>;
  comparison: ComparisonMode;
  visibility: ReportVisibility;
  version: number;
  ownerId: string;
  isMine: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  capabilities: ItemCapabilities;
}

export interface ViewSharePreview {
  viewId: string;
  version: number;
  name: string;
  target: ViewTarget;
  filters: Record<string, unknown>;
  comparison: ComparisonMode;
  audience: "empresa";
  notice: string;
}

export interface SharePreview<T> { preview: T; previewHash: string }

/** Páginas de 50 linhas (o servidor aceita até 500). */
export const BUILDER_PAGE_SIZE = 50;
/** Limites do servidor (`DEFINITION_LIMITS`): a tela só deixa de oferecer o que ele recusaria. */
export const BUILDER_LIMITS = Object.freeze({ maxDimensions: 2, maxMeasures: 6 });

/* ------------------------------------------------------------------------------------------------
 * Conferência de formato
 * ---------------------------------------------------------------------------------------------- */

const QUIET = { skipGlobalErrorHandler: true } as const;

function unwrap(raw: unknown): unknown {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: unknown }).data;
  return raw;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const isVisibility = (value: unknown): value is ReportVisibility => value === "privada" || value === "empresa";
const isComparison = (value: unknown): value is ComparisonMode => value === "nenhuma" || value === "periodo_anterior" || value === "ano_anterior";
const parseError = (what: string): ApiError => new ApiError({ code: "parse", message: `Resposta inválida do servidor: ${what}. Tente de novo em instantes.` });

const hasKeyLabelKind = (item: unknown): boolean => isRecord(item) && isText(item.key) && isText(item.label) && isText(item.kind);

function isDatasetSummary(value: unknown): value is DatasetSummary {
  return isRecord(value) && isText(value.key) && isText(value.label) && isText(value.module) && isText(value.periodBasis)
    && Array.isArray(value.dimensions) && value.dimensions.every(hasKeyLabelKind)
    && Array.isArray(value.measures) && value.measures.every((item) => hasKeyLabelKind(item) && isText((item as Record<string, unknown>).metricKey))
    && Array.isArray(value.filters) && value.filters.every((item) => hasKeyLabelKind(item) && isText((item as Record<string, unknown>).valueType))
    && isTexts(value.limitations);
}

function isDefinitionBody(value: unknown): value is ReportDefinitionBody {
  return isRecord(value) && isText(value.dataset) && isTexts(value.dimensions) && isTexts(value.measures) && Array.isArray(value.filters)
    && Array.isArray(value.sort) && isRecord(value.period) && isComparison(value.comparison);
}

const isItemCapabilities = (value: unknown): value is ItemCapabilities => isRecord(value) && typeof value.open === "boolean" && typeof value.edit === "boolean" && typeof value.archive === "boolean" && typeof value.share === "boolean";
const isListCapabilities = (value: unknown): value is ListCapabilities => isRecord(value) && typeof value.create === "boolean" && typeof value.saveView === "boolean";

function isDefinitionView(value: unknown): value is DefinitionView {
  return isRecord(value) && isText(value.id) && isText(value.name) && isText(value.dataset) && isDefinitionBody(value.definition)
    && typeof value.version === "number" && isVisibility(value.visibility) && typeof value.isMine === "boolean" && isText(value.updatedAt) && isItemCapabilities(value.capabilities)
    && (value.sendImpact === undefined || value.sendImpact === null || (isRecord(value.sendImpact) && isText(value.sendImpact.message)));
}

function isViewTarget(value: unknown): value is ViewTarget {
  return isRecord(value) && ((value.kind === "biblioteca" && isText(value.reportKey)) || (value.kind === "personalizado" && isText(value.definitionId)));
}

function isSavedView(value: unknown): value is SavedView {
  return isRecord(value) && isText(value.id) && isText(value.name) && isViewTarget(value.target) && isRecord(value.filters) && isComparison(value.comparison)
    && isVisibility(value.visibility) && typeof value.version === "number" && typeof value.isMine === "boolean" && isText(value.updatedAt) && isItemCapabilities(value.capabilities);
}

function isSharePreview<T extends { name: string; notice: string }>(value: unknown): value is SharePreview<T> {
  return isRecord(value) && isText(value.previewHash) && isRecord(value.preview) && isText(value.preview.name) && isText(value.preview.notice);
}

function listOf<T>(data: unknown, guard: (item: unknown) => item is T, what: string): T[] {
  const items = isRecord(data) ? data.items : null;
  if (!Array.isArray(items) || !items.every(guard)) throw parseError(what);
  return items;
}

/** Lista do construtor: itens e o que a pessoa pode criar. Sem `capabilities` do servidor é resposta inválida, nunca permissão chutada. */
function itemListOf<T>(data: unknown, guard: (item: unknown) => item is T, what: string): ItemList<T> {
  const items = listOf(data, guard, what);
  const capabilities = isRecord(data) ? data.capabilities : null;
  if (!isListCapabilities(capabilities)) throw parseError(what);
  return { items, capabilities, ...(isRecord(data) && data.createBlocked === "sem_fonte" ? { createBlocked: "sem_fonte" as const } : {}) };
}

function fieldOf<T>(data: unknown, name: string, guard: (item: unknown) => item is T, what: string): T {
  const value = isRecord(data) ? data[name] : null;
  if (!guard(value)) throw parseError(what);
  return value;
}

const reportOf = (data: unknown) => fieldOf(data, "report", isReportResult, "relatório");

/* ------------------------------------------------------------------------------------------------
 * Conjuntos e definições
 * ---------------------------------------------------------------------------------------------- */

const definitionPath = (id: string) => `/api/reports/definitions/${encodeURIComponent(id)}`;
const viewPath = (id: string) => `/api/reports/views/${encodeURIComponent(id)}`;
const pageQuery = (page: number) => ({ page: String(page), pageSize: String(BUILDER_PAGE_SIZE) });

export async function listDatasets(): Promise<DatasetSummary[]> {
  return listOf(unwrap(await api.get("/api/reports/datasets", QUIET)), isDatasetSummary, "conjuntos de dados");
}

/** Executa sem salvar, com o acesso de quem pede. O total, a comparação e a conferência são do servidor. */
export async function previewDefinition(definition: ReportDefinitionBody, page = 1): Promise<ReportResult> {
  return reportOf(unwrap(await api.post("/api/reports/definitions/preview", { definition, page, pageSize: BUILDER_PAGE_SIZE }, QUIET)));
}

export interface CreateDefinitionInput { name: string; description: string | null; definition: ReportDefinitionBody; idempotencyKey: string }

export async function createDefinition(input: CreateDefinitionInput): Promise<{ definition: DefinitionView; replayed: boolean }> {
  const data = unwrap(await api.post("/api/reports/definitions", input, QUIET));
  return { definition: fieldOf(data, "definition", isDefinitionView, "relatório personalizado"), replayed: isRecord(data) && data.replayed === true };
}

export async function listDefinitions(): Promise<ItemList<DefinitionView>> {
  return itemListOf(unwrap(await api.get("/api/reports/definitions", QUIET)), isDefinitionView, "relatórios personalizados");
}

export async function getDefinition(id: string): Promise<DefinitionView> {
  return fieldOf(unwrap(await api.get(definitionPath(id), QUIET)), "definition", isDefinitionView, "relatório personalizado");
}

export interface UpdateDefinitionInput { expectedVersion: number; name?: string; description?: string | null; definition?: ReportDefinitionBody }

export async function updateDefinition(id: string, input: UpdateDefinitionInput): Promise<DefinitionView> {
  return fieldOf(unwrap(await api.patch(definitionPath(id), input, QUIET)), "definition", isDefinitionView, "relatório personalizado");
}

export async function archiveDefinition(id: string): Promise<DefinitionView> {
  return fieldOf(unwrap(await api.delete(definitionPath(id), QUIET)), "definition", isDefinitionView, "relatório personalizado");
}

export async function runDefinition(id: string, page = 1): Promise<{ definition: DefinitionView; report: ReportResult }> {
  const data = unwrap(await api.get(`${definitionPath(id)}/run`, { query: pageQuery(page), ...QUIET }));
  return { definition: fieldOf(data, "definition", isDefinitionView, "relatório personalizado"), report: reportOf(data) };
}

export async function previewDefinitionShare(id: string): Promise<SharePreview<DefinitionSharePreview>> {
  const data = unwrap(await api.post(`${definitionPath(id)}/share/preview`, undefined, QUIET));
  if (!isSharePreview<DefinitionSharePreview>(data)) throw parseError("prévia do compartilhamento");
  return data;
}

export async function shareDefinition(id: string, previewHash: string): Promise<DefinitionView> {
  return fieldOf(unwrap(await api.post(`${definitionPath(id)}/share`, { previewHash }, QUIET)), "definition", isDefinitionView, "relatório personalizado");
}

/* ------------------------------------------------------------------------------------------------
 * Visões
 * ---------------------------------------------------------------------------------------------- */

export interface CreateViewInput { name: string; target: ViewTarget; filters: Record<string, unknown>; comparison: ComparisonMode; idempotencyKey: string }
export interface UpdateViewInput { expectedVersion: number; name?: string; filters?: Record<string, unknown>; comparison?: ComparisonMode }

export async function listViews(): Promise<ItemList<SavedView>> {
  return itemListOf(unwrap(await api.get("/api/reports/views", QUIET)), isSavedView, "visões salvas");
}

export async function createView(input: CreateViewInput): Promise<{ view: SavedView; replayed: boolean }> {
  const data = unwrap(await api.post("/api/reports/views", input, QUIET));
  return { view: fieldOf(data, "view", isSavedView, "visão salva"), replayed: isRecord(data) && data.replayed === true };
}

export async function updateView(id: string, input: UpdateViewInput): Promise<SavedView> {
  return fieldOf(unwrap(await api.patch(viewPath(id), input, QUIET)), "view", isSavedView, "visão salva");
}

export async function archiveView(id: string): Promise<SavedView> {
  return fieldOf(unwrap(await api.delete(viewPath(id), QUIET)), "view", isSavedView, "visão salva");
}

/** Abre a visão com o acesso de QUEM ABRE (a visão leva a configuração, nunca a permissão). */
export async function runView(id: string, page = 1, cursor?: string): Promise<{ view: SavedView; report: ReportResult }> {
  const data = unwrap(await api.get(`${viewPath(id)}/run`, { query: { ...pageQuery(page), ...(cursor === undefined ? {} : { cursor }) }, ...QUIET }));
  return { view: fieldOf(data, "view", isSavedView, "visão salva"), report: reportOf(data) };
}

export async function previewViewShare(id: string): Promise<SharePreview<ViewSharePreview>> {
  const data = unwrap(await api.post(`${viewPath(id)}/share/preview`, undefined, QUIET));
  if (!isSharePreview<ViewSharePreview>(data)) throw parseError("prévia do compartilhamento");
  return data;
}

export async function shareView(id: string, previewHash: string): Promise<SavedView> {
  return fieldOf(unwrap(await api.post(`${viewPath(id)}/share`, { previewHash }, QUIET)), "view", isSavedView, "visão salva");
}

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

/** O código do servidor (`REPORT_PREVIEW_STALE`...) vem em `details.serverCode`. */
export function serverCodeOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const code = error.details?.serverCode;
  return typeof code === "string" ? code : undefined;
}

/** A mensagem em português do servidor (já traz a próxima ação); sem ela, um texto fixo. Nunca o texto técnico. */
export function builderErrorMessage(error: unknown, fallback = "Não foi possível concluir agora. Tente de novo em instantes."): string {
  if (error instanceof ApiError) {
    if (error.code === "network") return "Confira a internet e tente de novo.";
    if (error.httpStatus === 403) return forbiddenMessage(error);
    if (error.message) return error.message;
  }
  return fallback;
}

/**
 * 403 na gravação: a tela só mostra o botão que o servidor informou que vale (ver `useBuilderAccess`), mas o servidor confere de novo e pode
 * recusar (permissão mudou depois de abrir a tela, item de outra pessoa...). O papel da empresa (RBAC) vem do servidor em inglês técnico, então
 * ganha texto próprio; os outros 403 usam a mensagem do servidor e, sem ela, um texto com a próxima ação.
 */
function forbiddenMessage(error: ApiError): string {
  const code = serverCodeOf(error);
  if (code === "AUTH_PERMISSION_DENIED") return "O seu papel na empresa não permite gravar relatórios. Peça a quem administra a empresa para liberar.";
  if (error.message) return error.message;
  if (code === "ACCESS_OWN_ONLY") return "Você só pode alterar os seus próprios relatórios. Peça a quem administra a empresa se precisar mexer neste.";
  return "Você não tem permissão para fazer isso. Peça acesso a quem administra a empresa.";
}

/* ------------------------------------------------------------------------------------------------
 * Quem vê os botões (o servidor diz)
 * ---------------------------------------------------------------------------------------------- */

export interface BuilderAccess {
  status: "loading" | "ready" | "error";
  canView: boolean;
  canCreate: boolean;
  canSaveViews: boolean;
  /** Só não cria porque não tem nenhuma fonte de dados ao alcance: a tela diz isso no lugar do botão. */
  withoutSource: boolean;
}

/**
 * Criar relatório e salvar visão: o que a lista do servidor trouxe em `capabilities`. Carregando → "loading" (a tela não pisca botões); erro ou
 * resposta fora do formato → fechado. Os botões de cada item seguem `item.capabilities`.
 */
export function useBuilderAccess(): BuilderAccess {
  const { can, status: accessStatus } = useAccess();
  const canView = can("reports", "view");
  const companyId = useReportsCompanyId();
  const list = useQuery({ ...definitionsQuery(companyId), enabled: accessStatus === "ready" && canView });
  return {
    status: accessStatus === "ready" && canView && list.isPending ? "loading" : accessStatus,
    canView,
    canCreate: list.data?.capabilities.create === true,
    canSaveViews: list.data?.capabilities.saveView === true,
    withoutSource: list.data?.createBlocked === "sem_fonte",
  };
}

/* ------------------------------------------------------------------------------------------------
 * Textos (só rótulos; nenhuma conta)
 * ---------------------------------------------------------------------------------------------- */

/** No lugar de "Abrir" quando `capabilities.open` é falso (J2-D25). */
export const NO_DATA_ACCESS_TEXT = "Sem acesso aos dados deste relatório";
/** No lugar de "Novo relatório" e de "Novo envio" para quem não tem nenhuma fonte de dados (J2-D26). */
export const NO_SOURCE_TEXT = "Nenhuma fonte de dados está disponível para você, então não dá para criar relatórios nem envios: peça acesso a quem administra a empresa.";

export const COMPARISON_LABELS: Readonly<Record<ComparisonMode, string>> = {
  nenhuma: "Nenhuma", periodo_anterior: "Período anterior", ano_anterior: "Mesmo período do ano anterior",
};

/** A base do período do conjunto, em uma frase curta. */
export const BASIS_PERIOD_TEXT: Readonly<Record<string, string>> = {
  emissao: "Período pela data de emissão",
  competencia: "Período pela competência",
  caixa: "Período pelo dia em que o dinheiro entrou ou saiu",
  posicao: "Posição numa data",
  movimento: "Período pela data do movimento",
};

/** `{ preset }` → "Mês atual"; `{ from, to }` → "01/12/2026 a 15/12/2026"; o resto, traço. */
export function periodText(period: unknown): string {
  if (!isRecord(period)) return "—";
  if (isText(period.preset)) return PERIOD_PRESET_LABELS.find(([preset]) => preset === period.preset)?.[1] ?? period.preset;
  if (isText(period.from) && isText(period.to)) return `${formatDateBR(period.from)} a ${formatDateBR(period.to)}`;
  return "—";
}

/* ------------------------------------------------------------------------------------------------
 * Período e filtros da visão
 * ---------------------------------------------------------------------------------------------- */

/** O que a visão da biblioteca guarda: período do preset (ou as duas datas) e os filtros do relatório; vazio não vai. */
export function libraryViewFilters(query: ReportQuery): Record<string, string> {
  return {
    preset: query.preset,
    ...(query.preset === "personalizado" ? { from: query.from, to: query.to } : {}),
    ...Object.fromEntries(Object.entries(query.filters).filter(([, value]) => value !== "")),
  };
}

const PRESETS: readonly string[] = PERIOD_PRESET_LABELS.map(([preset]) => preset);

/** Filtros guardados na visão da biblioteca → período e filtros próprios do relatório (só texto; o resto é descartado). */
export function readLibraryViewFilters(filters: Record<string, unknown>): { period: PeriodValue; reportFilters: Record<string, string> } {
  const preset = isText(filters.preset) && PRESETS.includes(filters.preset) ? filters.preset as PeriodPreset : "mes_atual";
  const rest = Object.entries(filters).filter(([key, value]) => key !== "preset" && key !== "from" && key !== "to" && isText(value)) as Array<[string, string]>;
  return {
    period: { preset, from: preset === "personalizado" && isText(filters.from) ? filters.from : "", to: preset === "personalizado" && isText(filters.to) ? filters.to : "" },
    reportFilters: Object.fromEntries(rest),
  };
}

/** Período da visão de um relatório personalizado → `{ period }` (preset ou as duas datas). */
export function customViewFilters(period: PeriodValue): Record<string, unknown> {
  return { period: period.preset === "personalizado" ? { from: period.from, to: period.to } : { preset: period.preset } };
}

export function readCustomViewPeriod(filters: Record<string, unknown>): PeriodValue {
  const period = filters.period;
  if (isRecord(period) && isText(period.preset) && PRESETS.includes(period.preset)) return { preset: period.preset as PeriodPreset, from: "", to: "" };
  if (isRecord(period) && isText(period.from) && isText(period.to)) return { preset: "personalizado", from: period.from, to: period.to };
  return { preset: "mes_atual", from: "", to: "" };
}

/* ------------------------------------------------------------------------------------------------
 * Leituras (TanStack Query). Nenhuma tenta de novo sozinha: 403, 404 e 422 são respostas finais do servidor.
 * ---------------------------------------------------------------------------------------------- */

export const builderKeys = {
  all: (companyId: string) => [...reportsKeys.all(companyId), "builder"] as const,
  datasets: (companyId: string) => [...reportsKeys.all(companyId), "builder", "datasets"] as const,
  definitions: (companyId: string) => [...reportsKeys.all(companyId), "builder", "definitions"] as const,
  definitionSends: (companyId: string, id: string) => [...reportsKeys.all(companyId), "builder", "definition-sends", id] as const,
  definitionRun: (companyId: string, id: string, page: number) => [...reportsKeys.all(companyId), "builder", "definition-run", id, page] as const,
  views: (companyId: string) => [...reportsKeys.all(companyId), "builder", "views"] as const,
  /** Todas as execuções de UMA visão (qualquer página e cursor). */
  viewRuns: (companyId: string, id: string) => [...reportsKeys.all(companyId), "builder", "view-run", id] as const,
  viewRun: (companyId: string, id: string, page: number) => [...builderKeys.viewRuns(companyId, id), page] as const,
};

export function useDatasets(enabled = true) {
  const companyId = useReportsCompanyId();
  return useQuery({ queryKey: builderKeys.datasets(companyId), queryFn: listDatasets, retry: false, enabled });
}

/** A mesma leitura para a lista e para "o que posso criar" (uma chamada só, no cache). */
const definitionsQuery = (companyId: string) => ({ queryKey: builderKeys.definitions(companyId), queryFn: listDefinitions, retry: false as const });

export function useDefinitions(enabled = true) {
  const companyId = useReportsCompanyId();
  return useQuery({ ...definitionsQuery(companyId), enabled, select: (data) => data.items });
}

/** O aviso dos envios de um relatório compartilhado: lido ao abrir o editor e de novo ao salvar (nunca do cache). `null` = nada a ler. */
export function useDefinitionSends(id: string | null) {
  const companyId = useReportsCompanyId();
  return useQuery({
    queryKey: builderKeys.definitionSends(companyId, id ?? ""), queryFn: async () => (await getDefinition(id ?? "")).sendImpact ?? null, enabled: id !== null,
    retry: false, staleTime: 0, gcTime: 0, refetchOnWindowFocus: false,
  });
}

export function useDefinitionRun(id: string | null, page: number) {
  const companyId = useReportsCompanyId();
  return useQuery({
    queryKey: builderKeys.definitionRun(companyId, id ?? "", page), queryFn: () => runDefinition(id ?? "", page), enabled: id !== null, retry: false,
    placeholderData: (previous) => previous,
  });
}

export function useViews(enabled = true) {
  const companyId = useReportsCompanyId();
  return useQuery({ queryKey: builderKeys.views(companyId), queryFn: listViews, retry: false, enabled, select: (data) => data.items });
}

export function useViewRun(id: string | null, page: number, cursor?: string) {
  const companyId = useReportsCompanyId();
  return useQuery({
    queryKey: [...builderKeys.viewRun(companyId, id ?? "", page), cursor ?? null], queryFn: () => runView(id ?? "", page, cursor), enabled: id !== null, retry: false,
    placeholderData: (previous) => previous,
  });
}

/** Depois de gravar: refaz as listas e as execuções do construtor desta empresa. */
export function useRefreshBuilder(): () => Promise<void> {
  const companyId = useReportsCompanyId();
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: builderKeys.all(companyId) });
}
