import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess, requireAnyAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { SHIFT_CLOSING_METHODS, SHIFT_ERROR_CODES, ShiftService, postgresShiftBackend, shiftErrorStatus } from '../pos/shifts/index.js';
import { requirePosModule } from '../routes/pos/pos-module.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { SaleFiscalBlock } from '../sales/sale-price.port.js';
import type { PosActorContext, ShiftBackend, ShiftCloseGuard, ShiftScope } from '../pos/shifts/index.js';

/**
 * F5-D2: API nova do turno do PDV (ADR-0008 §2.2–§2.4, §2.9), tudo em centavos inteiros.
 *
 *   POST /api/pos/v2/shifts                          caixa: criar    abre turno no terminal (idempotente)
 *   GET  /api/pos/v2/shifts/current?terminalId=      caixa: ver      turno aberto/em fechamento do terminal ("só os seus": o próprio ou nenhum)
 *   GET  /api/pos/v2/shifts/:id                      caixa: ver      turno + fechamento vigente + hashes de reabrir/aceitar divergência
 *   GET  /api/pos/v2/shifts/:id/history              caixa: ver      eventos e TODOS os fechamentos numerados
 *   GET  /api/pos/v2/shifts/:id/closing-preview      caixa: editar ou aprovar   esperado por forma (cego: sem valores), previewHash, guarda
 *   POST /api/pos/v2/shifts/:id/cash-movements       caixa: criar    sangria/suprimento (idempotente)
 *   POST /api/pos/v2/shifts/:id/start-closing        caixa: editar   aberto → fechando
 *   POST /api/pos/v2/shifts/:id/cancel-closing       caixa: editar   fechando → aberto
 *   POST /api/pos/v2/shifts/:id/close                caixa: editar   fechar por forma com previewHash
 *   POST /api/pos/v2/shifts/:id/accept-divergence    caixa: aprovar (empresa inteira)  evento divergencia_aceita
 *   POST /api/pos/v2/shifts/:id/reopen               caixa: aprovar (empresa inteira)  só o último turno do terminal
 *   POST /api/pos/v2/shifts/:id/force-close          caixa: aprovar (empresa inteira)  fechar mesmo com aparelho pendente
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa ativa → RBAC `workspace:data:read|write` → perfil (403 ACCESS_*;
 * aprovar exige a empresa inteira) → módulo PDV ligado — tudo no `preValidation`, antes do corpo e de qualquer leitura
 * que revele existência — → zod (400) → serviço numa transação da empresa, com a trilha na mesma transação.
 * "Só os seus" (operador de caixa, vendedor): turno de outro operador → 404 POS_SHIFT_NOT_FOUND, igual ao inexistente
 * (ADR-0008 §5), conferido DENTRO da trava do turno. Turno de outra empresa → 404.
 *
 * Inventário de acesso: fragmento `f5-pdv-turno`. Junção: `app.ts` chama `registerPosV2Routes(app, posV2)` depois de
 * `registerAccessControl` e de `registerAuditTrailRoutes`. A D3 acrescenta as rotas de venda em `plugins/pos-v2-sales.ts`.
 */
export type PosV2PluginDependencies = {
  /** Padrão: Postgres (`app.database`). App de teste: `inMemoryShiftBackend()`. */
  backend?: ShiftBackend<unknown>;
  /** Guarda de pendência offline (padrão: sempre libera; a D6 liga a real). */
  guard?: ShiftCloseGuard<unknown>;
  now?: () => Date;
  /** R27: o que impede a nota do caixa hoje. Padrão: a ponte do caixa com Vendas (`app.posSales`). */
  fiscalReadiness?: (scope: ShiftScope) => Promise<SaleFiscalBlock | null>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** Módulo PDV ligado na empresa e na licença. Padrão: `requirePosModule`. */
  requireModule?: (app: FastifyInstance, scope: ShiftScope) => Promise<void>;
};

type Session = { scope: ShiftScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400). Regras do turno voltam do serviço como 4xx.
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const KEY = z.string().trim().min(16).max(128);
const CENTS = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const HASH = z.string().regex(/^[0-9a-f]{64}$/u, 'Use o previewHash devolvido pela prévia.');
const REASON = z.string().max(500);
const idParams = z.object({ id: UUID }).strict();
const currentQuery = z.object({ terminalId: UUID });
const informed = z.array(z.object({ method: z.enum(SHIFT_CLOSING_METHODS), informedCents: CENTS, justification: z.string().max(500).optional() }).strict()).min(1).max(SHIFT_CLOSING_METHODS.length);
const openBody = z.object({ idempotencyKey: KEY, terminalId: UUID, initialAmountCents: CENTS, operator: z.string().trim().min(1).max(160),
  /** R27: a pessoa viu que as notas do caixa não estão saindo e quer abrir assim mesmo. */
  acknowledgeFiscalBlock: z.object({ readinessHash: HASH }).strict().optional() }).strict();
const keyBody = z.object({ idempotencyKey: KEY }).strict();
const movementBody = z.object({ idempotencyKey: KEY, type: z.enum(['sangria', 'suprimento']), amountCents: CENTS, reason: z.string().trim().min(1).max(500) }).strict();
const closeBody = z.object({ idempotencyKey: KEY, previewHash: HASH, informed }).strict();
const approvalBody = z.object({ idempotencyKey: KEY, previewHash: HASH, reason: REASON }).strict();
const forceBody = z.object({ idempotencyKey: KEY, previewHash: HASH, reason: REASON, informed }).strict();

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

const codesWith = (status: number) => SHIFT_ERROR_CODES.filter((code) => shiftErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'MODULE_DISABLED'],
  'O perfil de acesso não permite a ação (ACCESS_ACTION_DENIED; aprovar exige a empresa inteira: ACCESS_OWN_ONLY) ou o módulo PDV está desligado');
const E404 = errorEnvelope(404, codesWith(404), 'Turno ou terminal não encontrado nesta empresa (ou turno de outro operador, para quem vê só os seus)');
const E409 = errorEnvelope(409, codesWith(409), 'Conflito com o estado do caixa (já aberto, em fechamento, fechado, prévia velha, chave reusada, sangria acima do disponível)');
const E422 = errorEnvelope(422, codesWith(422), 'Regra do fechamento (justificativa, contagem incompleta, motivo, valores)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409 };
const write = { 200: ok('Gravado (ou o mesmo de antes, com a mesma chave)'), 201: ok('Turno aberto'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['PDV'];
const SUMMARY_DOC = 'shift.summary = { salesCount (não canceladas), canceledCount, totalSoldCents (só as não canceladas), averageTicketCents (meio para o par) }, inteiros calculados no servidor.';
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const doc = <R extends typeof read | typeof write>(summary: string, description: string, response: R, withParams = true) =>
  ({ tags, security, summary, description, response, ...(withParams ? { params } : {}) }) as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  const businessUnitIds = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  return { scope: { ...scope, businessUnitIds }, actorId: actor.id };
}

/** A ação vale só nos próprios turnos (todas as concessões que a dão são "só os seus" e não é o dono da empresa). */
function ownOnly(request: FastifyRequest, access: EffectiveAccess, actions: readonly AccessAction[]): boolean {
  return !actions.some((action) => decideAccess(request.actor?.id ?? '', access, { resource: 'pos', action, record: {} }).allowed);
}

type Gate = { actions: readonly AccessAction[]; companyWide?: boolean; permission: Permission };

export async function registerPosV2Routes(app: FastifyInstance, dependencies: PosV2PluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresShiftBackend(app.database) as ShiftBackend<unknown>);
  const service = new ShiftService(backend, {
    ...(dependencies.guard ? { guard: dependencies.guard } : {}),
    ...(dependencies.now ? { now: dependencies.now } : {}),
    fiscalReadiness: dependencies.fiscalReadiness ?? ((scope) => app.posSales.fiscalReadiness(scope)),
  });
  const sink = dependencies.audit ?? auditSinkOf(app);
  const requireModule = dependencies.requireModule ?? requirePosModule;
  const ownership = new WeakMap<FastifyRequest, boolean>();

  /** Barreiras antes do corpo: sessão → empresa → RBAC → perfil → módulo. */
  const accessFirst = (gate: Gate) => async (request: FastifyRequest) => {
    const session = sessionOf(request, gate.permission);
    const target = { resource: 'pos' as const, action: gate.actions[0]! };
    const access = gate.companyWide
      ? await requireCompanyWideAccess(request, target)
      : gate.actions.length > 1
        ? await requireAnyAccess(request, gate.actions.map((action) => ({ resource: 'pos' as const, action })))
        : await requireAccess(request, target);
    ownership.set(request, gate.companyWide ? false : ownOnly(request, access, gate.actions));
    await requireModule(app, session.scope);
  };

  const contextOf = (request: FastifyRequest, permission: Permission): PosActorContext => {
    const session = sessionOf(request, permission);
    const hook = auditHook(request, sink);
    return {
      ...session,
      ownerOnly: ownership.get(request) ?? true,
      foreignShift: 'not_found',
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  const view: Gate = { actions: ['view'], permission: 'workspace:data:read' };
  const create: Gate = { actions: ['create'], permission: 'workspace:data:write' };
  const edit: Gate = { actions: ['edit'], permission: 'workspace:data:write' };
  const preview: Gate = { actions: ['edit', 'approve'], permission: 'workspace:data:read' };
  const approve: Gate = { actions: ['approve'], companyWide: true, permission: 'workspace:data:write' };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;

  app.post('/api/pos/v2/shifts', { schema: doc('Abre turno no terminal do PDV (idempotente)',
    'Corpo { idempotencyKey (16–128), terminalId, initialAmountCents, operator, acknowledgeFiscalBlock? }. Exige caixa: criar. Terminal com turno aberto ou em fechamento → 409 POS_SHIFT_ALREADY_OPEN. Notas do caixa travadas → 409 POS_SHIFT_FISCAL_NOT_READY com os motivos e o readinessHash; repita com acknowledgeFiscalBlock { readinessHash } para abrir ciente.', write, false),
  preValidation: accessFirst(create) }, async (request, reply) => {
    const { idempotencyKey, ...body } = openBody.parse(request.body);
    const result = await service.open(contextOf(request, create.permission), body, idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  // Correção O8 (P-D7-a): as duas leituras trazem `shift.summary` = { salesCount, canceledCount, totalSoldCents, averageTicketCents }.
  app.get('/api/pos/v2/shifts/current', { schema: doc('Turno aberto do terminal',
    `Query terminalId. Exige caixa: ver. "Só os seus": o turno de outro operador volta como nenhum (null). ${SUMMARY_DOC}`, read, false),
    preValidation: accessFirst(view) }, async (request) => {
    const { terminalId } = currentQuery.parse(request.query ?? {});
    return successResponse({ shift: await service.current(contextOf(request, view.permission), terminalId) }, request.id);
  });

  app.get('/api/pos/v2/shifts/:id', { schema: doc('Turno, fechamento vigente e prévias de aprovação', `Exige caixa: ver. ${SUMMARY_DOC}`, read), preValidation: accessFirst(view) }, async (request) =>
    successResponse(await service.get(contextOf(request, view.permission), idOf(request)), request.id));

  app.get('/api/pos/v2/shifts/:id/history', { schema: doc('Histórico do turno', 'Eventos em ordem e todos os fechamentos numerados (os que deixaram de valer também). Exige caixa: ver.', read),
    preValidation: accessFirst(view) }, async (request) => successResponse(await service.history(contextOf(request, view.permission), idOf(request)), request.id));

  app.get('/api/pos/v2/shifts/:id/closing-preview', { schema: doc('Prévia do fechamento por forma',
    'Esperado por forma em centavos (fechamento cego: sem valores), previewHash, o que a guarda de pendência acusou e o hash de forçar. Exige caixa: editar ou aprovar.', read),
  preValidation: accessFirst(preview) }, async (request) => successResponse(await service.closingPreview(contextOf(request, preview.permission), idOf(request)), request.id));

  app.post('/api/pos/v2/shifts/:id/cash-movements', { schema: doc('Sangria ou suprimento (idempotente)',
    'Corpo { idempotencyKey, type: sangria|suprimento, amountCents, reason }. Exige caixa: criar. Sangria acima do dinheiro esperado → 409 POS_CASH_INSUFFICIENT.', write),
  preValidation: accessFirst(create) }, async (request) => {
    const { idempotencyKey, ...body } = movementBody.parse(request.body);
    return successResponse(await service.cashMovement(contextOf(request, create.permission), idOf(request), body, idempotencyKey), request.id);
  });

  app.post('/api/pos/v2/shifts/:id/start-closing', { schema: doc('Inicia o fechamento (aberto → fechando)', 'Corpo { idempotencyKey }. Exige caixa: editar.', write),
    preValidation: accessFirst(edit) }, async (request) => {
    const { idempotencyKey } = keyBody.parse(request.body ?? {});
    return successResponse(await service.startClosing(contextOf(request, edit.permission), idOf(request), idempotencyKey), request.id);
  });

  app.post('/api/pos/v2/shifts/:id/cancel-closing', { schema: doc('Cancela o fechamento (fechando → aberto)', 'Corpo { idempotencyKey }. Exige caixa: editar.', write),
    preValidation: accessFirst(edit) }, async (request) => {
    const { idempotencyKey } = keyBody.parse(request.body ?? {});
    return successResponse(await service.cancelClosing(contextOf(request, edit.permission), idOf(request), idempotencyKey), request.id);
  });

  app.post('/api/pos/v2/shifts/:id/close', { schema: doc('Fecha o turno por forma de pagamento',
    'Corpo { idempotencyKey, previewHash, informed: [{ method, informedCents, justification? }] }. Exige caixa: editar. Diferença sem justificativa → 422; prévia velha → 409.', write),
  preValidation: accessFirst(edit) }, async (request) => {
    const body = closeBody.parse(request.body);
    return successResponse(await service.close(contextOf(request, edit.permission), idOf(request), body), request.id);
  });

  app.post('/api/pos/v2/shifts/:id/accept-divergence', { schema: doc('Aceita a divergência do fechamento vigente',
    'Corpo { idempotencyKey, previewHash, reason (10–500) }. Exige caixa: aprovar (empresa inteira). Estado e números não mudam.', write),
  preValidation: accessFirst(approve) }, async (request) => {
    const body = approvalBody.parse(request.body);
    return successResponse(await service.acceptDivergence(contextOf(request, approve.permission), idOf(request), body), request.id);
  });

  app.post('/api/pos/v2/shifts/:id/reopen', { schema: doc('Reabre o último turno do terminal',
    'Corpo { idempotencyKey, previewHash, reason (10–500) }. Exige caixa: aprovar (empresa inteira). O fechamento anterior fica no histórico.', write),
  preValidation: accessFirst(approve) }, async (request) => {
    const body = approvalBody.parse(request.body);
    return successResponse(await service.reopen(contextOf(request, approve.permission), idOf(request), body), request.id);
  });

  app.post('/api/pos/v2/shifts/:id/force-close', { schema: doc('Força o fechamento com aprovação',
    'Corpo { idempotencyKey, previewHash (forceClosePreviewHash da prévia), reason (10–500), informed }. Exige caixa: aprovar (empresa inteira).', write),
  preValidation: accessFirst(approve) }, async (request) => {
    const body = forceBody.parse(request.body);
    return successResponse(await service.forceClose(contextOf(request, approve.permission), idOf(request), body), request.id);
  });
}
