import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { FiscalAccountingRecorder } from '../accounting-events/index.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  FISCAL_ISSUANCE_ERROR_CODES,
  FiscalIssuanceService,
  fiscalIssuanceErrorStatus,
  providerRequestVaultFromSecret,
} from '../fiscal/issuance/index.js';
import {
  FISCAL_ORIGIN_ERROR_CODES,
  OriginFiscalService,
  PostgresFiscalOriginLinkRepository,
  contractCycleOriginId,
  fiscalOriginErrorStatus,
  postgresOriginDraftDependencies,
} from '../fiscal/origins/index.js';
import { createFiscalIssuerDescriber } from '../fiscal/providers/issuer-view.js';
import { PostgresTaxCalculationRepository } from '../fiscal/tax-engine/calculation.repository.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { fiscalIssueQuota } from './public-fiscal-focus.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource } from '../access-control/access.types.js';
import type { FiscalAccountingPort } from '../accounting-events/index.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type {
  FiscalActorContext,
  FiscalArchiveAfterTransitionPort,
  FiscalCalculationSink,
  FiscalCancellationEffectsPort,
  FiscalDocumentComposer,
  FiscalIssuanceBackend,
  FiscalIssueQuotaPort,
  FiscalOriginReader,
  FiscalProviderResolver,
  FiscalScope,
} from '../fiscal/issuance/index.js';
import type { FiscalOriginLinkRepository, OriginFiscalServiceDependencies, OriginIssuerDescriber, SalesOriginRef } from '../fiscal/origins/index.js';
import type { TaxCalculationRepository } from '../fiscal/tax-engine/calculation.repository.js';
import type { FiscalPreviewService } from '../fiscal/tax-engine/preview.service.js';
import type { TaxClock } from '../fiscal/tax-rules/tax-rule.types.js';
import { documentBody, semFiltros } from './openapi-request-body.js';

/**
 * F4-H1: emitir nota a partir da venda, do ciclo do contrato e da venda do PDV — um clique, com prévia.
 *
 *   POST /api/sales/:saleId/fiscal-documents/preview                                  fiscal: criar  { type, establishmentId? }
 *   POST /api/sales/:saleId/fiscal-documents                                          fiscal: criar  { type, previewHash, idempotencyKey, establishmentId? }
 *   GET  /api/sales/:saleId/fiscal-documents                                          fiscal: ver    notas da venda (todas as tentativas) e as vivas
 *   POST /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents/preview        fiscal: criar  (NFS-e da competência)
 *   POST /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents                fiscal: criar
 *   GET  /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents                fiscal: ver
 *   POST /api/pos/sales/:id/fiscal-documents/preview                           fiscal: criar  (NFC-e; consumidor não identificado aceito)
 *   POST /api/pos/sales/:id/fiscal-documents                                   fiscal: criar
 *   GET  /api/pos/sales/:id/fiscal-documents                                   fiscal: ver
 *
 * Ordem (padrão da F2/F3/F4): sessão (401) → empresa da sessão → RBAC `workspace:data:*` → perfil `fiscal` (403 ACCESS_*) —
 * tudo no `preValidation`, antes do corpo — → zod estrito (400) → serviço. "Só os seus": quem tem `fiscal` só dos seus,
 * ou `sales` só dos seus, emite e vê só a nota de operação cujo DONO é ele (falha fechada). A emissão é a da D4
 * (`FiscalIssuanceService.issue`: previewHash, idempotência, uma nota viva por origem e modelo, trilha `fiscal.issue.*`
 * na mesma transação). Nada de emissão automática (H2). Inventário: fragmento `f4-venda-nota`.
 */

/** Peças da emissão (as MESMAS da rota da D4, ligadas pela junção em `app.ts`). */
export type SalesFiscalIssuanceParts = {
  backend: FiscalIssuanceBackend<unknown>;
  /** O despachante de origens da junção O4 (com venda, contrato e PDV). */
  origins: FiscalOriginReader;
  /** O compositor da junção O4 (com `withOriginDrafts` na base da C5). */
  composer: FiscalDocumentComposer;
  providers: FiscalProviderResolver;
  preview: Pick<FiscalPreviewService, 'preview'>;
  calculations?: FiscalCalculationSink;
  quota?: FiscalIssueQuotaPort;
  clock?: TaxClock;
  archive?: FiscalArchiveAfterTransitionPort;
  cancellation?: FiscalCancellationEffectsPort;
  /** F4-H3: AccountingEvent da nota autorizada/cancelada. Padrão: o gravador com o leitor de `calculations` (ou o Postgres). */
  accounting?: FiscalAccountingPort;
  /** Padrão: estabelecimentos (A3) e regras de operação (C2) do Postgres. */
  drafts?: OriginFiscalServiceDependencies['drafts'];
  /** Padrão: Postgres (`fiscal_document_origins`). */
  links?: FiscalOriginLinkRepository<unknown>;
  /**
   * F4-SRV-TELAS (D): emissor e ambiente que a prévia mostra (a mesma escolha do roteador da D5). Padrão: o registro e os
   * perfis de `app.fiscalProviders`; sem eles, a prévia diz `null`.
   */
  issuer?: OriginIssuerDescriber;
};

export type SalesFiscalPluginDependencies = SalesFiscalIssuanceParts & {
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, emitir é recusado (503). */
  audit?: AuditSink;
};

const processClock: TaxClock = { now: () => new Date() };

/** Serviço da H1 sobre as peças da emissão da D4. */
export function createSalesFiscalService(app: FastifyInstance, parts: SalesFiscalIssuanceParts): OriginFiscalService<unknown> {
  const clock = parts.clock ?? processClock;
  const calculations = parts.calculations ?? (new PostgresTaxCalculationRepository() as unknown as FiscalCalculationSink);
  const calculationReader = typeof (calculations as Partial<Pick<TaxCalculationRepository<unknown>, 'get'>>).get === 'function'
    ? (calculations as unknown as Pick<TaxCalculationRepository<unknown>, 'get'>)
    : (new PostgresTaxCalculationRepository() as unknown as Pick<TaxCalculationRepository<unknown>, 'get'>);
  const issuance = new FiscalIssuanceService({
    backend: parts.backend,
    origins: parts.origins,
    composer: parts.composer,
    calculations,
    providers: parts.providers,
    quota: parts.quota ?? fiscalIssueQuota(app),
    clock,
    logger: { error: (payload, message) => app.log.error(payload, message) },
    ...(parts.archive ? { archive: parts.archive } : {}),
    ...(parts.cancellation ? { cancellation: parts.cancellation } : {}),
    // F4-E5: corpo da 1ª transmissão cifrado (só o reenvio com a mesma referência abre).
    requestVault: providerRequestVaultFromSecret(app.config.get('JWT_SECRET')),
    accounting: parts.accounting ?? new FiscalAccountingRecorder({ calculations: calculationReader }),
  });
  const links = parts.links ?? (new PostgresFiscalOriginLinkRepository() as unknown as FiscalOriginLinkRepository<unknown>);
  const issuer = parts.issuer ?? (app.hasDecorator('fiscalProviders')
    ? createFiscalIssuerDescriber({ providers: app.fiscalProviders.registry, profiles: app.fiscalProviders.profiles })
    : undefined);
  return new OriginFiscalService<unknown>({
    ...(issuer ? { issuer } : {}),
    backend: parts.backend,
    origins: parts.origins,
    drafts: parts.drafts ?? postgresOriginDraftDependencies(app.database, clock),
    preview: parts.preview,
    issuance,
    links,
    logger: { error: (payload, message) => app.log.error(payload, message) },
  });
}

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const TYPE = z.enum(['nfe', 'nfce', 'nfse', 'nfse_nacional']);
const previewBody = z.object({ type: TYPE, establishmentId: UUID.optional() }).strict();
const issueBody = z.object({
  type: TYPE,
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia.'),
  idempotencyKey: z.string().trim().min(16).max(128),
  establishmentId: UUID.optional(),
}).strict();
/** Os corpos que as rotas conferem, para as fichas (`function-catalog/entries/fiscal-issue.ts`). */
export { issueBody as saleInvoiceBody, previewBody as saleInvoicePreviewBody };
const saleParams = z.object({ saleId: UUID }).strict();
const cycleParams = z.object({ id: UUID, cycleId: UUID }).strict();
const posParams = z.object({ id: UUID }).strict();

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

const withStatus = (status: number) => [
  ...FISCAL_ISSUANCE_ERROR_CODES.filter((code) => fiscalIssuanceErrorStatus(code) === status),
  ...FISCAL_ORIGIN_ERROR_CODES.filter((code) => fiscalOriginErrorStatus(code) === status),
];
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', ...withStatus(400)], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, withStatus(404), 'Venda, contrato, ciclo, venda do PDV ou estabelecimento não encontrado nesta empresa');
const E409 = errorEnvelope(409, [...withStatus(409), 'FISCAL_PROVIDER_NOT_CONNECTED', 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', 'FISCAL_OPERATION_RULE_NOT_FOUND',
  'FISCAL_PROFILE_MISSING'], 'Conflito (venda não confirmada, nota viva da origem, prévia velha, modelo que não serve aos itens, emissor não conectado)');
const E422 = errorEnvelope(422, [...withStatus(422), 'TAX_CALCULATION_GAPS', 'FISCAL_PROVIDER_REJECTED'],
  'Faltam dados para emitir (details.gaps: o que falta e onde completar) ou o cálculo recusou');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED', 'FISCAL_PROVIDER_UNAVAILABLE'], 'Trilha ou emissor fora do ar; nada foi gravado ou a situação foi mantida');

const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const previewResponse = { 200: ok('Prévia: impostos por item com a fonte, avisos, previewHash'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422 };
const issueResponse = { 200: ok('A mesma nota de antes (mesma chave)'), 201: ok('Nota criada'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const listResponse = { 200: ok('Notas da operação e as vivas'), 400: E400, 401: E401, 403: E403 };

const schemasFor = (what: string, model: string) => ({
  preview: { tags, security, summary: `Prévia de impostos da nota ${what}`, description: `Corpo { type (${model}), establishmentId? (padrão: a matriz) }. `
    + 'Lê a operação no servidor; devolve impostos por item (com a descrição da linha) com a regra e a fonte, avisos, o estabelecimento (nome e CNPJ), '
    + 'o emissor e o ambiente que vão atender (escolha por estabelecimento e modelo) e o previewHash que a emissão exige. Faltando dado: 422 com '
    + 'details.gaps. Nada é gravado. Exige notas fiscais: criar.', response: previewResponse },
  issue: { ...documentBody(issueBody), tags, security, summary: `Emite a nota ${what} (com a prévia)`, description: 'Corpo { type, previewHash (da prévia), idempotencyKey (16–128), '
    + 'establishmentId? }. Uma nota viva por operação e modelo; prévia velha → 409 FISCAL_PREVIEW_STALE; "autorizada" só com a prova do emissor. '
    + 'Exige notas fiscais: criar.', response: issueResponse },
  list: { tags, security, summary: `Notas ${what}`, description: 'Todas as tentativas (mais nova primeiro), as vivas e os grupos de itens (produto → '
    + 'NF-e/NFC-e, serviço → NFS-e) com a nota viva de cada um: venda mista emite uma nota por grupo, nunca duas vivas para o mesmo item. Exige notas fiscais: ver.',
    response: listResponse },
});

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

const accessFirst = (action: Extract<AccessAction, 'view' | 'create'>) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireAccess(request, { resource: 'fiscal', action });
};

/**
 * "Só os seus": `fiscal` com todas as concessões da ação só dos seus, ou `sales` (ver) só dos seus quando o perfil tem
 * vendas. O dono nunca. Sem serviço de acesso ou com erro: true (falha fechada).
 */
export async function ownOnlyFor(request: FastifyRequest, action: AccessAction): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return false;
    if (!decideAccess(request.actor?.id ?? '', access, { resource: 'fiscal', action }).allowed) return true;
    const restricted = (resource: AccessResource, wanted: AccessAction) => {
      const grants = access.grants.filter((grant) => grant.resource === resource && grant.actions.includes(wanted));
      return grants.length > 0 && grants.every((grant) => grant.ownOnly === true);
    };
    const fiscalGrants = access.grants.filter((grant) => grant.resource === 'fiscal' && grant.actions.includes(action));
    return fiscalGrants.length === 0 || restricted('fiscal', action) || restricted('sales', 'view');
  } catch {
    return true;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerSalesFiscalRoutes(app: FastifyInstance, dependencies: SalesFiscalPluginDependencies): Promise<void> {
  const service = createSalesFiscalService(app, dependencies);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, session: Session, action: AccessAction): Promise<FiscalActorContext> => {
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

  const routes: Array<{ base: string; what: string; model: string; origin: (params: unknown) => SalesOriginRef }> = [
    { base: '/api/sales/:saleId/fiscal-documents', what: 'da venda', model: 'nfe para produtos, nfse ou nfse_nacional para serviços',
      origin: (params) => ({ kind: 'venda', id: saleParams.parse(params ?? {}).saleId.toLowerCase() }) },
    { base: '/api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents', what: 'do ciclo (competência) do contrato', model: 'nfse, nfse_nacional ou nfe',
      origin: (params) => { const ids = cycleParams.parse(params ?? {}); return { kind: 'contrato_ciclo', id: contractCycleOriginId(ids.id, ids.cycleId) }; } },
    { base: '/api/pos/sales/:id/fiscal-documents', what: 'da venda do PDV', model: 'nfce; nfe com cliente identificado',
      origin: (params) => ({ kind: 'pdv', id: posParams.parse(params ?? {}).id.toLowerCase() }) },
  ];

  for (const route of routes) {
    const schemas = schemasFor(route.what, route.model);

    app.post(`${route.base}/preview`, { schema: schemas.preview, preValidation: accessFirst('create') }, async (request) => {
      const session = sessionOf(request, 'workspace:data:write');
      const origin = route.origin(request.params);
      const body = previewBody.parse(request.body ?? {});
      const preview = await service.preview(await contextOf(request, session, 'create'), origin, {
        type: body.type, ...(body.establishmentId ? { establishmentId: body.establishmentId } : {}),
      });
      return successResponse({ preview }, request.id);
    });

    app.post(route.base, { schema: schemas.issue, preValidation: accessFirst('create') }, async (request, reply) => {
      const session = sessionOf(request, 'workspace:data:write');
      const origin = route.origin(request.params);
      const body = issueBody.parse(request.body ?? {});
      const result = await service.issue(await contextOf(request, session, 'create'), origin, {
        type: body.type, previewHash: body.previewHash, idempotencyKey: body.idempotencyKey,
        ...(body.establishmentId ? { establishmentId: body.establishmentId } : {}),
      });
      return reply.status(result.replayed ? 200 : 201).send(successResponse({ document: result.document }, request.id));
    });

    app.get(route.base, { schema: { ...schemas.list, ...semFiltros() }, preValidation: accessFirst('view') }, async (request) => {
      const session = sessionOf(request, 'workspace:data:read');
      const origin = route.origin(request.params);
      return successResponse(await service.list(await contextOf(request, session, 'view'), origin), request.id);
    });
  }
}
