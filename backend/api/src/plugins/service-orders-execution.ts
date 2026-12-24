import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { APPOINTMENT_ERROR_CODES, appointmentErrorStatus } from '../appointments/appointment.types.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { INVENTORY_LEDGER_ERROR_CODES, canViewInventoryCost, inventoryLedgerErrorStatus } from '../inventory/ledger/index.js';
import { INVENTORY_HOLD_ERROR_CODES, inventoryHoldErrorStatus } from '../inventory/reservations/reservation.types.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import {
  createServiceOrderExecutionModule,
  createServiceOrderModule,
  postgresServiceOrderBackend,
  postgresServiceOrderExecutionDeps,
  SERVICE_ORDER_ERROR_CODES,
  serviceOrderErrorStatus,
} from '../service-orders/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { blindScopeFrom, postgresBlindScopeSource, withBlindShortage } from './inventory-blind-count.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { BlindScopeSource } from './inventory-blind-count.js';
import type { AccessAction, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { AppointmentContext, AppointmentErrorCode } from '../appointments/appointment.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { InventoryLedgerErrorCode } from '../inventory/ledger/index.js';
import type { InventoryHoldErrorCode } from '../inventory/reservations/reservation.types.js';
import type {
  ServiceOrderBackend, ServiceOrderClock, ServiceOrderContext, ServiceOrderErrorCode, ServiceOrderExecutionDeps,
} from '../service-orders/index.js';

/**
 * F5-E3: execução da ordem de serviço — agenda, peças no estoque e mão de obra (`/api/service-orders/:id/...`).
 *
 *   POST /api/service-orders/:id/schedule                    service_orders: editar + agenda: criar   agenda a OS (idempotencyKey)
 *   GET  /api/service-orders/:id/parts                       service_orders: ver      movimentos e reservas das peças (valor só p/ quem vê custo)
 *   POST /api/service-orders/:id/parts/returns               service_orders: editar   devolução parcial de peça (OS concluída)
 *   GET  /api/service-orders/:id/labor                       service_orders: ver      apontamentos
 *   POST /api/service-orders/:id/labor/start                 service_orders: editar   liga o cronômetro
 *   POST /api/service-orders/:id/labor/manual                service_orders: editar   lançamento manual (início/fim)
 *   POST /api/service-orders/:id/labor/:entryId/stop         service_orders: editar   para o cronômetro e lança o item
 *   POST /api/service-orders/:id/labor/:entryId/cancel       service_orders: editar   cancela (o já lançado exige aprovar)
 *
 * Reservar, consumir, liberar e estornar peças acontece na mudança de estado e de itens da OS (rotas da E1), pelos ganchos
 * do backend Postgres (`postgresServiceOrderBackend`). Ordem (padrão da F4): sessão (401) → empresa → RBAC
 * `workspace:data:*` → perfil (403 ACCESS_*) — no `preValidation`, ANTES do corpo — → zod (400) → serviço ("só os seus" pelo
 * técnico OU vendedor da OS; unidade da sessão: o dono vê todas, os outros as OS sem unidade e as das suas unidades, lista
 * vazia = só sem unidade; OS alheia, de outra empresa ou inexistente → o mesmo 404). Trilha `service_orders.*` na
 * transação. Inventário: fragmento `f5-os-execucao`. Junção: `app.ts` chama `registerServiceOrderExecutionRoutes(app)`
 * depois de `registerServiceOrderRoutes`.
 */
export type ServiceOrderExecutionPluginDependencies = {
  /** Padrão: Postgres (`app.database`), com os ganchos de estoque/agenda ligados. */
  backend?: ServiceOrderBackend<unknown>;
  /** Padrão: as portas do Postgres (razão, reservas, agenda) na transação da OS. */
  execution?: ServiceOrderExecutionDeps<unknown>;
  clock?: ServiceOrderClock;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, a escrita é recusada (503). */
  audit?: AuditSink;
  /** FIX-O14B (R3-B-02): as contagens cegas ativas (o mesmo da rota da OS). Padrão: Postgres; `backend` injetado sem ela = falha fechada. */
  blindScope?: BlindScopeSource;
};

class ServiceOrderExecutionValidationError extends Error {
  readonly statusCode = 400;
  readonly code = 'VALIDATION_ERROR';
  readonly expose = true;

  constructor(readonly details: Record<string, unknown>) {
    super('Pedido fora do formato: confira os campos indicados em details.issues e tente de novo.');
    this.name = 'ServiceOrderExecutionValidationError';
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw new ServiceOrderExecutionValidationError({ issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })) });
  }
  return result.data;
}

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
const KEY = z.string().regex(/^[A-Za-z0-9._:-]{16,128}$/u);
const MEMBER = z.string().min(1).max(200);
const INSTANT = z.string().min(16).max(40);
const idParams = z.object({ id: UUID }).strict();
const entryParams = z.object({ id: UUID, entryId: UUID }).strict();
const emptyQuery = z.object({}).strict();
const scheduleBody = z.object({
  professionalMemberId: MEMBER, startsAt: INSTANT, durationMin: z.number().int().min(5).max(1440), allowOutsideHours: z.boolean().optional(), idempotencyKey: KEY,
}).strict();
const returnBody = z.object({
  itemId: UUID, movementId: UUID.optional(), qtyMilli: z.number().int().positive(), reason: z.string().min(3).max(500), idempotencyKey: KEY,
}).strict();
const startBody = z.object({ technicianMemberId: MEMBER.nullable().optional(), serviceProductId: UUID, idempotencyKey: KEY }).strict();
const manualBody = z.object({
  technicianMemberId: MEMBER.nullable().optional(), serviceProductId: UUID, startedAt: INSTANT, endedAt: INSTANT, idempotencyKey: KEY,
}).strict();
const stopBody = z.object({ idempotencyKey: KEY.optional() }).strict();
const cancelBody = z.object({ reason: z.string().min(3).max(500), idempotencyKey: KEY.optional() }).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI: os erros de CADA operação (status pelo próprio código)
 * ---------------------------------------------------------------------------------------------- */

type AnyCode = ServiceOrderErrorCode | InventoryLedgerErrorCode | InventoryHoldErrorCode | AppointmentErrorCode;
/** Guarda de tipo pela lista de códigos de cada domínio (o mapeador do domínio só aceita os próprios códigos). */
function codeGuard<C extends string>(codes: readonly C[]): (code: string) => code is C {
  const known = new Set<string>(codes);
  return (code: string): code is C => known.has(code);
}
const isServiceOrderCode = codeGuard(SERVICE_ORDER_ERROR_CODES);
const isInventoryLedgerCode = codeGuard(INVENTORY_LEDGER_ERROR_CODES);
const isInventoryHoldCode = codeGuard(INVENTORY_HOLD_ERROR_CODES);
const isAppointmentCode = codeGuard(APPOINTMENT_ERROR_CODES);

/** Status HTTP pelo domínio dono do código; código de nenhum domínio = 500 (sem engolir erro do mapeador). */
function statusOf(code: AnyCode): number {
  if (isServiceOrderCode(code)) return serviceOrderErrorStatus(code);
  if (isInventoryLedgerCode(code)) return inventoryLedgerErrorStatus(code);
  if (isInventoryHoldCode(code)) return inventoryHoldErrorStatus(code);
  if (isAppointmentCode(code)) return appointmentErrorStatus(code);
  return 500;
}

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

type OperationErrors = { codes: readonly AnyCode[]; notFound: string; conflict?: string; rule?: string; write?: boolean };
const ORDER_NOT_FOUND = 'Ordem de serviço não encontrada nesta empresa (ou fora dos seus, ou de unidade fora do seu alcance)';
const STOCK_CONFLICTS: readonly AnyCode[] = ['INVENTORY_INSUFFICIENT_STOCK', 'INVENTORY_CONCURRENT_UPDATE', 'INVENTORY_IDEMPOTENCY_CONFLICT', 'INVENTORY_LOT_EXPIRED',
  'INVENTORY_MOVEMENT_FULLY_RETURNED', 'INVENTORY_RETURN_EXCEEDS_ORIGINAL', 'INVENTORY_LEDGER_INCONSISTENT'];
const ERRORS = {
  schedule: {
    codes: ['SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', 'SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_NOT_SCHEDULABLE', 'SERVICE_ORDER_CONCURRENT_UPDATE',
      'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', 'APPOINTMENT_PROFESSIONAL_CONFLICT', 'APPOINTMENT_CONCURRENT_UPDATE', 'APPOINTMENT_INVALID',
      'APPOINTMENT_OUTSIDE_WORKING_HOURS', 'APPOINTMENT_PROFESSIONAL_NOT_FOUND', 'APPOINTMENT_BUSINESS_UNIT_DENIED'],
    notFound: ORDER_NOT_FOUND, conflict: 'Horário do profissional ocupado (o agendamento que conflita vem em details), OS fora de aberta/agendada ou chave usada com outro pedido',
    rule: 'Horário fora do expediente (reenvie com allowOutsideHours) ou profissional que não é da empresa', write: true,
  },
  parts: { codes: ['SERVICE_ORDER_NOT_FOUND'], notFound: ORDER_NOT_FOUND },
  partReturn: {
    codes: ['SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', 'SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_PART_NOT_FOUND', 'SERVICE_ORDER_PART_RETURN_NOT_ALLOWED',
      'SERVICE_ORDER_PART_NOT_CONSUMED', 'SERVICE_ORDER_PART_MOVEMENT_REQUIRED', 'SERVICE_ORDER_REASON_REQUIRED', 'SERVICE_ORDER_ITEM_INVALID',
      'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', 'SERVICE_ORDER_CONCURRENT_UPDATE', ...STOCK_CONFLICTS],
    notFound: 'Ordem de serviço ou peça não encontrada nesta empresa (ou fora do seu alcance)',
    conflict: 'A OS não está concluída, a peça não saiu do estoque, a devolução passa do que saiu ou a chave foi usada com outro pedido',
    rule: 'Escolha a saída (movimento) da peça, a quantidade e o motivo', write: true,
  },
  labor: { codes: ['SERVICE_ORDER_NOT_FOUND'], notFound: ORDER_NOT_FOUND },
  laborStart: {
    codes: ['SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', 'SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_LABOR_NOT_IN_EXECUTION', 'SERVICE_ORDER_LABOR_OVERLAP',
      'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', 'SERVICE_ORDER_CONCURRENT_UPDATE', 'SERVICE_ORDER_LABOR_SERVICE_INVALID', 'SERVICE_ORDER_MEMBER_NOT_FOUND'],
    notFound: ORDER_NOT_FOUND, conflict: 'OS fora da execução, técnico com outro apontamento no horário ou chave usada com outro pedido',
    rule: 'Serviço do catálogo (tipo serviço, ativo) ou técnico que não é da empresa', write: true,
  },
  laborManual: {
    codes: ['SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', 'SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_LABOR_NOT_IN_EXECUTION', 'SERVICE_ORDER_LABOR_OVERLAP',
      'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', 'SERVICE_ORDER_CONCURRENT_UPDATE', 'SERVICE_ORDER_LABOR_SERVICE_INVALID', 'SERVICE_ORDER_MEMBER_NOT_FOUND',
      'SERVICE_ORDER_LABOR_INVALID', 'SERVICE_ORDER_LABOR_TOO_SHORT', 'SERVICE_ORDER_ITEM_INVALID'],
    notFound: ORDER_NOT_FOUND, conflict: 'OS fora da execução, técnico com outro apontamento no horário ou chave usada com outro pedido',
    rule: 'Período fora das regras (fim depois do início, até 24 h, não no futuro), serviço do catálogo ou técnico da empresa', write: true,
  },
  laborStop: {
    codes: ['SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', 'SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_LABOR_NOT_FOUND', 'SERVICE_ORDER_LABOR_NOT_RUNNING',
      'SERVICE_ORDER_LABOR_NOT_IN_EXECUTION', 'SERVICE_ORDER_LABOR_TOO_SHORT', 'SERVICE_ORDER_LABOR_INVALID', 'SERVICE_ORDER_LABOR_SERVICE_INVALID',
      'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', 'SERVICE_ORDER_CONCURRENT_UPDATE', 'SERVICE_ORDER_ITEM_INVALID'],
    notFound: 'Ordem de serviço ou apontamento não encontrado nesta empresa (ou fora do seu alcance)', conflict: 'O cronômetro não está correndo ou a OS saiu da execução',
    rule: 'Apontamento com menos de 1 minuto ou mais de 24 horas', write: true,
  },
  laborCancel: {
    codes: ['SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', 'SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_LABOR_NOT_FOUND', 'SERVICE_ORDER_LABOR_NOT_RUNNING',
      'SERVICE_ORDER_LABOR_APPROVAL_REQUIRED', 'SERVICE_ORDER_NOT_EDITABLE', 'SERVICE_ORDER_REASON_REQUIRED', 'SERVICE_ORDER_IDEMPOTENCY_CONFLICT',
      'SERVICE_ORDER_CONCURRENT_UPDATE'],
    notFound: 'Ordem de serviço ou apontamento não encontrado nesta empresa (ou fora do seu alcance)', conflict: 'O apontamento já foi cancelado ou a OS está fora da edição',
    rule: 'Informe o motivo (3 a 500 caracteres)', write: true,
  },
} as const satisfies Record<string, OperationErrors>;

function responsesFor(errors: OperationErrors) {
  const codesWith = (status: number) => errors.codes.filter((code) => statusOf(code) === status);
  const response: Record<string, unknown> = {
    200: { description: 'Dados', type: 'object', additionalProperties: true },
    201: { description: 'Criado', type: 'object', additionalProperties: true },
    400: errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido fora do formato'),
    401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
    403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', ...codesWith(403)],
      'O perfil de acesso não permite a ação em ordens de serviço (ACCESS_ACTION_DENIED), ou só nas suas'),
    404: errorEnvelope(404, codesWith(404), errors.notFound),
  };
  if (codesWith(409).length > 0) response[409] = errorEnvelope(409, codesWith(409), errors.conflict ?? 'Conflito');
  if (codesWith(422).length > 0) response[422] = errorEnvelope(422, codesWith(422), errors.rule ?? 'Regra de negócio da ordem de serviço');
  if (errors.write === true) response[503] = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'Trilha fora do ar; nada foi gravado');
  return response;
}

const schema = (summary: string, description: string, errors: OperationErrors) =>
  ({ tags: ['Ordens de serviço'], security: [{ bearerAuth: [] }], summary, description, response: responsesFor(errors) });

/* ------------------------------------------------------------------------------------------------
 * Acesso: antes do corpo
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write') {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes de qualquer leitura e do corpo: sessão → empresa → RBAC → perfil (uma ou mais ações). */
function gate(checks: ReadonlyArray<readonly [AccessResource, AccessAction]>) {
  return async (request: FastifyRequest): Promise<void> => {
    sessionOf(request, checks.every(([, action]) => action === 'view') ? 'workspace:data:read' : 'workspace:data:write');
    for (const [resource, action] of checks) await requireAccess(request, { resource, action });
  };
}

async function accessOf(request: FastifyRequest): Promise<EffectiveAccess | null> {
  try {
    return await request.server.access.forRequest(request);
  } catch (error) {
    if (!(error instanceof AccessContextError)) throw error;
    return null;
  }
}

/**
 * Recorte de quem age (o mesmo da E1): o dono vê a empresa inteira; qualquer outra pessoa fica nas unidades da sessão —
 * SEMPRE a lista, mesmo vazia (`[]` = só as OS sem unidade). "Só os seus": toda concessão que dá a ação é só dos seus.
 */
function scopeFor(request: FastifyRequest, access: EffectiveAccess | null, resource: AccessResource, action: AccessAction): { ownOnly: boolean; unitIds: string[] | null } {
  const units = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  if (!access) return { ownOnly: true, unitIds: units };
  if (access.isOwner === true) return { ownOnly: false, unitIds: null };
  if (!decideAccess(request.actor?.id ?? '', access, { resource, action }).allowed) return { ownOnly: true, unitIds: units };
  const grants = access.grants.filter((grant) => grant.resource === resource && grant.actions.includes(action));
  return { ownOnly: grants.length === 0 || grants.every((grant) => grant.ownOnly === true), unitIds: units };
}

export async function registerServiceOrderExecutionRoutes(app: FastifyInstance, dependencies: ServiceOrderExecutionPluginDependencies = {}): Promise<void> {
  const clock = dependencies.clock ?? { now: () => new Date() };
  const backend = dependencies.backend ?? (postgresServiceOrderBackend(app.database) as ServiceOrderBackend<unknown>);
  const deps = dependencies.execution ?? (postgresServiceOrderExecutionDeps({ now: () => clock.now() }) as ServiceOrderExecutionDeps<unknown>);
  const refuse = async () => { throw new Error('armazenamento não usado pela execução da OS'); };
  const module = createServiceOrderModule<unknown>({
    backend, clock, storage: { putObject: refuse, deleteObject: refuse, createSignedDownloadUrl: refuse },
    logger: { warn: (payload, message) => app.log.warn(payload, message) },
  });
  const execution = createServiceOrderExecutionModule(module, deps);
  const sink = dependencies.audit ?? auditSinkOf(app);
  // FIX-O14B (R3-B-02): o apontamento lançado vira item da OS em execução e os ganchos reconciliam as peças (podem reservar):
  // o 409 de falta de quem não aprova inventário, com o produto em contagem cega, vem sem o disponível (como na rota da OS).
  const blindSource = dependencies.blindScope ?? (dependencies.backend ? undefined : postgresBlindScopeSource(app.database));
  const hidingStock = <T>(request: FastifyRequest, work: () => Promise<T>): Promise<T> =>
    withBlindShortage(work, () => blindScopeFrom(blindSource, request, resolveWorkspaceRecordScope(request.membershipContext)));

  const contextOf = async (request: FastifyRequest, action: AccessAction): Promise<{ ctx: ServiceOrderContext; access: EffectiveAccess | null }> => {
    const session = sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    const hook = auditHook(request, sink);
    const access = await accessOf(request);
    const { ownOnly, unitIds } = scopeFor(request, access, 'service_orders', action);
    return {
      access,
      ctx: {
        ...session.scope, actorId: session.actorId, requestId: request.id, ownOnly, unitIds,
        audit: async (event, transaction) => {
          if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
          // Transação em memória (testes): a trilha grava direto; com o banco, na MESMA transação da mudança.
          const inMemory = (transaction as { inMemory?: unknown } | undefined)?.inMemory === true;
          await hook([event], (inMemory ? undefined : transaction) as Parameters<typeof hook>[1]);
        },
      },
    };
  };
  const canApprove = (request: FastifyRequest, access: EffectiveAccess | null) =>
    access !== null && decideAccess(request.actor?.id ?? '', access, { resource: 'service_orders', action: 'approve' }).allowed;

  app.post('/api/service-orders/:id/schedule', {
    schema: schema('Agendar a ordem de serviço', 'Cria o agendamento do técnico na agenda (ou remarca o da OS), põe o técnico na OS e passa a OS para agendada. Conflito de horário → 409 APPOINTMENT_PROFESSIONAL_CONFLICT; fora do expediente → 422 (reenvie com allowOutsideHours).', ERRORS.schedule),
    preValidation: gate([['service_orders', 'edit'], ['calendar', 'create']]),
  }, async (request, reply) => {
    const { id } = parse(idParams, request.params);
    const body = parse(scheduleBody, request.body);
    const { ctx, access } = await contextOf(request, 'edit');
    const agenda: AppointmentContext = { ...ctx, ...scopeFor(request, access, 'calendar', 'create') };
    const result = await execution.scheduling.schedule(ctx, agenda, id, body);
    reply.code(result.replayed ? 200 : 201);
    return successResponse(result, request.id);
  });

  app.get('/api/service-orders/:id/parts', {
    schema: { ...schema('Peças da ordem de serviço no estoque', 'Movimentos do razão (consumo, estorno, devolução) e reservas ativas das peças. O valor só vem para quem vê custo (estoque: editar, compras: ver ou financeiro).', ERRORS.parts), ...documentQuery(emptyQuery), ...documentParams(idParams) },
    preValidation: gate([['service_orders', 'view']]),
  }, async (request) => {
    const { id } = parse(idParams, request.params);
    parse(emptyQuery, request.query);
    const { ctx, access } = await contextOf(request, 'view');
    return successResponse({ parts: await execution.parts.list(ctx, id, canViewInventoryCost(access)) }, request.id);
  });

  app.post('/api/service-orders/:id/parts/returns', {
    schema: schema('Devolver peça ao estoque', 'Devolução parcial de peça consumida, com motivo, na OS concluída e não faturada: volta pelo valor proporcional da saída (o razão calcula).', ERRORS.partReturn),
    preValidation: gate([['service_orders', 'edit']]),
  }, async (request, reply) => {
    const { id } = parse(idParams, request.params);
    const body = parse(returnBody, request.body);
    const { ctx, access } = await contextOf(request, 'edit');
    const result = await execution.parts.returnPart(ctx, id, body, canViewInventoryCost(access));
    reply.code(result.replayed ? 200 : 201);
    return successResponse(result, request.id);
  });

  app.get('/api/service-orders/:id/labor', {
    schema: { ...schema('Apontamentos de mão de obra', 'Cronômetros e lançamentos da OS (início, fim, minutos, valor hora e total em centavos, item gerado).', ERRORS.labor), ...documentQuery(emptyQuery), ...documentParams(idParams) },
    preValidation: gate([['service_orders', 'view']]),
  }, async (request) => {
    const { id } = parse(idParams, request.params);
    parse(emptyQuery, request.query);
    const { ctx } = await contextOf(request, 'view');
    return successResponse({ entries: await execution.labor.list(ctx, id) }, request.id);
  });

  app.post('/api/service-orders/:id/labor/start', {
    schema: schema('Ligar o cronômetro de mão de obra', 'Com a OS em execução; relógio do servidor. Valor hora pela tabela de preço do serviço. O mesmo técnico não aponta dois períodos ao mesmo tempo (409).', ERRORS.laborStart),
    preValidation: gate([['service_orders', 'edit']]),
  }, async (request, reply) => {
    const { id } = parse(idParams, request.params);
    const body = parse(startBody, request.body);
    const { ctx } = await contextOf(request, 'edit');
    const result = await execution.labor.start(ctx, id, body);
    reply.code(result.replayed ? 200 : 201);
    return successResponse(result, request.id);
  });

  app.post('/api/service-orders/:id/labor/manual', {
    schema: schema('Lançar mão de obra', 'Início e fim com fuso (até 24 h, não no futuro); total = minutos × valor hora ÷ 60 (NBR 5891), lançado como item da OS.', ERRORS.laborManual),
    preValidation: gate([['service_orders', 'edit']]),
  }, async (request, reply) => {
    const { id } = parse(idParams, request.params);
    const body = parse(manualBody, request.body);
    const { ctx } = await contextOf(request, 'edit');
    const result = await hidingStock(request, () => execution.labor.manual(ctx, id, body));
    reply.code(result.replayed ? 200 : 201);
    return successResponse(result, request.id);
  });

  app.post('/api/service-orders/:id/labor/:entryId/stop', {
    schema: schema('Parar o cronômetro de mão de obra', 'Minutos pelo relógio do servidor; o total entra como item mao_de_obra da OS.', ERRORS.laborStop),
    preValidation: gate([['service_orders', 'edit']]),
  }, async (request) => {
    const { id, entryId } = parse(entryParams, request.params);
    const body = parse(stopBody, request.body);
    const { ctx } = await contextOf(request, 'edit');
    return successResponse(await hidingStock(request, () => execution.labor.stop(ctx, id, entryId, body)), request.id);
  });

  app.post('/api/service-orders/:id/labor/:entryId/cancel', {
    schema: schema('Cancelar apontamento de mão de obra', 'Com motivo. O cronômetro correndo: quem edita a OS. O já lançado (tira o item gerado): exige ordens de serviço: aprovar.', ERRORS.laborCancel),
    preValidation: gate([['service_orders', 'edit']]),
  }, async (request) => {
    const { id, entryId } = parse(entryParams, request.params);
    const body = parse(cancelBody, request.body);
    const { ctx, access } = await contextOf(request, 'edit');
    return successResponse(await hidingStock(request, () => execution.labor.cancel(ctx, id, entryId, body, canApprove(request, access))), request.id);
  });
}
