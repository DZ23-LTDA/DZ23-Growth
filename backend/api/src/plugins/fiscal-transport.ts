import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { notConnectedFiscalProviders, postgresFiscalIssuanceBackend } from '../fiscal/issuance/index.js';
import {
  TRANSPORT_ERROR_CODES,
  TRANSPORT_OS_SERVICES,
  TRANSPORT_PARTY_ROLES,
  TRANSPORT_SERVICE_KINDS,
  TRANSPORT_SERVICE_TYPES,
  TRANSPORT_TAKERS,
  TransportServiceService,
  cancelDeliveryProof,
  postgresEstablishmentTimeZone,
  postgresTransportServiceBackend,
  registerDeliveryProof,
  transportErrorStatus,
} from '../fiscal/transport/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { partyReach } from '../parties/party-reach.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalActorContext, FiscalIssuanceBackend, FiscalProviderResolver } from '../fiscal/issuance/index.js';
import type {
  DeliveryProofInput,
  TransportActorContext,
  TransportServiceBackend,
  TransportServiceInput,
  TransportServiceListQuery,
  TransportServicePatch,
} from '../fiscal/transport/index.js';

/**
 * F4-M1: API da prestação de transporte (origem do CT-e, CT-e OS e CT-e Simplificado) e do comprovante de entrega.
 *
 *   POST  /api/fiscal/v2/transport-services                          fiscal: criar   (idempotencyKey; valida pelo MOC CT-e 4.00)
 *   GET   /api/fiscal/v2/transport-services                          fiscal: ver     ("só os seus" pelo dono da prestação)
 *   GET   /api/fiscal/v2/transport-services/:id                      fiscal: ver
 *   PATCH /api/fiscal/v2/transport-services/:id                      fiscal: editar  (409 FISCAL_ORIGIN_LOCKED com nota viva)
 *   POST  /api/fiscal/v2/documents/:id/delivery-proof                fiscal: editar  (evento 110180, CT-e autorizado)
 *   POST  /api/fiscal/v2/documents/:id/delivery-proof/cancel         fiscal: editar  (evento 110181)
 *
 * EMITIR o CT-e é o `POST /api/fiscal/v2/documents` da D4 com `origin: { kind: 'prestacao_transporte', id }` e
 * `type: 'cte' | 'cteos' | 'cte_simplificado'` (junção no plugin da D4: nenhuma rota de emissão paralela).
 *
 * Recurso de acesso: `fiscal` (os recursos fiscais da A1) — decisão da M1 em vez de um recurso `fiscal_transport` novo
 * (custo de troca: a constante `TRANSPORT_ACCESS_RESOURCE` + o fragmento `f4-transporte` + uma migração de presets).
 * Ordem (padrão F2/F3): sessão (401) → empresa → RBAC → perfil (403 ACCESS_*) no `preValidation`, antes do corpo →
 * zod (400) → serviço com a trilha na mesma transação → `successResponse`.
 * Junção: `app.ts` chama `registerFiscalTransportRoutes(app)` depois de `registerFiscalDocumentRoutes`.
 */
export const TRANSPORT_ACCESS_RESOURCE: AccessResource = 'fiscal';

export type FiscalTransportPluginDependencies = {
  /** Padrão: Postgres (`app.database`). */
  backend?: TransportServiceBackend<unknown>;
  /** Documentos fiscais da D4 (comprovante de entrega). Padrão: Postgres. */
  documents?: FiscalIssuanceBackend<unknown>;
  /** Padrão: o roteador da D5 (`app.fiscalProviders.router`). */
  providers?: FiscalProviderResolver;
  /** FIX-O9 (17): fuso do estabelecimento (hora local do comprovante). Padrão: `company_establishments.time_zone` no Postgres. */
  establishmentTimeZone?: (scope: { tenantId: string; companyId: string }, establishmentId: string) => Promise<string | null>;
  clock?: { now(): Date };
  audit?: AuditSink;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: { tenantId: string; companyId: string }; actorId: string };

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400). Regras do CT-e voltam do serviço como 422 com a fonte.
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const KEY = z.string().trim().min(16).max(128);
const CENTS = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const IBGE = z.string().regex(/^\d{7}$/u, 'Município IBGE de 7 dígitos.');
const UF = z.string().regex(/^([A-Z]{2})$/u, 'UF em duas letras (EX para o exterior no fim).');
const ACCESS_KEY = z.string().max(44);
const idParams = z.object({ id: UUID }).strict();

const party = z.object({ partyId: UUID, role: z.enum(TRANSPORT_PARTY_ROLES) }).strict();
const component = z.object({ name: z.string().max(15), valueCents: CENTS }).strict();
const cargo = z.object({
  valueCents: CENTS,
  predominantProduct: z.string().max(60),
  quantities: z.array(z.object({
    unit: z.enum(['00', '01', '02', '03', '04', '05']), type: z.string().max(20), quantityDec: z.string().max(20),
  }).strict()).max(50),
}).strict();
const delivery = z.object({ recipientPartyId: UUID, transportedKeys: z.array(ACCESS_KEY).max(2000), valueCents: CENTS, endCityIbge: IBGE.optional() }).strict();

const serviceFields = {
  cfop: z.string().regex(/^\d{4}$/u, 'CFOP de 4 dígitos.'),
  operationNature: z.string().max(60).optional(),
  modal: z.literal('rodoviario'),
  serviceType: z.enum(TRANSPORT_SERVICE_TYPES),
  osService: z.enum(TRANSPORT_OS_SERVICES).nullable().optional(),
  serviceDescription: z.string().max(30).nullable().optional(),
  startUf: UF,
  startCityIbge: IBGE,
  endUf: UF,
  endCityIbge: IBGE,
  taker: z.enum(TRANSPORT_TAKERS),
  parties: z.array(party).min(1).max(1000),
  serviceValueCents: CENTS,
  receivableCents: CENTS,
  components: z.array(component).max(99).optional(),
  cargo: cargo.nullable(),
  transportedKeys: z.array(ACCESS_KEY).max(2000),
  deliveries: z.array(delivery).max(999).optional(),
  factDate: DATE,
};
const createBody = z.object({ idempotencyKey: KEY, establishmentId: UUID, kind: z.enum(TRANSPORT_SERVICE_KINDS), ...serviceFields }).strict();
const patchBody = z.object({
  idempotencyKey: KEY,
  expectedRowVersion: z.number().int().min(1),
  ...Object.fromEntries(Object.entries(serviceFields).map(([name, schema]) => [name, schema.optional()])) as {
    [K in keyof typeof serviceFields]: z.ZodOptional<(typeof serviceFields)[K]>
  },
}).strict();
const listQuery = z.object({
  kind: z.enum(TRANSPORT_SERVICE_KINDS).optional(),
  establishmentId: UUID.optional(),
  from: DATE.optional(),
  to: DATE.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
}).strict();
const proofBody = z.object({
  idempotencyKey: KEY,
  deliveredAt: z.string().max(40),
  receiverDocument: z.string().max(20),
  receiverName: z.string().max(60),
  latitude: z.string().max(12).nullable().optional(),
  longitude: z.string().max(12).nullable().optional(),
  deliveryHash: z.string().max(40),
  deliveryHashAt: z.string().max(40),
  deliveredKeys: z.array(ACCESS_KEY).max(2000).optional(),
}).strict();
const proofCancelBody = z.object({ idempotencyKey: KEY, proofProtocol: z.string().max(20) }).strict();

/* ------------------------------------------------------------------------------------------------
 * Documentação OpenAPI (o esquema Fastify só descreve; quem valida é o zod, depois do acesso)
 * ---------------------------------------------------------------------------------------------- */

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

const codesWith = (status: number) => TRANSPORT_ERROR_CODES.filter((code) => transportErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, [...codesWith(404), 'FISCAL_DOCUMENT_NOT_FOUND'], 'Prestação, nota ou estabelecimento não encontrado nesta empresa');
const E409 = errorEnvelope(409, [...codesWith(409), 'FISCAL_PROVIDER_NOT_CONNECTED', 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE'],
  'Conflito (nota viva da prestação, chave reusada, versão velha, evento não permitido, emissor não conectado)');
const E422 = errorEnvelope(422, codesWith(422), 'A prestação está fora da regra do CT-e (MOC CT-e 4.00 / NT 2024.002); detalhes com a fonte');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED', 'FISCAL_PROVIDER_UNAVAILABLE'], 'Trilha ou emissor fora do ar; nada foi gravado');
const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };
const write = { 200: ok('O mesmo de antes (mesma chave) ou atualizado'), 201: ok('Criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  create: { tags, security, summary: 'Registra uma prestação de transporte (origem do CT-e)', response: write,
    description: 'Corpo { idempotencyKey, establishmentId, kind (carga | carga_simplificado | pessoas_valores), cfop, modal: rodoviario, serviceType, '
      + 'osService?, serviceDescription?, startUf, startCityIbge, endUf, endCityIbge, taker, parties[{ partyId, role }], serviceValueCents, '
      + 'receivableCents, components?, cargo, transportedKeys[], deliveries?, factDate }. Exige notas fiscais: criar.' },
  list: { tags, security, summary: 'Lista as prestações de transporte', response: read,
    description: 'Filtros: kind, establishmentId, from, to, limit, offset. Exige notas fiscais: ver ("só os seus" pelo dono).' },
  get: { tags, security, params, summary: 'Prestação de transporte', description: 'Exige notas fiscais: ver.', response: read },
  patch: { tags, security, params, summary: 'Altera a prestação (sem nota viva)', response: write,
    description: 'Corpo { idempotencyKey, expectedRowVersion (obrigatória: a versão lida), campos a mudar }. Com CT-e vivo: 409 FISCAL_ORIGIN_LOCKED. Exige notas fiscais: editar.' },
  proof: { tags, security, params, summary: 'Comprovante de entrega do CT-e (evento 110180)', response: write,
    description: 'Só CT-e ou CT-e Simplificado autorizado. Corpo { idempotencyKey, deliveredAt, receiverDocument, receiverName, latitude?, longitude?, '
      + 'deliveryHash, deliveryHashAt, deliveredKeys? }. deliveredAt e deliveryHashAt: com fuso (2026-12-11T10:30:00-04:00) ou, FIX-O9, data e hora LOCAIS '
      + '(2026-12-11T10:30) — o servidor aplica o fuso do estabelecimento da nota. Exige notas fiscais: editar.' },
  proofCancel: { tags, security, params, summary: 'Cancela o comprovante de entrega (evento 110181)', response: write,
    description: 'Corpo { idempotencyKey, proofProtocol }. Exige notas fiscais: editar.' },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

const accessFirst = (action: Extract<AccessAction, 'view' | 'create' | 'edit'>) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireAccess(request, { resource: TRANSPORT_ACCESS_RESOURCE, action });
};

/** "Só os seus": true quando TODA concessão da ação é só dos seus (o dono nunca). Sessão sem empresa: true (falha fechada); outro erro propaga. */
async function ownOnlyFor(request: FastifyRequest, action: AccessAction): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return false;
    if (!decideAccess(request.actor?.id ?? '', access, { resource: TRANSPORT_ACCESS_RESOURCE, action }).allowed) return true;
    const grants = access.grants.filter((grant) => grant.resource === TRANSPORT_ACCESS_RESOURCE && grant.actions.includes(action));
    return grants.length === 0 || grants.every((grant) => grant.ownOnly === true);
  } catch (error) {
    // FIX-O9 (20): só "sem empresa na sessão" falha fechada; qualquer outro erro propaga (500 com log).
    if (!(error instanceof AccessContextError)) throw error;
    return true;
  }
}

function inputOf(body: z.infer<typeof createBody>): TransportServiceInput {
  const { idempotencyKey: _key, ...rest } = body;
  return withoutUndefined(rest) as unknown as TransportServiceInput;
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerFiscalTransportRoutes(app: FastifyInstance, dependencies: FiscalTransportPluginDependencies = {}): Promise<void> {
  const clock = dependencies.clock ?? { now: () => new Date() };
  const backend = dependencies.backend ?? (postgresTransportServiceBackend(app.database) as unknown as TransportServiceBackend<unknown>);
  const service = new TransportServiceService({ backend, clock });
  const documents = dependencies.documents ?? (postgresFiscalIssuanceBackend(app.database) as FiscalIssuanceBackend<unknown>);
  const providers = (): FiscalProviderResolver => dependencies.providers
    ?? (app.hasDecorator('fiscalProviders') ? app.fiscalProviders.router as unknown as FiscalProviderResolver : notConnectedFiscalProviders);
  const sink = dependencies.audit ?? auditSinkOf(app);
  const establishmentTimeZone = dependencies.establishmentTimeZone ?? postgresEstablishmentTimeZone(app.database);

  const writer = (request: FastifyRequest) => {
    const hook = auditHook(request, sink);
    return async (event: { action: string; resource: string; recordId: string; summary: string; before?: Record<string, unknown>; after?: Record<string, unknown> },
      transaction: unknown) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await hook([event], transaction as Parameters<typeof hook>[1]);
    };
  };
  const transportCtx = async (request: FastifyRequest, session: Session, action: AccessAction): Promise<TransportActorContext> => ({
    ...session.scope, actorId: session.actorId, ownOnly: await ownOnlyFor(request, action), audit: writer(request),
    reachesParty: partyReach(session.actorId, await request.server.access.forRequest(request), session.scope),
  });
  const fiscalCtx = async (request: FastifyRequest, session: Session, action: AccessAction): Promise<FiscalActorContext> => ({
    ...session.scope, actorId: session.actorId, actorKind: 'pessoa', requestId: request.id, ownOnly: await ownOnlyFor(request, action), audit: writer(request),
  });
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id.toLowerCase();

  app.post('/api/fiscal/v2/transport-services', { schema: schemas.create, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = createBody.parse(request.body);
    const result = await service.create(await transportCtx(request, session, 'create'), { ...inputOf(body), idempotencyKey: body.idempotencyKey });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ transportService: result.service }, request.id));
  });

  app.get('/api/fiscal/v2/transport-services', { schema: schemas.list, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = withoutUndefined(listQuery.parse(request.query ?? {})) as TransportServiceListQuery;
    return successResponse(await service.list(await transportCtx(request, session, 'view'), query), request.id);
  });

  app.get('/api/fiscal/v2/transport-services/:id', { schema: schemas.get, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ transportService: await service.get(await transportCtx(request, session, 'view'), idOf(request)) }, request.id);
  });

  app.patch('/api/fiscal/v2/transport-services/:id', { schema: schemas.patch, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const { idempotencyKey, ...patch } = patchBody.parse(request.body);
    const updated = await service.update(await transportCtx(request, session, 'edit'), id, withoutUndefined(patch) as TransportServicePatch & { expectedRowVersion: number },
      idempotencyKey);
    return successResponse({ transportService: updated }, request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/delivery-proof', { schema: schemas.proof, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = withoutUndefined(proofBody.parse(request.body)) as DeliveryProofInput;
    const result = await registerDeliveryProof({ backend: documents, providers: providers(), clock, establishmentTimeZone }, await fiscalCtx(request, session, 'edit'), id, body);
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  app.post('/api/fiscal/v2/documents/:id/delivery-proof/cancel', { schema: schemas.proofCancel, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = proofCancelBody.parse(request.body);
    const result = await cancelDeliveryProof({ backend: documents, providers: providers(), clock }, await fiscalCtx(request, session, 'edit'), id, body);
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });
}
