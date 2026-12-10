/**
 * F3-I6 — pagamento em lote com aprovação por alçada e DDA.
 *
 * Consome (servidor):
 *   GET   /api/finance/payment-batches, /:id                          (F3-E8, payment_batches.view)
 *   POST  /api/finance/payment-batches                                 (criar, com idempotencyKey)
 *   PATCH /api/finance/payment-batches/:id/items                       (criar: nova revisão, aprovações antigas sem valor)
 *   POST  /api/finance/payment-batches/:id/{submit,approve,reject,send,cancel}
 *   POST  /api/finance/payment-batches/:id/items/:line/resolve         (aprovar: item "a conferir")
 *   POST  /api/finance/payment-batches/:id/items/:line/cancel-scheduled (aprovar: F3-FIX16, cancela no parceiro o pagamento agendado)
 *   GET   /api/finance/payment-batches/approval-policies               (payment_batches.create; só para dizer "Precisa de N aprovações")
 *   GET   /api/finance/dda, POST /dda/sync, /dda/:id/{launch,link,ignore}   (F3-D6)
 *                                                                      (a lista responde 200 com `partner: { configured, message }` mesmo sem parceiro; só o "sincronizar" responde 503)
 *
 * Só leitura e escrita HTTP: quem decide o acesso, a alçada e quem pode aprovar é o servidor. Dinheiro sempre em
 * centavos inteiros (`*Cents`), datas `AAAA-MM-DD`. A lista de lotes e a do DDA devolvem `truncated: true` quando a
 * varredura parou no teto (FIX7b): a tela avisa em vez de cortar em silêncio.
 */
import { listTitles, unwrap, type TitleListItem } from "@/features/finance/api";
import { api } from "@/lib/api";

export { financeErrorInfo, serverCodeOf } from "@/features/finance/api";

const enc = (value: string) => encodeURIComponent(value);
const SKIP = { skipGlobalErrorHandler: true } as const;

/** A lista traz de uma vez até este tanto (máximo do servidor); passando disso a tela avisa. */
export const LIST_PAGE_SIZE = 200;

export const BATCH_STATUSES = ["rascunho", "aguardando_aprovacao", "aprovado", "enviado", "concluido", "parcial", "recusado", "cancelado", "interrompido"] as const;
export type BatchStatus = (typeof BATCH_STATUSES)[number];
export const BATCH_ITEM_STATUSES = ["pendente", "enviando", "agendado", "pago", "falhou", "cancelado", "verificar"] as const;
export type BatchItemStatus = (typeof BATCH_ITEM_STATUSES)[number];
export type BatchPaymentMethod = "boleto" | "pix_chave";
export const DDA_STATUSES = ["novo", "lancado", "vinculado", "ignorado", "pago"] as const;
export type DdaStatus = (typeof DDA_STATUSES)[number];

export interface PaymentBatch {
  id: string;
  number: number;
  bankAccountId: string;
  scheduledFor: string;
  status: BatchStatus;
  description: string | null;
  totalCents: number;
  itemsCount: number;
  /** O que a pessoa viu: vai de volta no "Aprovar" para o servidor recusar se o lote mudou. */
  itemsHash: string;
  revision: number;
  requiredApprovals: number;
  provider: string | null;
  /** Quem montou ou mexeu nos itens da revisão atual (esta pessoa não aprova). */
  itemsUpdatedBy: string;
  attentionReason: string | null;
  idempotencyKey: string;
  submittedAt: string | null;
  submittedBy: string | null;
  approvedAt: string | null;
  sentAt: string | null;
  sentBy: string | null;
  finishedAt: string | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
  /** Nome de exibição de quem criou e de quem mexeu nos itens (nunca e-mail); `null` = sem nome. */
  createdByName?: string | null;
  itemsUpdatedByName?: string | null;
  /** Só na lista: quantas aprovações a revisão atual já tem (o detalhe traz `approvalsCount` ao lado). */
  approvalsCount?: number;
}

export interface PaymentBatchItem {
  id: string;
  batchId: string;
  line: number;
  installmentId: string;
  amountCents: number;
  method: BatchPaymentMethod;
  /** Linha digitável ou chave Pix: a tela só mostra mascarado (`maskTarget`). */
  target: string;
  status: BatchItemStatus;
  active: boolean;
  provider: string | null;
  providerPaymentId: string | null;
  failureReason: string | null;
  attemptedAt: string | null;
  settlementId: string | null;
  /** F3-FIX16: trilha do cancelamento do pagamento agendado (quem, quando, motivo); `null`/ausente fora disso. */
  cancelledAt?: string | null;
  cancelledBy?: string | null;
  cancelReason?: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  installmentNumber: number | null;
  dueDate: string | null;
  documentId: string | null;
  description: string | null;
  partyId: string | null;
  /** Fornecedor (`null` sem pessoa ou pessoa apagada). */
  partyName?: string | null;
}

export interface ApprovalRow {
  batchId: string;
  revision: number;
  approverId: string;
  /** Nome de exibição de quem decidiu; `null` = sem nome (a tela diz "outra pessoa"). */
  approverName?: string | null;
  decision: "aprovado" | "recusado";
  reason: string | null;
  itemsHash: string;
  decidedAt: string;
}

export interface PaymentBatchDetail {
  batch: PaymentBatch;
  items: PaymentBatchItem[];
  /** Decisões da revisão atual (as antigas não contam mais). */
  approvals: ApprovalRow[];
  approvalsCount: number;
  /** Decisões de revisões anteriores, invalidadas por mudança nos itens. */
  previousApprovals: ApprovalRow[];
}

export interface SendSummary {
  sent: number;
  scheduled: number;
  paid: number;
  failed: number;
  uncertain: number;
  attention: string | null;
}

export interface ListPage<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  /** O perfil vê só parte (conta/centro de custo). */
  partial: boolean;
  /** A varredura parou no teto do servidor: há mais do que a lista mostra. */
  truncated: boolean;
}

function pageOf<T>(raw: unknown): ListPage<T> {
  const data = unwrap<Partial<ListPage<T>>>(raw);
  const items = Array.isArray(data?.items) ? data.items : [];
  return {
    items,
    total: typeof data?.total === "number" ? data.total : items.length,
    page: data?.page ?? 1,
    pageSize: data?.pageSize ?? LIST_PAGE_SIZE,
    partial: Boolean(data?.partial),
    truncated: data?.truncated === true,
  };
}

/* ---------------------------------- lotes ---------------------------------- */

export async function listBatches(status: BatchStatus | ""): Promise<ListPage<PaymentBatch>> {
  return pageOf<PaymentBatch>(await api.get("/api/finance/payment-batches", { query: { page: 1, pageSize: LIST_PAGE_SIZE, ...(status ? { status } : {}) }, ...SKIP }));
}

export async function getBatch(id: string): Promise<PaymentBatchDetail> {
  return unwrap<PaymentBatchDetail>(await api.get(`/api/finance/payment-batches/${enc(id)}`, SKIP));
}

export interface BatchItemInput {
  installmentId: string;
  method: BatchPaymentMethod;
  target: string;
}

export interface CreateBatchInput {
  bankAccountId: string;
  scheduledFor: string;
  description?: string;
  items: BatchItemInput[];
  idempotencyKey: string;
}

export async function createBatch(input: CreateBatchInput): Promise<PaymentBatchDetail> {
  const body = {
    bankAccountId: input.bankAccountId,
    scheduledFor: input.scheduledFor,
    ...(input.description ? { description: input.description } : {}),
    items: input.items,
    idempotencyKey: input.idempotencyKey,
  };
  return unwrap<PaymentBatchDetail>(await api.post("/api/finance/payment-batches", body, { idempotencyKey: input.idempotencyKey, ...SKIP }));
}

export async function editBatchItems(id: string, input: { items: BatchItemInput[]; scheduledFor?: string }): Promise<PaymentBatchDetail> {
  return unwrap<PaymentBatchDetail>(await api.patch(`/api/finance/payment-batches/${enc(id)}/items`, input, SKIP));
}

export async function submitBatch(id: string): Promise<PaymentBatchDetail> {
  return unwrap<PaymentBatchDetail>(await api.post(`/api/finance/payment-batches/${enc(id)}/submit`, {}, SKIP));
}

export async function approveBatch(id: string, input: { itemsHash: string; reason?: string }): Promise<PaymentBatchDetail> {
  return unwrap<PaymentBatchDetail>(await api.post(`/api/finance/payment-batches/${enc(id)}/approve`, input, SKIP));
}

export async function rejectBatch(id: string, input: { reason: string; itemsHash?: string }): Promise<PaymentBatchDetail> {
  return unwrap<PaymentBatchDetail>(await api.post(`/api/finance/payment-batches/${enc(id)}/reject`, input, SKIP));
}

export async function sendBatch(id: string): Promise<{ detail: PaymentBatchDetail; summary: SendSummary | null }> {
  const data = unwrap<PaymentBatchDetail & { summary?: SendSummary }>(await api.post(`/api/finance/payment-batches/${enc(id)}/send`, {}, SKIP));
  const { summary, ...detail } = data;
  return { detail, summary: summary ?? null };
}

export async function cancelBatch(id: string, reason: string): Promise<PaymentBatchDetail> {
  return unwrap<PaymentBatchDetail>(await api.post(`/api/finance/payment-batches/${enc(id)}/cancel`, { reason }, SKIP));
}

export interface ResolveItemInput {
  outcome: "pago" | "nao_pago";
  providerPaymentId?: string;
  reason: string;
}

export async function resolveBatchItem(id: string, line: number, input: ResolveItemInput): Promise<PaymentBatchDetail> {
  return unwrap<PaymentBatchDetail>(await api.post(`/api/finance/payment-batches/${enc(id)}/items/${line}/resolve`, input, SKIP));
}

/** F3-FIX16: cancela no parceiro o pagamento agendado do item (ou o item não enviado de um lote já enviado). */
export async function cancelScheduledBatchItem(id: string, line: number, reason: string): Promise<PaymentBatchDetail> {
  return unwrap<PaymentBatchDetail>(await api.post(`/api/finance/payment-batches/${enc(id)}/items/${line}/cancel-scheduled`, { reason }, SKIP));
}

/* ---------------------------------- alçadas (só leitura) ---------------------------------- */

export interface ApprovalPolicy {
  minCents: number;
  maxCents: number | null;
  requiredApprovals: number;
}

export async function listApprovalPolicies(): Promise<ApprovalPolicy[]> {
  const data = unwrap<{ policies?: ApprovalPolicy[] }>(await api.get("/api/finance/payment-batches/approval-policies", SKIP));
  return Array.isArray(data?.policies) ? data.policies : [];
}

/* ---------------------------------- contas a pagar (para montar o lote) ---------------------------------- */

/** Contas a pagar que ainda podem entrar num lote (em aberto ou pagas em parte), com busca por texto. */
export async function listPayableInstallments(q: string): Promise<TitleListItem[]> {
  const [open, partial] = await Promise.all((["aberta", "parcial"] as const).map((status) => listTitles({ direction: "pagar", status, q: q.trim(), page: 1, pageSize: 100 })));
  const seen = new Set<string>();
  return [...(open?.items ?? []), ...(partial?.items ?? [])].filter((item) => {
    if (seen.has(item.installmentId) || item.openCents <= 0 || item.documentStatus !== "ativo") return false;
    seen.add(item.installmentId);
    return true;
  });
}

/* ---------------------------------- DDA ---------------------------------- */

export interface DdaSuggestion {
  installmentId: string;
  documentId: string;
  description: string;
  dueDate: string;
  amountCents: number;
  partyId: string;
}

export interface DdaBoleto {
  id: string;
  provider: string;
  providerBoletoId: string;
  beneficiaryName: string;
  /** CPF ou CNPJ do beneficiário: a tela só mostra mascarado (`maskDocument`). */
  beneficiaryDocument: string;
  amountCents: number;
  dueDate: string;
  linhaDigitavel: string;
  linhaValida: boolean;
  warning: string | null;
  status: DdaStatus;
  installmentId: string | null;
  partyId: string | null;
  ignoreReason: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  firstSeenAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
  canLaunch: boolean;
  suggestion: DdaSuggestion | null;
}

/** Situação do parceiro do DDA: sem credencial a lista continua valendo e o servidor explica o que falta. */
export interface DdaPartner {
  configured: boolean;
  message: string | null;
}

export interface DdaPage extends ListPage<DdaBoleto> {
  partner: DdaPartner;
}

export async function listDda(status: DdaStatus | ""): Promise<DdaPage> {
  const raw = await api.get("/api/finance/dda", { query: { page: 1, pageSize: LIST_PAGE_SIZE, ...(status ? { status } : {}) }, ...SKIP });
  const partner = unwrap<{ partner?: Partial<DdaPartner> }>(raw)?.partner;
  return {
    ...pageOf<DdaBoleto>(raw),
    partner: { configured: partner?.configured !== false, message: typeof partner?.message === "string" ? partner.message : null },
  };
}

export interface DdaSyncReport {
  fetched: number;
  created: number;
  existing: number;
  skipped: number;
  paid: number;
}

export async function syncDda(): Promise<DdaSyncReport> {
  return unwrap<DdaSyncReport>(await api.post("/api/finance/dda/sync", {}, SKIP));
}

export interface LaunchDdaInput {
  categoryId: string;
  costCenterId?: string;
  description?: string;
}

export async function launchDda(id: string, input: LaunchDdaInput): Promise<DdaBoleto> {
  return unwrap<{ boleto: DdaBoleto }>(await api.post(`/api/finance/dda/${enc(id)}/launch`, input, SKIP)).boleto;
}

export async function linkDda(id: string, installmentId: string): Promise<DdaBoleto> {
  return unwrap<{ boleto: DdaBoleto }>(await api.post(`/api/finance/dda/${enc(id)}/link`, { installmentId }, SKIP)).boleto;
}

export async function ignoreDda(id: string, reason: string): Promise<DdaBoleto> {
  return unwrap<{ boleto: DdaBoleto }>(await api.post(`/api/finance/dda/${enc(id)}/ignore`, { reason }, SKIP)).boleto;
}
