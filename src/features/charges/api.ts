/**
 * F3-I4 — cobranças, pagamentos sem título, régua por parcela e Pix Automático.
 *
 * Consome (servidor):
 *   GET  /api/finance/charges, /charges/:id                        (F3-E1, charges.view)
 *   POST /api/finance/installments/:id/charges                      (E1, charges.create)
 *   POST /api/finance/charges/:id/{refresh,cancel,reissue}          (E1)
 *   GET  /api/finance/installments/:id/dunning                      (E7)
 *   POST /api/finance/installments/:id/dunning/{pause,resume}       (E7, charges.edit)
 *   GET  /api/finance/payment-notices/stopped, POST …/:chargeId/retry (REQ-F3-020, finance_receivables.approve)
 *   POST /api/finance/refund-notices/:noticeId/retry                (REQ-F3-020, finance_receivables.approve)
 *   GET  /api/finance/unapplied-payments, POST …/:id/resolve        (E5, finance_receivables.approve)
 *   GET|POST /api/sales/contracts/:id/pix-mandate, POST /api/finance/pix-mandates/:id/cancel   (E6)
 *   GET  /api/finance/charges/availability                         (charges.view; só para avisar "aguardando credencial" antes)
 *   GET  /api/public/charges/:token                                 (E1, sem login; ver `public-api.ts`)
 *
 * Só leitura e escrita HTTP: quem decide o acesso é o servidor. Dinheiro sempre em centavos inteiros
 * (`*Cents`) e datas `AAAA-MM-DD`, como a API devolve.
 */
import { api } from "@/lib/api";
import {
  CHARGE_KIND_LABELS,
  financeErrorInfo,
  getInstallmentDunning,
  listTitles,
  serverCodeOf,
  unwrap,
  type ChargeKind,
  type DunningMessage,
  type InstallmentDunning,
  type TitleListItem,
} from "@/features/finance/api";

export { CHARGE_KIND_LABELS, financeErrorInfo, getInstallmentDunning, serverCodeOf };
export type { ChargeKind, DunningMessage, InstallmentDunning };

const enc = (value: string) => encodeURIComponent(value);

/**
 * Situações da cobrança. `encerrada` = tentativa sem resposta do provedor, já resolvida (informativo, não é
 * erro); `criando` = ainda sem confirmação do banco (o Pix Automático pode ficar assim).
 */
export type ChargeStatus = "criando" | "ativa" | "paga" | "cancelada" | "expirada" | "falhou" | "encerrada";

export interface ChargeView {
  id: string;
  installmentId: string;
  kind: ChargeKind;
  provider: string;
  simulated: boolean;
  status: ChargeStatus;
  amountCents: number;
  dueDate: string | null;
  expiresAt: string | null;
  description: string;
  terms: { fineBp: number; interestMonthlyBp: number; discountCents: number; discountUntil: string | null };
  maxInstallments: number | null;
  /** Só o nome e o tipo do documento: nunca o número do CPF/CNPJ. */
  payer: { name: string; documentKind: "cpf" | "cnpj" | null };
  providerChargeId: string | null;
  txid: string | null;
  pixCopiaECola: string | null;
  linhaDigitavel: string | null;
  barcode: string | null;
  checkoutUrl: string | null;
  publicUrl: string;
  paidAt: string | null;
  paidCents: number | null;
  failureCode: string | null;
  failureMessage: string | null;
  outcomeUncertain: boolean;
  cancelReason: string | null;
  cancelledAt: string | null;
  replacesChargeId: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  /** F3-TARIFA: tarifa que o provedor descontou e o líquido que entrou na conta, quando o servidor informa. */
  providerFeeCents?: number | null;
  netCents?: number | null;
  /** Quando o cliente abriu a página pública, se o servidor registrar. */
  viewedAt?: string | null;
  /** Só no "Atualizar situação": o que o provedor disse agora. */
  providerStatus?: string;
}

export interface ChargeListItem extends ChargeView {
  installmentNumber: number;
  installmentsCount: number;
  documentId: string;
  partyId: string | null;
  ownerId: string | null;
}

export interface ChargesPage {
  items: ChargeListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ChargeListParams {
  kind?: ChargeKind;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}

/** A lista traz de uma vez até este tanto; passando disso a tela avisa e pede filtro. */
export const CHARGES_PAGE_SIZE = 200;

function clean(query: object): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(query) as Array<[string, unknown]>) {
    if (value === undefined || value === null || value === "") continue;
    out[key] = value as string | number;
  }
  return out;
}

export async function listCharges(params: ChargeListParams = {}): Promise<ChargesPage> {
  const data = unwrap<Partial<ChargesPage>>(await api.get("/api/finance/charges", { query: clean({ page: 1, pageSize: CHARGES_PAGE_SIZE, ...params }), skipGlobalErrorHandler: true }));
  const items = Array.isArray(data?.items) ? data.items : [];
  return { items, total: typeof data?.total === "number" ? data.total : items.length, page: data?.page ?? 1, pageSize: data?.pageSize ?? CHARGES_PAGE_SIZE };
}

export async function refreshCharge(id: string): Promise<ChargeView> {
  return unwrap<{ charge: ChargeView }>(await api.post(`/api/finance/charges/${enc(id)}/refresh`, {}, { skipGlobalErrorHandler: true })).charge;
}

export async function cancelCharge(id: string, reason: string): Promise<ChargeView> {
  return unwrap<{ charge: ChargeView }>(await api.post(`/api/finance/charges/${enc(id)}/cancel`, { reason }, { skipGlobalErrorHandler: true })).charge;
}

export async function reissueCharge(id: string, input: { dueDate: string; idempotencyKey: string }): Promise<ChargeView> {
  return unwrap<{ charge: ChargeView }>(
    await api.post(`/api/finance/charges/${enc(id)}/reissue`, { dueDate: input.dueDate, idempotencyKey: input.idempotencyKey }, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true }),
  ).charge;
}

export interface CreateChargeInput {
  kind: ChargeKind;
  /** Só no link de cartão (1 a 12). */
  maxInstallments?: number;
  idempotencyKey: string;
}

export async function createCharge(installmentId: string, input: CreateChargeInput): Promise<ChargeView> {
  const body = { kind: input.kind, ...(input.maxInstallments !== undefined ? { maxInstallments: input.maxInstallments } : {}), idempotencyKey: input.idempotencyKey };
  return unwrap<{ charge: ChargeView }>(await api.post(`/api/finance/installments/${enc(installmentId)}/charges`, body, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true })).charge;
}

/** Parcelas a receber que ainda podem ser cobradas (abertas ou pagas em parte), com busca por texto. */
export async function listChargeableInstallments(q: string): Promise<TitleListItem[]> {
  const [open, partial] = await Promise.all((["aberta", "parcial"] as const).map((status) => listTitles({ direction: "receber", status, q: q.trim(), page: 1, pageSize: 20 })));
  const seen = new Set<string>();
  return [...(open?.items ?? []), ...(partial?.items ?? [])].filter((item) => {
    if (seen.has(item.installmentId) || item.openCents <= 0 || item.documentStatus !== "ativo") return false;
    seen.add(item.installmentId);
    return true;
  });
}

/* ---------------------------------- régua por parcela ---------------------------------- */

export async function setInstallmentDunningPaused(installmentId: string, paused: boolean): Promise<InstallmentDunning> {
  return unwrap<InstallmentDunning>(await api.post(`/api/finance/installments/${enc(installmentId)}/dunning/${paused ? "pause" : "resume"}`, {}, { skipGlobalErrorHandler: true }));
}

/* ---------------------------------- pagamentos sem título (E5) ---------------------------------- */

export const UNAPPLIED_RESOLUTIONS = ["aplicar_em_outra_parcela", "devolvido_ao_cliente", "credito_do_cliente"] as const;
export type UnappliedResolution = (typeof UNAPPLIED_RESOLUTIONS)[number];

export interface UnappliedPayment {
  id: string;
  chargeId: string;
  installmentId: string;
  provider: string;
  providerChargeId: string;
  amountCents: number;
  paidAt: string;
  paidOn: string;
  reason: string;
  status: "pendente" | "resolvido";
  resolution: UnappliedResolution | null;
  resolutionInstallmentId: string | null;
  resolutionSettlementId: string | null;
  resolutionNote: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
  createdBy: string;
}

export async function listUnappliedPayments(status: "pendente" | "resolvido" = "pendente"): Promise<UnappliedPayment[]> {
  const data = unwrap<{ items?: UnappliedPayment[] }>(await api.get("/api/finance/unapplied-payments", { query: { status, pageSize: 200 }, skipGlobalErrorHandler: true }));
  return Array.isArray(data?.items) ? data.items : [];
}

export interface ResolveUnappliedBody {
  resolution: UnappliedResolution;
  installmentId?: string;
  note?: string;
}

export async function resolveUnappliedPayment(id: string, body: ResolveUnappliedBody): Promise<UnappliedPayment> {
  return unwrap<{ unappliedPayment: UnappliedPayment }>(await api.post(`/api/finance/unapplied-payments/${enc(id)}/resolve`, body, { skipGlobalErrorHandler: true })).unappliedPayment;
}

/* ---------------------------------- avisos de pagamento sem baixa (REQ-F3-020) ---------------------------------- */

export type StoppedNoticeReason = "sem_resposta" | "sem_conta" | "sem_credencial" | "nao_confirmado" | "falha";

export interface StoppedNotice {
  chargeId: string;
  state: "parado" | "tentando";
  reason: StoppedNoticeReason;
  amountCents: number;
  payerName: string | null;
  description: string;
  firstNoticeAt: string;
  attempts: number;
  nextCheckAt: string | null;
}

export interface NoticeRetryResult {
  state: "pago" | "encerrado" | "parado" | "tentando";
  reason: StoppedNoticeReason | null;
}

export type RefundNoticeReason = "sem_valor" | "em_processamento" | "valor_maior_que_o_pago" | "sem_resposta" | "sem_credencial" | "falha";

/** Estorno que o provedor avisou e ainda não foi registrado. `amountCents` nulo = estorno parcial que veio sem o valor. */
export interface RefundNotice {
  id: string;
  chargeId: string;
  reason: RefundNoticeReason;
  amountCents: number | null;
  chargeAmountCents: number;
  payerName: string | null;
  description: string;
  receivedAt: string;
  attempts: number;
  /** Passou do prazo sem o provedor dizer o valor: quem conferiu lá pode encerrar. Com `valor_maior_que_o_pago`, pode na hora. */
  overdue: boolean;
}

export interface RefundRetryResult {
  state: "registrado" | "pendente";
  reason: RefundNoticeReason | null;
}

export interface StoppedNotices {
  items: StoppedNotice[];
  refunds: RefundNotice[];
}

export async function listStoppedNotices(): Promise<StoppedNotices> {
  const data = unwrap<Partial<StoppedNotices>>(await api.get("/api/finance/payment-notices/stopped", { skipGlobalErrorHandler: true }));
  return { items: Array.isArray(data?.items) ? data.items : [], refunds: Array.isArray(data?.refunds) ? data.refunds : [] };
}

/** Registra de novo um estorno avisado: só entra o que falta; pode ser repetido. `checked`: encerra o aviso sem valor de quem conferiu no provedor. */
export async function retryRefund({ id, checked }: { id: string; checked?: true }): Promise<RefundRetryResult> {
  return unwrap<RefundRetryResult>(await api.post(`/api/finance/refund-notices/${enc(id)}/retry`, checked ? { checked } : {}, { skipGlobalErrorHandler: true }));
}

/** Pergunta de novo ao provedor; não lança valor e pode ser repetido. */
export async function retryNotice(chargeId: string): Promise<NoticeRetryResult> {
  return unwrap<NoticeRetryResult>(await api.post(`/api/finance/payment-notices/${enc(chargeId)}/retry`, {}, { skipGlobalErrorHandler: true }));
}

/* ---------------------------------- Pix Automático (E6) ---------------------------------- */

export type MandateStatus = "criando" | "aguardando_autorizacao" | "ativa" | "recusada" | "cancelada" | "expirada" | "falhou";
export type MandateFrequency = "semanal" | "mensal" | "trimestral" | "semestral" | "anual";

export interface MandateNotice {
  installmentId: string;
  code: "fora_da_janela" | "acima_do_limite" | "recusado_pelo_psp";
  message: string;
  dueDate: string | null;
  amountCents: number | null;
  createdAt: string;
}

export interface MandateView {
  id: string;
  contractId: string;
  status: MandateStatus;
  provider: string;
  simulated: boolean;
  frequency: MandateFrequency;
  startDate: string;
  endDate: string | null;
  maxAmountCents: number | null;
  authorizationPayload: string | null;
  authorizedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  outcomeUncertain: boolean;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  notices: MandateNotice[];
}

export async function getContractMandate(contractId: string): Promise<MandateView | null> {
  const data = unwrap<{ mandate?: MandateView | null }>(await api.get(`/api/sales/contracts/${enc(contractId)}/pix-mandate`, { skipGlobalErrorHandler: true }));
  return data?.mandate ?? null;
}

export async function requestMandate(contractId: string, input: { maxAmountCents?: number; idempotencyKey: string }): Promise<MandateView> {
  const body = { ...(input.maxAmountCents !== undefined ? { maxAmountCents: input.maxAmountCents } : {}), idempotencyKey: input.idempotencyKey };
  return unwrap<{ mandate: MandateView }>(await api.post(`/api/sales/contracts/${enc(contractId)}/pix-mandate`, body, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true })).mandate;
}

export async function cancelMandate(id: string, reason: string): Promise<MandateView> {
  return unwrap<{ mandate: MandateView }>(await api.post(`/api/finance/pix-mandates/${enc(id)}/cancel`, { reason }, { skipGlobalErrorHandler: true })).mandate;
}

/* ---------------------------------- disponibilidade (aviso antecipado) ---------------------------------- */

/** `false` = o provedor daquele tipo ainda não tem credencial ("Pronto, aguardando credencial"). */
export interface ChargeAvailability {
  boleto_pix: boolean;
  pix: boolean;
  cartao_link: boolean;
}

/** Tipos de cobrança que o servidor declara em `availability`. O Pix Automático usa o mesmo provedor do Pix. */
export const AVAILABILITY_OF_KIND: Record<ChargeKind, keyof ChargeAvailability> = {
  boleto_pix: "boleto_pix",
  pix: "pix",
  cartao_link: "cartao_link",
  pix_automatico: "pix",
};

/** Lê o que está pronto. Qualquer falha (inclusive 403) não é erro: a tela só não avisa antes e o servidor decide ao gerar. */
export async function getChargeAvailability(): Promise<ChargeAvailability | null> {
  try {
    const data = unwrap<Partial<ChargeAvailability>>(await api.get("/api/finance/charges/availability", { skipGlobalErrorHandler: true }));
    if (!data || typeof data !== "object") return null;
    return { boleto_pix: data.boleto_pix !== false, pix: data.pix !== false, cartao_link: data.cartao_link !== false };
  } catch {
    return null;
  }
}
