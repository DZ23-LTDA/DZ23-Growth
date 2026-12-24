import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { fiscalActorNames } from '../fiscal/actor-names.js';
import { CompanyTaxRulesService, postgresCompanyTaxRulesBackend } from '../fiscal/tax-rules/index.js';
import { userDisplayNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalActorNameResolver } from '../fiscal/actor-names.js';
import type { CompanyTaxRuleView, CompanyTaxRulesBackend, CompanyTaxRulesScope } from '../fiscal/tax-rules/index.js';

/**
 * F4-C1 + I5 (lacuna de servidor da tela de Configurações fiscais): regras tributárias da empresa com a fonte e quem validou,
 * e as regras `pendente_fonte` com a explicação.
 *
 *   GET  /api/fiscal/v2/tax-rules                      fiscal_setup: ver      { companyRules, pendingSource }
 *   POST /api/fiscal/v2/tax-rules/:ruleId/validate     fiscal_setup: editar   { expectedVersion } — o contador valida (versão nova)
 *
 * Ordem (padrão F2/F3/F4): sessão (401) → empresa da sessão → RBAC → perfil (403 ACCESS_*) no `preValidation`, antes do corpo →
 * zod estrito (400) → serviço com a trilha `fiscal_rule.version.validate` na mesma transação. Inventário: `f4-regras-fiscais`.
 */
export type FiscalRulesPluginDependencies = {
  /** Padrão: Postgres. App de teste: `inMemoryCompanyTaxRulesBackend(clock)`. */
  backend?: CompanyTaxRulesBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, validar é recusado (503). */
  audit?: AuditSink;
  /** FIX-O8 (item 15): nome de exibição de quem validou (o mesmo resolvedor da linha do tempo da nota; nunca e-mail). Padrão: perfis dos usuários. */
  actorNames?: FiscalActorNameResolver;
};

/** Regra com o nome de quem validou (só acrescenta o campo; `source.validatedBy` continua). */
export type CompanyTaxRuleWithName = CompanyTaxRuleView & { validatedByName: string | null };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const ruleParams = z.object({ ruleId: UUID }).strict();
const listQuery = z.object({}).strict();
const validateBody = z.object({ expectedVersion: z.number().int().min(1) }).strict();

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

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido fora do formato');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED; ACCESS_OWN_ONLY para "só os seus": a configuração é da empresa inteira)');
const E409 = errorEnvelope(409, ['TAX_RULE_VERSION_CONFLICT'], 'A regra mudou enquanto a pessoa validava; recarregue');
const E422 = errorEnvelope(422, ['TAX_RULE_INVALID'], 'Regra não encontrada, oficial (não precisa) ou pendente de fonte (não vira válida sem ato)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];

const schemas = {
  list: {
    tags, security, summary: 'Regras tributárias da empresa (fonte e quem validou) e as regras pendentes de ato oficial',
    description: 'Versões correntes: companyRules (regras da empresa com source, validatedBy, explanation e awaitingValidation) e pendingSource (regras do '
      + 'catálogo e da empresa sem ato oficial publicado — o cálculo recusa — com a explicação). Exige configurações fiscais: ver.',
    response: { 200: ok('{ companyRules, pendingSource }'), 400: E400, 401: E401, 403: E403 },
  },
  validate: {
    tags, security, params: { type: 'object', properties: { ruleId: { type: 'string', format: 'uuid' } } },
    summary: 'O contador valida uma regra configurada pela empresa (grava versão nova com quem validou)',
    description: 'Corpo { expectedVersion }. Só regra configurada_empresa. Versão diferente → 409 TAX_RULE_VERSION_CONFLICT. Exige configurações fiscais: editar.',
    response: { 200: ok('A mesma validação de antes'), 201: ok('{ rule } versão nova validada'), 400: E400, 401: E401, 403: E403, 409: E409, 422: E422, 503: E503 },
  },
} as const;

type Session = { scope: CompanyTaxRulesScope; actorId: string };

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

const accessFirst = (action: Extract<AccessAction, 'view' | 'edit'>) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireCompanyWideAccess(request, { resource: 'fiscal_setup', action }); // FIX-O9: configuração não tem dono
};

export async function registerFiscalRulesRoutes(app: FastifyInstance, dependencies: FiscalRulesPluginDependencies = {}): Promise<void> {
  const service = new CompanyTaxRulesService(dependencies.backend ?? (postgresCompanyTaxRulesBackend(app.database) as CompanyTaxRulesBackend<unknown>));
  const sink = dependencies.audit ?? auditSinkOf(app);
  const actorNames: FiscalActorNameResolver = dependencies.actorNames
    ?? (async (ids) => userDisplayNameResolver(app.hasDecorator('users') ? app.users : undefined)(ids));
  const withNames = async (rules: CompanyTaxRuleView[]): Promise<CompanyTaxRuleWithName[]> => {
    const nameOf = await fiscalActorNames(actorNames, rules.flatMap((rule) => (rule.source.validatedBy ? [{ actorId: rule.source.validatedBy }] : [])));
    return rules.map((rule) => ({ ...rule, validatedByName: rule.source.validatedBy ? nameOf({ actorId: rule.source.validatedBy }) : null }));
  };

  app.get('/api/fiscal/v2/tax-rules', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    listQuery.parse(request.query ?? {});
    const list = await service.list(session.scope);
    return successResponse({ companyRules: await withNames(list.companyRules), pendingSource: await withNames(list.pendingSource) }, request.id);
  });

  app.post('/api/fiscal/v2/tax-rules/:ruleId/validate', { schema: schemas.validate, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { ruleId } = ruleParams.parse(request.params ?? {});
    const body = validateBody.parse(request.body ?? {});
    const hook = auditHook(request, sink);
    const result = await service.validate({
      ...session,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    }, ruleId, { expectedVersion: body.expectedVersion });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ rule: (await withNames([result.rule]))[0] }, request.id));
  });
}
