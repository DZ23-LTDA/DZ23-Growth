import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import {
  MAX_DOWNLOAD_TTL_SECONDS,
  MAX_PHOTO_BYTES,
  SERVICE_ORDER_STATUSES,
  createServiceOrderModule,
  postgresServiceOrderBackend,
  serviceOrderErrorStatus,
} from '../service-orders/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { blindScopeFrom, postgresBlindScopeSource, withBlindShortage } from './inventory-blind-count.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { BlindScopeSource } from './inventory-blind-count.js';
import type { AccessAction, AccessResource } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type {
  ServiceOrderBackend, ServiceOrderClock, ServiceOrderContext, ServiceOrderErrorCode, ServiceOrderLogger, ServiceOrderStorage,
} from '../service-orders/index.js';

/**
 * F5-E1: rotas da ordem de serviço (`/api/service-orders`).
 *
 *   GET    /api/service-orders                                    service_orders: ver      lista + contadores por estado
 *   POST   /api/service-orders                                    service_orders: criar    abre (idempotencyKey)
 *   GET    /api/service-orders/settings                           service_orders: ver      regra de aceite da empresa
 *   PUT    /api/service-orders/settings                           settings: editar         muda a regra
 *   GET    /api/service-orders/checklist-templates                service_orders: ver      modelos de checklist
 *   POST   /api/service-orders/checklist-templates                service_orders: editar   cria modelo (empresa inteira)
 *   PATCH  /api/service-orders/checklist-templates/:id            service_orders: editar   edita, reordena, desativa ou reativa (empresa inteira)
 *   GET    /api/service-orders/technicians                        service_orders: ver      FIX-O7: técnicos (id e nome) para o formulário
 *   GET    /api/service-orders/:id                                service_orders: ver      detalhe (itens, checklist, fotos, aceite)
 *   PATCH  /api/service-orders/:id                                service_orders: editar   edita (expectedVersion), só até a execução
 *   GET    /api/service-orders/:id/events                         service_orders: ver      linha do tempo
 *   POST   /api/service-orders/:id/transition                     service_orders: editar   muda de estado (sem cancelar nem faturar)
 *   POST   /api/service-orders/:id/cancel                         service_orders: excluir  cancela com motivo
 *   PUT    /api/service-orders/:id/checklist                      service_orders: editar   responde o checklist
 *   POST   /api/service-orders/:id/photos                         service_orders: editar   foto (base64, até 10 MiB)
 *   DELETE /api/service-orders/:id/photos/:attachmentId           service_orders: editar   apaga foto fora da guarda
 *   GET    /api/service-orders/:id/attachments/:attachmentId/download  service_orders: ver  link curto
 *   GET    /api/service-orders/:id/acceptance-preview             service_orders: ver      resumo + SHA-256 do aceite
 *   POST   /api/service-orders/:id/acceptance                     service_orders: editar   aceite do cliente
 *
 * Ordem (padrão da F4): sessão (401) → empresa da sessão → RBAC `workspace:data:*` → perfil (403 ACCESS_*) — tudo no
 * `preValidation`, ANTES do corpo — → zod (400 VALIDATION_ERROR, em português) → serviço ("só os seus" pelo técnico OU
 * vendedor; unidade da sessão; o mesmo 404 para alheia/outra empresa/inexistente) com a trilha `service_orders.*` na
 * transação. Unidade (FIX-F5-O1): o dono vê a empresa inteira; os outros, as OS sem unidade e as das unidades da sessão
 * (sem unidade nenhuma: só as sem unidade). Foto e aceite com teto de pedidos por minuto (`config.rateLimit`); a OpenAPI
 * de cada rota lista só os erros dela. Inventário: fragmento `f5-ordens-servico`. Junção: `app.ts` chama `registerServiceOrderRoutes(app)` depois de
 * `registerAccessControl`, de `registerAuditTrailRoutes` e do armazenamento (`app.storage`).
 */
export type ServiceOrderPluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). */
  backend?: ServiceOrderBackend<unknown>;
  /** Padrão: `app.storage` (S3/MinIO da F0). */
  storage?: ServiceOrderStorage;
  clock?: ServiceOrderClock;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, a escrita é recusada (503). */
  audit?: AuditSink;
  logger?: ServiceOrderLogger;
  /**
   * FIX-O14B (R3-B-02): contagens cegas ativas para o 409 da peça (reserva na execução, baixa na conclusão) de quem não aprova
   * inventário vir sem o disponível. Padrão: Postgres; com `backend` injetado e sem esta porta, quem não aprova recebe o 409
   * sempre genérico (falha fechada).
   */
  blindScope?: BlindScopeSource;
};

class ServiceOrderValidationError extends Error {
  readonly statusCode = 400;
  readonly code = 'VALIDATION_ERROR';
  readonly expose = true;

  constructor(readonly details: Record<string, unknown>) {
    super('Pedido fora do formato: confira os campos indicados em details.issues e tente de novo.');
    this.name = 'ServiceOrderValidationError';
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw new ServiceOrderValidationError({ issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })) });
  }
  return result.data;
}

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
const KEY = z.string().regex(/^[A-Za-z0-9._:-]{16,128}$/u);
const MEMBER = z.string().min(1).max(200).nullable();
const BASE64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/u);
const idParams = z.object({ id: UUID }).strict();
const attachmentParams = z.object({ id: UUID, attachmentId: UUID }).strict();
const emptyQuery = z.object({}).strict();
const itemSchema = z.object({
  id: UUID.optional(),
  kind: z.enum(['peca', 'servico', 'mao_de_obra']),
  productId: UUID.nullable().optional(),
  description: z.string().min(1).max(500),
  qtyMilli: z.number().int().positive(),
  unitPriceCents: z.number().int().min(0),
  discountCents: z.number().int().min(0).optional(),
  locationId: UUID.nullable().optional(),
}).strict();
const equipmentSchema = z.object({ description: z.string().min(1).max(200), serial: z.string().max(100).nullable().optional() }).strict().nullable();
const openBody = z.object({
  idempotencyKey: KEY,
  customerPartyId: UUID,
  technicianMemberId: MEMBER.optional(),
  vendorMemberId: MEMBER.optional(),
  businessUnitId: UUID.nullable().optional(),
  equipment: equipmentSchema.optional(),
  reportedIssue: z.string().min(1).max(2000),
  diagnosis: z.string().max(4000).nullable().optional(),
  items: z.array(itemSchema).max(200).optional(),
}).strict();
const patchBody = z.object({
  expectedVersion: z.number().int().min(1),
  customerPartyId: UUID.optional(),
  technicianMemberId: MEMBER.optional(),
  vendorMemberId: MEMBER.optional(),
  businessUnitId: UUID.nullable().optional(),
  equipment: equipmentSchema.optional(),
  reportedIssue: z.string().min(1).max(2000).optional(),
  diagnosis: z.string().max(4000).nullable().optional(),
  items: z.array(itemSchema).max(200).optional(),
}).strict();
const transitionBody = z.object({
  to: z.enum(['agendada', 'em_execucao', 'aguardando_aceite', 'concluida']),
  reason: z.string().max(500).optional(),
  expectedVersion: z.number().int().min(1).optional(),
  idempotencyKey: KEY.optional(),
}).strict();
const cancelBody = z.object({
  reason: z.string().min(3).max(500),
  expectedVersion: z.number().int().min(1).optional(),
  idempotencyKey: KEY.optional(),
}).strict();
const settingsBody = z.object({ acceptanceRequired: z.boolean() }).strict();
const templateItems = z.array(z.object({
  key: z.string().min(1).max(40), label: z.string().min(1).max(200), type: z.string().min(1).max(20), required: z.boolean().optional(),
}).strict()).min(1).max(100);
const templateBody = z.object({ name: z.string().min(1).max(120), items: templateItems }).strict();
const templateUpdateBody = z.object({ name: z.string().min(1).max(120).optional(), items: templateItems.optional(), active: z.boolean().optional() }).strict();
const checklistBody = z.object({
  templateId: UUID,
  answers: z.array(z.object({ itemKey: z.string().min(1).max(40), value: z.union([z.boolean(), z.string().max(1000)]) }).strict()).min(1).max(100),
  expectedVersion: z.number().int().min(1).optional(),
}).strict();
const photoBody = z.object({
  mimeType: z.string().min(1).max(60),
  filename: z.string().min(1).max(200).optional(),
  contentBase64: BASE64.max(Math.ceil((MAX_PHOTO_BYTES + 1) / 3) * 4 + 4),
}).strict();
const acceptanceBody = z.object({
  signerName: z.string().min(1).max(200),
  signerDocument: z.string().max(20).nullable().optional(),
  signaturePngBase64: BASE64.max(800_000).optional(),
  contentSha256: z.string().min(1).max(64),
  idempotencyKey: KEY.optional(),
}).strict();
const listQuery = z.object({
  status: z.union([z.enum(SERVICE_ORDER_STATUSES), z.array(z.enum(SERVICE_ORDER_STATUSES))]).optional(),
  technicianMemberId: z.string().min(1).max(200).optional(),
  customerPartyId: UUID.optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
}).strict();
const downloadQuery = z.object({ ttlSeconds: z.coerce.number().int().min(1).max(MAX_DOWNLOAD_TTL_SECONDS).optional() }).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

type ErrorCode = ServiceOrderErrorCode;

/**
 * FIX-F5-O1: os erros de CADA operação (antes, a mesma lista de todos os códigos ia para as 17 rotas). Cada entrada:
 * códigos de domínio que a operação devolve e a frase do que deu errado nela. Os status saem do próprio código.
 */
type OperationErrors = { codes: readonly ErrorCode[]; notFound?: string; conflict?: string; rule?: string; write?: boolean; storage?: boolean };

const ORDER_NOT_FOUND = 'Ordem de serviço não encontrada nesta empresa (ou fora dos seus, ou de unidade fora do seu alcance)';
const ORDER_RULES: readonly ErrorCode[] = [
  'SERVICE_ORDER_CUSTOMER_NOT_FOUND', 'SERVICE_ORDER_PRODUCT_NOT_FOUND', 'SERVICE_ORDER_BUSINESS_UNIT_NOT_FOUND', 'SERVICE_ORDER_LOCATION_NOT_FOUND',
  'SERVICE_ORDER_BUSINESS_UNIT_REQUIRED', 'SERVICE_ORDER_MEMBER_NOT_FOUND', 'SERVICE_ORDER_ITEM_INVALID', 'SERVICE_ORDER_TOTAL_INVALID',
];
const ERRORS = {
  list: { codes: [] },
  open: {
    codes: ['SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', 'SERVICE_ORDER_BUSINESS_UNIT_DENIED', 'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', 'SERVICE_ORDER_CONCURRENT_UPDATE', ...ORDER_RULES],
    conflict: 'A chave de repetição já foi usada com outro pedido, ou outra abertura gravou ao mesmo tempo',
    rule: 'Cliente, produto, unidade, depósito, técnico ou vendedor fora desta empresa, ou item fora das regras', write: true,
  },
  readSettings: { codes: [] },
  updateSettings: { codes: ['SERVICE_ORDER_ITEM_INVALID'], rule: 'Informe se a empresa exige o aceite (sim ou não)', write: true },
  listTemplates: { codes: [] },
  listTechnicians: { codes: [] },
  createTemplate: { codes: ['SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID'], rule: 'Modelo de checklist fora das regras', write: true },
  updateTemplate: {
    codes: ['SERVICE_ORDER_CHECKLIST_TEMPLATE_INVALID', 'SERVICE_ORDER_CHECKLIST_TEMPLATE_UNKNOWN'],
    notFound: 'Modelo de checklist não encontrado nesta empresa (id inexistente ou de outra empresa)',
    rule: 'Modelo de checklist fora das regras ou sem nada para mudar', write: true,
  },
  get: { codes: ['SERVICE_ORDER_NOT_FOUND'], notFound: ORDER_NOT_FOUND },
  update: {
    codes: ['SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_BUSINESS_UNIT_DENIED', 'SERVICE_ORDER_CONCURRENT_UPDATE', 'SERVICE_ORDER_NOT_EDITABLE',
      'SERVICE_ORDER_ITEM_NOT_FOUND', ...ORDER_RULES],
    notFound: ORDER_NOT_FOUND, conflict: 'Versão velha (outra pessoa alterou) ou ordem de serviço fora da edição',
    rule: 'Cliente, produto, unidade, depósito, técnico ou vendedor fora desta empresa, ou item fora das regras', write: true,
  },
  events: { codes: ['SERVICE_ORDER_NOT_FOUND'], notFound: ORDER_NOT_FOUND },
  transition: {
    codes: ['SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', 'SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_INVALID_TRANSITION', 'SERVICE_ORDER_ACCEPTANCE_REQUIRED',
      'SERVICE_ORDER_BILLING_REQUIRED', 'SERVICE_ORDER_CONCURRENT_UPDATE', 'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', 'SERVICE_ORDER_REASON_REQUIRED',
      'SERVICE_ORDER_CHECKLIST_REQUIRED_PENDING'],
    notFound: ORDER_NOT_FOUND, conflict: 'Mudança de estado não permitida agora, aceite exigido, item obrigatório do checklist em branco (ao sair da execução ou concluir), versão velha ou chave de repetição usada com outro pedido',
    rule: 'Falta o motivo da mudança de estado', write: true,
  },
  cancel: {
    codes: ['SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', 'SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_INVALID_TRANSITION', 'SERVICE_ORDER_CONCURRENT_UPDATE',
      'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', 'SERVICE_ORDER_REASON_REQUIRED'],
    notFound: ORDER_NOT_FOUND, conflict: 'A ordem de serviço já está encerrada, a versão é velha ou a chave de repetição foi usada com outro pedido',
    rule: 'Falta o motivo do cancelamento', write: true,
  },
  checklist: {
    codes: ['SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_CONCURRENT_UPDATE', 'SERVICE_ORDER_NOT_EDITABLE', 'SERVICE_ORDER_CHECKLIST_TEMPLATE_NOT_FOUND',
      'SERVICE_ORDER_CHECKLIST_ANSWER_INVALID'],
    notFound: ORDER_NOT_FOUND, conflict: 'Versão velha ou ordem de serviço fora da edição (o checklist só muda até a execução)',
    rule: 'Modelo de checklist de outra empresa, resposta fora do tipo do item ou item obrigatório sem resposta (a mensagem lista até 5 itens)', write: true,
  },
  addPhoto: {
    codes: ['SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_NOT_EDITABLE', 'SERVICE_ORDER_PHOTO_LIMIT', 'SERVICE_ORDER_CONCURRENT_UPDATE',
      'SERVICE_ORDER_PHOTO_INVALID', 'SERVICE_ORDER_PHOTO_TOO_LARGE', 'SERVICE_ORDER_STORAGE_UNAVAILABLE'],
    notFound: ORDER_NOT_FOUND, conflict: 'A foto só entra até a execução e até o limite de fotos da ordem de serviço',
    rule: 'Foto que não é JPEG, PNG ou WebP válida, ou maior que 10 MiB', write: true, storage: true,
  },
  removePhoto: {
    codes: ['SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_ATTACHMENT_NOT_FOUND', 'DOCUMENT_UNDER_LEGAL_RETENTION', 'SERVICE_ORDER_CONCURRENT_UPDATE'],
    notFound: 'Ordem de serviço ou foto não encontrada nesta empresa (ou fora do seu alcance)',
    conflict: 'A foto está sob guarda (ordem de serviço fora da edição ou com aceite) ou outra pessoa mexeu agora', write: true,
  },
  download: {
    codes: ['SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_ATTACHMENT_NOT_FOUND', 'SERVICE_ORDER_ITEM_INVALID', 'SERVICE_ORDER_STORAGE_UNAVAILABLE'],
    notFound: 'Ordem de serviço ou anexo não encontrado nesta empresa (ou fora do seu alcance)', rule: 'Prazo do link fora das regras', storage: true,
  },
  preview: { codes: ['SERVICE_ORDER_NOT_FOUND'], notFound: ORDER_NOT_FOUND },
  accept: {
    codes: ['SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', 'SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_CONTENT_CHANGED', 'SERVICE_ORDER_ALREADY_ACCEPTED',
      'SERVICE_ORDER_INVALID_TRANSITION', 'SERVICE_ORDER_CONCURRENT_UPDATE', 'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', 'SERVICE_ORDER_SIGNER_INVALID',
      'SERVICE_ORDER_SIGNATURE_INVALID', 'SERVICE_ORDER_CONTENT_HASH_INVALID', 'SERVICE_ORDER_STORAGE_UNAVAILABLE', 'SERVICE_ORDER_CHECKLIST_REQUIRED_PENDING'],
    notFound: ORDER_NOT_FOUND,
    conflict: 'O resumo mudou depois de mostrado, a ordem de serviço já tem outro aceite, não está aguardando o aceite, tem item obrigatório do checklist em branco ou a chave foi usada com outro aceite',
    rule: 'Nome, CPF/CNPJ (com dígito verificador), traço ou resumo do aceite fora das regras', write: true, storage: true,
  },
} as const satisfies Record<string, OperationErrors>;

function responsesFor(errors: OperationErrors) {
  const codesWith = (status: number) => errors.codes.filter((code) => serviceOrderErrorStatus(code) === status);
  const response: Record<string, unknown> = {
    200: { description: 'Dados', type: 'object', additionalProperties: true },
    201: { description: 'Criado', type: 'object', additionalProperties: true },
    400: errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido fora do formato'),
    401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
    403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', ...codesWith(403)],
      codesWith(403).length > 0 ? 'O perfil de acesso não permite a ação em ordens de serviço, ou a unidade de negócio está fora do seu alcance'
        : 'O perfil de acesso não permite a ação em ordens de serviço'),
  };
  if (codesWith(404).length > 0) response[404] = errorEnvelope(404, codesWith(404), errors.notFound ?? ORDER_NOT_FOUND);
  if (codesWith(409).length > 0) response[409] = errorEnvelope(409, codesWith(409), errors.conflict ?? 'Conflito');
  if (codesWith(422).length > 0) response[422] = errorEnvelope(422, codesWith(422), errors.rule ?? 'Regra de negócio da ordem de serviço');
  if (errors.write === true || errors.storage === true) {
    response[503] = errorEnvelope(503, [...(errors.write === true ? ['AUDIT_WRITE_FAILED'] : []), ...codesWith(503)],
      errors.storage === true ? 'Trilha ou armazenamento de arquivos fora do ar; nada foi gravado' : 'Trilha fora do ar; nada foi gravado');
  }
  return response;
}

const schema = (summary: string, description: string, errors: OperationErrors) =>
  ({ tags: ['Ordens de serviço'], security: [{ bearerAuth: [] }], summary, description, response: responsesFor(errors) });

/** FIX-F5-O1: teto de pedidos por minuto nas rotas que gravam arquivo (padrão de fiscal-certificates/public-documents). */
const PHOTO_RATE_LIMIT = { rateLimit: { max: 30, timeWindow: '1 minute' } } as const;
const ACCEPTANCE_RATE_LIMIT = { rateLimit: { max: 10, timeWindow: '1 minute' } } as const;

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write') {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes de qualquer leitura e do corpo: sessão → empresa → RBAC → perfil. */
function gate(resource: AccessResource, action: AccessAction, options: { companyWide?: boolean } = {}) {
  return async (request: FastifyRequest): Promise<void> => {
    sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    if (options.companyWide) await requireCompanyWideAccess(request, { resource, action });
    else await requireAccess(request, { resource, action });
  };
}

/**
 * Recorte de quem age na ação:
 *  - "só os seus": toda concessão que dá a ação é só dos seus (o dono nunca). Sem empresa na sessão → falha fechada;
 *  - unidades (FIX-F5-O1, M1): o dono vê a empresa inteira (`null`); qualquer outra pessoa fica nas unidades da sessão —
 *    SEMPRE a lista, mesmo vazia (`[]` = só as OS sem unidade), como no PDV, nas compras e nas RLS de depósitos e
 *    terminais. Antes, a lista vazia virava "sem recorte" e um membro sem unidade via e editava a OS de toda unidade.
 */
async function scopeFor(request: FastifyRequest, action: AccessAction): Promise<{ ownOnly: boolean; unitIds: string[] | null }> {
  const units = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return { ownOnly: false, unitIds: null };
    if (!decideAccess(request.actor?.id ?? '', access, { resource: 'service_orders', action }).allowed) return { ownOnly: true, unitIds: units };
    const grants = access.grants.filter((grant) => grant.resource === 'service_orders' && grant.actions.includes(action));
    return { ownOnly: grants.length === 0 || grants.every((grant) => grant.ownOnly === true), unitIds: units };
  } catch (error) {
    if (!(error instanceof AccessContextError)) throw error;
    return { ownOnly: true, unitIds: units };
  }
}

function decodeBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'base64'));
}

export async function registerServiceOrderRoutes(app: FastifyInstance, dependencies: ServiceOrderPluginDependencies = {}): Promise<void> {
  const storage = dependencies.storage ?? (app.hasDecorator('storage') ? app.storage : undefined);
  const module = createServiceOrderModule<unknown>({
    backend: dependencies.backend ?? (postgresServiceOrderBackend(app.database) as ServiceOrderBackend<unknown>),
    storage: storage ?? {
      putObject: async () => { throw new Error('armazenamento não registrado'); },
      deleteObject: async () => { throw new Error('armazenamento não registrado'); },
      createSignedDownloadUrl: async () => { throw new Error('armazenamento não registrado'); },
    },
    clock: dependencies.clock ?? { now: () => new Date() },
    logger: dependencies.logger ?? { warn: (payload, message) => app.log.warn(payload, message) },
  });
  const sink = dependencies.audit ?? auditSinkOf(app);
  /**
   * FIX-O14B (R3-B-02): a peça da OS reserva na execução e baixa na conclusão (ganchos do estoque, na transação da OS). O 409 de
   * falta de quem não aprova inventário, com o produto em contagem cega, vem como o da FIX-O13B: mesmo código, mensagem
   * genérica, sem o disponível. A OS segue funcionando (Ruling R-O10C: fora da recusa do R-O14B-01).
   */
  const blindSource = dependencies.blindScope ?? (dependencies.backend ? undefined : postgresBlindScopeSource(app.database));
  const hidingStock = <T>(request: FastifyRequest, work: () => Promise<T>): Promise<T> =>
    withBlindShortage(work, () => blindScopeFrom(blindSource, request, resolveWorkspaceRecordScope(request.membershipContext)));

  const contextOf = async (request: FastifyRequest, action: AccessAction): Promise<ServiceOrderContext> => {
    const session = sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    const hook = auditHook(request, sink);
    const { ownOnly, unitIds } = await scopeFor(request, action);
    return {
      ...session.scope,
      actorId: session.actorId,
      requestId: request.id,
      ownOnly,
      unitIds,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        // Transação em memória (testes): a trilha grava direto; com o banco, na MESMA transação da mudança.
        const inMemory = (transaction as { inMemory?: unknown } | undefined)?.inMemory === true;
        await hook([event], (inMemory ? undefined : transaction) as Parameters<typeof hook>[1]);
      },
    };
  };

  app.get('/api/service-orders', { schema: { ...schema('Ordens de serviço', 'Lista paginada (created_at DESC, id DESC) com contadores por estado. "Só os seus" vê só as OS em que é técnico ou vendedor; com unidades, as OS sem unidade e as das suas unidades. Período (from/to) no dia de negócio da empresa.', ERRORS.list), ...documentQuery(listQuery) }, preValidation: gate('service_orders', 'view') }, async (request) => {
    const query = parse(listQuery, request.query);
    const status = query.status === undefined ? undefined : Array.isArray(query.status) ? query.status : [query.status];
    const result = await module.orders.list(await contextOf(request, 'view'), {
      ...(status ? { status } : {}), ...(query.technicianMemberId ? { technicianMemberId: query.technicianMemberId } : {}),
      ...(query.customerPartyId ? { customerPartyId: query.customerPartyId } : {}), ...(query.from ? { from: query.from } : {}),
      ...(query.to ? { to: query.to } : {}), ...(query.limit ? { limit: query.limit } : {}), ...(query.offset ? { offset: query.offset } : {}),
    });
    return successResponse(result, request.id);
  });

  app.post('/api/service-orders', { schema: schema('Abrir ordem de serviço', 'Numerada (OS-000001) e idempotente: mesma idempotencyKey e mesmo corpo devolvem a mesma OS (replayed).', ERRORS.open), preValidation: gate('service_orders', 'create') }, async (request, reply) => {
    const { idempotencyKey, ...input } = parse(openBody, request.body);
    const result = await module.orders.open(await contextOf(request, 'create'), input, idempotencyKey);
    reply.code(result.replayed ? 200 : 201);
    return successResponse(result, request.id);
  });

  // F5-H2: LER a regra de aceite é cadastro de trabalho (o técnico "só os seus" sabe se precisa colher o aceite); MUDAR é
  // configuração da empresa inteira — "só os seus" recebe 403 ACCESS_OWN_ONLY.
  app.get('/api/service-orders/settings', { schema: { ...schema('Regra de aceite das ordens de serviço', 'Se a empresa exige o aceite do cliente para concluir (padrão: exige).', ERRORS.readSettings), ...documentQuery(emptyQuery) }, preValidation: gate('service_orders', 'view') }, async (request) => {
    parse(emptyQuery, request.query);
    return successResponse({ settings: await module.orders.settings(await contextOf(request, 'view')) }, request.id);
  });

  app.put('/api/service-orders/settings', { schema: schema('Mudar a regra de aceite', 'Vale para as OS abertas depois. Exige configurações: editar.', ERRORS.updateSettings), preValidation: gate('settings', 'edit', { companyWide: true }) }, async (request) => {
    const body = parse(settingsBody, request.body);
    return successResponse({ settings: await module.orders.updateSettings(await contextOf(request, 'edit'), body) }, request.id);
  });

  // FIX-O7 (P-b): técnicos para escolher no formulário da OS (antes, "código do membro" digitado). Cadastro de trabalho, sem filtro.
  app.get('/api/service-orders/technicians', { schema: { ...schema('Técnicos da empresa', 'FIX-O7: { items: [{ id, name }] } — membros ativos da empresa (os que a OS aceita como técnico ou vendedor), só id e nome (sem e-mail, telefone ou documento), por nome e id.', ERRORS.listTechnicians), ...documentQuery(emptyQuery) }, preValidation: gate('service_orders', 'view') }, async (request) => {
    parse(emptyQuery, request.query);
    return successResponse({ items: await module.orders.technicians(await contextOf(request, 'view')) }, request.id);
  });

  app.get('/api/service-orders/checklist-templates', { schema: { ...schema('Modelos de checklist', 'Modelos da empresa (nome, id).', ERRORS.listTemplates), ...documentQuery(emptyQuery) }, preValidation: gate('service_orders', 'view') }, async (request) => {
    parse(emptyQuery, request.query);
    return successResponse({ templates: await module.checklist.listTemplates(await contextOf(request, 'view')) }, request.id);
  });

  app.post('/api/service-orders/checklist-templates', { schema: schema('Criar modelo de checklist', 'Itens sim_nao, texto ou numero (chave única). Cadastro da empresa: "só os seus" recebe 403.', ERRORS.createTemplate), preValidation: gate('service_orders', 'edit', { companyWide: true }) }, async (request, reply) => {
    const body = parse(templateBody, request.body);
    const template = await module.checklist.createTemplate(await contextOf(request, 'edit'), body);
    reply.code(201);
    return successResponse({ template }, request.id);
  });

  app.patch('/api/service-orders/checklist-templates/:id', { schema: schema('Editar modelo de checklist', 'Nome, itens (a ordem do vetor é a da tela; required marca o item obrigatório) e/ou ativo (false desativa: some da escolha na OS, mas as respostas já dadas ficam). Cadastro da empresa: "só os seus" recebe 403; modelo inexistente ou de outra empresa recebe 404.', ERRORS.updateTemplate), preValidation: gate('service_orders', 'edit', { companyWide: true }) }, async (request) => {
    const { id } = parse(idParams, request.params);
    const body = parse(templateUpdateBody, request.body);
    return successResponse({ template: await module.checklist.updateTemplate(await contextOf(request, 'edit'), id, body) }, request.id);
  });

  app.get('/api/service-orders/:id', { schema: { ...schema('Ordem de serviço', 'Itens (totais do servidor), checklist, fotos e aceite.', ERRORS.get), ...documentQuery(emptyQuery), ...documentParams(idParams) }, preValidation: gate('service_orders', 'view') }, async (request) => {
    const { id } = parse(idParams, request.params);
    parse(emptyQuery, request.query);
    return successResponse({ order: await module.orders.get(await contextOf(request, 'view'), id) }, request.id);
  });

  app.patch('/api/service-orders/:id', { schema: schema('Editar ordem de serviço', 'Só até a execução, com expectedVersion (versão velha → 409 SERVICE_ORDER_CONCURRENT_UPDATE).', ERRORS.update), preValidation: gate('service_orders', 'edit') }, async (request) => {
    const { id } = parse(idParams, request.params);
    const { expectedVersion, ...patch } = parse(patchBody, request.body);
    const ctx = await contextOf(request, 'edit');
    return successResponse({ order: await hidingStock(request, () => module.orders.update(ctx, id, patch, expectedVersion)) }, request.id);
  });

  app.get('/api/service-orders/:id/events', { schema: { ...schema('Linha do tempo da ordem de serviço', 'Eventos em ordem (seq).', ERRORS.events), ...documentQuery(emptyQuery), ...documentParams(idParams) }, preValidation: gate('service_orders', 'view') }, async (request) => {
    const { id } = parse(idParams, request.params);
    parse(emptyQuery, request.query);
    return successResponse({ events: await module.orders.events(await contextOf(request, 'view'), id) }, request.id);
  });

  app.post('/api/service-orders/:id/transition', { schema: schema('Mudar o estado da ordem de serviço', 'agendada, em_execucao, aguardando_aceite, concluida (com aceite, se a empresa exigir) ou voltar para execução com motivo.', ERRORS.transition), preValidation: gate('service_orders', 'edit') }, async (request) => {
    const { id } = parse(idParams, request.params);
    const { to, ...input } = parse(transitionBody, request.body);
    const ctx = await contextOf(request, 'edit');
    return successResponse(await hidingStock(request, () => module.orders.transition(ctx, id, to, input)), request.id);
  });

  app.post('/api/service-orders/:id/cancel', { schema: schema('Cancelar ordem de serviço', 'Com motivo (3–500). Exige ordens de serviço: excluir.', ERRORS.cancel), preValidation: gate('service_orders', 'delete') }, async (request) => {
    const { id } = parse(idParams, request.params);
    const body = parse(cancelBody, request.body);
    const ctx = await contextOf(request, 'delete');
    return successResponse(await hidingStock(request, () => module.orders.cancel(ctx, id, body)), request.id);
  });

  app.put('/api/service-orders/:id/checklist', { schema: schema('Responder o checklist', 'Respostas pelo tipo de cada item do modelo; só até a execução.', ERRORS.checklist), preValidation: gate('service_orders', 'edit') }, async (request) => {
    const { id } = parse(idParams, request.params);
    const body = parse(checklistBody, request.body);
    return successResponse({ order: await module.checklist.answer(await contextOf(request, 'edit'), id, body) }, request.id);
  });

  app.post('/api/service-orders/:id/photos', { bodyLimit: 15 * 1024 * 1024, config: PHOTO_RATE_LIMIT, schema: schema('Incluir foto', 'JPEG, PNG ou WebP até 10 MiB (base64), conferida pelo conteúdo; mesma foto = replay. Até 30 por minuto.', ERRORS.addPhoto), preValidation: gate('service_orders', 'edit') }, async (request, reply) => {
    const { id } = parse(idParams, request.params);
    const body = parse(photoBody, request.body);
    const result = await module.attachments.addPhoto(await contextOf(request, 'edit'), id, {
      mimeType: body.mimeType, ...(body.filename ? { filename: body.filename } : {}), body: decodeBase64(body.contentBase64),
    });
    reply.code(result.replayed ? 200 : 201);
    return successResponse(result, request.id);
  });

  app.delete('/api/service-orders/:id/photos/:attachmentId', { schema: schema('Apagar foto', 'Só fora da guarda (OS em edição e sem aceite); sob guarda → 409 DOCUMENT_UNDER_LEGAL_RETENTION.', ERRORS.removePhoto), preValidation: gate('service_orders', 'edit') }, async (request) => {
    const { id, attachmentId } = parse(attachmentParams, request.params);
    return successResponse({ photo: await module.attachments.removePhoto(await contextOf(request, 'edit'), id, attachmentId) }, request.id);
  });

  app.get('/api/service-orders/:id/attachments/:attachmentId/download', { schema: { ...schema('Link para baixar foto ou traço', `URL assinada (ttlSeconds de 1 a ${MAX_DOWNLOAD_TTL_SECONDS}; padrão 300).`, ERRORS.download), ...documentQuery(downloadQuery), ...documentParams(attachmentParams) }, preValidation: gate('service_orders', 'view') }, async (request) => {
    const { id, attachmentId } = parse(attachmentParams, request.params);
    const query = parse(downloadQuery, request.query);
    return successResponse(await module.attachments.downloadUrl(await contextOf(request, 'view'), id, attachmentId, query.ttlSeconds), request.id);
  });

  app.get('/api/service-orders/:id/acceptance-preview', { schema: { ...schema('Resumo para o aceite', 'Conteúdo canônico e SHA-256 que a tela mostra e manda de volta no aceite.', ERRORS.preview), ...documentQuery(emptyQuery), ...documentParams(idParams) }, preValidation: gate('service_orders', 'view') }, async (request) => {
    const { id } = parse(idParams, request.params);
    parse(emptyQuery, request.query);
    return successResponse(await module.acceptance.preview(await contextOf(request, 'view'), id), request.id);
  });

  app.post('/api/service-orders/:id/acceptance', { bodyLimit: 2 * 1024 * 1024, config: ACCEPTANCE_RATE_LIMIT, schema: schema('Aceite do cliente', 'Nome, CPF/CNPJ opcional (com dígito verificador), traço PNG (até 512 KiB, base64) ou nome digitado, e o SHA-256 do resumo. Conclui a OS. Até 10 por minuto.', ERRORS.accept), preValidation: gate('service_orders', 'edit') }, async (request) => {
    const { id } = parse(idParams, request.params);
    const body = parse(acceptanceBody, request.body);
    const ctx = await contextOf(request, 'edit');
    return successResponse(await hidingStock(request, () => module.acceptance.accept(ctx, id, {
      signerName: body.signerName, signerDocument: body.signerDocument ?? null, contentSha256: body.contentSha256,
      ...(body.signaturePngBase64 ? { signaturePng: decodeBase64(body.signaturePngBase64) } : {}),
      ...(body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
    })), request.id);
  });
}
