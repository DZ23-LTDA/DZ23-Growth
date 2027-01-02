/**
 * F5-E1: domínio da ordem de serviço (OS) — itens, técnico, vendedor, checklist, fotos, aceite e estados.
 *
 * Dinheiro em centavos inteiros (`*Cents`), quantidade em milésimos inteiros (`*QtyMilli`, `numeric(15,3)` no banco).
 * Peças (reserva/consumo no estoque), agenda e cobrança NÃO são desta tarefa (E2, E3, E4): ficam só as portas
 * (`lockForUpdate`, `transitionInTransaction`) e os campos (`locationId` do item, estado `faturada`).
 */
import type { PartyReach } from '../parties/party-reach.js';
import type { AuditEvent } from '../audit-trail/audit-trail.service.js';

export const SERVICE_ORDER_STATUSES = ['aberta', 'agendada', 'em_execucao', 'aguardando_aceite', 'concluida', 'faturada', 'cancelada'] as const;
export type ServiceOrderStatus = (typeof SERVICE_ORDER_STATUSES)[number];

/** Estados em que o conteúdo (itens, equipamento, diagnóstico, checklist, fotos) ainda muda. */
export const SERVICE_ORDER_EDITABLE_STATUSES = ['aberta', 'agendada', 'em_execucao'] as const satisfies readonly ServiceOrderStatus[];

export const SERVICE_ORDER_ITEM_KINDS = ['peca', 'servico', 'mao_de_obra'] as const;
export type ServiceOrderItemKind = (typeof SERVICE_ORDER_ITEM_KINDS)[number];

export const CHECKLIST_ITEM_TYPES = ['sim_nao', 'texto', 'numero'] as const;
export type ChecklistItemType = (typeof CHECKLIST_ITEM_TYPES)[number];

export const SERVICE_ORDER_ATTACHMENT_KINDS = ['foto', 'assinatura'] as const;
export type ServiceOrderAttachmentKind = (typeof SERVICE_ORDER_ATTACHMENT_KINDS)[number];

export const SERVICE_ORDER_PHOTO_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type ServiceOrderPhotoMimeType = (typeof SERVICE_ORDER_PHOTO_MIME_TYPES)[number];

export const SERVICE_ORDER_ACCEPTANCE_KINDS = ['assinatura', 'nome_digitado'] as const;
export type ServiceOrderAcceptanceKind = (typeof SERVICE_ORDER_ACCEPTANCE_KINDS)[number];

export const SERVICE_ORDER_EVENT_KINDS = [
  'aberta', 'atualizada', 'transicao', 'checklist_respondido', 'foto_incluida', 'foto_removida', 'aceite', 'aceite_anonimizado',
] as const;
export type ServiceOrderEventKind = (typeof SERVICE_ORDER_EVENT_KINDS)[number];

/** Classe de guarda nova da matriz (prazo "a validar com contador e advogado", PEND-85): enquanto a validar, não expira. */
export const SERVICE_ORDER_RETENTION_CLASS = 'ordem_servico';

export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_SIGNATURE_BYTES = 512 * 1024;
export const MAX_PHOTOS_PER_ORDER = 30;
export const MAX_ITEMS_PER_ORDER = 200;
export const DEFAULT_DOWNLOAD_TTL_SECONDS = 300;
export const MAX_DOWNLOAD_TTL_SECONDS = 900;
/** O que fica no lugar do nome de quem assinou depois da anonimização LGPD do titular. */
export const ANONYMIZED_SIGNER_NAME = 'Titular anonimizado (LGPD)';

export interface ServiceOrderScope {
  tenantId: string;
  companyId: string;
}

/**
 * Contexto de quem age (montado pela rota). `ownOnly`: a concessão que deu a ação é "só os seus" (OS em que a pessoa é o
 * técnico OU o vendedor). `unitIds`: unidades de negócio da sessão (`null` = a empresa inteira, só o dono; `[]` = nenhuma
 * unidade: vê só as OS sem unidade — FIX-F5-O1). A trilha grava na transação recebida (`audit(event, tx)`).
 */
export interface ServiceOrderContext extends ServiceOrderScope {
  actorId: string;
  requestId: string;
  ownOnly: boolean;
  unitIds: readonly string[] | null;
  /** Alcance sobre a pessoa escolhida agora (`partyReach`). Sem ele: chamada interna, com a pessoa de um documento já aceito. */
  reachesParty?: PartyReach;
  audit(event: AuditEvent, transaction?: unknown): Promise<void>;
}

export interface ServiceOrderItem {
  id: string;
  kind: ServiceOrderItemKind;
  productId: string | null;
  description: string;
  qtyMilli: number;
  unitPriceCents: number;
  discountCents: number;
  totalCents: number;
  /** Depósito da peça (E3 liga ao razão de estoque; aqui só guardado). */
  locationId: string | null;
}

export interface ServiceOrderEquipment {
  description: string;
  serial: string | null;
}

export interface Acceptance {
  id: string;
  kind: ServiceOrderAcceptanceKind;
  signerName: string;
  signerDocument: string | null;
  signedAt: string;
  contentSha256: string;
  /** Anexo `assinatura` (imagem do traço); `null` no aceite por nome digitado. */
  signatureDocumentId: string | null;
  anonymized: boolean;
}

export interface ServiceOrder {
  id: string;
  number: string;
  customerPartyId: string;
  technicianMemberId: string | null;
  vendorMemberId: string | null;
  businessUnitId: string | null;
  status: ServiceOrderStatus;
  equipment: ServiceOrderEquipment | null;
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
  type: ChecklistItemType;
  value: boolean | string;
  answeredBy: string;
  answeredAt: string;
}

export interface ServiceOrderPhoto {
  id: string;
  kind: ServiceOrderAttachmentKind;
  mimeType: ServiceOrderPhotoMimeType;
  sha256: string;
  sizeBytes: number;
  retentionClass: typeof SERVICE_ORDER_RETENTION_CLASS;
  createdBy: string;
  createdAt: string;
  removedAt: string | null;
}

export interface ServiceOrderDetail extends ServiceOrder {
  checklist: ChecklistAnswer[];
  photos: ServiceOrderPhoto[];
  /** FIX-O7 (P-b): nome do técnico (só o nome); null sem técnico ou com nome não cadastrado — nunca o id no lugar. */
  technicianName: string | null;
}

/** FIX-O7 (P-b): membro ativo da empresa para escolher como técnico da OS (só id e nome: dado pessoal mínimo). */
export interface ServiceOrderTechnician {
  id: string;
  name: string;
}

export interface ServiceOrderEvent {
  seq: number;
  kind: ServiceOrderEventKind;
  fromStatus: ServiceOrderStatus | null;
  toStatus: ServiceOrderStatus | null;
  reason: string | null;
  actorId: string;
  occurredAt: string;
}

export interface ServiceOrderItemInput {
  /** Id de um item que já existe (edição); sem id = item novo. */
  id?: string | undefined;
  kind: ServiceOrderItemKind;
  productId?: string | null | undefined;
  description: string;
  qtyMilli: number;
  unitPriceCents: number;
  discountCents?: number | undefined;
  locationId?: string | null | undefined;
}

export interface ServiceOrderInput {
  customerPartyId: string;
  technicianMemberId?: string | null | undefined;
  vendorMemberId?: string | null | undefined;
  businessUnitId?: string | null | undefined;
  equipment?: { description: string; serial?: string | null | undefined } | null | undefined;
  reportedIssue: string;
  diagnosis?: string | null | undefined;
  items?: ServiceOrderItemInput[] | undefined;
}

export type ServiceOrderPatch = { [K in keyof Omit<ServiceOrderInput, 'items'>]?: ServiceOrderInput[K] | undefined } & { items?: ServiceOrderItemInput[] | undefined };

/** Opções da mudança de estado (vindas da rota; opcional pode chegar como undefined). */
export interface ServiceOrderTransitionInput {
  reason?: string | null | undefined;
  expectedVersion?: number | undefined;
  idempotencyKey?: string | undefined;
}

export interface ServiceOrderListQuery {
  status?: readonly ServiceOrderStatus[];
  technicianMemberId?: string;
  customerPartyId?: string;
  /** Data de criação, AAAA-MM-DD (inclusive), no dia de negócio da empresa (fuso da empresa, ADR-0002). */
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export interface ServiceOrderList {
  orders: ServiceOrder[];
  total: number;
  counts: Record<ServiceOrderStatus, number>;
}

export interface ServiceOrderResult {
  order: ServiceOrder;
  replayed: boolean;
}

export interface ServiceOrderSettings {
  acceptanceRequired: boolean;
}

export interface ChecklistTemplateItem {
  key: string;
  label: string;
  type: ChecklistItemType;
  /** FIX-O11C: item obrigatório — a OS não guarda o modelo sem uma resposta para ele. */
  required: boolean;
}

export interface ChecklistTemplate {
  id: string;
  name: string;
  active: boolean;
  items: ChecklistTemplateItem[];
  createdAt: string;
}

/** Entrada vinda de fora (o tipo do item é conferido pelo serviço). */
export interface ChecklistTemplateInput {
  name: string;
  items: ReadonlyArray<{ key: string; label: string; type: string; required?: boolean | undefined }>;
}

/** FIX-O11C: edição do modelo — nome, itens (a ordem do vetor é a ordem da tela) e/ou ativo; ao menos um. */
export interface ChecklistTemplateUpdate {
  name?: string | undefined;
  items?: ChecklistTemplateInput['items'] | undefined;
  active?: boolean | undefined;
}

export interface ChecklistAnswerInput {
  templateId: string;
  answers: ReadonlyArray<{ itemKey: string; value: boolean | string }>;
  expectedVersion?: number | undefined;
}

export interface PhotoInput {
  mimeType: string;
  filename?: string;
  body: Uint8Array;
  idempotencyKey?: string;
}

export interface AcceptanceInput {
  signerName: string;
  signerDocument?: string | null;
  /** Imagem do traço (PNG até 512 KiB); sem ela, o aceite é por nome digitado. */
  signaturePng?: Uint8Array;
  contentSha256: string;
  /** Chave de repetição: mesma chave + mesmo aceite = replay; mesma chave com outro aceite → 409 de repetição. */
  idempotencyKey?: string;
}

/**
 * Conteúdo canônico da OS no aceite (o que o hash cobre). Sem nome do cliente nem de quem assina (a anonimização LGPD
 * não muda o hash). FIX-F5-O1 (versão 2): cobre também o cliente (pelo id do cadastro), o defeito relatado e o depósito
 * de cada peça.
 */
export interface ServiceOrderContent {
  orderId: string;
  number: string;
  customerPartyId: string;
  reportedIssue: string;
  equipment: ServiceOrderEquipment | null;
  diagnosis: string | null;
  items: ServiceOrderItem[];
  totalCents: number;
  checklist: Array<{ templateId: string; itemKey: string; type: ChecklistItemType; value: boolean | string }>;
  photoIds: string[];
}

export interface AcceptancePreview {
  orderId: string;
  version: number;
  content: ServiceOrderContent;
  contentSha256: string;
}

/** Armazenamento do DZ23 (o `StorageService` da F0 cumpre). */
export interface ServiceOrderStorage {
  putObject(input: { key: string; body: Buffer; contentType: string }): Promise<unknown>;
  deleteObject(key: string): Promise<unknown>;
  createSignedDownloadUrl(input: { key: string; ttlSeconds: number; contentType?: string; contentDisposition?: string }): Promise<string>;
}

export interface ServiceOrderClock {
  now(): Date;
}

export interface ServiceOrderLogger {
  warn(payload: Record<string, unknown>, message: string): void;
}
