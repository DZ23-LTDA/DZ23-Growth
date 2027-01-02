import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { AccessDeniedError, accessDeniedMessage, requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { EstablishmentError, EstablishmentService, postgresEstablishmentBackend } from '../establishments/index.js';
import { fiscalActorNames } from '../fiscal/actor-names.js';
import { AutoIssuePendingsService } from '../fiscal/origins/auto-issue.pendings.js';
import { postgresAutoIssueBackend } from '../fiscal/origins/auto-issue.repository.js';
import {
  AUTO_ISSUE_ERROR_CODES,
  AUTO_ISSUE_MODELS,
  AUTO_ISSUE_PENDING_STATUSES,
  AUTO_ISSUE_TRIGGERS,
  autoIssueErrorStatus,
} from '../fiscal/origins/auto-issue.types.js';
import { StandingApprovalService } from '../fiscal/origins/standing-approval.service.js';
import { postgresStoreNoticeReader } from '../fiscal/payment-integration/store-notice.js';
import { userDisplayNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalActorNameResolver } from '../fiscal/actor-names.js';
import type { FiscalScope } from '../fiscal/issuance/fiscal-document.types.js';
import type { AutoIssueBackend } from '../fiscal/origins/auto-issue.repository.js';
import type { AutoIssueAuditEvent } from '../fiscal/origins/auto-issue.types.js';
import type { StoreNoticeReader } from '../fiscal/payment-integration/store-notice.js';
import type { AutoIssuePendingView } from '../fiscal/origins/auto-issue.pendings.js';
import type { AutoIssueActorContext, AutoIssueEstablishmentLookup, AutoIssueSettingsView } from '../fiscal/origins/standing-approval.service.js';

/**
 * F4-H2 (REQ-F4-051): emissão automática ao receber, ligada pelo dono — configuração por estabelecimento e pendências.
 *
 *   GET  /api/fiscal/v2/auto-issue/:establishmentId            fiscal_setup: ver      configuração, autorização vigente, pendências abertas
 *   POST /api/fiscal/v2/auto-issue/:establishmentId/preview    fiscal_setup: aprovar  { trigger, models } → texto + previewHash
 *   POST /api/fiscal/v2/auto-issue/:establishmentId/enable     fiscal_setup: aprovar  { trigger, models, previewHash, confirm: true, idempotencyKey }
 *   POST /api/fiscal/v2/auto-issue/:establishmentId/disable    fiscal_setup: editar   {} — revoga a autorização na hora
 *   GET  /api/fiscal/v2/auto-issue/pendings                    notas fiscais: ver     ?status=&establishmentId=&limit=
 *   POST /api/fiscal/v2/auto-issue/pendings/:id/resolve        notas fiscais: editar  { resolution }
 *
 * Ordem (padrão F2/F3/F4): sessão (401) → empresa da sessão → RBAC `workspace:data:read|write` → perfil (403 ACCESS_*) — tudo
 * no `preValidation`, antes de ler o corpo — → zod estrito (400) → serviço com a trilha na mesma transação → `successResponse`.
 * Pendência é da empresa (não tem dono de venda): perfil com `fiscal` só dos seus não vê a lista (vazia, `restricted: true`) nem
 * resolve (403 ACCESS_OWN_ONLY) — falha fechada. Inventário: fragmento `f4-emissao-automatica`.
 */
export type FiscalAutoIssuePluginDependencies = {
  /** Padrão: Postgres (dz23_app no escopo da empresa). App de teste: `inMemoryAutoIssueBackend()`. */
  backend?: AutoIssueBackend<unknown>;
  /** Estabelecimento da empresa (nome, CNPJ, ativo). Padrão: estabelecimentos do Postgres (A3). */
  establishments?: AutoIssueEstablishmentLookup;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** Aviso do pagamento integrado para a loja. Padrão: Postgres; com `backend` injetado (app de teste) e sem este, nenhum aviso. */
  paymentNotices?: StoreNoticeReader;
  /** FIX-O8 (item 15): nome de exibição de quem agiu (o mesmo resolvedor da linha do tempo da nota; nunca e-mail). */
  actorNames?: FiscalActorNameResolver;
};

/** Settings com o nome de quem ligou e de quem aprovou (só acrescenta campos; os ids continuam). */
export type AutoIssueSettingsWithNames = AutoIssueSettingsView & {
  enabledByName: string | null;
  approval: (NonNullable<AutoIssueSettingsView['approval']> & { approvedByName: string | null }) | null;
};
export type AutoIssuePendingWithNames = AutoIssuePendingView & { createdByName: string | null; resolvedByName: string | null };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const KEY = z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9._:-]+$/u);
const scopeFields = { trigger: z.enum(AUTO_ISSUE_TRIGGERS), models: z.array(z.enum(AUTO_ISSUE_MODELS)).min(1).max(AUTO_ISSUE_MODELS.length) };
const establishmentParams = z.object({ establishmentId: UUID }).strict();
const pendingParams = z.object({ id: UUID }).strict();
const previewBody = z.object(scopeFields).strict();
const enableBody = z.object({ ...scopeFields, previewHash: z.string().regex(/^[0-9a-f]{64}$/u), confirm: z.boolean(), idempotencyKey: KEY }).strict();
const disableBody = z.object({}).strict();
const pendingsQuery = z.object({
  status: z.enum(AUTO_ISSUE_PENDING_STATUSES).optional(), establishmentId: UUID.optional(), limit: z.coerce.number().int().min(1).max(200).optional(),
}).strict();
const resolveBody = z.object({ resolution: z.string().trim().min(3).max(500) }).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (só descreve; quem valida é o zod, depois do acesso)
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
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => AUTO_ISSUE_ERROR_CODES.filter((code) => autoIssueErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido fora do formato (campo desconhecido, modelo ou momento inválido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, codesWith(404), 'Estabelecimento ou pendência não encontrado nesta empresa');
const E409 = errorEnvelope(409, codesWith(409), 'Prévia velha, chave reusada, estabelecimento desativado, configuração mudou ou pendência já resolvida');
const E422 = errorEnvelope(422, codesWith(422), 'Falta a confirmação expressa do dono');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const establishmentSchema = { type: 'object', properties: { establishmentId: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  view: {
    tags, security, params: establishmentSchema, summary: 'Emissão automática do estabelecimento (configuração e autorização vigente)',
    description: 'Ligada ou não, momento (ao_receber | ao_confirmar_venda), modelos, desde quando, quem ligou, o texto que o dono confirmou e as pendências '
      + 'abertas. Padrão: desligada. Exige configurações fiscais: ver.',
    response: { 200: ok('{ settings, paymentNotices }: o aviso do estado sobre cartão e Pix ligados ao sistema, com a fonte; vazio quando não há'), 400: E400, 401: E401, 403: E403, 404: E404 },
  },
  preview: {
    tags, security, params: establishmentSchema, summary: 'Prévia de ligar a emissão automática (texto para o dono e previewHash)',
    description: 'Corpo { trigger (ao_receber | ao_confirmar_venda), models (nfe, nfse ou nfse_nacional; só um tipo de NFS-e) }. Devolve o texto exato '
      + 'que o dono lê, o previewHash, a configuração atual e se confirmar substitui a autorização vigente. Nada é gravado. Exige configurações fiscais: aprovar.',
    response: { 200: ok('{ preview }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409 },
  },
  enable: {
    tags, security, params: establishmentSchema, summary: 'Liga a emissão automática (autorização permanente com a confirmação do dono)',
    description: 'Corpo { trigger, models, previewHash (da prévia), confirm: true, idempotencyKey (16–128) }. Grava a autorização permanente (só-inserção) e '
      + 'liga; ligada com outro escopo, a autorização anterior é revogada. Prévia diferente → 409 FISCAL_PREVIEW_STALE; sem confirm → 422. Só emite o que '
      + 'for registrado depois. Exige configurações fiscais: aprovar.',
    response: { 200: ok('A mesma configuração de antes (mesma chave ou já ligada assim)'), 201: ok('{ settings } ligada'), 400: E400, 401: E401, 403: E403,
      404: E404, 409: E409, 422: E422, 503: E503 },
  },
  disable: {
    tags, security, params: establishmentSchema, summary: 'Desliga a emissão automática (revoga a autorização na hora)',
    description: 'Corpo {}. Idempotente. Exige configurações fiscais: editar.',
    response: { 200: ok('{ settings } desligada'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
  },
  pendings: {
    tags, security, summary: 'Pendências da emissão automática ("Nota não emitida automaticamente: <motivo>")',
    description: 'Query status? (aberta | resolvida), establishmentId?, limit? (1–200, padrão 50). Mais nova primeiro. Perfil com notas fiscais só dos seus: '
      + 'lista vazia com count 0 e restricted: true. count = total com os mesmos filtros (além do limit). delayedSince = desde quando a emissão ligada está parada há mais de 30 minutos, ou null. Exige notas fiscais: ver.',
    response: { 200: ok('{ items, count, restricted, delayedSince }'), 400: E400, 401: E401, 403: E403 },
  },
  resolve: {
    tags, security, params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
    summary: 'Marca a pendência da emissão automática como resolvida', description: 'Corpo { resolution (3–500: o que foi feito) }. Exige notas fiscais: editar.',
    response: { 200: ok('{ pending }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

type Session = { scope: FiscalScope; actorId: string };

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

const accessFirst = (resource: Extract<AccessResource, 'fiscal' | 'fiscal_setup'>, action: Extract<AccessAction, 'view' | 'edit' | 'approve'>) =>
  async (request: FastifyRequest) => {
    sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    // FIX-O9: a configuração (fiscal_setup) é da empresa inteira — "só os seus" recusa.
    await (resource === 'fiscal_setup' ? requireCompanyWideAccess : requireAccess)(request, { resource, action });
  };

/**
 * `fiscal` só dos seus (todas as concessões da ação com ownOnly). O dono nunca. Sem empresa na sessão (`AccessContextError`, o único erro
 * esperado): true (falha fechada). Qualquer outro erro (banco, serviço) PROPAGA: 500 com log, nunca um "só os seus" mudo (FIX-O8 item 12).
 */
async function ownOnlyFiscal(request: FastifyRequest, action: AccessAction): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return false;
    const grants = access.grants.filter((grant) => grant.resource === 'fiscal' && grant.actions.includes(action));
    return grants.length === 0 || grants.every((grant) => grant.ownOnly === true);
  } catch (error) {
    if (error instanceof AccessContextError) return true;
    throw error;
  }
}

function postgresEstablishmentLookup(app: FastifyInstance): AutoIssueEstablishmentLookup {
  const service = new EstablishmentService(postgresEstablishmentBackend(app.database));
  return async (scope, id) => {
    try {
      const found = await service.get(scope, id);
      return { id: found.id, name: found.name, cnpj: found.cnpj, active: found.active, headOffice: found.isHeadOffice };
    } catch (error) {
      if (error instanceof EstablishmentError && error.code === 'ESTABLISHMENT_NOT_FOUND') return null;
      throw error;
    }
  };
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerFiscalAutoIssueRoutes(app: FastifyInstance, dependencies: FiscalAutoIssuePluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresAutoIssueBackend(app.database) as AutoIssueBackend<unknown>);
  const approvals = new StandingApprovalService({ backend, establishments: dependencies.establishments ?? postgresEstablishmentLookup(app) });
  const pendings = new AutoIssuePendingsService(backend);
  const paymentNotices = dependencies.paymentNotices ?? (dependencies.backend ? async () => [] : postgresStoreNoticeReader(app.database, { now: () => new Date() }, app.log));
  const sink = dependencies.audit ?? auditSinkOf(app);
  const actorNames: FiscalActorNameResolver = dependencies.actorNames
    ?? (async (ids) => userDisplayNameResolver(app.hasDecorator('users') ? app.users : undefined)(ids));
  const withNames = async (settings: AutoIssueSettingsView): Promise<AutoIssueSettingsWithNames> => {
    const nameOf = await fiscalActorNames(actorNames, [settings.enabledBy, settings.approval?.approvedBy].filter((id): id is string => !!id)
      .map((actorId) => ({ actorId })));
    return {
      ...settings,
      enabledByName: settings.enabledBy ? nameOf({ actorId: settings.enabledBy }) : null,
      approval: settings.approval ? { ...settings.approval, approvedByName: nameOf({ actorId: settings.approval.approvedBy }) } : null,
    };
  };
  const pendingsWithNames = async (items: AutoIssuePendingView[]): Promise<AutoIssuePendingWithNames[]> => {
    const nameOf = await fiscalActorNames(actorNames, items.flatMap((item) => [item.createdBy, item.resolvedBy]).filter((id): id is string => !!id)
      .map((actorId) => ({ actorId })));
    return items.map((item) => ({
      ...item, createdByName: nameOf({ actorId: item.createdBy }), resolvedByName: item.resolvedBy ? nameOf({ actorId: item.resolvedBy }) : null,
    }));
  };

  const contextOf = (request: FastifyRequest, session: Session): AutoIssueActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session,
      audit: async (event: AutoIssueAuditEvent, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };
  const establishmentOf = (request: FastifyRequest) => establishmentParams.parse(request.params ?? {}).establishmentId.toLowerCase();

  app.get('/api/fiscal/v2/auto-issue/pendings', { schema: schemas.pendings, preValidation: accessFirst('fiscal', 'view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = pendingsQuery.parse(request.query ?? {});
    if (await ownOnlyFiscal(request, 'view')) return successResponse({ items: [], count: 0, restricted: true, delayedSince: null }, request.id);
    const filter = { ...(query.status ? { status: query.status } : {}), ...(query.establishmentId ? { establishmentId: query.establishmentId } : {}) };
    const items = await pendings.list(session.scope, { ...filter, ...(query.limit ? { limit: query.limit } : {}) });
    // FIX-O9 (item 8): `count` = total com os mesmos filtros (o sino mostra o total, não o tamanho da página).
    return successResponse({ items: await pendingsWithNames(items), count: await pendings.count(session.scope, filter), restricted: false,
      delayedSince: await pendings.delayedSince(session.scope) }, request.id);
  });

  app.post('/api/fiscal/v2/auto-issue/pendings/:id/resolve', { schema: schemas.resolve, preValidation: accessFirst('fiscal', 'edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    if (await ownOnlyFiscal(request, 'edit')) {
      throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'fiscal', action: 'edit' }));
    }
    const { id } = pendingParams.parse(request.params ?? {});
    const body = resolveBody.parse(request.body ?? {});
    const [pending] = await pendingsWithNames([await pendings.resolve(contextOf(request, session), id.toLowerCase(), body.resolution)]);
    return successResponse({ pending }, request.id);
  });

  app.get('/api/fiscal/v2/auto-issue/:establishmentId', { schema: schemas.view, preValidation: accessFirst('fiscal_setup', 'view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const settings = await withNames(await approvals.view(session.scope, establishmentOf(request)));
    return successResponse({ settings, paymentNotices: await paymentNotices(session.scope, settings.establishmentId) }, request.id);
  });

  app.post('/api/fiscal/v2/auto-issue/:establishmentId/preview', { schema: schemas.preview, preValidation: accessFirst('fiscal_setup', 'approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const establishmentId = establishmentOf(request);
    const body = previewBody.parse(request.body ?? {});
    return successResponse({ preview: await approvals.preview(session.scope, establishmentId, body) }, request.id);
  });

  app.post('/api/fiscal/v2/auto-issue/:establishmentId/enable', { schema: schemas.enable, preValidation: accessFirst('fiscal_setup', 'approve') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const establishmentId = establishmentOf(request);
    const body = enableBody.parse(request.body ?? {});
    const result = await approvals.enable(contextOf(request, session), establishmentId, body);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ settings: await withNames(result.settings) }, request.id));
  });

  app.post('/api/fiscal/v2/auto-issue/:establishmentId/disable', { schema: schemas.disable, preValidation: accessFirst('fiscal_setup', 'edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const establishmentId = establishmentOf(request);
    disableBody.parse(request.body ?? {});
    return successResponse({ settings: await withNames(await approvals.disable(contextOf(request, session), establishmentId)) }, request.id);
  });
}
