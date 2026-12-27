import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { FISCAL_MODEL_INFO } from '../../../shared/src/fiscal-document-models.js';
import { VOID_JUSTIFICATION_MAX, VOID_NUMBER_MAX, VOID_ORIGINS } from '../fiscal/events/void-numbers-rules.js';
import {
  FISCAL_NUMBER_VOID_ERROR_CODES,
  FiscalNumberVoidService,
  fiscalNumberVoidErrorStatus,
  seriesGapsFromProvider,
} from '../fiscal/events/void-numbers.service.js';
import { postgresNumberVoidBackend } from '../fiscal/events/void-numbers.repository.js';
import { notConnectedFiscalProviders } from '../fiscal/issuance/index.js';
import { DOCUMENT_KINDS } from '../fiscal/providers/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery } from './openapi-request-body.js';

import type { FiscalEventQueue } from '../fiscal/events/event-sends.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { NumberVoidArchivePort } from '../fiscal/events/void-numbers.service.js';
import type { NumberVoidBackend } from '../fiscal/events/void-numbers.repository.js';
import type { NumberVoidActorContext, NumberVoidGapsReader } from '../fiscal/events/void-numbers.service.js';
import type { FiscalProviderResolver, FiscalScope } from '../fiscal/issuance/index.js';

/**
 * F4-E3: inutilização de numeração da NF-e e da NFC-e (REQ-F4-008, REQ-F4-118) — só onde o serviço existe e só com o protocolo.
 *
 *   GET  /api/fiscal/v2/number-voids               fiscal: ver      histórico de inutilizações da empresa
 *   GET  /api/fiscal/v2/number-voids/availability  fiscal: ver      o emissor ainda faz inutilização deste modelo? (data final dele)
 *   GET  /api/fiscal/v2/number-voids/gaps          fiscal: ver      lacunas da série informadas pelo emissor
 *   POST /api/fiscal/v2/number-voids/preview       fiscal: excluir  prévia: disponibilidade, notas vivas, sobreposição, previewHash
 *   POST /api/fiscal/v2/number-voids               fiscal: excluir  { establishmentId, type, series, from, to, justification (15–255),
 *                                                                     previewHash, idempotencyKey, origin? } → 200 com a inutilização
 *                                                                     `homologada` (com o protocolo) ou `pendente`
 *
 * Ordem (padrão da F2/F3): sessão (401) → empresa da sessão → RBAC `workspace:data:write` → perfil — tudo no `preValidation`,
 * antes do corpo — → zod (400) → serviço com a trilha `fiscal.void.*` na mesma transação → `successResponse`. As leituras usam
 * `workspace:data:read`. Inventário: fragmento `f4-inutilizacao`. Junção: `app.ts` chama `registerFiscalVoidNumbersRoutes(app,
 * { providers: issuingProviders, ...fiscalVoidNumbers })` depois de `registerFiscalCancellationRoutes`.
 */
export type FiscalVoidNumbersPluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). */
  backend?: NumberVoidBackend<unknown>;
  /** Roteador da D5 (a conexão do estabelecimento). Padrão: nenhum conectado (409 FISCAL_PROVIDER_NOT_CONNECTED). */
  providers?: FiscalProviderResolver;
  clock?: { now(): Date };
  /** Lacunas da série no emissor. Padrão: `GET /v2/{modelo}/series/{serie}` do `open_notas_br` v2. */
  gaps?: NumberVoidGapsReader;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** Arquivo fiscal: guarda o XML da inutilização logo após homologar. Sem ele, a rotina do arquivo guarda depois. */
  archive?: NumberVoidArchivePort;
  /** F7-FILA-EXTERNA: a fila do que sai. Com o Postgres, o `app.ts` sempre passa. */
  queue?: FiscalEventQueue<unknown>;
};

type Session = { scope: FiscalScope; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const KIND = z.enum(DOCUMENT_KINDS as unknown as [string, ...string[]]);
const SERIES = z.string().trim().regex(/^\d{1,3}$/u, 'Série: de 1 a 3 dígitos.');
const NUMBER = z.number().int().min(1).max(VOID_NUMBER_MAX);
const rangeFields = {
  establishmentId: UUID,
  type: KIND,
  series: SERIES,
  from: NUMBER,
  to: NUMBER,
  origin: z.enum(VOID_ORIGINS).optional(),
};
const previewBody = z.object({ ...rangeFields, justification: z.string().max(1000).optional() }).strict();
const voidBody = z.object({
  ...rangeFields,
  // A regra do leiaute (15–255 sem controle) é do serviço (400 FISCAL_VOID_JUSTIFICATION_INVALID); aqui só o teto.
  justification: z.string().max(1000),
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia da inutilização.'),
  idempotencyKey: z.string().trim().min(16).max(128),
}).strict();
const availabilityQuery = z.object({ establishmentId: UUID, type: KIND }).strict();
const gapsQuery = z.object({ establishmentId: UUID, type: KIND, series: SERIES }).strict();
const listQuery = z.object({
  establishmentId: UUID.optional(),
  type: KIND.optional(),
  series: SERIES.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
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

const codesWith = (status: number) => FISCAL_NUMBER_VOID_ERROR_CODES.filter((code) => fiscalNumberVoidErrorStatus(code) === status);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido inválido (série, faixa, justificativa, chave ou campo desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', ...codesWith(403)],
  'O perfil de acesso não permite inutilizar numeração (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, codesWith(404), 'Estabelecimento não encontrado nesta empresa');
const E409 = errorEnvelope(409, [...codesWith(409), 'FISCAL_PROVIDER_NOT_CONNECTED'],
  'Conflito (serviço inexistente para o modelo, faixa com nota viva ou sobreposta, prévia velha, chave reusada, emissor não conectado)');
const E422 = errorEnvelope(422, codesWith(422), 'A autoridade recusou a inutilização; a faixa continua livre');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED', ...codesWith(503)], 'Trilha ou emissor fora do ar; nada foi inutilizado');
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];

const schemas = {
  list: {
    tags, security, summary: 'Histórico de inutilizações de numeração',
    description: 'Inutilizações da empresa (faixa, série, modelo, estado, protocolo, justificativa e quem pediu). Exige notas fiscais: ver.',
    response: { 200: ok('Lista'), 400: E400, 401: E401, 403: E403, 404: E404 },
  },
  availability: {
    tags, security, summary: 'O emissor ainda faz inutilização deste modelo?',
    description: 'Diz se a inutilização existe para o modelo (NF-e e NFC-e, enquanto o emissor declarar a capacidade) e a data final que o emissor '
      + 'informar (a NT 2023.002 v1.02 elimina o serviço em AC, BA e SP). Nunca chuta data. Exige notas fiscais: ver.',
    response: { 200: ok('Disponibilidade, com o motivo quando não existe'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409 },
  },
  gaps: {
    tags, security, summary: 'Lacunas da série informadas pelo emissor',
    description: 'A numeração é do emissor: aqui estão os números que ele marcou como lacuna na série, já sem os que o DZ23 inutilizou ou emitiu. Exige notas fiscais: ver.',
    response: { 200: ok('Faixas de lacuna'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409 },
  },
  preview: {
    tags, security, summary: 'Prévia da inutilização de numeração',
    description: 'Mostra a disponibilidade do serviço no emissor, as consequências, números de nota viva dentro da faixa, sobreposição com outra '
      + 'inutilização e o previewHash da confirmação. Exige notas fiscais: excluir.',
    response: { 200: ok('Prévia'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409 },
  },
  voidRange: {
    tags, security, summary: 'Inutiliza uma faixa de numeração (só com o protocolo)',
    description: `Corpo { establishmentId, type (nfe|nfce), series, from, to, justification (15–${VOID_JUSTIFICATION_MAX}), previewHash (da prévia), idempotencyKey (16–128), origin? }. `
      + '"Homologada" só com o protocolo da autoridade; sem ele, "pendente" e a mesma chave pergunta de novo. Faixa com nota viva → 409 '
      + 'FISCAL_VOID_RANGE_HAS_DOCUMENT; sobreposta → 409 FISCAL_VOID_RANGE_OVERLAP; modelo ou emissor sem o serviço → 409 FISCAL_VOID_NOT_AVAILABLE '
      + '(nada é enviado). Mesma chave + mesmo pedido = o mesmo resultado. Exige notas fiscais: excluir.',
    response: { 200: ok('Inutilização homologada, pendente, ou a mesma de antes (mesma chave)'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
  },
} as const;

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil (`fiscal: ver` nas leituras, `fiscal: excluir` nas ações). */
const accessFirst = (permission: 'workspace:data:read' | 'workspace:data:write', action: AccessAction) => async (request: FastifyRequest) => {
  sessionOf(request, permission);
  // FIX-O9: numeração é da empresa inteira — na leitura, "só os seus" recusa antes de validar a consulta.
    await (action === 'view' ? requireCompanyWideAccess : requireAccess)(request, { resource: 'fiscal', action });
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

export async function registerFiscalVoidNumbersRoutes(app: FastifyInstance, dependencies: FiscalVoidNumbersPluginDependencies = {}): Promise<void> {
  const service = new FiscalNumberVoidService({
    backend: dependencies.backend ?? (postgresNumberVoidBackend(app.database) as NumberVoidBackend<unknown>),
    providers: dependencies.providers ?? notConnectedFiscalProviders,
    clock: dependencies.clock ?? { now: () => new Date() },
    gaps: dependencies.gaps ?? seriesGapsFromProvider,
    ...(dependencies.queue ? { queue: dependencies.queue } : {}),
    ...(dependencies.archive ? { archive: dependencies.archive } : {}),
    logger: { error: (payload, message) => app.log.error(payload, message) },
  });
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, session: Session, action: AccessAction): Promise<NumberVoidActorContext> => {
    const hook = auditHook(request, sink);
    return {
      ...session.scope,
      actorId: session.actorId,
      actorKind: 'pessoa',
      requestId: request.id,
      ownOnly: await ownOnlyFor(request, action),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };

  app.get('/api/fiscal/v2/number-voids', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: accessFirst('workspace:data:read', 'view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const result = await service.list(await contextOf(request, session, 'view'), {
      ...(query.establishmentId ? { establishmentId: query.establishmentId } : {}),
      ...(query.type ? { type: query.type as (typeof DOCUMENT_KINDS)[number] } : {}),
      ...(query.series ? { series: query.series } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.offset !== undefined ? { offset: query.offset } : {}),
    });
    return successResponse(result, request.id);
  });

  app.get('/api/fiscal/v2/number-voids/availability', { schema: { ...schemas.availability, ...documentQuery(availabilityQuery) }, preValidation: accessFirst('workspace:data:read', 'view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = availabilityQuery.parse(request.query ?? {});
    const availability = await service.availability(await contextOf(request, session, 'view'), { establishmentId: query.establishmentId, type: query.type as (typeof DOCUMENT_KINDS)[number] });
    return successResponse({ availability, model: FISCAL_MODEL_INFO[query.type as (typeof DOCUMENT_KINDS)[number]].label }, request.id);
  });

  app.get('/api/fiscal/v2/number-voids/gaps', { schema: { ...schemas.gaps, ...documentQuery(gapsQuery) }, preValidation: accessFirst('workspace:data:read', 'view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = gapsQuery.parse(request.query ?? {});
    const gaps = await service.gaps(await contextOf(request, session, 'view'), { establishmentId: query.establishmentId, type: query.type as (typeof DOCUMENT_KINDS)[number], series: query.series });
    return successResponse({ gaps }, request.id);
  });

  app.post('/api/fiscal/v2/number-voids/preview', { schema: schemas.preview, preValidation: accessFirst('workspace:data:write', 'delete') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = previewBody.parse(request.body ?? {});
    const preview = await service.preview(await contextOf(request, session, 'delete'), {
      establishmentId: body.establishmentId, type: body.type as (typeof DOCUMENT_KINDS)[number], series: body.series, from: body.from, to: body.to,
      ...(body.origin ? { origin: body.origin } : {}), ...(body.justification !== undefined ? { justification: body.justification } : {}),
    });
    return successResponse({ preview }, request.id);
  });

  app.post('/api/fiscal/v2/number-voids', { schema: schemas.voidRange, preValidation: accessFirst('workspace:data:write', 'delete') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = voidBody.parse(request.body);
    const result = await service.voidRange(await contextOf(request, session, 'delete'), {
      establishmentId: body.establishmentId, type: body.type as (typeof DOCUMENT_KINDS)[number], series: body.series, from: body.from, to: body.to,
      justification: body.justification, previewHash: body.previewHash, idempotencyKey: body.idempotencyKey, ...(body.origin ? { origin: body.origin } : {}),
    });
    return successResponse({ numberVoid: result }, request.id);
  });
}
