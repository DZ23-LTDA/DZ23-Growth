/**
 * F3-I3 — conciliação bancária, consumindo a API da D1 (extratos), da F3-PDF (extrato em PDF com conferência) e da D5:
 *   GET  /api/finance/reconciliation                      linhas + sugestões (pendentes) + trilha
 *   GET  /api/finance/reconciliation/summary              saldo do extrato × saldo do DZ23
 *   POST /api/finance/reconciliation/{confirm|create-title|transfer|ignore|batch}
 *   POST /api/finance/reconciliations/:id/undo            motivo de 5 a 500 letras
 *   GET|PATCH|POST /api/finance/reconciliation-rules…
 *   POST|GET /api/finance/bank-accounts/:id/statements[/pdf[/:batchId[/review|/discard]]]
 * Quem decide o acesso é o servidor (`reconciliation.<ação>` e o escopo de contas do perfil); a tela só esconde.
 * Dinheiro sempre em centavos inteiros (`*Cents`). Conta e pessoa vão pela API direta (nada de `features/banking`).
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

const OPTIONS = { skipGlobalErrorHandler: true } as const;
const enc = (value: string) => encodeURIComponent(value);

function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

/** Código do servidor (`details.serverCode`) de um erro da API. */
export function serverCodeOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const code = error.details?.serverCode;
  return typeof code === "string" ? code : undefined;
}

/** Erro que a própria tela detectou, com a mensagem já em português para a pessoa (nada foi enviado). */
export class ScreenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScreenError";
  }
}

/** Mensagem do servidor (já em português, com a próxima ação) ou uma genérica. */
export function errorMessage(error: unknown, fallback = "Não foi possível concluir. Confira a internet e tente de novo."): string {
  if ((error instanceof ApiError || error instanceof ScreenError) && error.message) return error.message;
  return fallback;
}

/** 503: a trilha ou o provedor não responderam; nada foi gravado. */
export function isUnavailable(error: unknown): boolean {
  return error instanceof ApiError && error.httpStatus === 503;
}

export function isForbiddenError(error: unknown): boolean {
  return error instanceof ApiError && (error.httpStatus === 403 || error.code === "forbidden");
}

/* ------------------------------------------------------------------------------------------------
 * Tipos
 * ---------------------------------------------------------------------------------------------- */

export type LineStatus = "pendente" | "conciliada" | "ignorada";
export type Direction = "receber" | "pagar";
export type SuggestionKind = "baixa_existente" | "baixa_nova" | "baixa_multipla" | "transferencia" | "titulo_novo_por_regra" | "duplicata";
export type ReconciliationKind = "baixa_nova" | "baixa_existente" | "titulo_novo" | "transferencia" | "ignorada";

export interface SuggestedInstallment {
  installmentId: string;
  principalCents: number;
  fineCents: number;
  interestCents: number;
  discountCents: number;
}

export interface Suggestion {
  kind: SuggestionKind;
  /** 0 a 100. */
  confidence: number;
  settlementIds?: string[];
  installments?: SuggestedInstallment[];
  counterpartTransactionId?: string;
  ruleId?: string;
  proposedDocument?: { direction: Direction; partyId?: string; categoryId: string; costCenterId?: string; description: string };
  /**
   * Só em `baixa_existente` (F3-FIX10): de onde veio a baixa, estruturado (a tela não precisa ler o texto de `reasons`).
   * `source` = como a baixa nasceu (cobranca, manual, pdv, lote…); `documentOrigin` = origem do título;
   * `providerFee` = é a tarifa que o provedor descontou; `paidOn` = data do pagamento (AAAA-MM-DD).
   */
  origin?: { source: string; documentOrigin: string; providerFee: boolean; paidOn: string; documentId: string };
  reasons: string[];
}

export interface TrailEntry {
  id: string;
  groupId: string;
  kind: ReconciliationKind;
  auto: boolean;
  ruleId: string | null;
  confidence: number;
  note: string | null;
  by: string;
  /** Nome de exibição de quem conciliou (F3-FIX10). `null` para o sistema ou pessoa sem nome. */
  byName?: string | null;
  at: string;
  items: Array<{ line: number; settlementId: string | null; transferId: string | null; documentId: string | null }>;
  undone: { reason: string; at: string; by: string; byName?: string | null } | null;
}

export interface ReconciliationLine {
  id: string;
  bankAccountId: string;
  postedOn: string;
  /** Com sinal: entrada positiva, saída negativa. */
  amountCents: number;
  description: string;
  counterpartyName: string | null;
  counterpartyDocument: string | null;
  status: LineStatus;
  duplicateOf: string | null;
  twinId: string | null;
  source: "arquivo" | "open_finance";
  suggestions: Suggestion[];
  trail: TrailEntry[];
}

export interface ReconciliationPage {
  items: ReconciliationLine[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ReconciliationSummaryData {
  bankAccountId: string;
  pendingCount: number;
  pendingInCents: number;
  /** Positivo. */
  pendingOutCents: number;
  statementBalanceCents: number | null;
  statementBalanceOn: string | null;
  ledgerBalanceCents: number;
  ledgerBalanceOn: string;
  /** Extrato − DZ23; `null` sem saldo no extrato. */
  differenceCents: number | null;
}

export interface BankAccountOption {
  id: string;
  name: string;
  kind: string;
  bankCode: string | null;
  active: boolean;
}

export interface CategoryOption {
  id: string;
  name: string;
  kind: "receita" | "despesa";
  active: boolean;
}

export interface OpenTitle {
  installmentId: string;
  documentId: string;
  direction: Direction;
  number: number;
  installmentsCount: number;
  partyName: string | null;
  description: string;
  dueDate: string;
  amountCents: number;
  openCents: number;
  status: string;
  overdue: boolean;
}

export interface AmountDue {
  principalCents: number;
  fineCents: number;
  interestCents: number;
  discountCents: number;
  totalCents: number;
  lateDays: number;
}

export type RuleAction = "sugerir" | "conciliar_automatico";

export interface ReconciliationRule {
  id: string;
  bankAccountId: string | null;
  matchText: string;
  direction: Direction;
  amountMinCents: number | null;
  amountMaxCents: number | null;
  partyId: string | null;
  categoryId: string;
  costCenterId: string | null;
  action: RuleAction;
  hits: number;
  active: boolean;
}

export interface BatchResult {
  results: Array<{ transactionId: string; ok: boolean; code?: string }>;
  okCount: number;
  failedCount: number;
}

/* ------------------------------------------------------------------------------------------------
 * Contas, categorias e títulos em aberto (API direta)
 * ---------------------------------------------------------------------------------------------- */

export async function listBankAccountOptions(): Promise<BankAccountOption[]> {
  const data = unwrap<{ items?: BankAccountOption[] }>(await api.get("/api/finance/bank-accounts", { ...OPTIONS, query: { active: true } }));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function listCategoryOptions(): Promise<CategoryOption[]> {
  const data = unwrap<{ items?: CategoryOption[] }>(await api.get("/api/finance/categories", { ...OPTIONS, query: { active: true } }));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function listOpenTitles(params: { direction: Direction; status?: "aberta" | "parcial"; q?: string; pageSize?: number }): Promise<OpenTitle[]> {
  const data = unwrap<{ items?: OpenTitle[] }>(await api.get("/api/finance/titles", {
    ...OPTIONS,
    query: { direction: params.direction, status: params.status, q: params.q, page: 1, pageSize: params.pageSize ?? 200 },
  }));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function getAmountDue(installmentId: string, payDate: string): Promise<AmountDue> {
  const data = unwrap<{ amountDue: AmountDue }>(await api.get(`/api/finance/installments/${enc(installmentId)}/amount-due`, { ...OPTIONS, query: { payDate } }));
  return data.amountDue;
}

/* ------------------------------------------------------------------------------------------------
 * Conciliação
 * ---------------------------------------------------------------------------------------------- */

export interface ListLinesParams {
  bankAccountId: string;
  status: LineStatus;
  page: number;
  pageSize: number;
}

export async function listReconciliationLines(params: ListLinesParams): Promise<ReconciliationPage> {
  const data = unwrap<Partial<ReconciliationPage>>(await api.get("/api/finance/reconciliation", {
    ...OPTIONS,
    query: { bankAccountId: params.bankAccountId, status: params.status, page: params.page, pageSize: params.pageSize },
  }));
  return {
    items: Array.isArray(data?.items) ? data.items.map((line) => ({ ...line, suggestions: line.suggestions ?? [], trail: line.trail ?? [] })) : [],
    total: typeof data?.total === "number" ? data.total : 0,
    page: typeof data?.page === "number" ? data.page : params.page,
    pageSize: typeof data?.pageSize === "number" ? data.pageSize : params.pageSize,
  };
}

export async function getReconciliationSummary(bankAccountId: string): Promise<ReconciliationSummaryData> {
  return unwrap<ReconciliationSummaryData>(await api.get("/api/finance/reconciliation/summary", { ...OPTIONS, query: { bankAccountId } }));
}

const BASE = "/api/finance/reconciliation";

export interface ConfirmBody {
  transactionId: string;
  kind: "baixa_existente" | "baixa_nova";
  settlementIds?: string[];
  installments?: SuggestedInstallment[];
  idempotencyKey: string;
}

export interface CreateTitleBody {
  transactionId: string;
  categoryId: string;
  description: string;
  partyId?: string;
  costCenterId?: string;
  ruleId?: string;
  learnRule?: boolean;
  idempotencyKey: string;
}

export const confirmReconciliation = async (body: ConfirmBody): Promise<unknown> => unwrap(await api.post(`${BASE}/confirm`, body, OPTIONS));
export const createTitleFromLine = async (body: CreateTitleBody): Promise<unknown> => unwrap(await api.post(`${BASE}/create-title`, body, OPTIONS));
export const reconcileTransfer = async (body: { transactionId: string; counterpartTransactionId: string; idempotencyKey: string }): Promise<unknown> =>
  unwrap(await api.post(`${BASE}/transfer`, body, OPTIONS));
export const ignoreLine = async (body: { transactionId: string; reason: string }): Promise<unknown> => unwrap(await api.post(`${BASE}/ignore`, body, OPTIONS));
export const confirmBatch = async (items: Array<{ transactionId: string; suggestionIndex: number }>): Promise<BatchResult> =>
  unwrap<BatchResult>(await api.post(`${BASE}/batch`, { items }, { ...OPTIONS, timeoutMs: 120_000, retry: false }));
export const undoReconciliation = async (id: string, reason: string): Promise<unknown> =>
  unwrap(await api.post(`/api/finance/reconciliations/${enc(id)}/undo`, { reason }, OPTIONS));

/* ------------------------------------------------------------------------------------------------
 * Regras
 * ---------------------------------------------------------------------------------------------- */

export async function listRules(): Promise<ReconciliationRule[]> {
  const data = unwrap<{ items?: ReconciliationRule[] }>(await api.get("/api/finance/reconciliation-rules", { ...OPTIONS, query: { active: true } }));
  return Array.isArray(data?.items) ? data.items : [];
}

export const changeRuleAction = async (id: string, action: RuleAction): Promise<unknown> =>
  unwrap(await api.patch(`/api/finance/reconciliation-rules/${enc(id)}`, { action }, OPTIONS));
export const deactivateRule = async (id: string): Promise<unknown> =>
  unwrap(await api.post(`/api/finance/reconciliation-rules/${enc(id)}/deactivate`, {}, OPTIONS));

/* ------------------------------------------------------------------------------------------------
 * Extratos: OFX, CSV e PDF
 * ---------------------------------------------------------------------------------------------- */

/** Mesmo teto do servidor: o arquivo maior nem sai do navegador. */
export const MAX_STATEMENT_BYTES = 5 * 1024 * 1024;
export const ACCEPTED_STATEMENT_EXTENSIONS = [".ofx", ".qfx", ".csv", ".pdf"] as const;
export type StatementFileKind = "ofx" | "csv" | "pdf";

export function statementKindOf(name: string): StatementFileKind | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".ofx") || lower.endsWith(".qfx")) return "ofx";
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".pdf")) return "pdf";
  return null;
}

/** Confere o arquivo ANTES do envio. Devolve a mensagem do problema (com a próxima ação) ou `null`. */
export function checkStatementFile(file: Pick<File, "name" | "size">): string | null {
  if (!statementKindOf(file.name)) return "Tipo de arquivo não aceito. Envie o extrato em OFX, CSV ou PDF (no internet banking: exportar extrato).";
  if (file.size === 0) return "O arquivo está vazio. Confira se escolheu o extrato certo.";
  if (file.size > MAX_STATEMENT_BYTES) return "O arquivo passa de 5 MB. Exporte um período menor (um mês, por exemplo) e envie de novo.";
  return null;
}

export interface CsvMapping {
  dateColumn: string;
  dateFormat: "DD/MM/AAAA" | "AAAA-MM-DD";
  descriptionColumn: string;
  amountColumn?: string;
  debitColumn?: string;
  creditColumn?: string;
  decimal: "," | ".";
  documentColumn?: string;
}

export interface StatementImportResult {
  importId: string;
  totalLines: number;
  newLines: number;
  duplicateLines: number;
  reused: boolean;
  accountMismatch?: boolean;
  skippedZeroLines?: number;
  probableDuplicateLines?: number;
}

export interface StatementImportRecord {
  id: string;
  source: string;
  fileName: string | null;
  periodFrom: string;
  periodTo: string;
  totalLines: number;
  newLines: number;
  createdAt: string;
}

export async function uploadStatement(bankAccountId: string, file: File, csvMapping?: CsvMapping): Promise<StatementImportResult> {
  const problem = checkStatementFile(file);
  if (problem) throw new Error(problem);
  const form = new FormData();
  form.append("file", file);
  const kind = statementKindOf(file.name);
  if (kind === "ofx" || kind === "csv") form.append("format", kind);
  if (csvMapping) form.append("csvMapping", JSON.stringify(csvMapping));
  // Sem nova tentativa automática: reenviar não cria nada de novo (o servidor reconhece o mesmo arquivo), mas ler 5 MB demora.
  return unwrap<StatementImportResult>(await api.post(`/api/finance/bank-accounts/${enc(bankAccountId)}/statements`, form, { ...OPTIONS, retry: false, timeoutMs: 120_000 }));
}

export async function listStatementImports(bankAccountId: string): Promise<StatementImportRecord[]> {
  const data = unwrap<{ items?: StatementImportRecord[] }>(await api.get(`/api/finance/bank-accounts/${enc(bankAccountId)}/statements`, { ...OPTIONS, query: { page: 1, pageSize: 50 } }));
  return Array.isArray(data?.items) ? data.items : [];
}

export type PdfBatchStatus = "extraido" | "conferido" | "importado" | "descartado";
export type PdfLineDecision = "pendente" | "importar" | "excluir";
export type PdfLineReason = "sinal_incerto" | "data_fora_do_periodo" | "saldo_da_linha_nao_bate" | "valor_ilegivel" | "data_ilegivel" | "sem_descricao";

export interface PdfLine {
  id: string;
  lineNo: number;
  postedOn: string | null;
  amountCents: number | null;
  description: string;
  document: string | null;
  balanceAfterCents: number | null;
  reasons: PdfLineReason[];
  decision: PdfLineDecision;
  edited: boolean;
}

export interface PdfBatchSummary {
  batchId: string;
  bankAccountId: string;
  status: PdfBatchStatus;
  layout: string;
  fileLabel: string;
  pageCount: number;
  periodFrom: string | null;
  periodTo: string | null;
  openingBalanceCents: number | null;
  closingBalanceCents: number | null;
  linesSumCents: number;
  expectedChangeCents: number | null;
  differenceCents: number | null;
  differenceAccepted: boolean;
  totalLines: number;
  flaggedLines: number;
  importId: string | null;
  importedLines: number | null;
  excludedLines: number | null;
  createdAt: string;
  createdBy: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
  concludedAt: string | null;
  expiresAt: string;
}

export type PdfBatch = PdfBatchSummary & { lines?: PdfLine[]; reused?: boolean };

export interface PdfReviewLineInput {
  id: string;
  decision?: "importar" | "excluir";
  postedOn?: string;
  amountCents?: number;
  description?: string;
}

export interface PdfReviewResult {
  batchId: string;
  status: "importado";
  importId: string;
  newLines: number;
  duplicateLines: number;
  probableDuplicateLines?: number;
  importedLines: number;
  excludedLines: number;
  editedLines?: number;
  differenceCents: number | null;
  differenceAccepted: boolean;
}

export interface PdfReviewProblem {
  lineNo: number | null;
  problem: "confirmacao_obrigatoria" | "valor_ou_data_ausente" | "data_fora_do_periodo" | "linha_desconhecida";
}

const pdfBase = (accountId: string) => `/api/finance/bank-accounts/${enc(accountId)}/statements/pdf`;

export async function uploadStatementPdf(bankAccountId: string, file: File): Promise<PdfBatch> {
  const problem = checkStatementFile(file);
  if (problem) throw new Error(problem);
  const form = new FormData();
  form.append("file", file);
  return unwrap<PdfBatch>(await api.post(pdfBase(bankAccountId), form, { ...OPTIONS, retry: false, timeoutMs: 120_000 }));
}

export async function listStatementPdfs(bankAccountId: string): Promise<PdfBatchSummary[]> {
  const data = unwrap<{ items?: PdfBatchSummary[] }>(await api.get(pdfBase(bankAccountId), { ...OPTIONS, query: { page: 1, pageSize: 50 } }));
  return Array.isArray(data?.items) ? data.items : [];
}

export async function getStatementPdf(bankAccountId: string, batchId: string): Promise<PdfBatch> {
  return unwrap<PdfBatch>(await api.get(`${pdfBase(bankAccountId)}/${enc(batchId)}`, OPTIONS));
}

export async function reviewStatementPdf(
  bankAccountId: string,
  batchId: string,
  body: { lines?: PdfReviewLineInput[]; acceptDifference?: boolean },
): Promise<PdfReviewResult> {
  return unwrap<PdfReviewResult>(await api.post(`${pdfBase(bankAccountId)}/${enc(batchId)}/review`, body, { ...OPTIONS, retry: false, timeoutMs: 120_000 }));
}

export async function discardStatementPdf(bankAccountId: string, batchId: string): Promise<{ batchId: string; status: "descartado" }> {
  return unwrap(await api.post(`${pdfBase(bankAccountId)}/${enc(batchId)}/discard`, {}, OPTIONS));
}

/** Linhas com problema que o servidor devolve na conferência (`details.lines`). */
export function reviewProblemsOf(error: unknown): PdfReviewProblem[] {
  if (!(error instanceof ApiError)) return [];
  const lines = error.details?.lines;
  return Array.isArray(lines) ? (lines as PdfReviewProblem[]) : [];
}

/** Diferença entre a soma e os saldos do PDF, quando o servidor a manda. */
export function differenceOf(error: unknown): number | null {
  if (!(error instanceof ApiError)) return null;
  const value = error.details?.differenceCents;
  return typeof value === "number" ? value : null;
}

/* ------------------------------------------------------------------------------------------------
 * Aplicar uma sugestão (o botão "Confirmar" faz a chamada certa para o tipo dela)
 * ---------------------------------------------------------------------------------------------- */

export const DUPLICATE_IGNORE_REASON = "Duplicata: a mesma transação já foi conciliada pela linha irmã.";

const STALE_SUGGESTION = "A sugestão veio incompleta e nada foi enviado. Atualize a tela e tente de novo.";

export async function applySuggestionRequest(line: Pick<ReconciliationLine, "id">, suggestion: Suggestion, idempotencyKey: string): Promise<unknown> {
  switch (suggestion.kind) {
    case "baixa_existente":
      if (!suggestion.settlementIds || suggestion.settlementIds.length === 0) throw new ScreenError(STALE_SUGGESTION);
      return confirmReconciliation({ transactionId: line.id, kind: "baixa_existente", settlementIds: suggestion.settlementIds, idempotencyKey });
    case "baixa_nova":
    case "baixa_multipla":
      if (!suggestion.installments || suggestion.installments.length === 0) throw new ScreenError(STALE_SUGGESTION);
      return confirmReconciliation({ transactionId: line.id, kind: "baixa_nova", installments: suggestion.installments, idempotencyKey });
    case "transferencia":
      if (!suggestion.counterpartTransactionId) throw new ScreenError(STALE_SUGGESTION);
      return reconcileTransfer({ transactionId: line.id, counterpartTransactionId: suggestion.counterpartTransactionId, idempotencyKey });
    case "titulo_novo_por_regra": {
      const document = suggestion.proposedDocument;
      if (!document) throw new ScreenError("A sugestão não trouxe o lançamento a criar. Atualize a tela.");
      return createTitleFromLine({
        transactionId: line.id,
        categoryId: document.categoryId,
        description: document.description,
        ...(document.partyId ? { partyId: document.partyId } : {}),
        ...(document.costCenterId ? { costCenterId: document.costCenterId } : {}),
        ...(suggestion.ruleId ? { ruleId: suggestion.ruleId } : {}),
        idempotencyKey,
      });
    }
    case "duplicata":
      return ignoreLine({ transactionId: line.id, reason: DUPLICATE_IGNORE_REASON });
  }
}
