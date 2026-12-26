/**
 * F6-F3 — exportações de relatórios no SERVIDOR (D2): pedido em segundo plano, lista, download conferido de novo pelo servidor.
 * Aqui só HTTP e conferência de formato. O arquivo, o tamanho, as linhas e o vencimento chegam prontos; nada é somado nem
 * recalculado no navegador (`sem-calculo-relatorios.test.ts`).
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import type { ExportFormat, Period, ReportQuery } from "./api";

/** Situações do pedido, como o servidor grava (`report_exports.status`). Vencido pelo relógio já chega como `expirado`. */
export type ExportStatus = "pendente" | "gerando" | "pronto" | "falhou" | "expirado";
export const EXPORT_STATUSES: readonly ExportStatus[] = ["pendente", "gerando", "pronto", "falhou", "expirado"];

export interface ReportExportItem {
  id: string;
  sourceKind: "biblioteca" | "personalizado";
  reportKey: string | null;
  definitionId: string | null;
  definitionVersion: number | null;
  format: string;
  status: ExportStatus;
  requestedBy: string;
  filters: Record<string, unknown> | null;
  rowCount: number | null;
  byteSize: number | null;
  errorCode: string | null;
  createdAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
  /** O servidor entrega este arquivo a esta pessoa agora (a mesma conferência do download). */
  capabilities: { download: boolean };
}

export interface ReportExportList {
  items: ReportExportItem[];
  /** `seeAll`: a lista traz os pedidos de todas as pessoas, não só os próprios. */
  capabilities: { seeAll: boolean };
  /** Fuso da empresa, que o servidor manda junto da lista; sem ele (servidor antigo) a tela usa o fuso da empresa que ela já leu e diz qual. */
  timeZone: string | null;
}

/** Chaves do TanStack Query: a empresa sempre na 2ª posição (trocar de empresa nunca mostra o cache da anterior). */
export const exportsKeys = {
  list: (companyId: string) => ["reports", companyId, "exports"] as const,
  one: (companyId: string, id: string) => ["reports", companyId, "exports", id] as const,
};

const QUIET = { skipGlobalErrorHandler: true } as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isTextOrNull = (value: unknown): value is string | null => value === null || typeof value === "string";
const isNumberOrNull = (value: unknown): value is number | null => value === null || typeof value === "number";

function unwrap(raw: unknown): unknown {
  if (isRecord(raw) && "success" in raw && "data" in raw) return raw.data;
  return raw;
}

const parseError = (what: string): ApiError => new ApiError({ code: "parse", message: `Resposta inválida do servidor: ${what}. Tente de novo em instantes.` });

export function isExportItem(value: unknown): value is ReportExportItem {
  return isRecord(value) && isText(value.id) && isText(value.format) && isText(value.createdAt) && isText(value.requestedBy)
    && isText(value.status) && (EXPORT_STATUSES as readonly string[]).includes(value.status)
    && (value.sourceKind === "biblioteca" || value.sourceKind === "personalizado")
    && isTextOrNull(value.reportKey) && isNumberOrNull(value.rowCount) && isNumberOrNull(value.byteSize)
    && isTextOrNull(value.errorCode) && isTextOrNull(value.finishedAt) && isTextOrNull(value.expiresAt)
    && isRecord(value.capabilities) && typeof value.capabilities.download === "boolean";
}

/** Quantas exportações a lista pede ao servidor (as mais novas primeiro). */
export const EXPORT_LIST_LIMIT = 50;

export async function listReportExports(): Promise<ReportExportList> {
  const data = unwrap(await api.get("/api/reports/exports", { query: { limit: String(EXPORT_LIST_LIMIT) }, ...QUIET }));
  const items = isRecord(data) ? data.items : null;
  const capabilities = isRecord(data) ? data.capabilities : null;
  if (!Array.isArray(items) || !items.every(isExportItem) || !isRecord(capabilities) || typeof capabilities.seeAll !== "boolean") throw parseError("lista de exportações");
  return { items, timeZone: isRecord(data) && isText(data.timeZone) ? data.timeZone : null, capabilities: { seeAll: capabilities.seeAll } };
}

/** Uma exportação pelo id (o link do e-mail do envio agendado). De outra pessoa ou de outra empresa → 404. */
export async function getReportExport(id: string): Promise<ReportExportItem> {
  const data = unwrap(await api.get(`/api/reports/exports/${encodeURIComponent(id)}`, QUIET));
  const item = isRecord(data) ? data.export : null;
  if (!isExportItem(item)) throw parseError("exportação");
  return item;
}

/** Período e filtros da tela como o servidor lê: datas só no personalizado; filtro vazio não vai; sem página nem comparação. */
export function exportFilters(query: ReportQuery): Record<string, string> {
  return {
    preset: query.preset,
    ...(query.preset === "personalizado" ? { from: query.from, to: query.to } : {}),
    ...Object.fromEntries(Object.entries(query.filters).filter(([, value]) => value !== "")),
  };
}

/** A versão do relatório personalizado que a pessoa tem na tela. */
export interface DefinitionRef { id: string; version: number }

/**
 * O pedido do personalizado: só o período; o resto (agrupar, medidas, filtros) está na definição. As datas são as que a tela mostra, para o
 * arquivo não mudar se o dia virar. `granularity: mes` é o que faz o servidor aceitar o mesmo período longo que ele aceita na tela.
 */
export function definitionExportQuery(period: Period): ReportQuery {
  return { preset: "personalizado", from: period.from, to: period.to, comparison: "nenhuma", page: 1, pageSize: 50, filters: { granularity: "mes" } };
}

/** O arquivo do relatório personalizado, na hora. Sai sempre da versão ATUAL: quem chama confere se é a da tela. */
export async function exportDefinition(id: string, format: ExportFormat, period: Period): Promise<Blob> {
  return api.get<Blob>(`/api/reports/definitions/${encodeURIComponent(id)}/export`, { query: { format, ...exportFilters(definitionExportQuery(period)) }, responseType: "blob", ...QUIET });
}

export type ExportSource = { reportKey: string } | { definition: DefinitionRef };

export type ExportRequest = ExportSource & {
  format: ExportFormat;
  query: ReportQuery;
  /** 16 a 128 caracteres; a mesma chave com o mesmo pedido devolve o mesmo arquivo (o servidor responde `replayed`). */
  idempotencyKey: string;
};

/** Pede o arquivo em segundo plano (o servidor responde 202; o worker gera com o acesso de quem pediu). */
export async function requestReportExport(input: ExportRequest): Promise<{ export: ReportExportItem; replayed: boolean }> {
  const data = unwrap(await api.post("/api/reports/exports", {
    source: "definition" in input
      ? { kind: "personalizado", definitionId: input.definition.id, definitionVersion: input.definition.version }
      : { kind: "biblioteca", reportKey: input.reportKey },
    format: input.format,
    filters: exportFilters(input.query),
    idempotencyKey: input.idempotencyKey,
  }, QUIET));
  const created = isRecord(data) ? data.export : null;
  if (!isExportItem(created)) throw parseError("pedido de exportação");
  return { export: created, replayed: isRecord(data) && data.replayed === true };
}

export interface ReportDownloadLink { url: string; expiresAt: string }

/** Só endereço completo http/https vira link: nada de `javascript:` nem caminho relativo. */
function isWebAddress(value: unknown): value is string {
  if (!isText(value) || !URL.canParse(value)) return false;
  return ["http:", "https:"].includes(new URL(value).protocol);
}

/**
 * O link de 5 minutos do arquivo. O servidor confere de novo quem pediu e o acesso ao relatório antes de entregá-lo; vencido
 * responde 410 com a mensagem pronta. Vem em JSON (`modo=link`) porque o armazenamento fica noutra origem: seguir o 302 por
 * `fetch` esbarraria no CORS e na CSP; abrir o link é navegação e não depende deles.
 */
export async function reportExportDownloadLink(id: string): Promise<ReportDownloadLink> {
  const data = unwrap(await api.get(`/api/reports/exports/${encodeURIComponent(id)}/download`, { query: { modo: "link" }, ...QUIET }));
  if (!isRecord(data) || !isWebAddress(data.url) || !isText(data.expiresAt)) throw parseError("link do arquivo");
  return { url: data.url, expiresAt: data.expiresAt };
}

/** Abre o link: o servidor o assina como anexo, com o nome do arquivo, então o navegador baixa e a página continua aberta. */
export function openDownloadLink(url: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.rel = "noopener noreferrer";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}
/** O servidor mandou "mais de 5.000 linhas para baixar na hora"? Então o pedido segue em segundo plano. */
export function isTooLargeForNow(error: unknown): boolean {
  return error instanceof ApiError && error.httpStatus === 422 && error.details?.serverCode === "REPORT_EXPORT_TOO_LARGE_SYNC";
}

/** A chave de repetição já é de outro pedido (ex.: o dia virou e "mês atual" passou a ser outro período). */
export function isKeyTaken(error: unknown): boolean {
  return error instanceof ApiError && error.details?.serverCode === "REPORT_IDEMPOTENCY_CONFLICT";
}

/** Mensagem do servidor (já em português, com a próxima ação) ou um texto genérico de rede/erro. */
export function exportErrorMessage(error: unknown, fallback = "Não foi possível exportar agora. Tente de novo."): string {
  if (error instanceof ApiError && error.code === "network") return "Confira a internet e tente de novo.";
  if (error instanceof ApiError && error.message) return error.message;
  return fallback;
}

/** Texto da falha de LEITURA de uma lista: rede, ou o motivo do servidor quando ele recusou (4xx). Falha dele (5xx) → o texto padrão da tela. */
export function loadErrorDescription(error: unknown): { description?: string } {
  if (!(error instanceof ApiError)) return {};
  if (error.code === "network") return { description: "Confira a internet e tente de novo." };
  return error.httpStatus !== undefined && error.httpStatus >= 400 && error.httpStatus < 500 && error.message ? { description: error.message } : {};
}

/** Salva o arquivo do servidor no aparelho. O endereço temporário só é liberado depois de o download começar. */
export function saveBlobAs(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ------------------------------------------------------------------------------------------------
 * Textos (a tela só escolhe a frase; o motivo vem do servidor em maiúsculas)
 * ---------------------------------------------------------------------------------------------- */

/** Relatório que a pessoa não abre (ou que saiu da biblioteca dela): nunca a chave interna. */
export const NO_REPORT_ACCESS_TEXT = "Relatório sem acesso";

/** O nome de um relatório da biblioteca. Enquanto ela não chegou (ou falhou), só "Relatório": a tela não afirma falta de acesso que não sabe. */
export function libraryTitle(library: readonly { key: string; title: string }[] | undefined, reportKey: string | null): string {
  if (!library || reportKey === null) return "Relatório";
  return library.find((item) => item.key === reportKey)?.title ?? NO_REPORT_ACCESS_TEXT;
}

export const FORMAT_NAMES: Readonly<Record<string, string>> = { csv: "CSV", xlsx: "Excel", pdf: "PDF" };
export const formatNameOf = (format: string): string => FORMAT_NAMES[format] ?? format.toUpperCase();

export const EXPORT_STATUS_TEXT: Readonly<Record<ExportStatus, string>> = {
  pendente: "Na fila",
  gerando: "Gerando",
  pronto: "Pronto",
  falhou: "Não foi gerado",
  expirado: "Expirou",
};

const FAILURE_TEXT: Readonly<Record<string, string>> = {
  REPORT_EXPORT_SEM_ACESSO: "Você não tinha mais acesso a este relatório quando o arquivo foi gerado. Peça acesso a quem administra a empresa.",
  REPORT_EXPORT_SOURCE_GONE: "O relatório deixou de existir. Escolha outro na biblioteca.",
  REPORT_EXPORT_TOO_LARGE: "O relatório ficou grande demais. Escolha um período menor ou mais filtros e peça de novo.",
  REPORT_EXPORT_DESISTIU: "O arquivo não pôde ser gerado depois de várias tentativas. Peça de novo; se continuar, avise o suporte.",
  REPORT_TIMEOUT: "O relatório demorou demais. Escolha um período menor ou menos filtros e peça de novo.",
  REPORT_PERIOD_INVALID: "O período não é aceito por este relatório. Ajuste o período e peça de novo.",
  REPORT_PERIOD_TOO_LONG: "O período é longo demais para este relatório. Escolha um período menor e peça de novo.",
};

export function exportFailureText(code: string | null): string {
  return (code !== null && FAILURE_TEXT[code]) || "Não foi possível gerar este arquivo. Peça de novo; se continuar, avise o suporte.";
}
