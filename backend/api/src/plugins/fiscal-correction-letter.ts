import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  FISCAL_CORRECTION_LETTER_ERROR_CODES,
  FiscalCorrectionLetterService,
  fiscalCorrectionLetterErrorStatus,
  postgresCorrectionLetterBackend,
} from '../fiscal/events/index.js';
import { notConnectedFiscalProviders } from '../fiscal/issuance/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FiscalEventQueue } from '../fiscal/events/event-sends.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { CorrectionLetterArchivePort, CorrectionLetterBackend } from '../fiscal/events/index.js';
import type { FiscalActorContext, FiscalProviderResolver, FiscalScope } from '../fiscal/issuance/index.js';

/**
 * F4-E2: carta de correção (CC-e) da NF-e, do CT-e e do CT-e OS — limites oficiais, sequência 1–20 e condição de uso.
 *
 *   POST /api/fiscal/v2/documents/:id/correction-letters/preview   fiscal: editar   prévia: pode corrigir?, número da próxima
 *                                                                    carta, condição de uso (literal do MOC), o que a CC-e não
 *                                                                    corrige, avisos sobre o texto e previewHash
 *   POST /api/fiscal/v2/documents/:id/correction-letters           fiscal: editar   { text (15–1000), changes? (CT-e), previewHash,
 *                                                                    idempotencyKey } → 200 com a carta `registrada` (com o
 *                                                                    protocolo do evento) ou `pendente` (sem a prova ainda)
 *
 * O texto vai no CORPO (nunca na URL: pode ter CNPJ e nome). Ordem (padrão da E1): sessão (401) → empresa da sessão → RBAC
 * `workspace:data:write` → perfil `fiscal: editar` (403 ACCESS_*) — tudo no `preValidation`, antes do corpo — → zod (400) →
 * serviço com a trilha `fiscal.cce.*` na mesma transação → `successResponse`. "Só os seus" pelo dono da operação de origem,
 * falha fechada. Inventário: fragmento `f4-carta-correcao`. Junção: `app.ts` chama
 * `registerFiscalCorrectionLetterRoutes(app, { providers: issuingProviders, archive: fiscalArchive, ...fiscalCorrectionLetter })`
 * depois de `registerFiscalCancellationRoutes`, sobre os MESMOS documentos e provedores da emissão.
 */
export type FiscalCorrectionLetterPluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). Teste: `inMemoryCorrectionLetterBackend(...)`. */
  backend?: CorrectionLetterBackend<unknown>;
  /** Roteador da D5 (o provedor e o ambiente que emitiram). Padrão: nenhum conectado (409 FISCAL_PROVIDER_NOT_CONNECTED). */
  providers?: FiscalProviderResolver;
  clock?: { now(): Date };
  /** G1: `FiscalArchiveService` (usa `store`) — guarda o XML do evento depois de `registrada`. Padrão: nenhum. */
  archive?: CorrectionLetterArchivePort<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** F7-FILA-EXTERNA: a fila do que sai. Com o Postgres, o `app.ts` sempre passa. */
  queue?: FiscalEventQueue<unknown>;
};

type Session = { scope: FiscalScope; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const idParams = z.object({ id: UUID }).strict();
const changeSchema = z.object({
  group: z.string().max(40),
  field: z.string().max(40),
  value: z.string().max(1000),
  itemNumber: z.number().int().optional(),
}).strict();
// O tamanho do texto e as regras do leiaute são do serviço (422 FISCAL_CCE_TEXT_INVALID); aqui só o teto.
const previewBody = z.object({ text: z.string().max(5000).optional(), changes: z.array(changeSchema).max(50).optional() }).strict();
const correctBody = z.object({
  text: z.string().max(5000),
  changes: z.array(changeSchema).max(50).optional(),
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia da carta.'),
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

const codesWith = (status: number) => FISCAL_CORRECTION_LETTER_ERROR_CODES.filter((code) => fiscalCorrectionLetterErrorStatus(code) === status);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido inválido (chave, campo desconhecido ou formato)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite editar notas fiscais (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, codesWith(404), 'Nota não encontrada nesta empresa');
const E409 = errorEnvelope(409, [...codesWith(409), 'FISCAL_PROVIDER_NOT_CONNECTED'],
  'Conflito (modelo sem carta de correção, nota não autorizada, 20 cartas, carta pendente, prévia velha, chave reusada, emissor não conectado)');
const E422 = errorEnvelope(422, codesWith(422), 'Texto fora do tamanho oficial, campo que a carta não corrige ou carta recusada pela autoridade; a nota continua autorizada');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED', ...codesWith(503)], 'Trilha ou emissor fora do ar; nada foi registrado');
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  preview: {
    tags, security, params, summary: 'Prévia da carta de correção da nota fiscal',
    description: 'Diz se dá para enviar carta de correção (NF-e, CT-e e CT-e OS), o número da próxima carta (1–20), a condição de uso '
      + 'obrigatória (literal do MOC), o que a carta NÃO corrige, as cartas anteriores, avisos quando o texto parece mexer em valor, imposto, '
      + 'cadastro ou data, e o previewHash da confirmação. Corpo { text?, changes? }. Exige notas fiscais: editar.',
    response: { 200: ok('Prévia'), 400: E400, 401: E401, 403: E403, 404: E404 },
  },
  correct: {
    tags, security, params, summary: 'Envia a carta de correção da nota fiscal',
    description: 'Corpo { text (15–1000), changes? (CT-e e CT-e OS: grupo, campo, valor), previewHash (da prévia), idempotencyKey (16–128) }. '
      + '"Registrada" só com o protocolo do evento; sem ele, "pendente" e a mesma chave pergunta de novo. Modelo sem carta → 409 '
      + 'FISCAL_CCE_NOT_AVAILABLE com a orientação. Mesma chave + mesmo pedido = o mesmo resultado. Exige notas fiscais: editar.',
    response: { 200: ok('Carta registrada, pendente ou a mesma de antes (mesma chave)'), 400: E400, 401: E401, 403: E403, 404: E404,
      409: E409, 422: E422, 503: E503 },
  },
} as const;

function sessionOf(request: FastifyRequest): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil `fiscal: editar`. */
const accessFirst = async (request: FastifyRequest) => {
  sessionOf(request);
  await requireAccess(request, { resource: 'fiscal', action: 'edit' });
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

export async function registerFiscalCorrectionLetterRoutes(app: FastifyInstance, dependencies: FiscalCorrectionLetterPluginDependencies = {}): Promise<void> {
  const service = new FiscalCorrectionLetterService({
    backend: dependencies.backend ?? (postgresCorrectionLetterBackend(app.database) as CorrectionLetterBackend<unknown>),
    providers: dependencies.providers ?? notConnectedFiscalProviders,
    ...(dependencies.queue ? { queue: dependencies.queue } : {}),
    clock: dependencies.clock ?? { now: () => new Date() },
    ...(dependencies.archive ? { archive: dependencies.archive } : {}),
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
      ownOnly: await ownOnlyFor(request, 'edit'),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;

  app.post('/api/fiscal/v2/documents/:id/correction-letters/preview', { schema: schemas.preview, preValidation: accessFirst }, async (request) => {
    const session = sessionOf(request);
    const id = idOf(request);
    emptyQuery.parse(request.query ?? {});
    const body = previewBody.parse(request.body ?? {});
    return successResponse({ preview: await service.preview(await contextOf(request, session), id, body) }, request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/correction-letters', { schema: schemas.correct, preValidation: accessFirst }, async (request) => {
    const session = sessionOf(request);
    const id = idOf(request);
    const body = correctBody.parse(request.body);
    const changes = body.changes?.map((change) => ({
      group: change.group, field: change.field, value: change.value, ...(change.itemNumber !== undefined ? { itemNumber: change.itemNumber } : {}),
    }));
    const result = await service.correct(await contextOf(request, session), id, {
      text: body.text, ...(changes ? { changes } : {}), previewHash: body.previewHash, idempotencyKey: body.idempotencyKey,
    });
    return successResponse(result, request.id);
  });
}
