/**
 * F5-E5 — cliente das ordens de serviço (`/api/service-orders*`): lista com contadores, detalhe com itens, checklist, fotos e
 * aceite, linha do tempo, agendamento, mão de obra e faturamento com prévia.
 *
 * Só HTTP: quem calcula total, parcela, hora e estado é o servidor. Dinheiro em centavos inteiros (`*Cents`), quantidade em
 * milésimos inteiros (`*QtyMilli`). O navegador nunca soma nem multiplica: mostra o que o servidor devolveu e devolve o
 * `previewHash` e o hash do resumo do aceite.
 */
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

import type { PaymentMethod } from "../../../backend/shared/src/sales";

export const SERVICE_ORDER_STATUSES = ["aberta", "agendada", "em_execucao", "aguardando_aceite", "concluida", "faturada", "cancelada"] as const;
export type ServiceOrderStatus = (typeof SERVICE_ORDER_STATUSES)[number];

/** Estados em que o conteúdo (itens, checklist, fotos) ainda muda. */
export const EDITABLE_STATUSES: readonly ServiceOrderStatus[] = ["aberta", "agendada", "em_execucao"];

export type ServiceOrderItemKind = "peca" | "servico" | "mao_de_obra";

export interface ServiceOrderItem {
  id: string;
  kind: ServiceOrderItemKind;
  productId: string | null;
  description: string;
  qtyMilli: number;
  unitPriceCents: number;
  discountCents: number;
  /** Total da linha: sempre do servidor. */
  totalCents: number;
  locationId: string | null;
}

export interface Acceptance {
  id: string;
  kind: "assinatura" | "nome_digitado";
  signerName: string;
  signerDocument: string | null;
  signedAt: string;
  contentSha256: string;
  signatureDocumentId: string | null;
  anonymized: boolean;
}

export interface ServiceOrder {
  id: string;
  number: string;
  customerPartyId: string;
  technicianMemberId: string | null;
  /** Nome do técnico (só no detalhe; o servidor nunca manda e-mail). `null` = sem técnico. */
  technicianName?: string | null;
  vendorMemberId: string | null;
  businessUnitId: string | null;
  status: ServiceOrderStatus;
  equipment: { description: string; serial: string | null } | null;
  reportedIssue: string;
  diagnosis: string | null;
  items: ServiceOrderItem[];
  totalCents: number;
  version: number;
  acceptanceRequired: boolean;
  acceptance: Acceptance | null;
  cancelReason: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export interface ChecklistAnswer {
  templateId: string;
  itemKey: string;
  label: string;
  type: "sim_nao" | "texto" | "numero";
  value: boolean | string;
  answeredBy: string;
  answeredAt: string;
}

export interface ServiceOrderPhoto {
  id: string;
  kind: "foto" | "assinatura";
  mimeType: string;
  sha256: string;
  sizeBytes: number;
  createdBy: string;
  createdAt: string;
  removedAt: string | null;
}

export interface ServiceOrderDetail extends ServiceOrder {
  checklist: ChecklistAnswer[];
  photos: ServiceOrderPhoto[];
}

export interface ServiceOrderEvent {
  seq: number;
  kind: string;
  fromStatus: ServiceOrderStatus | null;
  toStatus: ServiceOrderStatus | null;
  reason: string | null;
  actorId: string;
  occurredAt: string;
}

export interface ServiceOrderList {
  orders: ServiceOrder[];
  total: number;
  counts: Record<ServiceOrderStatus, number>;
}

export interface ServiceOrderListParams {
  status?: ServiceOrderStatus;
  technicianMemberId?: string;
  customerPartyId?: string;
  /** AAAA-MM-DD */
  from?: string;
  to?: string;
  limit: number;
  offset: number;
}

export interface ServiceOrderItemInput {
  id?: string;
  kind: ServiceOrderItemKind;
  productId?: string | null;
  description: string;
  qtyMilli: number;
  unitPriceCents: number;
  discountCents?: number;
  locationId?: string | null;
}

export interface ServiceOrderBody {
  customerPartyId: string;
  technicianMemberId?: string | null;
  equipment?: { description: string; serial?: string | null } | null;
  reportedIssue: string;
  diagnosis?: string | null;
  items?: ServiceOrderItemInput[];
}

export interface ServiceOrderResult {
  order: ServiceOrder;
  replayed: boolean;
}

export type ChecklistItemType = "sim_nao" | "texto" | "numero";

export interface ChecklistTemplateItem {
  key: string;
  label: string;
  type: ChecklistItemType;
  /** Item obrigatório: o servidor recusa salvar o checklist da OS sem uma resposta para ele. Ausente = não obrigatório. */
  required?: boolean;
}

export interface ChecklistTemplate {
  id: string;
  name: string;
  active: boolean;
  items: ChecklistTemplateItem[];
}

/** Corpo de criar/editar o modelo: a ordem do vetor é a ordem da tela; editar aceita só o que mudou (nome, itens e/ou ativo). */
export interface ChecklistTemplateBody {
  name: string;
  items: ChecklistTemplateItem[];
}
export type ChecklistTemplatePatch = Partial<ChecklistTemplateBody> & { active?: boolean };

export interface AcceptancePreview {
  orderId: string;
  version: number;
  content: {
    number: string;
    reportedIssue: string;
    equipment: { description: string; serial: string | null } | null;
    diagnosis: string | null;
    items: ServiceOrderItem[];
    totalCents: number;
    checklist: Array<{ itemKey: string; type: string; value: boolean | string }>;
    photoIds: string[];
  };
  contentSha256: string;
}

export interface AcceptanceInput {
  signerName: string;
  signerDocument?: string | null;
  /** PNG do traço em base64, sem o prefixo `data:`. Sem ele, o servidor marca o aceite como "nome digitado". */
  signaturePngBase64?: string;
  contentSha256: string;
  idempotencyKey: string;
}

export interface LaborEntry {
  id: string;
  technicianMemberId: string;
  serviceProductId: string;
  source: "cronometro" | "manual";
  status: "em_andamento" | "lancado" | "cancelado";
  startedAt: string;
  endedAt: string | null;
  minutes: number | null;
  hourlyRateCents: number;
  totalCents: number | null;
  itemId: string | null;
  cancelReason: string | null;
  version: number;
}

export interface LaborResult {
  entry: LaborEntry;
  replayed: boolean;
}

export interface ScheduleInput {
  professionalMemberId: string;
  /** Instante ISO com fuso. */
  startsAt: string;
  durationMin: number;
  allowOutsideHours?: boolean;
  idempotencyKey: string;
}

export interface ScheduleResult {
  order: ServiceOrder;
  appointment: { id: string; startsAt: string; endsAt: string; professionalMemberId: string } | null;
  replayed: boolean;
}

export type { PaymentMethod };

export interface PaymentTerms {
  installments?: number;
  intervalDays?: number;
  method?: PaymentMethod;
  firstDueDate?: string;
}

export interface BillingLine {
  serviceOrderItemId: string;
  kind: ServiceOrderItemKind;
  saleItemType: "produto" | "servico";
  description: string;
  qtyMilli: number;
  /** Quanto da peça voltou ao estoque depois da conclusão (não é cobrado; o servidor já descontou). Ausente/0: nada. */
  returnedQtyMilli?: number;
  unitPriceCents: number;
  discountCents: number;
  totalCents: number;
}

export interface BilledSale {
  id: string;
  number: number;
  status: string;
  totalCents: number;
}

export interface BillingPreview {
  orderId: string;
  number: string;
  version: number;
  status: ServiceOrderStatus;
  lines: BillingLine[];
  /** Total faturado (o da venda), calculado no servidor. */
  totalCents: number;
  /** R27: preço e o que soma por fora; só quando a nota tem valor diferente do preço, ou não vai sair. */
  agreedCents?: number;
  taxesOnTopCents?: number;
  /** R27: por que a nota não vai sair pelo DZ23; o `readinessHash` volta no faturar como ciência. */
  fiscalBlock?: { readinessHash: string; reasons: Array<{ code: string; model: string | null; message: string; nextStep: string }> } | null;
  /** R27: o servidor ainda não fechou o total com os impostos da nota. */
  totalPending?: true;
  /** Total da OS; difere do faturado quando peça voltou ao estoque depois da conclusão. */
  serviceOrderTotalCents?: number;
  paymentTerms: { installments: number; intervalDays: number; method: PaymentMethod; firstDueDate: string | null };
  /** Estimadas: as datas são recalculadas no faturar. */
  installments: Array<{ number: number | string; dueDate: string; amountCents: number }>;
  /**
   * Natureza da operação da nota de produto (peça): as regras normais de NF-e vigentes que o servidor oferece, a escolhida
   * (ou a única) e se a escolha é obrigatória. `null` (ou ausente): a OS não tem peça.
   */
  productFiscalOperation?: ProductFiscalOperation | null;
  previewHash: string;
  billedSale: BilledSale | null;
}

export interface FiscalOperationOption {
  id: string;
  name: string;
}

export interface ProductFiscalOperation {
  required: boolean;
  options: FiscalOperationOption[];
  chosen: FiscalOperationOption | null;
}

export interface BillResult {
  order: ServiceOrder;
  sale: BilledSale;
  replayed: boolean;
}

export interface UploadablePhoto {
  mimeType: string;
  filename?: string;
  contentBase64: string;
}

/** Técnico que a OS pode receber: só id e nome dos membros ativos da empresa (sem e-mail). */
export interface Technician {
  id: string;
  name: string;
}

export type PartMovementKind = "consumo" | "estorno" | "devolucao";

/** Movimento de estoque de uma peça da OS. `valueCents` só vem para quem vê custo (o servidor omite). */
export interface PartMovement {
  id: string;
  itemId: string;
  movementId: string;
  productId: string;
  kind: PartMovementKind;
  qtyMilli: number;
  valueCents?: number;
  reason: string | null;
  createdAt: string;
  createdBy: string;
}

/** Reserva ativa de uma peça (antes da conclusão). */
export interface PartReservation {
  id: string;
  itemId: string;
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
}

export interface ServiceOrderParts {
  movements: PartMovement[];
  reservations: PartReservation[];
}

export interface PartReturnInput {
  itemId: string;
  /** A saída (consumo) de onde a peça volta. */
  movementId: string;
  qtyMilli: number;
  reason: string;
  idempotencyKey: string;
}

export interface PartReturnResult {
  order: ServiceOrder;
  /** O movimento de devolução gravado: quantidade e (para quem vê custo) o valor REAL calculado pelo razão. */
  movement: PartMovement;
  replayed: boolean;
}

/** Teto de uma foto (o servidor confere de novo): 10 MiB. */
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

const enc = encodeURIComponent;
const base = (id: string) => `/api/service-orders/${enc(id)}`;
const QUIET = { skipGlobalErrorHandler: true } as const;

export function unwrap<T>(raw: unknown): T {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: T }).data;
  return raw as T;
}

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

export interface ServiceOrderErrorInfo {
  message: string;
  serverCode: string | null;
  httpStatus: number | null;
  forbidden: boolean;
  notFound: boolean;
  /** A OS, o resumo do aceite ou a prévia mudaram depois que a tela abriu: ver de novo antes de confirmar. */
  stale: boolean;
  /** O pedido pode ter chegado ao servidor (rede ou 5xx): repetir com a MESMA chave é seguro. */
  uncertain: boolean;
  details: Record<string, unknown> | null;
}

const STALE_CODES = new Set(["SERVICE_ORDER_PREVIEW_STALE", "SERVICE_ORDER_CONTENT_CHANGED", "SERVICE_ORDER_CONCURRENT_UPDATE"]);
const NETWORK_DOWN = "Sem conexão com o servidor. Confira a internet e tente de novo.";

/** Texto para a pessoa: a mensagem do servidor quando existe; senão, uma frase curta com o que fazer. */
export function serviceOrderErrorInfo(error: unknown, fallback = "Não foi possível concluir. Tente de novo em instantes."): ServiceOrderErrorInfo {
  const failure = ApiError.from(error);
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
    details: failure.details ?? null,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Chamadas
 * ---------------------------------------------------------------------------------------------- */

const NO_COUNTS = Object.fromEntries(SERVICE_ORDER_STATUSES.map((status) => [status, 0])) as Record<ServiceOrderStatus, number>;

export async function listServiceOrders(params: ServiceOrderListParams): Promise<ServiceOrderList> {
  const query: Record<string, string | number> = { limit: params.limit, offset: params.offset };
  if (params.status) query.status = params.status;
  if (params.technicianMemberId) query.technicianMemberId = params.technicianMemberId;
  if (params.customerPartyId) query.customerPartyId = params.customerPartyId;
  if (params.from) query.from = params.from;
  if (params.to) query.to = params.to;
  const data = unwrap<Partial<ServiceOrderList>>(await api.get("/api/service-orders", { query, ...QUIET }));
  return {
    orders: Array.isArray(data?.orders) ? data.orders : [],
    total: typeof data?.total === "number" ? data.total : 0,
    counts: { ...NO_COUNTS, ...(data?.counts ?? {}) },
  };
}

export async function getServiceOrder(id: string): Promise<ServiceOrderDetail> {
  return unwrap<{ order: ServiceOrderDetail }>(await api.get(base(id), QUIET)).order;
}

export async function openServiceOrder(body: ServiceOrderBody, idempotencyKey: string): Promise<ServiceOrderResult> {
  return unwrap<ServiceOrderResult>(await api.post("/api/service-orders", { ...body, idempotencyKey }, { idempotencyKey, ...QUIET }));
}

export async function updateServiceOrder(id: string, patch: Partial<ServiceOrderBody>, expectedVersion: number): Promise<ServiceOrder> {
  return unwrap<{ order: ServiceOrder }>(await api.patch(base(id), { ...patch, expectedVersion }, QUIET)).order;
}

export async function listServiceOrderEvents(id: string): Promise<ServiceOrderEvent[]> {
  const data = unwrap<{ events?: ServiceOrderEvent[] }>(await api.get(`${base(id)}/events`, QUIET));
  return Array.isArray(data?.events) ? data.events : [];
}

export type TransitionTarget = "agendada" | "em_execucao" | "aguardando_aceite" | "concluida";

export async function transitionServiceOrder(id: string, input: { to: TransitionTarget; reason?: string; expectedVersion: number; idempotencyKey: string }): Promise<ServiceOrderResult> {
  return unwrap<ServiceOrderResult>(await api.post(`${base(id)}/transition`, input, { idempotencyKey: input.idempotencyKey, ...QUIET }));
}

export async function cancelServiceOrder(id: string, input: { reason: string; expectedVersion: number; idempotencyKey: string }): Promise<ServiceOrderResult> {
  return unwrap<ServiceOrderResult>(await api.post(`${base(id)}/cancel`, input, { idempotencyKey: input.idempotencyKey, ...QUIET }));
}

export async function listChecklistTemplates(): Promise<ChecklistTemplate[]> {
  const data = unwrap<{ templates?: ChecklistTemplate[] }>(await api.get("/api/service-orders/checklist-templates", QUIET));
  return Array.isArray(data?.templates) ? data.templates : [];
}

export async function createChecklistTemplate(body: ChecklistTemplateBody): Promise<ChecklistTemplate> {
  return unwrap<{ template: ChecklistTemplate }>(await api.post("/api/service-orders/checklist-templates", body, QUIET)).template;
}

export async function updateChecklistTemplate(id: string, patch: ChecklistTemplatePatch): Promise<ChecklistTemplate> {
  return unwrap<{ template: ChecklistTemplate }>(await api.patch(`/api/service-orders/checklist-templates/${enc(id)}`, patch, QUIET)).template;
}

export async function answerChecklist(id: string, body: { templateId: string; answers: Array<{ itemKey: string; value: boolean | string }>; expectedVersion: number }): Promise<ServiceOrder> {
  return unwrap<{ order: ServiceOrder }>(await api.put(`${base(id)}/checklist`, body, QUIET)).order;
}

export async function addServiceOrderPhoto(id: string, photo: UploadablePhoto): Promise<{ photo: ServiceOrderPhoto; replayed: boolean }> {
  return unwrap<{ photo: ServiceOrderPhoto; replayed: boolean }>(await api.post(`${base(id)}/photos`, photo, QUIET));
}

export async function removeServiceOrderPhoto(id: string, attachmentId: string): Promise<void> {
  await api.delete(`${base(id)}/photos/${enc(attachmentId)}`, QUIET);
}

export async function getAttachmentLink(id: string, attachmentId: string): Promise<{ url: string; expiresInSeconds: number }> {
  return unwrap<{ url: string; expiresInSeconds: number }>(await api.get(`${base(id)}/attachments/${enc(attachmentId)}/download`, QUIET));
}

export async function getAcceptancePreview(id: string): Promise<AcceptancePreview> {
  return unwrap<AcceptancePreview>(await api.get(`${base(id)}/acceptance-preview`, QUIET));
}

export async function acceptServiceOrder(id: string, input: AcceptanceInput): Promise<ServiceOrderResult> {
  const { idempotencyKey, signerDocument, signaturePngBase64, ...rest } = input;
  const body = {
    ...rest,
    ...(signerDocument ? { signerDocument } : {}),
    ...(signaturePngBase64 ? { signaturePngBase64 } : {}),
    idempotencyKey,
  };
  return unwrap<ServiceOrderResult>(await api.post(`${base(id)}/acceptance`, body, { idempotencyKey, ...QUIET }));
}

export async function scheduleServiceOrder(id: string, input: ScheduleInput): Promise<ScheduleResult> {
  return unwrap<ScheduleResult>(await api.post(`${base(id)}/schedule`, input, { idempotencyKey: input.idempotencyKey, ...QUIET }));
}

export async function listLabor(id: string): Promise<LaborEntry[]> {
  const data = unwrap<{ entries?: LaborEntry[] }>(await api.get(`${base(id)}/labor`, QUIET));
  return Array.isArray(data?.entries) ? data.entries : [];
}

export async function startLabor(id: string, input: { technicianMemberId?: string | null; serviceProductId: string; idempotencyKey: string }): Promise<LaborResult> {
  return unwrap<LaborResult>(await api.post(`${base(id)}/labor/start`, input, { idempotencyKey: input.idempotencyKey, ...QUIET }));
}

export async function manualLabor(id: string, input: { technicianMemberId?: string | null; serviceProductId: string; startedAt: string; endedAt: string; idempotencyKey: string }): Promise<LaborResult> {
  return unwrap<LaborResult>(await api.post(`${base(id)}/labor/manual`, input, { idempotencyKey: input.idempotencyKey, ...QUIET }));
}

export async function stopLabor(id: string, entryId: string, idempotencyKey: string): Promise<LaborResult> {
  return unwrap<LaborResult>(await api.post(`${base(id)}/labor/${enc(entryId)}/stop`, { idempotencyKey }, { idempotencyKey, ...QUIET }));
}

export async function cancelLabor(id: string, entryId: string, input: { reason: string; idempotencyKey: string }): Promise<LaborResult> {
  return unwrap<LaborResult>(await api.post(`${base(id)}/labor/${enc(entryId)}/cancel`, input, { idempotencyKey: input.idempotencyKey, ...QUIET }));
}

export async function getBillingPreview(id: string, terms: PaymentTerms, fiscalOperationRuleId?: string): Promise<BillingPreview> {
  const query: Record<string, string | number> = {};
  if (terms.installments) query.installments = terms.installments;
  if (terms.intervalDays !== undefined) query.intervalDays = terms.intervalDays;
  if (terms.method) query.method = terms.method;
  if (terms.firstDueDate) query.firstDueDate = terms.firstDueDate;
  if (fiscalOperationRuleId) query.fiscalOperationRuleId = fiscalOperationRuleId;
  return unwrap<BillingPreview>(await api.get(`${base(id)}/billing/preview`, { query, ...QUIET }));
}

/** Técnicos da empresa para o seletor (`GET /api/service-orders/technicians`): id e nome, ordenados pelo servidor. */
export async function listTechnicians(): Promise<Technician[]> {
  const data = unwrap<{ items?: Technician[] }>(await api.get("/api/service-orders/technicians", QUIET));
  return Array.isArray(data?.items) ? data.items : [];
}

/** Peças da OS no estoque: movimentos (consumo, estorno, devolução) e reservas ativas. */
export async function listServiceOrderParts(id: string): Promise<ServiceOrderParts> {
  const data = unwrap<{ parts?: Partial<ServiceOrderParts> }>(await api.get(`${base(id)}/parts`, QUIET));
  return {
    movements: Array.isArray(data?.parts?.movements) ? data.parts.movements : [],
    reservations: Array.isArray(data?.parts?.reservations) ? data.parts.reservations : [],
  };
}

/** Devolução parcial de peça (OS concluída, não faturada): o razão calcula o valor proporcional da saída. */
export async function returnServiceOrderPart(id: string, input: PartReturnInput): Promise<PartReturnResult> {
  return unwrap<PartReturnResult>(await api.post(`${base(id)}/parts/returns`, input, { idempotencyKey: input.idempotencyKey, ...QUIET }));
}

/** Unidade de medida do produto no catálogo ("UN", "KG"…), para mostrar a quantidade com unidade. */
export async function getProductUnit(productId: string): Promise<string | null> {
  const data = unwrap<{ item?: { unit?: unknown } }>(await api.get(`/api/catalog/items/${enc(productId)}`, QUIET));
  return typeof data?.item?.unit === "string" && data.item.unit.trim() !== "" ? data.item.unit : null;
}

export async function billServiceOrder(
  id: string,
  input: { previewHash: string; idempotencyKey: string; paymentTerms?: PaymentTerms; fiscalOperationRuleId?: string; acknowledgeFiscalBlock?: { readinessHash: string } },
): Promise<BillResult> {
  return unwrap<BillResult>(await api.post(`${base(id)}/billing`, input, { idempotencyKey: input.idempotencyKey, ...QUIET }));
}
