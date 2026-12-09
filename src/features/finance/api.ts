/**
 * F3-I1 — contas a receber e a pagar no domínio novo do financeiro (`/api/finance/*`, F3-B3/B4/B5/B8, E1, D4).
 *
 * Só leitura e escrita HTTP; quem decide o acesso e as contas é o servidor. Dinheiro sempre em centavos
 * inteiros (`*Cents`), percentuais em pontos-base (`*Bp`), datas `AAAA-MM-DD` (o "hoje" e o atraso são do
 * servidor, no fuso da empresa).
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import type { FinanceDirection, FinanceOrigin, FinancePaymentMethod, InstallmentStatus } from "../../../backend/shared/src/finance";

export type { FinanceDirection, FinanceOrigin, FinancePaymentMethod, InstallmentStatus };

export type TitleStatusFilter = InstallmentStatus | "vencida";

export interface TitleListItem {
  installmentId: string;
  documentId: string;
  direction: FinanceDirection;
  number: number;
  installments: number;
  partyId: string | null;
  partyName: string | null;
  description: string;
  documentNumber: string | null;
  competenceDate: string;
  dueDate: string;
  amountCents: number;
  paidCents: number;
  openCents: number;
  status: InstallmentStatus;
  /** Quem diz que está atrasada é o servidor (fuso da empresa). */
  overdue: boolean;
  origin: FinanceOrigin;
  /** Id da venda/contrato de origem (a lista passou a mandar na F3-FIX10): o selo vira link para a venda/contrato. */
  originRef?: string | null;
  originLabel: string;
  documentStatus: "ativo" | "cancelado" | "renegociado";
  categoryIds: string[];
  categoryNames: string[];
  costCenterIds: string[];
  costCenterNames: string[];
  ownerId: string;
  expectedBankAccountId: string | null;
  paymentMethod: FinancePaymentMethod | null;
  dunningPaused: boolean;
  /** F3-FIX12: data (AAAA-MM-DD) da última baixa não estornada, só quando a parcela está paga; senão `null`. */
  paidOn: string | null;
  /** F3-FIX12: criação do título, ISO 8601. */
  createdAt: string;
}

export interface TitleTotals {
  amountCents: number;
  paidCents: number;
  openCents: number;
  overdueCents: number;
}

export interface TitlesPage {
  items: TitleListItem[];
  total: number;
  page: number;
  pageSize: number;
  totals: TitleTotals;
  /** O perfil vê só parte: os totais somam só o visível. */
  partial: boolean;
}

export interface TitleListParams {
  direction: FinanceDirection;
  status?: TitleStatusFilter;
  dueFrom?: string;
  dueTo?: string;
  competence?: string;
  partyId?: string;
  categoryId?: string;
  costCenterId?: string;
  bankAccountId?: string;
  origin?: FinanceOrigin;
  q?: string;
  page: number;
  pageSize: number;
}

export interface TitleDocument {
  id: string;
  direction: FinanceDirection;
  partyId: string | null;
  description: string;
  documentNumber: string | null;
  competenceDate: string;
  origin: FinanceOrigin;
  originRef: string | null;
  totalCents: number;
  installmentsCount: number;
  fineBp: number;
  interestMonthlyBp: number;
  status: "ativo" | "cancelado" | "renegociado";
  renegotiationId: string | null;
  ownerId: string;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface TitleAllocation {
  documentId: string;
  line: number;
  categoryId: string;
  costCenterId: string | null;
  amountCents: number;
  categoryName: string | null;
  costCenterName: string | null;
}

export interface TitleInstallment {
  id: string;
  documentId: string;
  number: number;
  dueDate: string;
  amountCents: number;
  discountCents: number;
  discountUntil: string | null;
  status: InstallmentStatus;
  paidCents: number;
  openCents: number;
  expectedBankAccountId: string | null;
  paymentMethod: FinancePaymentMethod | null;
  ownerId: string;
  dunningPaused: boolean;
  cancelledAt: string | null;
  cancelReason: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface TitleSettlement {
  id: string;
  installmentId: string;
  kind: "baixa" | "estorno";
  reversalOf: string | null;
  paidOn: string;
  bankAccountId: string;
  principalCents: number;
  fineCents: number;
  interestCents: number;
  discountCents: number;
  totalCents: number;
  method: FinancePaymentMethod;
  source: string;
  sourceRef: string | null;
  reason: string | null;
  createdAt: string;
  createdBy: string;
}

export interface TitleAttachment {
  id: string;
  documentId: string;
  fileName: string;
  mime: "application/pdf" | "image/png" | "image/jpeg";
  sizeBytes: number;
  createdAt: string;
  createdBy: string;
}

export interface TitleDetailData {
  document: TitleDocument;
  originLabel: string;
  /** Veio de venda, contrato, PDV ou comissão: valor, rateio, pessoa e parcelas só mudam pela origem. */
  locked: boolean;
  lockedMessage: string | null;
  allocations: TitleAllocation[];
  installments: TitleInstallment[];
  settlements: TitleSettlement[];
  attachments: TitleAttachment[];
  historyPath: string;
}

export interface AmountDue {
  principalCents: number;
  fineCents: number;
  interestCents: number;
  discountCents: number;
  totalCents: number;
  lateDays: number;
}

/** Resultado de cada cobrança da parcela alterada (reprogramar, cancelar, renegociar). */
export interface ChargeCancellation {
  installmentId: string;
  status: "cancelada" | "encerrada" | "falhou";
  chargeId?: string;
  code?: string;
  message?: string;
}

export interface CategorySuggestion {
  categoryId: string;
  categoryName: string;
  source: "historico" | "regra_conciliacao";
  uses?: number;
}

export interface DocumentDraft {
  direction: FinanceDirection;
  partyId: string | null;
  description: string;
  documentNumber: string | null;
  competenceDate: string;
  allocations: Array<{ categoryId: string; costCenterId?: string; amountCents: number }>;
  installments: Array<{ dueDate: string; amountCents: number; discountCents?: number; discountUntil?: string }>;
  fineBp: number;
  interestMonthlyBp: number;
  expectedBankAccountId: string | null;
  paymentMethod: FinancePaymentMethod | null;
  notes: string | null;
}

export interface FinanceCategory { id: string; name: string; kind: "receita" | "despesa"; active: boolean; parentId: string | null }
export interface FinanceCostCenter { id: string; name: string; code: string | null; active: boolean }
export interface FinanceBankAccount { id: string; name: string; kind: string; isDefault: boolean; active: boolean }
export interface FinanceSettings { defaultFineBp: number; defaultInterestMonthlyBp: number }

export interface PartyOption {
  id: string;
  label: string;
  /** `pf` = pessoa física (multa de consumo limitada a 2%). */
  kind: "pf" | "pj" | "estrangeiro";
}

/* ---------------------------------- helpers ---------------------------------- */

/** O servidor responde `{ success, data }`; aqui sai só o `data`. */
export function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

const enc = (value: string) => encodeURIComponent(value);

function clean(query: object): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(query) as Array<[string, unknown]>) {
    if (value === undefined || value === null || value === "") continue;
    out[key] = value as string | number;
  }
  return out;
}

/* ---------------------------------- títulos ---------------------------------- */

export async function listTitles(params: TitleListParams): Promise<TitlesPage> {
  const data = unwrap<Partial<TitlesPage>>(await api.get("/api/finance/titles", { query: clean(params) }));
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: typeof data?.total === "number" ? data.total : 0,
    page: typeof data?.page === "number" ? data.page : params.page,
    pageSize: typeof data?.pageSize === "number" ? data.pageSize : params.pageSize,
    totals: data?.totals ?? { amountCents: 0, paidCents: 0, openCents: 0, overdueCents: 0 },
    partial: Boolean(data?.partial),
  };
}

export async function getDocument(id: string): Promise<TitleDetailData> {
  return unwrap<{ document: TitleDetailData }>(await api.get(`/api/finance/documents/${enc(id)}`, { skipGlobalErrorHandler: true })).document;
}

/** Corpo do `POST /api/finance/documents` (montado por `toCreateBody`). */
export type CreateDocumentBody = Record<string, unknown> & { idempotencyKey: string };

export async function createDocument(body: CreateDocumentBody): Promise<TitleDetailData> {
  return unwrap<{ document: TitleDetailData }>(await api.post("/api/finance/documents", body, { idempotencyKey: body.idempotencyKey, skipGlobalErrorHandler: true })).document;
}

export interface UpdateDocumentBody {
  description?: string;
  documentNumber?: string | null;
  notes?: string | null;
  competenceDate?: string;
  allocations?: Array<{ categoryId: string; costCenterId?: string; amountCents: number }>;
}

export async function updateDocument(id: string, body: UpdateDocumentBody): Promise<TitleDetailData> {
  return unwrap<{ document: TitleDetailData }>(await api.patch(`/api/finance/documents/${enc(id)}`, body, { skipGlobalErrorHandler: true })).document;
}

export async function cloneDocument(id: string): Promise<DocumentDraft> {
  return unwrap<{ draft: DocumentDraft }>(await api.post(`/api/finance/documents/${enc(id)}/clone`, {}, { skipGlobalErrorHandler: true })).draft;
}

export async function getAmountDue(installmentId: string, payDate: string): Promise<AmountDue> {
  return unwrap<{ amountDue: AmountDue }>(
    await api.get(`/api/finance/installments/${enc(installmentId)}/amount-due`, { query: { payDate }, skipGlobalErrorHandler: true }),
  ).amountDue;
}

export interface SettleBody {
  paidOn: string;
  bankAccountId: string;
  method: FinancePaymentMethod;
  principalCents?: number;
  fineCents?: number;
  interestCents?: number;
  discountCents?: number;
  idempotencyKey: string;
}

export async function settleInstallment(installmentId: string, body: SettleBody): Promise<{ settlement: TitleSettlement; installment: TitleInstallment }> {
  return unwrap(await api.post(`/api/finance/installments/${enc(installmentId)}/settle`, body, { idempotencyKey: body.idempotencyKey, skipGlobalErrorHandler: true }));
}

export async function reverseSettlement(settlementId: string, body: { reason: string; idempotencyKey: string }): Promise<{ settlement: TitleSettlement; installment: TitleInstallment }> {
  return unwrap(await api.post(`/api/finance/settlements/${enc(settlementId)}/reverse`, body, { idempotencyKey: body.idempotencyKey, skipGlobalErrorHandler: true }));
}

export async function rescheduleInstallment(installmentId: string, body: { dueDate: string; reason: string }): Promise<{ installment: TitleInstallment; charges: ChargeCancellation[] }> {
  const data = unwrap<{ installment: TitleInstallment; charges?: ChargeCancellation[] }>(
    await api.post(`/api/finance/installments/${enc(installmentId)}/reschedule`, body, { skipGlobalErrorHandler: true }),
  );
  return { installment: data.installment, charges: data.charges ?? [] };
}

export async function cancelInstallments(body: { installmentIds: string[]; reason: string }): Promise<{ cancelled: number; charges: ChargeCancellation[] }> {
  const data = unwrap<{ cancelled: number; charges?: ChargeCancellation[] }>(await api.post("/api/finance/installments/cancel", body, { skipGlobalErrorHandler: true }));
  return { cancelled: data.cancelled, charges: data.charges ?? [] };
}

export interface RenegotiateBody {
  installmentIds: string[];
  adjustmentCents: number;
  reason: string;
  installments: Array<{ dueDate: string; amountCents: number }>;
  idempotencyKey: string;
}

export async function renegotiate(body: RenegotiateBody): Promise<{ document: TitleDetailData; charges: ChargeCancellation[] }> {
  const data = unwrap<{ document: TitleDetailData; charges?: ChargeCancellation[] }>(
    await api.post("/api/finance/renegotiations", body, { idempotencyKey: body.idempotencyKey, skipGlobalErrorHandler: true }),
  );
  return { document: data.document, charges: data.charges ?? [] };
}

export async function suggestCategory(input: { direction: FinanceDirection; partyId?: string; description?: string }): Promise<CategorySuggestion | null> {
  const data = unwrap<{ suggestion: CategorySuggestion | null }>(await api.get("/api/finance/suggestions/category", { query: clean(input), skipGlobalErrorHandler: true }));
  return data?.suggestion ?? null;
}

/* ---------------------------------- anexos ---------------------------------- */

export async function uploadAttachment(documentId: string, file: File): Promise<TitleAttachment> {
  const form = new FormData();
  form.append("file", file);
  return unwrap<{ attachment: TitleAttachment }>(await api.post(`/api/finance/documents/${enc(documentId)}/attachments`, form, { skipGlobalErrorHandler: true })).attachment;
}

export async function downloadAttachment(documentId: string, attachmentId: string): Promise<Blob> {
  return (await api.get(`/api/finance/documents/${enc(documentId)}/attachments/${enc(attachmentId)}`, { responseType: "blob", skipGlobalErrorHandler: true })) as Blob;
}

export async function deleteAttachment(documentId: string, attachmentId: string): Promise<void> {
  await api.delete(`/api/finance/documents/${enc(documentId)}/attachments/${enc(attachmentId)}`, { skipGlobalErrorHandler: true });
}

/* ---------------------------------- cadastros (B4) ---------------------------------- */

function itemsOf<T>(raw: unknown): T[] {
  const data = unwrap<{ items?: T[] }>(raw);
  return Array.isArray(data?.items) ? data.items : [];
}

export async function listCategories(): Promise<FinanceCategory[]> {
  return itemsOf<FinanceCategory>(await api.get("/api/finance/categories", { query: { active: "true" }, skipGlobalErrorHandler: true }));
}

export async function listCostCenters(): Promise<FinanceCostCenter[]> {
  return itemsOf<FinanceCostCenter>(await api.get("/api/finance/cost-centers", { query: { active: "true" }, skipGlobalErrorHandler: true }));
}

export async function listBankAccounts(): Promise<FinanceBankAccount[]> {
  return itemsOf<FinanceBankAccount>(await api.get("/api/finance/bank-accounts", { query: { active: "true" }, skipGlobalErrorHandler: true }));
}

export async function getFinanceSettings(): Promise<FinanceSettings> {
  const data = unwrap<{ settings?: Partial<FinanceSettings> }>(await api.get("/api/finance/settings", { skipGlobalErrorHandler: true }));
  return { defaultFineBp: data?.settings?.defaultFineBp ?? 200, defaultInterestMonthlyBp: data?.settings?.defaultInterestMonthlyBp ?? 100 };
}

/** Pessoas por papel (cliente na conta a receber, fornecedor na a pagar), com o tipo para o limite de multa. */
export async function searchParties(direction: FinanceDirection, q: string): Promise<PartyOption[]> {
  const data = unwrap<{ items?: Array<{ id: string; name: string; tradeName?: string; kind: PartyOption["kind"] }> }>(
    await api.get("/api/parties", { query: { role: direction === "receber" ? "customer" : "supplier", q: q.trim(), active: "true", pageSize: 20 }, skipGlobalErrorHandler: true }),
  );
  return (Array.isArray(data?.items) ? data.items : []).map((party) => ({ id: party.id, label: party.name, kind: party.kind }));
}

/* ---------------------------------- contas fixas (B8) ---------------------------------- */

export type RecurrenceFrequency = "mensal" | "semanal" | "quinzenal" | "anual";
export type RecurrenceStatus = "ativa" | "pausada" | "encerrada";
export type RecurrenceEnd = { mode: "sem_fim" } | { mode: "ate_data"; date: string } | { mode: "n_vezes"; count: number };

export interface Recurrence {
  id: string;
  direction: FinanceDirection;
  partyId: string | null;
  description: string;
  frequency: RecurrenceFrequency;
  dayOfMonth: number | null;
  startDate: string;
  end: RecurrenceEnd;
  generatedCount: number;
  skippedCount: number;
  nextDate: string | null;
  generateDaysBefore: number;
  status: RecurrenceStatus;
  template: { allocations: Array<{ categoryId: string; costCenterId: string | null; amountCents: number }>; paymentMethod?: FinancePaymentMethod | null };
  totalCents: number;
  upcoming: string[];
}

export async function listRecurrences(direction?: FinanceDirection): Promise<Recurrence[]> {
  return itemsOf<Recurrence>(await api.get("/api/finance/recurrences", { ...(direction ? { query: { direction } } : {}), skipGlobalErrorHandler: true }));
}

export interface CreateRecurrenceBody {
  idempotencyKey: string;
  direction: FinanceDirection;
  partyId?: string;
  description: string;
  frequency: RecurrenceFrequency;
  dayOfMonth?: number;
  startDate: string;
  end: RecurrenceEnd;
  generateDaysBefore?: number;
  template: { allocations: Array<{ categoryId: string; costCenterId?: string; amountCents: number }>; paymentMethod?: FinancePaymentMethod };
}

export async function createRecurrence(body: CreateRecurrenceBody): Promise<Recurrence> {
  return unwrap<{ recurrence: Recurrence }>(await api.post("/api/finance/recurrences", body, { idempotencyKey: body.idempotencyKey, skipGlobalErrorHandler: true })).recurrence;
}

export async function changeRecurrence(id: string, action: "pause" | "resume" | "end"): Promise<Recurrence> {
  return unwrap<{ recurrence: Recurrence }>(await api.post(`/api/finance/recurrences/${enc(id)}/${action}`, {}, { skipGlobalErrorHandler: true })).recurrence;
}

/* ---------------------------------- cobranças (E1) e régua ---------------------------------- */

export type ChargeKind = "boleto_pix" | "pix" | "cartao_link" | "pix_automatico";
export const CHARGE_KIND_LABELS: Record<ChargeKind, string> = {
  boleto_pix: "Boleto com Pix",
  pix: "Pix",
  cartao_link: "Cartão por link",
  pix_automatico: "Pix Automático",
};

export interface ChargeSummary {
  id: string;
  installmentId: string;
  kind: ChargeKind;
  status: "criando" | "ativa" | "paga" | "cancelada" | "expirada" | "falhou";
  amountCents: number;
  dueDate: string | null;
  simulated: boolean;
  publicUrl: string;
  paidAt: string | null;
}

export async function createCharge(installmentId: string, input: { kind: ChargeKind; idempotencyKey: string }): Promise<ChargeSummary> {
  return unwrap<{ charge: ChargeSummary }>(
    await api.post(`/api/finance/installments/${enc(installmentId)}/charges`, { kind: input.kind, idempotencyKey: input.idempotencyKey }, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true }),
  ).charge;
}

export async function listInstallmentCharges(installmentId: string): Promise<ChargeSummary[]> {
  return itemsOf<ChargeSummary>(await api.get("/api/finance/charges", { query: { installmentId, pageSize: 20 }, skipGlobalErrorHandler: true }));
}

export interface DunningMessage {
  id: string;
  installmentId: string;
  channel: string;
  status: string;
  scheduledFor: string | null;
  sentAt: string | null;
  skipReason: string | null;
  offsetDays: number;
}

export interface InstallmentDunning {
  installmentId: string;
  paused: boolean;
  status: string;
  messages: DunningMessage[];
}

export async function getInstallmentDunning(installmentId: string): Promise<InstallmentDunning> {
  return unwrap<InstallmentDunning>(await api.get(`/api/finance/installments/${enc(installmentId)}/dunning`, { skipGlobalErrorHandler: true }));
}

/* ---------------------------------- erros ---------------------------------- */

/** Código do servidor (`details.serverCode`) de um erro da API. */
export function serverCodeOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const code = error.details?.serverCode;
  return typeof code === "string" ? code : undefined;
}

export interface FinanceErrorInfo {
  message: string;
  serverCode?: string;
  status?: number;
  forbidden: boolean;
  /** Provedor sem credencial (503 PAYMENT_PROVIDER_NOT_CONFIGURED): "Pronto, aguardando credencial". */
  providerPending: boolean;
}

const NETWORK_DOWN = "Sem conexão com o servidor. Confira a internet e tente de novo.";

/**
 * Texto para a pessoa: a mensagem do servidor quando existe; senão, uma frase curta e o que fazer. A garantia
 * "nada foi duplicado" só vale quando o pedido levou chave de idempotência (`idempotent: true`) e o erro foi de
 * rede ou do servidor (5xx): repetir com a mesma chave devolve o que já foi gravado. Sem chave, o texto é neutro.
 */
export function financeErrorInfo(error: unknown, fallback = "Não foi possível concluir. Tente de novo em instantes.", options: { idempotent?: boolean } = {}): FinanceErrorInfo {
  if (error instanceof ApiError) {
    const code = serverCodeOf(error);
    const status = error.httpStatus;
    const network = status === 0 || status === undefined;
    const serverSide = typeof status === "number" && status >= 500;
    let message = network ? NETWORK_DOWN : error.message?.trim() || fallback;
    if (options.idempotent && network) message = `${NETWORK_DOWN} Pode repetir: nada foi duplicado.`;
    else if (options.idempotent && serverSide) message = `${message} Pode repetir: nada será duplicado.`;
    return { message, ...(code ? { serverCode: code } : {}), ...(status ? { status } : {}), forbidden: status === 403, providerPending: code === "PAYMENT_PROVIDER_NOT_CONFIGURED" };
  }
  if (error instanceof Error && error.message) {
    return { message: options.idempotent ? `${NETWORK_DOWN} Pode repetir: nada foi duplicado.` : NETWORK_DOWN, forbidden: false, providerPending: false };
  }
  return { message: fallback, forbidden: false, providerPending: false };
}
