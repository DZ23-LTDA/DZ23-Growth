/**
 * F4-I2 — cliente das rotas do detalhe da nota fiscal (`/api/fiscal/v2/documents/:id/*`): nota com a linha do tempo,
 * reconsulta, cancelamento (prévia e confirmação), carta de correção (prévia e envio) e envio por e-mail.
 *
 * Só HTTP: quem decide o estado, o prazo, a prévia e o que a nota aceita é o servidor. Dinheiro em centavos inteiros
 * (`*Cents`). O navegador nunca calcula imposto nem total fiscal; aqui só se lê e se manda o `previewHash` de volta.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import { unwrap, type FiscalDocument, type FiscalStatus } from "../api";
import { CERTIFICATE_REMOVAL_PENDING_CODE } from "../issue/api";
import type { HeldReturn } from "./returns-api";

/** Tipos de evento da linha do tempo (`fiscal_document_events.kind`), incluindo os do adendo DEC-69. */
export type FiscalEventKind =
  | "emissao" | "consulta" | "cancelamento" | "cce" | "devolucao" | "contingencia" | "manifestacao" | "reenvio"
  | "encerramento" | "inclusao_condutor" | "inclusao_dfe" | "pagamento_operacao" | "epec" | "comprovante_entrega"
  | "cancelamento_comprovante_entrega" | "informacoes_gtv" | "desacordo" | "cancelamento_desacordo" | "rtc";

export type FiscalEventResult = "registrado" | "rejeitado" | "processando" | "situacao_incerta" | "sucesso" | "falha" | "alerta";

export interface FiscalTimelineEvent {
  id: string;
  documentId: string;
  kind: FiscalEventKind;
  sequence: number;
  result: FiscalEventResult;
  statusBefore: FiscalStatus | null;
  statusAfter: FiscalStatus | null;
  protocol: string | null;
  providerStatus: string | null;
  httpStatus: number | null;
  errorCode: string | null;
  message: string | null;
  actorId: string;
  actorKind: "pessoa" | "sistema";
  /** Nome de exibição de quem fez (só o nome; null para o sistema e para pessoa sem nome — nunca o e-mail). */
  actorName?: string | null;
  occurredAt: string;
}

/** F4-102: valor calculado pelo DZ23 × apurado pela autoridade (centavos), só quando diferem. */
export interface AuthorityDivergence {
  field: "vBC" | "vISSQN" | "vCBS" | "vIBSTot" | "vLiq" | "vTotNF";
  dz23Cents: number;
  authorityCents: number;
  detectedAt: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
}

/** A nota como o servidor devolve no detalhe (a da lista, com o que só o detalhe usa) e a linha do tempo. */
export interface FiscalDocumentDetailData extends FiscalDocument {
  purpose: string;
  replacesReference: string | null;
  replacesDocumentId: string | null;
  providerStatus: string;
  verificationCode: string | null;
  processedAt: string | null;
  authorityStatusCode: string | null;
  calculationId: string;
  referencedDocumentId: string | null;
  cancelledAt: string | null;
  /** Protocolo do evento de cancelamento homologado (só na nota cancelada). */
  cancellationProtocol?: string | null;
  /** Cupom recusado por chegar atrasado à SEFAZ: o servidor diz o que fazer; `canReissue` = emitir de novo por aqui resolve. */
  lateReceipt?: { canReissue: boolean; title: string; steps: string[]; sources: Array<{ label: string; url: string }> };
  recheck: { pendingSince: string | null; nextCheckAt: string | null; checkCount: number; alertAt: string | null; lastCheckedAt: string | null };
  /** F4-E5: não enviada que o emissor disse não ter recebido — emitir de novo reenvia ESTA nota (mesma referência e conteúdo). */
  sameReferenceResend?: boolean;
  timeline: FiscalTimelineEvent[];
  authorityDivergences?: AuthorityDivergence[];
}

export interface CalculationSource {
  kind: string;
  status: string;
  act: string;
  article: string | null;
  url: string | null;
  documentSha256: string | null;
  validatedBy: string | null;
  /** Frase pronta da fonte ("Lei Complementar nº 87/1996, art. 13"). */
  label: string;
}

export interface CalculationTaxLine {
  taxKind: string;
  cst: string | null;
  baseCents: number;
  ratePpm: number;
  amountCents: number;
  informative: boolean;
  withheld: boolean;
  rule: string;
  source: CalculationSource;
}

/** Impostos da nota lidos do snapshot do cálculo gravado na emissão (`GET /api/fiscal/v2/documents/:id/calculation`). */
export interface DocumentCalculation {
  id: string;
  factDate: string;
  knownAt: string;
  engineVersion: string;
  roundingRule: string;
  model: string | null;
  /** FIX-O13 (item 6): `description` do item (o servidor lê do snapshot; cálculo antigo: `null`). */
  items: Array<{ itemId: string; description?: string | null; cfop: string | null; taxes: CalculationTaxLine[] }>;
  totals: Record<string, unknown>;
  rules: Array<{ id: string; version: number; source: CalculationSource }>;
  warnings: string[];
}

export interface FiscalDelivery {
  id: string;
  documentId: string;
  recipientKind: "cliente" | "contador";
  /** E-mail mascarado pelo servidor (`m***@dominio`). */
  recipient: string;
  trigger: "manual" | "automatico";
  outcome: "enviado" | "recusado" | "incerto" | "nao_enviado";
  errorCode: string | null;
  legallyValid: boolean;
  requestedBy: string;
  /** Nome de exibição de quem pediu (null no envio automático e para pessoa sem nome). */
  actorName?: string | null;
  createdAt: string;
}

export interface CancellationPreview {
  allowed: boolean;
  /** Por que não dá (quando `allowed` é falso). */
  reason?: string;
  code?: string;
  /** Último instante para pedir (ISO); `null` = sem prazo com fonte conferida. */
  deadline: string | null;
  deadlineSource: string;
  deadlineNote: string | null;
  consequences: string[];
  /** Se o cancelamento pode ser desfeito e a frase do servidor para a tela. */
  reversible?: boolean;
  reversibility?: string;
  previewHash: string;
}

export interface CorrectionChange {
  group: string;
  field: string;
  value: string;
  itemNumber?: number;
}

export interface CorrectionLetterView {
  id: string;
  documentId: string;
  sequence: number;
  state: string;
  text: string;
  changes: CorrectionChange[] | null;
  protocol: string | null;
  registeredAt: string | null;
  providerSequence: number | null;
  rejection: { code: string; message: string } | null;
  createdAt: string;
}

export interface CorrectionWarning {
  kind: string;
  match: string;
  message: string;
}

export interface CorrectionPreview {
  allowed: boolean;
  code?: string;
  reason?: string;
  model: string | null;
  nextSequence: number | null;
  maxSequence: number;
  textLimits: { min: number; max: number };
  requiresChanges: boolean;
  conditionOfUse: { text: string; source: string; version: string } | null;
  forbidden: Array<{ id: string; text: string; source: string }>;
  consolidationNotice: string;
  previousLetters: CorrectionLetterView[];
  textProblem: string | null;
  changesProblem: string | null;
  warnings: CorrectionWarning[];
  previewHash: string;
}

export interface CorrectionResult {
  letter: CorrectionLetterView;
  document: FiscalDocument;
  warnings: CorrectionWarning[];
  archived: boolean;
  message: string | null;
  sequenceDivergence: { expected: number; provider: number } | null;
}

export interface SendResult {
  delivery: FiscalDelivery;
  replay: boolean;
}

const enc = encodeURIComponent;
const base = (id: string) => `/api/fiscal/v2/documents/${enc(id)}`;

export async function getFiscalDocumentDetail(id: string): Promise<FiscalDocumentDetailData> {
  const data = unwrap<{ document: FiscalDocumentDetailData }>(await api.get(base(id), { skipGlobalErrorHandler: true }));
  return { ...data.document, timeline: Array.isArray(data.document.timeline) ? data.document.timeline : [] };
}

export async function getDocumentCalculation(id: string): Promise<DocumentCalculation> {
  const { calculation } = unwrap<{ calculation?: DocumentCalculation }>(await api.get(`${base(id)}/calculation`, { skipGlobalErrorHandler: true }));
  if (!calculation) throw new Error("resposta sem o cálculo da nota");
  return calculation;
}

/** F4-102: registra que a diferença foi conferida; não muda a nota nem o financeiro. */
export async function reviewAuthorityValues(id: string): Promise<void> {
  await api.post(`${base(id)}/authority-divergences/review`, {}, { skipGlobalErrorHandler: true });
}

export async function refreshFiscalDocument(id: string): Promise<FiscalDocument> {
  return unwrap<{ document: FiscalDocument }>(await api.post(`${base(id)}/refresh`, {}, { skipGlobalErrorHandler: true })).document;
}

export async function listDocumentDeliveries(id: string): Promise<FiscalDelivery[]> {
  const data = unwrap<{ deliveries?: FiscalDelivery[] }>(await api.get(`${base(id)}/deliveries`, { skipGlobalErrorHandler: true }));
  return Array.isArray(data?.deliveries) ? data.deliveries : [];
}

export async function sendDocumentEmail(
  id: string,
  input: { recipient: "cliente" | "contador"; to?: string; idempotencyKey: string },
): Promise<SendResult> {
  const body = { recipient: input.recipient, idempotencyKey: input.idempotencyKey, ...(input.to ? { to: input.to } : {}) };
  return unwrap<SendResult>(await api.post(`${base(id)}/deliveries`, body, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true }));
}

export async function getCancellationPreview(id: string): Promise<CancellationPreview> {
  return unwrap<{ preview: CancellationPreview }>(await api.get(`${base(id)}/cancellation`, { skipGlobalErrorHandler: true })).preview;
}

export async function cancelFiscalDocument(
  id: string,
  input: { justification: string; previewHash: string; idempotencyKey: string },
): Promise<FiscalDocument> {
  return unwrap<{ document: FiscalDocument }>(
    await api.post(`${base(id)}/cancel`, input, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true }),
  ).document;
}

export async function previewCorrectionLetter(id: string, input: { text?: string; changes?: CorrectionChange[] }): Promise<CorrectionPreview> {
  const body = { ...(input.text ? { text: input.text } : {}), ...(input.changes && input.changes.length > 0 ? { changes: input.changes } : {}) };
  return unwrap<{ preview: CorrectionPreview }>(await api.post(`${base(id)}/correction-letters/preview`, body, { skipGlobalErrorHandler: true })).preview;
}

export async function sendCorrectionLetter(
  id: string,
  input: { text: string; changes?: CorrectionChange[]; previewHash: string; idempotencyKey: string },
): Promise<CorrectionResult> {
  const body = {
    text: input.text,
    previewHash: input.previewHash,
    idempotencyKey: input.idempotencyKey,
    ...(input.changes && input.changes.length > 0 ? { changes: input.changes } : {}),
  };
  return unwrap<CorrectionResult>(await api.post(`${base(id)}/correction-letters`, body, { idempotencyKey: input.idempotencyKey, skipGlobalErrorHandler: true }));
}

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

export interface DetailErrorInfo {
  message: string;
  /** Código do servidor (`details.serverCode`), quando houver. */
  serverCode: string | null;
  httpStatus: number | null;
  forbidden: boolean;
  notFound: boolean;
  /** A nota ou a prévia mudou depois que a tela abriu: pedir a prévia de novo. */
  stale: boolean;
  /** O pedido pode ter chegado ao servidor (rede ou 5xx): repetir com a MESMA chave é seguro. */
  uncertain: boolean;
  /** FIX-O9 (a): o emissor recusou porque a remoção do certificado A1 foi pedida e não terminou (details.providerCode). */
  certificateRemovalPending: boolean;
  /** A trava recusou a nota e o pedido ficou guardado como tarefa (details.taskId). */
  heldTaskId: string | null;
  /** R27: devolução guardada, com o que já foi feito e o que falta (details.held). */
  held: HeldReturn | null;
}

const NETWORK_DOWN = "Sem conexão com o servidor. Confira a internet e tente de novo.";
const STALE_CODES = new Set(["FISCAL_CANCEL_PREVIEW_STALE", "FISCAL_CCE_PREVIEW_STALE", "FISCAL_CANCEL_CONCURRENT_UPDATE", "FISCAL_CCE_CONCURRENT_UPDATE"]);

const isTextList = (value: unknown): value is string[] => Array.isArray(value) && value.every((line) => typeof line === "string");

function heldOf(serverCode: string | null, value: unknown): HeldReturn | null {
  const held = value as Partial<HeldReturn> | null | undefined;
  return serverCode === "FISCAL_RELEASE_BLOCKED" && typeof held?.requestId === "string" && isTextList(held.done) && isTextList(held.missing) ? (held as HeldReturn) : null;
}

/** Texto para a pessoa: a mensagem do servidor quando existe; senão, uma frase curta com o que fazer. */
export function detailErrorInfo(error: unknown, fallback = "Não foi possível concluir. Tente de novo em instantes."): DetailErrorInfo {
  // Falha que não veio do servidor (resposta vazia, erro da própria tela): o texto dela é técnico.
  const failure = error instanceof ApiError ? error : new ApiError({ code: "unknown", message: fallback, cause: error });
  const serverCode = typeof failure.details?.serverCode === "string" ? failure.details.serverCode : null;
  const status = failure.httpStatus ?? null;
  const network = failure.code === "network" || failure.code === "timeout" || status === 0;
  return {
    message: network ? NETWORK_DOWN : failure.message?.trim() || fallback,
    serverCode,
    httpStatus: status,
    forbidden: status === 403 || failure.code === "forbidden",
    notFound: status === 404 || failure.code === "not_found",
    stale: serverCode !== null && STALE_CODES.has(serverCode),
    uncertain: network || (status !== null && status >= 500),
    certificateRemovalPending: failure.details?.providerCode === CERTIFICATE_REMOVAL_PENDING_CODE,
    heldTaskId: serverCode === "FISCAL_RELEASE_BLOCKED" && typeof failure.details?.taskId === "string" ? failure.details.taskId : null,
    held: heldOf(serverCode, failure.details?.held),
  };
}
