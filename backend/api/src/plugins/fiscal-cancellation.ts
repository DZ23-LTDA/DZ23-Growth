import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { FiscalAccountingRecorder } from '../accounting-events/index.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  FISCAL_CANCELLATION_ERROR_CODES,
  FiscalCancellationService,
  fiscalCancellationErrorStatus,
} from '../fiscal/events/index.js';
import { notConnectedFiscalProviders, postgresFiscalIssuanceBackend } from '../fiscal/issuance/index.js';
import { PostgresTaxCalculationRepository } from '../fiscal/tax-engine/calculation.repository.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery, documentParams } from './openapi-request-body.js';

import type { FiscalEventQueue } from '../fiscal/events/event-sends.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { FiscalAccountingPort, FiscalCalculationReader } from '../accounting-events/index.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DeadlineRules } from '../fiscal/events/index.js';
import type {
  FiscalActorContext,
  FiscalArchiveAfterTransitionPort,
  FiscalCancellationEffectsPort,
  FiscalIssuanceBackend,
  FiscalProviderResolver,
  FiscalScope,
} from '../fiscal/issuance/index.js';

/**
 * F4-E1: cancelamento do documento fiscal v2 — só com o protocolo do evento e dentro do prazo legal do modelo.
 *
 *   GET  /api/fiscal/v2/documents/:id/cancellation   fiscal: excluir   prévia: pode cancelar?, prazo (ISO) e a fonte,
 *                                                                       consequências (o título NÃO é cancelado) e previewHash
 *   POST /api/fiscal/v2/documents/:id/cancel         fiscal: excluir   { justification (15–255), previewHash, idempotencyKey }
 *                                                                       → 200 com a nota `cancelada` (com o protocolo do evento)
 *                                                                       ou `cancelamento_pendente` (a reconsulta conclui)
 *
 * Ordem (padrão da F2/F3): sessão (401) → empresa da sessão → RBAC `workspace:data:write` → perfil `fiscal: excluir`
 * (403 ACCESS_*) — tudo no `preValidation`, antes do corpo — → zod (400) → serviço com a trilha `fiscal.cancel.*` na mesma
 * transação → `successResponse`. "Só os seus" pelo dono da operação de origem, falha fechada. Inventário: fragmento
 * `f4-cancelamento`. Junção: `app.ts` chama `registerFiscalCancellationRoutes(app, { providers: app.fiscalProviders.router,
 * archive, ... })` depois de `registerAccessControl` e de `registerAuditTrailRoutes`.
 */
export type FiscalCancellationPluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). */
  backend?: FiscalIssuanceBackend<unknown>;
  /** Roteador da D5 (o provedor e o ambiente que emitiram). Padrão: nenhum conectado (409 FISCAL_PROVIDER_NOT_CONNECTED). */
  providers?: FiscalProviderResolver;
  clock?: { now(): Date };
  rules?: DeadlineRules;
  /** G1: guarda o XML do evento depois de `cancelada`. Padrão: nenhum (a rotina `arquivo-fiscal-pendente` guarda). */
  archive?: FiscalArchiveAfterTransitionPort;
  /** H4: reversão das retenções na mesma transação. Padrão: nenhum (H4 liga). */
  effects?: FiscalCancellationEffectsPort;
  /**
   * F4-H3: estorno do AccountingEvent da nota cancelada, na mesma transação. Padrão: o gravador com o snapshot do cálculo no
   * Postgres. A junção (`app.ts`) passa o MESMO gravador da emissão.
   */
  accounting?: FiscalAccountingPort;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** F7-FILA-EXTERNA: a fila do que sai. Com o Postgres, o `app.ts` sempre passa. */
  queue?: FiscalEventQueue<unknown>;
};

type Session = { scope: FiscalScope; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const idParams = z.object({ id: UUID }).strict();
const cancelBody = z.object({
  // A regra do leiaute (15–255 sem controle) é do serviço (400 FISCAL_CANCEL_JUSTIFICATION_INVALID); aqui só o teto.
  justification: z.string().max(1000),
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia do cancelamento.'),
  idempotencyKey: z.string().trim().min(16).max(128),
}).strict();
const emptyQuery = z.object({}).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => FISCAL_CANCELLATION_ERROR_CODES.filter((code) => fiscalCancellationErrorStatus(code) === status);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido inválido (justificativa, chave ou campo desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite cancelar notas fiscais (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, codesWith(404), 'Nota não encontrada nesta empresa');
const E409 = errorEnvelope(409, [...codesWith(409), 'FISCAL_PROVIDER_NOT_CONNECTED', 'FISCAL_TRANSITION_FORBIDDEN'],
  'Conflito (nota não autorizada, prazo vencido, prévia velha, chave reusada, emissor não conectado)');
const E422 = errorEnvelope(422, codesWith(422), 'A autoridade recusou o cancelamento; a nota continua autorizada');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED', ...codesWith(503)], 'Trilha ou emissor fora do ar; a nota continua autorizada');
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  preview: {
    tags, security, params, summary: 'Prévia do cancelamento da nota fiscal',
    description: 'Diz se dá para cancelar, o prazo legal do modelo (com a fonte) ou por que não há prazo conferido, as consequências '
      + '(o título no financeiro NÃO é cancelado) e o previewHash da confirmação. Exige notas fiscais: excluir.',
    response: { 200: ok('Prévia'), 400: E400, 401: E401, 403: E403, 404: E404 },
  },
  cancel: {
    tags, security, params, summary: 'Cancela a nota fiscal (só com o protocolo do evento)',
    description: 'Corpo { justification (15–255), previewHash (da prévia), idempotencyKey (16–128) }. "Cancelada" só com o protocolo do '
      + 'evento de cancelamento do modelo; sem ele, "cancelamento pendente" e o DZ23 reconsulta. Prazo vencido → 409 '
      + 'FISCAL_CANCEL_DEADLINE_PASSED com o prazo, a fonte e a orientação. Mesma chave + mesmo pedido = o mesmo resultado. '
      + 'Exige notas fiscais: excluir.',
    response: { 200: ok('Nota cancelada, em cancelamento pendente, ou a mesma de antes (mesma chave)'), 400: E400, 401: E401, 403: E403, 404: E404,
      409: E409, 422: E422, 503: E503 },
  },
} as const;

function sessionOf(request: FastifyRequest): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil `fiscal: excluir`. */
const accessFirst = async (request: FastifyRequest) => {
  sessionOf(request);
  await requireAccess(request, { resource: 'fiscal', action: 'delete' });
};

/** "Só os seus" para a ação: true quando TODA concessão é só dos seus (o dono nunca). Erro → true (falha fechada). */
async function ownOnlyFor(request: FastifyRequest, action: AccessAction): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return false;
    if (!decideAccess(request.actor?.id ?? '', access, { resource: 'fiscal', action }).allowed) return true;
    const grants = access.grants.filter((grant) => grant.resource === 'fiscal' && grant.actions.includes(action));
    return grants.length === 0 || grants.every((grant) => grant.ownOnly === true);
  } catch (error) {
    // FIX-O9 (20): só "sem empresa na sessão" falha fechada; qualquer outro erro propaga (500 com log).
    if (!(error instanceof AccessContextError)) throw error;
    return true;
  }
}

export async function registerFiscalCancellationRoutes(app: FastifyInstance, dependencies: FiscalCancellationPluginDependencies = {}): Promise<void> {
  const service = new FiscalCancellationService({
    backend: dependencies.backend ?? (postgresFiscalIssuanceBackend(app.database) as FiscalIssuanceBackend<unknown>),
    providers: dependencies.providers ?? notConnectedFiscalProviders,
    ...(dependencies.queue ? { queue: dependencies.queue } : {}),
    clock: dependencies.clock ?? { now: () => new Date() },
    ...(dependencies.rules ? { rules: dependencies.rules } : {}),
    ...(dependencies.archive ? { archive: dependencies.archive } : {}),
    ...(dependencies.effects ? { effects: dependencies.effects } : {}),
    accounting: dependencies.accounting ?? new FiscalAccountingRecorder({ calculations: new PostgresTaxCalculationRepository() as unknown as FiscalCalculationReader<unknown> }),
    logger: { error: (payload, message) => app.log.error(payload, message) },
  });
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, session: Session): Promise<FiscalActorContext> => {
    const hook = auditHook(request, sink);
    return {
      ...session.scope,
      actorId: session.actorId,
      actorKind: 'pessoa',
      requestId: request.id,
      ownOnly: await ownOnlyFor(request, 'delete'),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;

  app.get('/api/fiscal/v2/documents/:id/cancellation', { schema: { ...schemas.preview, ...documentQuery(emptyQuery), ...documentParams(idParams) }, preValidation: accessFirst }, async (request) => {
    const session = sessionOf(request);
    const id = idOf(request);
    emptyQuery.parse(request.query ?? {});
    return successResponse({ preview: await service.preview(await contextOf(request, session), id) }, request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/cancel', { schema: schemas.cancel, preValidation: accessFirst }, async (request) => {
    const session = sessionOf(request);
    const id = idOf(request);
    const body = cancelBody.parse(request.body);
    const document = await service.cancel(await contextOf(request, session), id, {
      justification: body.justification, previewHash: body.previewHash, idempotencyKey: body.idempotencyKey,
    });
    return successResponse({ document }, request.id);
  });
}
