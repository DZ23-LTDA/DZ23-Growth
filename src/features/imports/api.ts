/**
 * F2-G7 — importação de dados (planilha e migração de outro ERP), consumindo a API da E1/E2:
 *   POST   /api/imports                      multipart: file, target, source? → prévia (nada gravado)
 *   GET    /api/imports/:id                  situação do lote
 *   GET    /api/imports/:id/rows             ?status=&page=&pageSize= (erros por coluna)
 *   GET    /api/imports/:id/errors.csv       linhas com problema (o servidor protege contra fórmula)
 *   GET    /api/imports/templates/:file      modelo DZ23 (<destino>.csv)
 *   PATCH  /api/imports/:id/mapping          { columnMap } (só na prévia)
 *   POST   /api/imports/:id/commit           { duplicateMode, idempotencyKey }
 *   DELETE /api/imports/:id                  desfaz o lote
 * Quem decide o acesso é o servidor (`data_imports` + o recurso de destino); a tela só esconde.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

/** F3-C7: contas a pagar/receber e saldos iniciais de outro ERP entram no financeiro. */
export const IMPORT_TARGETS = ["clientes", "fornecedores", "produtos", "servicos", "finance-titles", "bank-opening-balances"] as const;
export type ImportTarget = (typeof IMPORT_TARGETS)[number];

/** `dz23` = modelo do DZ23; `planilha` = outra planilha (colunas ligadas à mão); os demais, ERPs (E2). */
export const IMPORT_SOURCES = ["dz23", "planilha", "conta_azul", "bling", "omie", "tiny"] as const;
export type ImportSourceId = (typeof IMPORT_SOURCES)[number];
/** O que a pessoa escolhe: uma origem ou deixar o servidor descobrir pelo cabeçalho. */
export type SourceChoice = ImportSourceId | "detectar";

export type ImportBatchStatus = "previa" | "processando" | "concluida" | "parcial" | "desfeita" | "falhou";
export type ImportRowStatus = "valida" | "invalida" | "duplicada" | "criada" | "atualizada" | "pulada";
export type DuplicateMode = "pular" | "atualizar";

/** Mesmo teto do servidor (E1): o arquivo maior nem sai do navegador. */
export const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024;
export const ACCEPTED_IMPORT_EXTENSIONS = [".xlsx", ".csv"] as const;
export const IMPORT_ROWS_PAGE_SIZE = 50;

export interface ColumnMapEntry {
  column: number;
  header: string;
  field: string | null;
}

export interface ImportCounts {
  total: number;
  valid: number;
  invalid: number;
  duplicates: number;
}

export interface ImportPreview {
  batchId: string;
  status: ImportBatchStatus;
  detectedSource: ImportSourceId;
  columnMap: ColumnMapEntry[];
  counts: ImportCounts;
  sampleErrors: string[];
}

export interface ImportCommitResult {
  batchId?: string;
  status: ImportBatchStatus;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  duplicateMode: DuplicateMode;
  failure?: { code: string; message: string };
  replayed?: boolean;
}

export interface ImportKeptReason {
  rowNumber: number;
  recordId: string;
  reason: "EM_USO" | "SEM_PERMISSAO";
  message: string;
}

export interface ImportUndoResult {
  removed: number;
  kept: number;
  keptReasons: ImportKeptReason[];
  updatedNotReverted: number;
}

export interface ImportBatch {
  id: string;
  target: ImportTarget;
  source: ImportSourceId;
  status: ImportBatchStatus;
  fileName: string;
  counts: ImportCounts;
  createdCount: number;
  updatedCount: number;
  columnMap: ColumnMapEntry[];
  duplicateMode: DuplicateMode | null;
  commitResult: ImportCommitResult | null;
  undoResult: ImportUndoResult | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ImportRowError {
  /** Cabeçalho da coluna como está na planilha; `null` = erro da linha inteira. */
  column: string | null;
  field: string | null;
  message: string;
  code?: string;
}

export interface ImportRow {
  rowNumber: number;
  status: ImportRowStatus;
  errors: ImportRowError[];
  raw: string[];
  normalized: Record<string, unknown> | null;
  recordId: string | null;
}

export interface ImportRowsPage {
  items: ImportRow[];
  total: number;
  page: number;
  pageSize: number;
}

function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

const enc = (value: string) => encodeURIComponent(value);
const BASE = "/api/imports";
const OPTIONS = { skipGlobalErrorHandler: true } as const;

/** Confere o arquivo ANTES do envio. Devolve a mensagem do problema (com a próxima ação) ou `null`. */
export function checkImportFile(file: Pick<File, "name" | "size">): string | null {
  const name = file.name.toLowerCase();
  if (!ACCEPTED_IMPORT_EXTENSIONS.some((extension) => name.endsWith(extension))) {
    return "Tipo de arquivo não aceito. Envie .xlsx ou .csv (no Excel: Arquivo > Salvar como).";
  }
  if (file.size === 0) return "O arquivo está vazio. Confira se escolheu a planilha certa.";
  if (file.size > MAX_IMPORT_FILE_BYTES) {
    return "Arquivo grande demais: o limite é 10 MB. Divida a planilha em partes menores e importe uma de cada vez.";
  }
  return null;
}

export async function uploadImport(input: { file: File; target: ImportTarget; source: SourceChoice }): Promise<ImportPreview> {
  const problem = checkImportFile(input.file);
  if (problem) throw new Error(problem);
  const form = new FormData();
  form.append("target", input.target);
  if (input.source !== "detectar") form.append("source", input.source);
  form.append("file", input.file);
  // Sem nova tentativa automática: reenviar criaria outra prévia; ler 10 MB pode demorar.
  return unwrap<ImportPreview>(await api.post(BASE, form, { ...OPTIONS, retry: false, timeoutMs: 120_000 }));
}

export async function getImportBatch(id: string): Promise<ImportBatch> {
  return unwrap<ImportBatch>(await api.get(`${BASE}/${enc(id)}`, OPTIONS));
}

export async function listImportRows(id: string, params: { status?: ImportRowStatus; page: number; pageSize: number }): Promise<ImportRowsPage> {
  const query: Record<string, string | number> = {};
  if (params.status) query.status = params.status;
  query.page = params.page;
  query.pageSize = params.pageSize;
  const data = unwrap<ImportRowsPage>(await api.get(`${BASE}/${enc(id)}/rows`, { ...OPTIONS, query }));
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: typeof data?.total === "number" ? data.total : 0,
    page: typeof data?.page === "number" ? data.page : params.page,
    pageSize: typeof data?.pageSize === "number" ? data.pageSize : params.pageSize,
  };
}

export async function updateImportMapping(id: string, columnMap: ReadonlyArray<{ column: number; field: string | null }>): Promise<ImportPreview> {
  const body = { columnMap: columnMap.map(({ column, field }) => ({ column, field })) };
  return unwrap<ImportPreview>(await api.patch(`${BASE}/${enc(id)}/mapping`, body, OPTIONS));
}

export async function commitImport(id: string, input: { duplicateMode: DuplicateMode; idempotencyKey: string }): Promise<ImportCommitResult> {
  return unwrap<ImportCommitResult>(await api.post(`${BASE}/${enc(id)}/commit`, { duplicateMode: input.duplicateMode, idempotencyKey: input.idempotencyKey }, { ...OPTIONS, timeoutMs: 120_000 }));
}

export async function undoImport(id: string): Promise<ImportUndoResult> {
  return unwrap<ImportUndoResult>(await api.delete(`${BASE}/${enc(id)}`, { ...OPTIONS, timeoutMs: 120_000 }));
}

export async function downloadImportErrors(id: string): Promise<Blob> {
  return api.get<Blob>(`${BASE}/${enc(id)}/errors.csv`, { ...OPTIONS, responseType: "blob" });
}

export async function downloadImportTemplate(target: ImportTarget): Promise<Blob> {
  return api.get<Blob>(`${BASE}/templates/${enc(`${target}.csv`)}`, { ...OPTIONS, responseType: "blob" });
}

/** A prévia que a tela mostra, montada a partir do lote salvo (retomar pelo endereço). */
export function previewFromBatch(batch: ImportBatch): ImportPreview {
  return { batchId: batch.id, status: batch.status, detectedSource: batch.source, columnMap: batch.columnMap, counts: batch.counts, sampleErrors: [] };
}

/** Mensagem do servidor (já em português, com a próxima ação) ou uma genérica. */
export function importErrorMessage(error: unknown, fallback = "Não foi possível concluir. Confira a internet e tente de novo."): string {
  if (error instanceof ApiError && error.message) return error.message;
  if (error instanceof Error && error.message && !(error instanceof ApiError) && /^(Arquivo|Tipo de arquivo|O arquivo)/u.test(error.message)) return error.message;
  return fallback;
}

/** Salva um arquivo vindo do servidor (CSV de erros, modelo) sem passar pela pasta de downloads do app. */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.click();
  URL.revokeObjectURL(url);
}
