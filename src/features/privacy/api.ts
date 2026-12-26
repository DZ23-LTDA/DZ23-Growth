/**
 * F2-H4 — LGPD do titular (cliente, fornecedor ou transportadora), consumindo a API da F2-H3:
 *   POST /api/privacy/subject-requests                 → protocolo LGPD-AAAA-000123, prazo de 15 dias
 *   GET  /api/privacy/subject-requests                 → fila com `daysToDue` e `dueSoon` (até 3 dias)
 *   POST /api/privacy/subject-requests/:id/complete    { response }
 *   POST /api/privacy/subject-requests/:id/refuse      { reason }
 *   POST /api/parties/:id/anonymize                    { requestId, confirm: true }
 * A exportação (`GET /api/parties/:id/personal-data`) fica em `features/parties/api.ts` (F2-G1).
 * Quem decide o acesso é o servidor; a tela só esconde o que o perfil não pode fazer.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";
import { ANONYMIZATION_ERASED_ITEMS as SHARED_ANONYMIZATION_ERASED_ITEMS } from "../../../backend/shared/src/privacy-anonymization";

export const SUBJECT_REQUEST_TYPES = ["confirmacao", "acesso", "correcao", "anonimizacao", "portabilidade", "eliminacao", "revogacao_consentimento"] as const;
export type SubjectRequestType = (typeof SUBJECT_REQUEST_TYPES)[number];

export const SUBJECT_REQUEST_STATUSES = ["aberto", "em_andamento", "concluido", "recusado"] as const;
export type SubjectRequestStatus = (typeof SUBJECT_REQUEST_STATUSES)[number];

export const SUBJECT_REQUEST_CHANNELS = ["email", "telefone", "whatsapp", "presencial", "carta", "formulario", "outro"] as const;
export type SubjectRequestChannel = (typeof SUBJECT_REQUEST_CHANNELS)[number];

/** LGPD art. 18 em português simples (o que a pessoa pediu). */
export const TYPE_LABELS: Record<SubjectRequestType, string> = {
  confirmacao: "Confirmar se há dados",
  acesso: "Acesso aos dados",
  correcao: "Correção de dados",
  anonimizacao: "Anonimização",
  portabilidade: "Portabilidade (levar os dados)",
  eliminacao: "Eliminação dos dados",
  revogacao_consentimento: "Revogar consentimento",
};

export const STATUS_LABELS: Record<SubjectRequestStatus, string> = {
  aberto: "Em aberto",
  em_andamento: "Em andamento",
  concluido: "Concluído",
  recusado: "Recusado",
};

export const CHANNEL_LABELS: Record<SubjectRequestChannel, string> = {
  email: "E-mail",
  telefone: "Telefone",
  whatsapp: "WhatsApp",
  presencial: "Presencial",
  carta: "Carta",
  formulario: "Formulário do site",
  outro: "Outro",
};

/**
 * O que a anonimização apaga — a MESMA lista do servidor (F2-FIX11: mora em `backend/shared`; o teste
 * `erased-items.contract.test.tsx` confere tela = shared = plano do servidor).
 */
export const ANONYMIZATION_ERASED_ITEMS: readonly string[] = SHARED_ANONYMIZATION_ERASED_ITEMS;

export interface SubjectRequest {
  id: string;
  protocol: string;
  partyId: string | null;
  requesterName: string;
  channel: SubjectRequestChannel;
  type: SubjectRequestType;
  status: SubjectRequestStatus;
  details: string | null;
  openedAt: string;
  dueAt: string;
  response: string | null;
  legalBasis: string | null;
  completedAt: string | null;
  completedBy: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** Dias até o prazo (negativo = vencido); a fila sempre traz. */
  daysToDue: number;
  /** Em aberto e com prazo em até 3 dias (inclui vencidos). */
  dueSoon: boolean;
  /** SEG-13: o cadastro já foi limpo, mas falta a memória da Sofia ou um arquivo; o sistema tenta de novo sozinho. */
  erasePending?: true;
  /** SEG-13: o que pode ser do titular e espera a decisão de quem trata os pedidos; o pedido só termina sem nenhum. */
  pendingDoubts?: number;
  /** R-SEG-19: há processo aberto ligado à pessoa; nada mais é apagado até ele acabar ou alguém decidir seguir. */
  legalHold?: { since: string; notice: string; /** Só para quem decide os pedidos. */ holds?: HoldSummary[] };
}

export type EraseDoubtDecision = "apagar" | "manter";

/** SEG-13: um item em dúvida do pedido. */
export interface EraseDoubt {
  id: string;
  kind: "conversa" | "telefone" | "registro";
  reason: "outro_cadastro" | "numero_parecido" | "numero_digitado" | "numero_informado" | "guarda" | "telefone_ilegivel" | "sem_empresa";
  phone: string | null;
  name: string | null;
  channel: string | null;
  lastMessageAt: string | null;
  count: number;
  /** Há processo aberto: só dá para apagar depois que ele for encerrado. */
  waiting: boolean;
}

export const LEGAL_HOLD_LABELS = {
  processo_judicial: "Processo na Justiça",
  processo_administrativo: "Processo administrativo",
  fiscalizacao: "Fiscalização",
  parcelamento_fiscal: "Parcelamento de impostos",
  outro: "Outro motivo",
} as const;
export type LegalHoldReason = keyof typeof LEGAL_HOLD_LABELS;

/** Processo que segura o apagamento, como aparece no pedido. */
export type HoldSummary = Pick<LegalHold, "id" | "reason" | "reference" | "createdAt">;

export interface LegalHold {
  id: string;
  partyId: string | null;
  reason: LegalHoldReason;
  reference: string | null;
  createdAt: string;
  releasedAt: string | null;
}

/** Pedido que estava aguardando, depois da tentativa de seguir; `blockedBy` diz o que ainda impede. */
export interface ResumedRequest {
  request: SubjectRequest;
  blockedBy?: string;
}

export interface SubjectRequestListParams {
  /** Um pedido só, em qualquer situação. */
  id?: string;
  status?: SubjectRequestStatus;
  type?: SubjectRequestType;
  partyId?: string;
  dueWithinDays?: number;
  /** Só os com (true) ou só os sem (false) apagamento que não terminou, inclusive os que esperam decisão. */
  erasePending?: boolean;
  page: number;
  pageSize: number;
}

export interface SubjectRequestListResult {
  items: SubjectRequest[];
  total: number;
  page: number;
  pageSize: number;
}

export interface OpenSubjectRequestInput {
  requesterName: string;
  channel: SubjectRequestChannel;
  type: SubjectRequestType;
  partyId?: string;
  details?: string;
  idempotencyKey: string;
}

export interface AnonymizationResult {
  party: { id: string; name: string; anonymizedAt: string | null; retentionUntil: string | null };
  request?: SubjectRequest;
  erased: string[];
  retained: string[];
  retention?: { count: number };
}

function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

const enc = (value: string) => encodeURIComponent(value);
const BASE = "/api/privacy/subject-requests";

export async function listSubjectRequests(params: SubjectRequestListParams): Promise<SubjectRequestListResult> {
  const query: Record<string, string | number> = {};
  if (params.id) query.id = params.id;
  if (params.status) query.status = params.status;
  if (params.type) query.type = params.type;
  if (params.partyId) query.partyId = params.partyId;
  if (params.dueWithinDays !== undefined) query.dueWithinDays = params.dueWithinDays;
  if (params.erasePending !== undefined) query.erasePending = String(params.erasePending);
  query.page = params.page;
  query.pageSize = params.pageSize;
  const data = unwrap<SubjectRequestListResult>(await api.get(BASE, { query, skipGlobalErrorHandler: true }));
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: typeof data?.total === "number" ? data.total : 0,
    page: typeof data?.page === "number" ? data.page : params.page,
    pageSize: typeof data?.pageSize === "number" ? data.pageSize : params.pageSize,
  };
}

export async function openSubjectRequest(input: OpenSubjectRequestInput): Promise<SubjectRequest> {
  const body: Record<string, string> = {
    requesterName: input.requesterName.trim(),
    channel: input.channel,
    type: input.type,
  };
  if (input.partyId) body.partyId = input.partyId;
  if (input.details && input.details.trim()) body.details = input.details.trim();
  body.idempotencyKey = input.idempotencyKey;
  return unwrap<SubjectRequest>(await api.post(BASE, body, { skipGlobalErrorHandler: true }));
}

export async function completeSubjectRequest(id: string, response: string): Promise<SubjectRequest> {
  return unwrap<SubjectRequest>(await api.post(`${BASE}/${enc(id)}/complete`, { response: response.trim() }, { skipGlobalErrorHandler: true }));
}

export async function refuseSubjectRequest(id: string, reason: string): Promise<SubjectRequest> {
  return unwrap<SubjectRequest>(await api.post(`${BASE}/${enc(id)}/refuse`, { reason: reason.trim() }, { skipGlobalErrorHandler: true }));
}

/** Irreversível: só depois da confirmação forte da tela (`AnonymizeDialog`). */
export async function anonymizeParty(partyId: string, requestId: string): Promise<AnonymizationResult> {
  return unwrap<AnonymizationResult>(
    await api.post(`/api/parties/${enc(partyId)}/anonymize`, { requestId, confirm: true }, { skipGlobalErrorHandler: true }),
  );
}

/** Os processos da pessoa e os telefones do cadastro que não dá para ler (as conversas deles não ficam guardadas). */
export async function listLegalHolds(partyId: string): Promise<{ items: LegalHold[]; unreadablePhones: string[] }> {
  const data = unwrap<{ items: LegalHold[]; unreadablePhones?: string[] }>(await api.get(`/api/parties/${enc(partyId)}/legal-holds`, { skipGlobalErrorHandler: true }));
  return { items: Array.isArray(data?.items) ? data.items : [], unreadablePhones: Array.isArray(data?.unreadablePhones) ? data.unreadablePhones : [] };
}

export async function listEraseDoubts(requestId: string): Promise<EraseDoubt[]> {
  const data = unwrap<{ items: EraseDoubt[] }>(await api.get(`${BASE}/${enc(requestId)}/doubts`, { skipGlobalErrorHandler: true }));
  return Array.isArray(data?.items) ? data.items : [];
}

/** `phone`: o número certo, no telefone que não dá para ler. Devolve o pedido e o que ainda falta decidir. */
export async function decideEraseDoubt(input: { requestId: string; doubtId: string; decision: EraseDoubtDecision; phone?: string }): Promise<{ request: SubjectRequest; items: EraseDoubt[] }> {
  const { requestId, doubtId, ...body } = input;
  return unwrap(await api.post(`${BASE}/${enc(requestId)}/doubts/${enc(doubtId)}`, body, { skipGlobalErrorHandler: true }));
}

export async function openLegalHold(partyId: string, input: { reason: LegalHoldReason; reference?: string; previousPhones?: string }): Promise<LegalHold> {
  const reference = input.reference?.trim();
  const previousPhones = (input.previousPhones ?? "").split(/[,;\n]/u).map((phone) => phone.trim()).filter(Boolean);
  return unwrap<LegalHold>(await api.post(`/api/parties/${enc(partyId)}/legal-holds`, { reason: input.reason, ...(reference ? { reference } : {}), ...(previousPhones.length > 0 ? { previousPhones } : {}) }, { skipGlobalErrorHandler: true }));
}

export async function releaseLegalHold(id: string): Promise<{ hold: LegalHold; resumed: ResumedRequest[] }> {
  return unwrap(await api.post(`/api/privacy/legal-holds/${enc(id)}/release`, {}, { skipGlobalErrorHandler: true }));
}

/** Segue com o apagamento mesmo com os processos conferidos na tela; o motivo e cada processo ficam no histórico. */
export async function decideLegalHold(requestId: string, reason: string, holdIds: readonly string[]): Promise<ResumedRequest> {
  return unwrap(await api.post(`${BASE}/${enc(requestId)}/legal-decision`, { reason: reason.trim(), holdIds }, { skipGlobalErrorHandler: true }));
}

/** A lista de processos mudou enquanto a pessoa decidia: o servidor recusa e manda a de agora. */
export function changedHolds(error: unknown): HoldSummary[] | null {
  if (!(error instanceof ApiError) || serverCodeOf(error) !== "PRIVACY_LEGAL_HOLDS_CHANGED") return null;
  const holds = error.details?.holds;
  return Array.isArray(holds) ? (holds as HoldSummary[]) : [];
}

export function isOpenRequest(request: Pick<SubjectRequest, "status">): boolean {
  return request.status === "aberto" || request.status === "em_andamento";
}

/** Situação como a tela mostra: à espera de um processo, "Aguardando"; apagamento pela metade, "Incompleto"; com itens em dúvida, "Falta decidir". */
export function statusLabel(request: Pick<SubjectRequest, "status" | "erasePending" | "pendingDoubts" | "legalHold">): string {
  if (request.legalHold) return "Aguardando";
  if (request.erasePending) return "Incompleto";
  return request.pendingDoubts ? "Falta decidir" : STATUS_LABELS[request.status];
}

/** O apagamento já começou e não terminou: ninguém conclui nem recusa à mão. */
export const isEraseRunning = (request: Pick<SubjectRequest, "erasePending" | "pendingDoubts">): boolean => request.erasePending === true || (request.pendingDoubts ?? 0) > 0;

export const doubtsText = (count: number): string => (count === 1 ? "Falta decidir 1 item que pode ser desta pessoa" : `Falta decidir ${count} itens que podem ser desta pessoa`);

export const ERASE_PENDING_TEXT = "Incompleto: falta apagar a memória da Sofia ou arquivos das conversas. O sistema tenta de novo sozinho e conclui o pedido quando terminar.";

/** Pedido em aberto de anonimização ou eliminação: o único que autoriza anonimizar (H3). */
export function isAnonymizingRequest(request: Pick<SubjectRequest, "status" | "type">): boolean {
  return isOpenRequest(request) && (request.type === "anonimizacao" || request.type === "eliminacao");
}

/** Prazo em palavras ("Vence amanhã", "Vencido há 2 dias"); fechado diz como terminou. */
export function dueLabel(request: Pick<SubjectRequest, "status" | "daysToDue">): string {
  if (request.status === "concluido") return "Respondido";
  if (request.status === "recusado") return "Recusado";
  const days = request.daysToDue;
  if (days < 0) return `Vencido há ${-days} ${-days === 1 ? "dia" : "dias"}`;
  if (days === 0) return "Vence hoje";
  if (days === 1) return "Vence amanhã";
  return `Faltam ${days} dias`;
}

export function serverCodeOf(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined;
  const code = error.details?.serverCode;
  return typeof code === "string" ? code : undefined;
}

/** "nº 12", "nº 12 e 15", "nº 3, 4 e 9" (só números inteiros positivos; nada válido → vazio). */
function contractNumbersLabel(value: unknown): string {
  const numbers = Array.isArray(value) ? value.filter((item): item is number => Number.isInteger(item) && item > 0) : [];
  if (numbers.length === 0) return "";
  const last = numbers[numbers.length - 1];
  return numbers.length === 1 ? `nº ${last}` : `nº ${numbers.slice(0, -1).join(", ")} e ${last}`;
}

/** Mensagem para a pessoa (sem código técnico), com a próxima ação. */
export function privacyErrorMessage(error: unknown, fallback: string): string {
  const code = serverCodeOf(error);
  if (code === "PARTY_HAS_OPEN_RECEIVABLES") return "Há valores em aberto. Quite ou cancele antes.";
  if (code === "PARTY_HAS_ACTIVE_CONTRACTS") {
    // F2-FIX12: contrato recorrente ativo ou suspenso bloqueia (o gerador não pode cobrar anonimizado).
    const numbers = contractNumbersLabel(error instanceof ApiError ? error.details?.contracts : undefined);
    return `Há contratos recorrentes ativos deste cliente${numbers ? ` (${numbers})` : ""}. Encerre os contratos antes de anonimizar.`;
  }
  if (code === "PARTY_ALREADY_ANONYMIZED" || code === "PARTY_ANONYMIZED") return "Este cadastro já foi anonimizado.";
  if (!(error instanceof ApiError)) return fallback;
  if (error.httpStatus === 403) return "Seu perfil não permite esta ação. Peça a quem administra a empresa.";
  if (error.code === "network" || error.code === "timeout") return "Sem resposta do servidor. Confira a internet e tente de novo: nada será gravado em dobro.";
  return error.message || fallback;
}
