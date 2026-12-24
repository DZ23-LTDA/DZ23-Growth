import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { AccessDeniedError, accessDeniedMessage, requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  DriverService,
  FLEET_ERROR_CODES,
  FLEET_UFS,
  VEHICLE_BODY_TYPES,
  VEHICLE_KINDS,
  VEHICLE_OWNERSHIPS,
  VEHICLE_OWNER_TYPES,
  VEHICLE_WHEEL_TYPES,
  VehicleService,
  fleetErrorStatus,
  postgresFleetBackend,
} from '../fiscal/fleet/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessResource } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DriverPatch, FleetActorContext, FleetBackend, FleetListQuery, VehicleInput, VehiclePatch } from '../fiscal/fleet/index.js';

/**
 * F4-M3: frota do MDF-e — veículos (tração e reboque) e condutores, por empresa (RLS).
 *
 *   POST  /api/fiscal/v2/fleet/vehicles        configurações fiscais: editar (idempotencyKey; regras do PL MDF-e 3.00b)
 *   GET   /api/fiscal/v2/fleet/vehicles        notas fiscais: ver (para escolher no manifesto)
 *   GET   /api/fiscal/v2/fleet/vehicles/:id    notas fiscais: ver
 *   PATCH /api/fiscal/v2/fleet/vehicles/:id    configurações fiscais: editar (versão)
 *   POST  /api/fiscal/v2/fleet/drivers         configurações fiscais: editar (CPF com DV, F100)
 *   GET   /api/fiscal/v2/fleet/drivers         notas fiscais: ver (CPF só mascarado)
 *   GET   /api/fiscal/v2/fleet/drivers/:id     notas fiscais: ver (CPF só mascarado)
 *   PATCH /api/fiscal/v2/fleet/drivers/:id     configurações fiscais: editar (nome e ativo; o CPF não muda)
 *
 * Recursos de acesso: cadastrar e alterar é configuração (`fiscal_setup: editar`, como os estabelecimentos da A3); ler a
 * lista é de quem monta o manifesto (`fiscal: ver`) — decisão da M3 em vez de um recurso `fiscal_manifest` novo (custo de
 * troca: as constantes abaixo + o fragmento `f4-manifestos` + uma migração de presets). A resposta NUNCA traz o CPF
 * inteiro. Ordem (padrão F2/F3): sessão (401) → empresa → RBAC → perfil (403 ACCESS_*) no `preValidation`, antes do corpo
 * → zod (400) → serviço com a trilha na mesma transação → `successResponse`.
 * Junção: `app.ts` chama `registerFiscalFleetRoutes(app)` depois de `registerFiscalDocumentRoutes`.
 */
export const FLEET_READ_RESOURCE: AccessResource = 'fiscal';
export const FLEET_WRITE_RESOURCE: AccessResource = 'fiscal_setup';

export type FiscalFleetPluginDependencies = {
  /** Padrão: Postgres (`app.database`). */
  backend?: FleetBackend<unknown>;
  clock?: { now(): Date };
  audit?: AuditSink;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: { tenantId: string; companyId: string }; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const KEY = z.string().trim().min(16).max(128);
const KG = z.number().int().min(0).max(999_999);
const idParams = z.object({ id: UUID }).strict();

const vehicleFields = {
  plate: z.string().max(10),
  renavam: z.string().max(11).nullable().optional(),
  tareKg: KG,
  capacityKg: KG.nullable().optional(),
  capacityM3: z.number().int().min(0).max(999).nullable().optional(),
  bodyType: z.enum(VEHICLE_BODY_TYPES),
  wheelType: z.enum(VEHICLE_WHEEL_TYPES).nullable().optional(),
  ownership: z.enum(VEHICLE_OWNERSHIPS),
  ownerPartyId: UUID.nullable().optional(),
  ownerRntrc: z.string().max(8).nullable().optional(),
  ownerType: z.enum(VEHICLE_OWNER_TYPES).nullable().optional(),
  uf: z.enum(FLEET_UFS).nullable().optional(),
};
const vehicleCreate = z.object({ idempotencyKey: KEY, establishmentId: UUID, kind: z.enum(VEHICLE_KINDS), ...vehicleFields }).strict();
const vehiclePatch = z.object({
  idempotencyKey: KEY,
  // F4-FIX-DS-D (11): a versão lida é obrigatória (como no manifesto e na prestação); sem ela, reenviar uma edição antiga
  // gravaria por cima de outra.
  expectedRowVersion: z.number().int().min(1),
  active: z.boolean().optional(),
  ...Object.fromEntries(Object.entries(vehicleFields).map(([name, schema]) => [name, schema.optional()])) as {
    [K in keyof typeof vehicleFields]: z.ZodOptional<(typeof vehicleFields)[K]>
  },
}).strict();
const driverCreate = z.object({ idempotencyKey: KEY, name: z.string().max(60), cpf: z.string().max(14) }).strict();
const driverPatch = z.object({ idempotencyKey: KEY, expectedRowVersion: z.number().int().min(1), name: z.string().max(60).optional(), active: z.boolean().optional() }).strict();
const listQuery = z.object({
  establishmentId: UUID.optional(),
  kind: z.enum(VEHICLE_KINDS).optional(),
  active: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
}).strict();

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

const codesWith = (status: number) => FLEET_ERROR_CODES.filter((code) => fleetErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, codesWith(404), 'Veículo, condutor ou estabelecimento não encontrado nesta empresa');
const E409 = errorEnvelope(409, codesWith(409), 'Conflito (placa ou CPF já cadastrados, chave reusada, versão velha)');
const E422 = errorEnvelope(422, codesWith(422), 'O cadastro está fora da regra do MDF-e (PL MDF-e 3.00b / Anexo I); detalhes com a fonte');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'Trilha fora do ar; nada foi gravado');
const read = { 200: ok('Dados (CPF só mascarado)'), 400: E400, 401: E401, 403: E403, 404: E404 };
const write = { 200: ok('O mesmo de antes (mesma chave) ou atualizado'), 201: ok('Criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  vehicleCreate: { tags, security, summary: 'Cadastra um veículo do MDF-e (tração ou reboque)', response: write,
    description: 'Corpo { idempotencyKey, establishmentId, kind, plate, renavam?, tareKg, capacityKg?, capacityM3?, bodyType, wheelType?, ownership, '
      + 'ownerPartyId?, ownerRntrc?, ownerType?, uf? }. Exige configurações fiscais: editar.' },
  vehicleList: { tags, security, summary: 'Lista os veículos do MDF-e', description: 'Filtros: establishmentId, kind, active, limit, offset. Exige notas fiscais: ver.', response: read },
  vehicleGet: { tags, security, params, summary: 'Veículo do MDF-e', description: 'Exige notas fiscais: ver.', response: read },
  vehiclePatch: { tags, security, params, summary: 'Altera o veículo (o tipo e o estabelecimento não mudam)', response: write,
    description: 'Corpo { idempotencyKey, expectedRowVersion (obrigatória: a versão lida), campos a mudar, active? }. Exige configurações fiscais: editar.' },
  driverCreate: { tags, security, summary: 'Cadastra um condutor do MDF-e', response: write,
    description: 'Corpo { idempotencyKey, name, cpf }. O CPF nunca volta inteiro. Exige configurações fiscais: editar.' },
  driverList: { tags, security, summary: 'Lista os condutores (CPF mascarado)', description: 'Filtros: active, limit, offset. Exige notas fiscais: ver.', response: read },
  driverGet: { tags, security, params, summary: 'Condutor (CPF mascarado)', description: 'Exige notas fiscais: ver.', response: read },
  driverPatch: { tags, security, params, summary: 'Altera o condutor (nome e ativo; o CPF não muda)', response: write,
    description: 'Corpo { idempotencyKey, expectedRowVersion (obrigatória: a versão lida), name?, active? }. Exige configurações fiscais: editar.' },
} as const;

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

const readFirst = async (request: FastifyRequest) => {
  sessionOf(request, 'workspace:data:read');
  await requireAccess(request, { resource: FLEET_READ_RESOURCE, action: 'view' });
  // F4-H6: a frota é da empresa inteira (condutores com nome e CPF mascarado): "só os seus" não a vê (falha fechada),
  // como o histórico de inutilização e o vínculo nota × liquidação.
  let ownOnly: boolean;
  try {
    const access = await request.server.access.forRequest(request);
    const grants = access.grants.filter((grant) => grant.resource === FLEET_READ_RESOURCE && grant.actions.includes('view'));
    ownOnly = access.isOwner !== true && (grants.length === 0 || grants.every((grant) => grant.ownOnly === true));
  } catch (error) {
    // FIX-O9 (20): só "sem empresa na sessão" falha fechada; qualquer outro erro propaga (500 com log).
    if (!(error instanceof AccessContextError)) throw error;
    ownOnly = true;
  }
  if (ownOnly) throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', { resource: FLEET_READ_RESOURCE, action: 'view' }));
};
const writeFirst = async (request: FastifyRequest) => {
  sessionOf(request, 'workspace:data:write');
  await requireAccess(request, { resource: FLEET_WRITE_RESOURCE, action: 'edit' });
};

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

export async function registerFiscalFleetRoutes(app: FastifyInstance, dependencies: FiscalFleetPluginDependencies = {}): Promise<void> {
  const clock = dependencies.clock ?? { now: () => new Date() };
  const backend = dependencies.backend ?? (postgresFleetBackend(app.database) as unknown as FleetBackend<unknown>);
  const vehicles = new VehicleService({ backend, clock });
  const drivers = new DriverService({ backend, clock });
  const sink = dependencies.audit ?? auditSinkOf(app);

  const ctx = (request: FastifyRequest, session: Session): FleetActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session.scope, actorId: session.actorId,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id.toLowerCase();

  app.post('/api/fiscal/v2/fleet/vehicles', { schema: schemas.vehicleCreate, preValidation: writeFirst }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey, ...body } = vehicleCreate.parse(request.body);
    const result = await vehicles.create(ctx(request, session), { ...(withoutUndefined(body) as VehicleInput), idempotencyKey });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ vehicle: result.vehicle }, request.id));
  });

  app.get('/api/fiscal/v2/fleet/vehicles', { schema: { ...schemas.vehicleList, ...documentQuery(listQuery) }, preValidation: readFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse(await vehicles.list(session.scope, withoutUndefined(listQuery.parse(request.query ?? {})) as FleetListQuery), request.id);
  });

  app.get('/api/fiscal/v2/fleet/vehicles/:id', { schema: { ...schemas.vehicleGet, ...documentParams(idParams) }, preValidation: readFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ vehicle: await vehicles.get(session.scope, idOf(request)) }, request.id);
  });

  app.patch('/api/fiscal/v2/fleet/vehicles/:id', { schema: schemas.vehiclePatch, preValidation: writeFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const { idempotencyKey, ...patch } = vehiclePatch.parse(request.body);
    return successResponse({ vehicle: await vehicles.update(ctx(request, session), id, withoutUndefined(patch) as VehiclePatch & { expectedRowVersion: number }, idempotencyKey) }, request.id);
  });

  app.post('/api/fiscal/v2/fleet/drivers', { schema: schemas.driverCreate, preValidation: writeFirst }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = driverCreate.parse(request.body);
    const result = await drivers.create(ctx(request, session), body);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ driver: result.driver }, request.id));
  });

  app.get('/api/fiscal/v2/fleet/drivers', { schema: { ...schemas.driverList, ...documentQuery(listQuery) }, preValidation: readFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse(await drivers.list(session.scope, withoutUndefined(listQuery.parse(request.query ?? {})) as FleetListQuery), request.id);
  });

  app.get('/api/fiscal/v2/fleet/drivers/:id', { schema: { ...schemas.driverGet, ...documentParams(idParams) }, preValidation: readFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ driver: await drivers.get(session.scope, idOf(request)) }, request.id);
  });

  app.patch('/api/fiscal/v2/fleet/drivers/:id', { schema: schemas.driverPatch, preValidation: writeFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const { idempotencyKey, ...patch } = driverPatch.parse(request.body);
    return successResponse({ driver: await drivers.update(ctx(request, session), id, withoutUndefined(patch) as DriverPatch & { expectedRowVersion: number }, idempotencyKey) }, request.id);
  });
}
