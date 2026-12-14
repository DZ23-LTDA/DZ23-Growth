import { z } from 'zod';

import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { TERMINAL_ERROR_CODES, TerminalService, postgresTerminalBackend, terminalErrorStatus } from '../pos/terminals/index.js';
import { requirePosModule } from '../routes/pos/pos-module.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { TerminalActorContext, TerminalBackend, TerminalScope } from '../pos/terminals/index.js';

/**
 * F5-D1: API dos terminais do PDV (ADR-0008 §2.1).
 *
 *   GET   /api/pos/v2/terminals        caixa: ver       terminais da empresa (das unidades da sessão), ordem total
 *   POST  /api/pos/v2/terminals        caixa: aprovar   idempotente (idempotencyKey 16–128); código único na empresa
 *   PATCH /api/pos/v2/terminals/:id    caixa: aprovar   nome, estabelecimento, depósito padrão, ativo; outra empresa → 404
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa ativa da sessão → RBAC `workspace:data:read|write` → perfil
 * (403 ACCESS_*; aprovar exige a empresa inteira) → módulo PDV ligado — tudo no `preValidation`, antes de ler o corpo e de
 * qualquer leitura que revele existência — → zod (400) → serviço numa transação da empresa com a trilha na mesma
 * transação → `successResponse`.
 *
 * Inventário de acesso: fragmento `f5-pdv-terminais`. Junção: `app.ts` chama `registerPosTerminalRoutes(app)` depois de
 * `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export type PosTerminalPluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). App de teste: `inMemoryTerminalBackend()`. */
  backend?: TerminalBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** Módulo PDV ligado na empresa e na licença. Padrão: `requirePosModule`. */
  requireModule?: (app: FastifyInstance, scope: TerminalScope) => Promise<void>;
};

type Session = { scope: TerminalScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400). Regras do cadastro voltam do serviço como 4xx.
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const idParams = z.object({ id: UUID }).strict();
const createBody = z.object({
  idempotencyKey: z.string().trim().min(16).max(128),
  name: z.string().max(200),
  code: z.string().max(80),
  businessUnitId: UUID.nullable().optional(),
  establishmentId: UUID.nullable().optional(),
  defaultLocationId: UUID.nullable().optional(),
}).strict();
const updateBody = z.object({
  name: z.string().max(200).optional(),
  establishmentId: UUID.nullable().optional(),
  defaultLocationId: UUID.nullable().optional(),
  active: z.boolean().optional(),
}).strict();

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
        properties: {
          code: { type: 'string', enum: [...codes] },
          message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
        },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => TERMINAL_ERROR_CODES.filter((code) => terminalErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido inválido (campo fora do formato, campo desconhecido ou nada para alterar)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'MODULE_DISABLED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY) ou o módulo PDV está desligado');
const E404 = errorEnvelope(404, codesWith(404), 'Terminal não encontrado nesta empresa');
const E409 = errorEnvelope(409, codesWith(409), 'Conflito com o que já está gravado (código repetido, chave reusada, turno aberto)');
const E422 = errorEnvelope(422, codesWith(422), 'Regra do cadastro (nome, código, código reservado, unidade, estabelecimento)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');

const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403 };
const write = { 200: ok('Registro gravado (ou o mesmo de antes, com a mesma chave)'), 201: ok('Registro criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['PDV'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  list: { tags, security, summary: 'Lista os terminais do PDV da empresa', description: 'Exige caixa: ver. Ordem: sem unidade primeiro, depois unidade, código e id.', response: read },
  create: {
    tags, security, summary: 'Cadastra terminal do PDV (idempotente)',
    description: 'Corpo { idempotencyKey (16–128), name, code (único na empresa; CAIXA-1… é reservado ao Caixa 1 do sistema), businessUnitId?, '
      + 'establishmentId?, defaultLocationId? }. Exige caixa: aprovar (empresa inteira).',
    response: write,
  },
  update: {
    tags, security, params, summary: 'Altera terminal do PDV',
    description: 'Nome, estabelecimento, depósito padrão e ativo. Unidade e código não mudam. Terminal com turno aberto não desativa (409). '
      + 'Exige caixa: aprovar (empresa inteira).',
    response: write,
  },
} as const;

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

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerPosTerminalRoutes(app: FastifyInstance, dependencies: PosTerminalPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresTerminalBackend(app.database) as TerminalBackend<unknown>);
  const service = new TerminalService(backend);
  const sink = dependencies.audit ?? auditSinkOf(app);
  const requireModule = dependencies.requireModule ?? requirePosModule;

  /** Barreiras antes do corpo: sessão → empresa → RBAC → perfil → módulo. */
  const accessFirst = (action: 'view' | 'approve') => async (request: FastifyRequest) => {
    const session = sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    if (action === 'view') await requireAccess(request, { resource: 'pos', action });
    else await requireCompanyWideAccess(request, { resource: 'pos', action });
    await requireModule(app, session.scope);
  };

  const contextOf = (request: FastifyRequest, session: Session): TerminalActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  app.get('/api/pos/v2/terminals', { schema: schemas.list, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ items: await service.list(session.scope) }, request.id);
  });

  app.post('/api/pos/v2/terminals', { schema: schemas.create, preValidation: accessFirst('approve') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey, ...body } = createBody.parse(request.body);
    const result = await service.create(contextOf(request, session), exact(body), idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ terminal: result.terminal, replayed: result.replayed }, request.id));
  });

  app.patch('/api/pos/v2/terminals/:id', { schema: schemas.update, preValidation: accessFirst('approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = updateBody.parse(request.body ?? {});
    return successResponse({ terminal: await service.update(contextOf(request, session), id, exact(body)) }, request.id);
  });
}

/** Opcional exato: tira as chaves `undefined` (o domínio distingue ausente de `null`). */
function exact<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}
