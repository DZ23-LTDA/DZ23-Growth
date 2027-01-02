import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import {
  APPOINTMENT_ERROR_CODES,
  APPOINTMENT_STATUSES,
  APPOINTMENT_TYPES,
  appointmentErrorStatus,
  createAppointmentService,
  postgresAppointmentBackend,
} from '../appointments/index.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { reachWithOwnRecord } from '../parties/own-record-party.js';
import { partyReach } from '../parties/party-reach.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AppointmentBackend, AppointmentClock, AppointmentContext } from '../appointments/index.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';

/**
 * F5-E2: rotas da agenda tipada (`/api/appointments`).
 *
 *   GET    /api/appointments                                             calendar: ver     período (from/to, até 62 dias)
 *   POST   /api/appointments                                             calendar: criar   cria (idempotencyKey)
 *   GET    /api/appointments/availability                                calendar: ver     horários livres do dia
 *   GET    /api/appointments/professionals                               calendar: ver     equipe (id e nome; correção O8)
 *   GET    /api/appointments/:id                                         calendar: ver     detalhe
 *   POST   /api/appointments/:id/opportunity                             calendar: editar  liga a oportunidade (correção O8)
 *   POST   /api/appointments/:id/reschedule                              calendar: editar  remarca (expectedVersion)
 *   POST   /api/appointments/:id/status                                  calendar: editar  confirmar/concluir/cancelar/falta
 *   GET    /api/appointments/professionals/:memberId/working-hours       calendar: ver     expediente
 *   PUT    /api/appointments/professionals/:memberId/working-hours       calendar: editar  troca o expediente
 *   GET    /api/appointments/professionals/:memberId/time-off            calendar: ver     folgas do período
 *   POST   /api/appointments/professionals/:memberId/time-off            calendar: editar  inclui folga
 *   DELETE /api/appointments/time-off/:id                                calendar: editar  remove folga
 *
 * Ordem (padrão da F4): sessão (401) → empresa da sessão → RBAC `workspace:data:*` → perfil `calendar` (403 ACCESS_*) —
 * tudo no `preValidation`, ANTES do corpo — → zod (400 VALIDATION_ERROR, em português) → serviço ("só os seus" pelo
 * profissional; unidade da sessão; o mesmo 404 para alheio/outra empresa/inexistente) com a trilha `appointments.*` na
 * transação. Inventário: fragmento `f5-agenda`. Junção: `app.ts` chama `registerAppointmentRoutes(app)` depois de
 * `registerAccessControl` e da trilha. O caminho antigo (`/api/calendar`, JSON) continua igual até a L1.
 */
export type AppointmentPluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). */
  backend?: AppointmentBackend<unknown>;
  clock?: AppointmentClock;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, a escrita é recusada (503). */
  audit?: AuditSink;
};

class AppointmentValidationError extends Error {
  readonly statusCode = 400;
  readonly code = 'VALIDATION_ERROR';
  readonly expose = true;

  constructor(readonly details: Record<string, unknown>) {
    super('Pedido fora do formato: confira os campos indicados em details.issues e tente de novo.');
    this.name = 'AppointmentValidationError';
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw new AppointmentValidationError({ issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })) });
  }
  return result.data;
}

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
const KEY = z.string().regex(/^[A-Za-z0-9._:-]{16,128}$/u);
const MEMBER = z.string().min(1).max(200);
const INSTANT = z.string().min(16).max(40);
const MINUTES = z.number().int();
const idParams = z.object({ id: UUID }).strict();
const memberParams = z.object({ memberId: MEMBER }).strict();
const emptyQuery = z.object({}).strict();
const createBody = z.object({
  idempotencyKey: KEY,
  professionalMemberId: MEMBER,
  customerPartyId: UUID.nullable().optional(),
  startsAt: INSTANT,
  durationMin: MINUTES,
  type: z.enum(APPOINTMENT_TYPES),
  title: z.string().min(1).max(200),
  notes: z.string().max(5000).nullable().optional(),
  serviceOrderId: UUID.nullable().optional(),
  businessUnitId: UUID.nullable().optional(),
  allowOutsideHours: z.boolean().optional(),
}).strict();
const rescheduleBody = z.object({
  startsAt: INSTANT,
  durationMin: MINUTES,
  expectedVersion: z.number().int().min(1),
  allowOutsideHours: z.boolean().optional(),
  idempotencyKey: KEY.optional(),
}).strict();
const statusBody = z.object({
  status: z.enum(APPOINTMENT_STATUSES),
  expectedVersion: z.number().int().min(1).optional(),
  idempotencyKey: KEY.optional(),
}).strict();
const listQuery = z.object({
  from: INSTANT,
  to: INSTANT,
  professionalMemberId: MEMBER.optional(),
  status: z.union([z.enum(APPOINTMENT_STATUSES), z.array(z.enum(APPOINTMENT_STATUSES)).max(5)]).optional(),
}).strict();
const availabilityQuery = z.object({
  professionalMemberId: MEMBER,
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  durationMin: z.coerce.number().int(),
}).strict();
const workingHoursBody = z.object({
  timeZone: z.string().min(1).max(64).nullable().optional(),
  intervals: z.array(z.object({ weekday: z.number().int(), startMinute: MINUTES, endMinute: MINUTES }).strict()).max(42),
}).strict();
const rangeQuery = z.object({ from: INSTANT, to: INSTANT }).strict();
// Correção O8 (P-E6-b): o vínculo com a oportunidade do funil.
const opportunityBody = z.object({ opportunityId: UUID, expectedVersion: z.number().int().min(1), idempotencyKey: KEY }).strict();
const timeOffBody = z.object({ startsAt: INSTANT, endsAt: INSTANT, reason: z.string().max(500).nullable().optional(), idempotencyKey: KEY.optional() }).strict();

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

const codesWith = (status: number) => APPOINTMENT_ERROR_CODES.filter((code) => appointmentErrorStatus(code) === status && code !== 'ACCESS_OWN_ONLY');
const responses = {
  200: { description: 'Dados', type: 'object', additionalProperties: true },
  201: { description: 'Criado', type: 'object', additionalProperties: true },
  400: errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido fora do formato'),
  401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
  403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', ...codesWith(403)],
    'O perfil de acesso não permite a ação na agenda (ou a agenda de outro profissional, ou a unidade de negócio)'),
  404: errorEnvelope(404, codesWith(404), 'Agendamento ou folga não encontrado nesta empresa (ou fora dos seus)'),
  409: errorEnvelope(409, codesWith(409), 'Conflito de horário, versão, estado ou repetição'),
  422: errorEnvelope(422, codesWith(422), 'Regra de negócio da agenda (fora do expediente, dados fora das regras)'),
  503: errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'Trilha fora do ar; nada foi gravado'),
} as const;
const schema = (summary: string, description: string) => ({ tags: ['Agenda'], security: [{ bearerAuth: [] }], summary, description, response: responses });

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write') {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes de qualquer leitura e do corpo: sessão → empresa → RBAC → perfil `calendar`. */
function gate(action: AccessAction) {
  return async (request: FastifyRequest): Promise<void> => {
    sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    await requireAccess(request, { resource: 'calendar', action });
  };
}

/**
 * Recorte de quem age na agenda (falha fechada):
 *  - "só os seus": toda concessão que dá a ação é só dos seus (o dono nunca); sem empresa na sessão → só os seus;
 *  - unidades (FIX-F5-O2, o mesmo M1 que o FIX-F5-O1 corrigiu na OS): só o DONO (`access.isOwner`) recebe `null` (empresa
 *    inteira); todos os demais recebem SEMPRE a lista, mesmo vazia (`[]` = só os agendamentos sem unidade). Antes, a lista
 *    vazia virava "sem recorte" e um membro sem unidade via e alterava o agendamento de toda unidade.
 */
export async function appointmentScopeFor(request: FastifyRequest, action: AccessAction): Promise<{ ownOnly: boolean; unitIds: string[] | null }> {
  const units = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return { ownOnly: false, unitIds: null };
    if (!decideAccess(request.actor?.id ?? '', access, { resource: 'calendar', action }).allowed) return { ownOnly: true, unitIds: units };
    const grants = access.grants.filter((grant) => grant.resource === 'calendar' && grant.actions.includes(action));
    return { ownOnly: grants.length === 0 || grants.every((grant) => grant.ownOnly === true), unitIds: units };
  } catch (error) {
    if (!(error instanceof AccessContextError)) throw error;
    return { ownOnly: true, unitIds: units };
  }
}

export async function registerAppointmentRoutes(app: FastifyInstance, dependencies: AppointmentPluginDependencies = {}): Promise<void> {
  const service = createAppointmentService<unknown>({
    backend: dependencies.backend ?? (postgresAppointmentBackend(app.database) as AppointmentBackend<unknown>),
    clock: dependencies.clock ?? { now: () => new Date() },
    log: { warn: (payload, message) => app.log.warn(payload, message) },
  });
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, action: AccessAction): Promise<AppointmentContext> => {
    const session = sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    const hook = auditHook(request, sink);
    const { ownOnly, unitIds } = await appointmentScopeFor(request, action);
    const access = await request.server.access.forRequest(request);
    return {
      ...session.scope,
      actorId: session.actorId,
      requestId: request.id,
      ownOnly,
      unitIds,
      reachesParty: partyReach(session.actorId, access, session.scope),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        // Transação em memória (testes): a trilha grava direto; com o banco, na MESMA transação da mudança.
        const inMemory = (transaction as { inMemory?: unknown } | undefined)?.inMemory === true;
        await hook([event], (inMemory ? undefined : transaction) as Parameters<typeof hook>[1]);
      },
    };
  };

  app.get('/api/appointments', { schema: schema('Agenda', 'Agendamentos que tocam o período [from, to) (até 62 dias), em ordem: início, profissional, id. "Só os seus" vê só a própria agenda.'), preValidation: gate('view') }, async (request) => {
    const query = parse(listQuery, request.query);
    const status = query.status === undefined ? undefined : Array.isArray(query.status) ? query.status : [query.status];
    const appointments = await service.list(await contextOf(request, 'view'), {
      from: query.from, to: query.to, ...(query.professionalMemberId ? { professionalMemberId: query.professionalMemberId } : {}), ...(status ? { status } : {}),
    });
    return successResponse({ appointments }, request.id);
  });

  app.post('/api/appointments', { schema: schema('Criar agendamento', 'Idempotente (mesma idempotencyKey e mesmo corpo = o mesmo agendamento). Conflito de horário recusado pelo banco → 409; fora do expediente → 422 (reenvie com allowOutsideHours).'), preValidation: gate('create') }, async (request, reply) => {
    const { idempotencyKey, ...input } = parse(createBody, request.body);
    const ctx = await contextOf(request, 'create');
    // O horário de uma ordem de serviço da pessoa leva o cliente que já está nela.
    const reachesParty = ctx.reachesParty && await reachWithOwnRecord(dependencies.backend ? undefined : app.database, ctx.reachesParty,
      { from: 'ordem_de_servico', scope: ctx, actorId: ctx.actorId, partyId: input.customerPartyId, recordId: input.serviceOrderId });
    const result = await service.create({ ...ctx, ...(reachesParty ? { reachesParty } : {}) }, input, idempotencyKey);
    reply.code(result.replayed ? 200 : 201);
    return successResponse(result, request.id);
  });

  app.get('/api/appointments/availability', { schema: schema('Horários livres', 'Horários livres do profissional no dia (fuso do expediente; sem expediente, o dia inteiro no fuso da empresa). É sugestão: quem decide é o banco.'), preValidation: gate('view') }, async (request) => {
    const query = parse(availabilityQuery, request.query);
    return successResponse({ availability: await service.availability(await contextOf(request, 'view'), query) }, request.id);
  });

  // Correção O8 (P-E6-a): a equipe da agenda com a permissão da AGENDA (antes a tela lia os técnicos da OS e o perfil só de
  // agenda recebia 403). Cadastro de trabalho: só id e nome, sem e-mail; unidades como na lista ("lista vazia = só sem unidade").
  app.get('/api/appointments/professionals', { schema: schema('Equipe da agenda', 'Pessoas ativas da empresa para a agenda: { items: [{ id, name }] }, por nome e id. Sem e-mail. "Só os seus" também lê.'), preValidation: gate('view') }, async (request) => {
    parse(emptyQuery, request.query);
    return successResponse({ items: await service.professionals(await contextOf(request, 'view')) }, request.id);
  });

  app.get('/api/appointments/:id', { schema: schema('Agendamento', 'Detalhe do agendamento.'), preValidation: gate('view') }, async (request) => {
    const { id } = parse(idParams, request.params);
    parse(emptyQuery, request.query);
    return successResponse({ appointment: await service.get(await contextOf(request, 'view'), id) }, request.id);
  });

  app.post('/api/appointments/:id/reschedule', { schema: schema('Remarcar agendamento', 'Só agendado ou confirmado, com expectedVersion (versão velha → 409 APPOINTMENT_CONCURRENT_UPDATE).'), preValidation: gate('edit') }, async (request) => {
    const { id } = parse(idParams, request.params);
    const { expectedVersion, ...input } = parse(rescheduleBody, request.body);
    return successResponse(await service.reschedule(await contextOf(request, 'edit'), id, input, expectedVersion), request.id);
  });

  app.post('/api/appointments/:id/status', { schema: schema('Mudar o estado do agendamento', 'confirmado, concluido, cancelado ou faltou; concluído, cancelado e falta são finais.'), preValidation: gate('edit') }, async (request) => {
    const { id } = parse(idParams, request.params);
    const { status, ...options } = parse(statusBody, request.body);
    return successResponse(await service.setStatus(await contextOf(request, 'edit'), id, status, options), request.id);
  });

  app.post('/api/appointments/:id/opportunity', { schema: schema('Ligar o agendamento à oportunidade', 'Corpo { opportunityId, expectedVersion, idempotencyKey }. A mesma oportunidade de novo devolve o mesmo (replayed); outra → 409 APPOINTMENT_OPPORTUNITY_LINKED; versão velha → 409; oportunidade de outra empresa → 404.'), preValidation: gate('edit') }, async (request) => {
    const { id } = parse(idParams, request.params);
    const body = parse(opportunityBody, request.body);
    return successResponse(await service.linkOpportunity(await contextOf(request, 'edit'), id, body), request.id);
  });

  app.get('/api/appointments/professionals/:memberId/working-hours', { schema: schema('Expediente do profissional', 'Intervalos por dia da semana (0 = domingo), minutos do dia no fuso do expediente.'), preValidation: gate('view') }, async (request) => {
    const { memberId } = parse(memberParams, request.params);
    parse(emptyQuery, request.query);
    return successResponse({ workingHours: await service.getWorkingHours(await contextOf(request, 'view'), memberId) }, request.id);
  });

  app.put('/api/appointments/professionals/:memberId/working-hours', { schema: schema('Trocar o expediente do profissional', 'Troca o expediente inteiro (lista vazia = sem expediente). Fuso IANA; sem fuso, o da empresa.'), preValidation: gate('edit') }, async (request) => {
    const { memberId } = parse(memberParams, request.params);
    const body = parse(workingHoursBody, request.body);
    return successResponse({ workingHours: await service.setWorkingHours(await contextOf(request, 'edit'), memberId, body) }, request.id);
  });

  app.get('/api/appointments/professionals/:memberId/time-off', { schema: schema('Folgas do profissional', 'Folgas que tocam o período [from, to) (até 62 dias).'), preValidation: gate('view') }, async (request) => {
    const { memberId } = parse(memberParams, request.params);
    const query = parse(rangeQuery, request.query);
    return successResponse({ timeOff: await service.listTimeOff(await contextOf(request, 'view'), memberId, query) }, request.id);
  });

  app.post('/api/appointments/professionals/:memberId/time-off', { schema: schema('Incluir folga', 'Início e fim com fuso (até 62 dias); a folga conta como fora do expediente. idempotencyKey opcional: a mesma chave e o mesmo corpo devolvem a mesma folga (200, replayed); outro corpo → 409.'), preValidation: gate('edit') }, async (request, reply) => {
    const { memberId } = parse(memberParams, request.params);
    const body = parse(timeOffBody, request.body);
    const result = await service.addTimeOff(await contextOf(request, 'edit'), { professionalMemberId: memberId, ...body });
    reply.code(result.replayed ? 200 : 201);
    return successResponse({ timeOff: result.timeOff, replayed: result.replayed }, request.id);
  });

  app.delete('/api/appointments/time-off/:id', { schema: schema('Remover folga', 'Folga alheia, de outra empresa ou inexistente → 404.'), preValidation: gate('edit') }, async (request) => {
    const { id } = parse(idParams, request.params);
    return successResponse({ timeOff: await service.removeTimeOff(await contextOf(request, 'edit'), id) }, request.id);
  });
}
