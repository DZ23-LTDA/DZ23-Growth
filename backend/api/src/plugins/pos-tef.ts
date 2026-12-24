import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { TEF_ERROR_CODES, TefService, createCardTerminalProvider, postgresTefBackend, tefEnvOf, tefErrorStatus } from '../pos/tef/index.js';
import { requirePosModule } from '../routes/pos/pos-module.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { semFiltros, documentQuery, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { CardTerminalProvider, ShiftCardSummary, TefActorContext, TefBackend, TefScope } from '../pos/tef/index.js';

/**
 * F5-D4: API da maquininha/TEF do PDV (ADR-0008 §2.2, §2.3).
 *
 *   GET  /api/pos/v2/tef/connection               caixa: ver     estado honesto ("pronto, aguardando credencial" sem provedor)
 *   GET  /api/pos/v2/tef/transactions             caixa: ver     cobranças (filtros shiftId, status, limit), ordem total
 *   GET  /api/pos/v2/tef/transactions/:id         caixa: ver
 *   GET  /api/pos/v2/tef/shifts/:shiftId/summary  caixa: ver     resumo do turno (correção O8, P-D7-b)
 *   POST /api/pos/v2/tef/transactions             caixa: criar   cobra (idempotente: idempotencyKey 16–128)
 *   POST /api/pos/v2/tef/transactions/:id/check   caixa: criar   consulta a maquininha (pendente/incerta) e grava o resultado
 *   POST /api/pos/v2/tef/transactions/:id/cancel  caixa: criar   desfaz cobrança SEM venda (motivo + idempotencyKey)
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa ativa da sessão → RBAC `workspace:data:read|write` → perfil
 * (403 ACCESS_*) → módulo PDV ligado — tudo no `preValidation`, antes de ler o corpo e de qualquer leitura que revele
 * existência — → zod (400) → serviço (a chamada à maquininha fica FORA de transação de banco) com a trilha na mesma transação
 * de cada escrita → `successResponse`. "Só os seus" pelo dono do turno. Nenhum dado de cartão entra pelo corpo (zod estrito).
 *
 * Inventário de acesso: fragmento `f5-pdv-tef`. Junção: `app.ts` chama `registerPosTefRoutes(app, posTef)` depois de
 * `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export type PosTefPluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). App de teste: `inMemoryTefBackend()`. */
  backend?: TefBackend<unknown>;
  /** Padrão: pelo ambiente (`TEF_PROVIDER`; `nenhum` → `null`, "pronto, aguardando credencial"). */
  provider?: CardTerminalProvider | null;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  requireModule?: (app: FastifyInstance, scope: TefScope) => Promise<void>;
  now?: () => Date;
};

type Session = { scope: TefScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const idParams = z.object({ id: UUID }).strict();
const shiftParams = z.object({ shiftId: UUID }).strict();
const listQuery = z.object({
  shiftId: UUID.optional(),
  status: z.enum(['pendente', 'aprovada', 'negada', 'cancelada', 'incerta']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
}).strict();
const startBody = z.object({
  idempotencyKey: z.string().trim().min(16).max(128),
  terminalId: UUID,
  shiftId: UUID,
  cartRef: z.string().max(100),
  method: z.enum(['debito', 'credito']),
  installments: z.number().int().min(1).max(12).default(1),
  amountCents: z.number().int().positive(),
}).strict();
const cancelBody = z.object({ idempotencyKey: z.string().trim().min(16).max(128), reason: z.string().max(500) }).strict();
const emptyBody = z.object({}).strict();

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

const codesWith = (status: number) => TEF_ERROR_CODES.filter((code) => tefErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido; dado de cartão nunca é aceito)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'MODULE_DISABLED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED), o turno é de outra pessoa ("só os seus": ACCESS_OWN_ONLY) ou o módulo PDV está desligado');
const E404 = errorEnvelope(404, codesWith(404), 'Cobrança ou turno não encontrado nesta empresa');
const E409 = errorEnvelope(409, codesWith(409), 'Sem maquininha ligada, cobrança em andamento ou incerta no carrinho, chave reusada, turno fechado');
const E422 = errorEnvelope(422, codesWith(422), 'Regra da cobrança (valor, forma, parcelas, terminal) ou a maquininha recusou desfazer');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');

const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };
const write = { 200: ok('Cobrança (a mesma de antes, com a mesma chave)'), 201: ok('Cobrança criada'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['PDV'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  connection: { tags, security, summary: 'Estado da maquininha (TEF)', description: 'Exige caixa: ver. Sem provedor: connected=false, "pronto, aguardando credencial".', response: read },
  list: { tags, security, summary: 'Lista as cobranças no cartão', description: 'Exige caixa: ver. "Só os seus": só dos turnos que a pessoa abriu. Ordem: mais recentes, depois id.', response: read },
  get: { tags, security, params, summary: 'Mostra uma cobrança no cartão', description: 'Exige caixa: ver. Turno alheio com "só os seus" → 403.', response: read },
  summary: {
    tags, security, params: { type: 'object', properties: { shiftId: { type: 'string', format: 'uuid' } } },
    summary: 'Resumo do cartão do turno (fechamento)',
    description: 'Exige caixa: ver. { approved: { debito|credito: { count, amountCents, feeCents? } }, open: { pendente, incerta, desfazendo }, approvedWithoutSale }, '
      + 'calculado no servidor. feeCents só para quem vê a conciliação de cartões. "Só os seus": turno alheio → 404 igual ao inexistente.',
    response: read,
  },
  start: {
    tags, security, summary: 'Cobra no cartão pela maquininha (idempotente)',
    description: 'Corpo { idempotencyKey (16–128), terminalId, shiftId, cartRef, method (debito|credito), installments (1–12; débito 1), amountCents }. '
      + 'A linha nasce pendente ANTES de falar com a maquininha; sem resposta depois de enviar → incerta (consulte antes de cobrar de novo). Exige caixa: criar no próprio turno.',
    response: write,
  },
  check: { tags, security, params, summary: 'Consulta a maquininha', description: 'Pendente ou incerta: pergunta à maquininha pela chave do DZ23 e grava o resultado. Exige caixa: criar.', response: write },
  cancel: {
    tags, security, params, summary: 'Desfaz cobrança sem venda',
    description: 'Corpo { idempotencyKey, reason (10–500) }. Cobrança de venda gravada → 409 (cancele a venda). Repetir não estorna duas vezes. Exige caixa: criar.',
    response: write,
  },
} as const;

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  const businessUnitIds = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  return { scope: { ...scope, businessUnitIds }, actorId: actor.id };
}

/** A ação vale só nos próprios turnos (todas as concessões dela são "só os seus" e não é o dono da empresa). */
function isOwnOnly(actorId: string, access: EffectiveAccess, action: AccessAction): boolean {
  return !decideAccess(actorId, access, { resource: 'pos', action, record: {} }).allowed;
}

export async function registerPosTefRoutes(app: FastifyInstance, dependencies: PosTefPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresTefBackend(app.database) as TefBackend<unknown>);
  const provider = dependencies.provider !== undefined ? dependencies.provider : createCardTerminalProvider(tefEnvOf(app.config.env));
  const service = new TefService({ backend, provider, ...(dependencies.now ? { now: dependencies.now } : {}) });
  const sink = dependencies.audit ?? auditSinkOf(app);
  const requireModule = dependencies.requireModule ?? requirePosModule;
  const accessOf = new WeakMap<FastifyRequest, EffectiveAccess>();

  const accessFirst = (action: 'view' | 'create') => async (request: FastifyRequest) => {
    const session = sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    accessOf.set(request, await requireAccess(request, { resource: 'pos', action }));
    await requireModule(app, session.scope);
  };

  const ownOnlyOf = (request: FastifyRequest, session: Session, action: AccessAction) => {
    const access = accessOf.get(request);
    if (!access) throw new Error('POS_TEF_ACCESS_NOT_RESOLVED');
    return isOwnOnly(session.actorId, access, action);
  };

  const contextOf = (request: FastifyRequest, session: Session): TefActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session,
      ownOnly: ownOnlyOf(request, session, 'create'),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  app.get('/api/pos/v2/tef/connection', { schema: { ...schemas.connection, ...semFiltros() }, preValidation: accessFirst('view') }, async (request) => {
    sessionOf(request, 'workspace:data:read');
    return successResponse({ connection: service.connection() }, request.id);
  });

  app.get('/api/pos/v2/tef/transactions', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const ownerId = ownOnlyOf(request, session, 'view') ? session.actorId : null;
    return successResponse({ items: await service.list(session.scope, { ...exact(query), ownerId }) }, request.id);
  });

  app.get('/api/pos/v2/tef/transactions/:id', { schema: { ...schemas.get, ...documentParams(idParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { id } = idParams.parse(request.params ?? {});
    const ownerId = ownOnlyOf(request, session, 'view') ? session.actorId : null;
    return successResponse({ transaction: await service.get(session.scope, id, ownerId) }, request.id);
  });

  // Correção O8 (P-D7-b): resumo do cartão do turno para o fechamento na tela. "Só os seus": turno alheio → 404 igual ao
  // inexistente; `feeCents` (taxa do adquirente, custo) só para quem vê a conciliação de cartões da empresa.
  app.get('/api/pos/v2/tef/shifts/:shiftId/summary', { schema: { ...schemas.summary, ...semFiltros(), ...documentParams(shiftParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { shiftId } = shiftParams.parse(request.params ?? {});
    const access = accessOf.get(request);
    if (!access) throw new Error('POS_TEF_ACCESS_NOT_RESOLVED');
    const ownerId = ownOnlyOf(request, session, 'view') ? session.actorId : null;
    const summary = await service.shiftSummaryFor(session.scope, shiftId, ownerId);
    return successResponse({ summary: summaryView(summary, seesCardFee(session.actorId, access)) }, request.id);
  });

  app.post('/api/pos/v2/tef/transactions', { schema: schemas.start, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey, ...body } = startBody.parse(request.body);
    const result = await service.start(contextOf(request, session), body, idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  app.post('/api/pos/v2/tef/transactions/:id/check', { schema: schemas.check, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    emptyBody.parse(request.body ?? {});
    return successResponse(await service.check(contextOf(request, session), id), request.id);
  });

  app.post('/api/pos/v2/tef/transactions/:id/cancel', { schema: schemas.cancel, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = cancelBody.parse(request.body);
    return successResponse(await service.cancel(contextOf(request, session), id, body), request.id);
  });
}

/** Correção O8 (P-D7-b): a taxa do cartão é custo — só quem vê a conciliação de cartões da empresa inteira a recebe. */
function seesCardFee(actorId: string, access: EffectiveAccess): boolean {
  return decideAccess(actorId, access, { resource: 'reconciliation', action: 'view', record: {} }).allowed;
}

type CardSummaryLine = { count: number; amountCents: number; feeCents?: number };

/** Resumo como a tela recebe: sem `feeCents` para quem não vê custo (nem zero: a chave não vai). */
function summaryView(summary: ShiftCardSummary, withFee: boolean): Omit<ShiftCardSummary, 'approved'> & { approved: Record<keyof ShiftCardSummary['approved'], CardSummaryLine> } {
  const line = (value: ShiftCardSummary['approved'][keyof ShiftCardSummary['approved']]): CardSummaryLine =>
    (withFee ? { count: value.count, amountCents: value.amountCents, feeCents: value.feeCents } : { count: value.count, amountCents: value.amountCents });
  return {
    approved: { debito: line(summary.approved.debito), credito: line(summary.approved.credito) },
    open: { ...summary.open },
    approvedWithoutSale: summary.approvedWithoutSale,
  };
}

/** Opcional exato: tira as chaves `undefined`. */
function exact<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}
