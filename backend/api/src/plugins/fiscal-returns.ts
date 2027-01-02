import { z } from 'zod';

import { PUBLIC_BUYER_CODES } from '../../../shared/src/public-buyer.js';
import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { FiscalAccountingRecorder } from '../accounting-events/index.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  FISCAL_RETURN_ERROR_CODES,
  FiscalComplementaryService,
  FiscalReturnService,
  emittedReturnOriginals,
  fiscalReturnErrorStatus,
  postgresFiscalReturnBackend,
  postgresReceivedReturnSource,
  withFiscalReturns,
} from '../fiscal/events/returns/index.js';
import {
  FISCAL_ISSUANCE_ERROR_CODES,
  FiscalIssuanceError,
  FiscalIssuanceService,
  fiscalIssuanceErrorStatus,
  manualFiscalOriginReader,
  notConnectedFiscalProviders,
  notReadyFiscalComposer,
  postgresFiscalIssuanceBackend,
  providerRequestVaultFromSecret,
} from '../fiscal/issuance/index.js';
import { postgresOriginDraftDependencies } from '../fiscal/origins/origin-drafts.js';
import { PostgresTaxCalculationRepository } from '../fiscal/tax-engine/calculation.repository.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { fiscalIssueQuota } from './public-fiscal-focus.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { FiscalAccountingPort } from '../accounting-events/index.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalReturnBackend, FiscalReturnServiceDeps, HeldReturnEffectsPort, ReceivedReturnSource } from '../fiscal/events/returns/index.js';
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
  FiscalReturnEffectsPort,
  FiscalScope,
} from '../fiscal/issuance/index.js';
import type { OriginDraftDependencies } from '../fiscal/origins/origin-composer.js';
import type { TaxCalculationRepository } from '../fiscal/tax-engine/calculation.repository.js';
import type { FiscalPreviewService } from '../fiscal/tax-engine/preview.service.js';

/**
 * F4-E4: devolução e nota complementar (NF-e finalidade 4 e 2) referenciando a nota original — emitidas pela MESMA
 * emissão da D4 (origem `devolucao`/`complementar` = pedido), com prévia da C5 e confirmação vinculada ao previewHash.
 *
 *   GET  /api/fiscal/v2/documents/:id/returns                   fiscal: ver     devoluções e complementares da nota + saldo por item
 *   POST /api/fiscal/v2/documents/:id/returns/preview           fiscal: criar   { lines: [{ itemId, quantity }], operationRuleId? }
 *   POST /api/fiscal/v2/documents/:id/returns                   fiscal: criar   + { previewHash, idempotencyKey }
 *   POST /api/fiscal/v2/documents/:id/complementary/preview     fiscal: criar   { kind: 'valor', itemId, amountCents > 0, reason, operationRuleId? }
 *   POST /api/fiscal/v2/documents/:id/complementary             fiscal: criar   + { previewHash, idempotencyKey }
 *   POST /api/fiscal/v2/returns/:id/preview                     fiscal: criar   devolução guardada (`:id` = pedido): a nota dela, com a conta de agora
 *   POST /api/fiscal/v2/returns/:id/issue                       fiscal: criar   { previewHash, idempotencyKey }
 *   POST /api/fiscal/v2/returns/:id/cancel                      fiscal: excluir { reason }   desfaz a guardada (dinheiro e estoque)
 *   POST /api/fiscal/v2/received/:id/returns/preview            fiscal: criar + notas recebidas: ver   (devolução de compra)
 *   POST /api/fiscal/v2/received/:id/returns                    fiscal: criar + notas recebidas: ver
 *
 * Ordem (padrão da F2/F3): sessão (401) → empresa → RBAC `workspace:data:read|write` → perfil (403 ACCESS_*) — tudo no
 * `preValidation`, antes do corpo — → zod (400) → serviço (trilha `fiscal.devolucao.request`/`fiscal.complementar.request` e
 * `fiscal.issue.*` na mesma transação) → `successResponse`. "Só os seus" pelo dono da operação da original, falha fechada.
 * Inventário: fragmento `f4-devolucao`. Junção (coordenador): `app.ts` chama `registerFiscalReturnRoutes(app, { ... })` com as
 * MESMAS peças da emissão (documentos, origens, compositor, prévia, provedores, rascunhos, arquivo e efeitos).
 */
export type FiscalReturnPluginDependencies = {
  /** Padrão: Postgres (`fiscal_return_requests`). */
  backend?: FiscalReturnBackend<unknown>;
  /** Padrão: Postgres (`fiscal_documents`). */
  documents?: FiscalIssuanceBackend<unknown>;
  /** Leitores de origem e compositor da junção O4 (`fiscalIssuanceRouting`); a devolução/complementar é ligada aqui por cima. */
  origins?: FiscalOriginReader;
  composer?: FiscalDocumentComposer;
  /** Prévia da C5 (a mesma da emissão). Sem ela, a prévia responde 409 FISCAL_ENGINE_NOT_READY. */
  preview?: Pick<FiscalPreviewService, 'preview'>;
  /** Estabelecimento e regras de operação (as peças da H1). Padrão: Postgres. */
  drafts?: OriginDraftDependencies;
  calculations?: FiscalCalculationSink & Pick<TaxCalculationRepository<unknown>, 'get'>;
  providers?: FiscalProviderResolver;
  quota?: FiscalIssueQuotaPort;
  archive?: FiscalArchiveAfterTransitionPort;
  cancellation?: FiscalCancellationEffectsPort;
  /** H4: efeito financeiro da devolução autorizada. Padrão: nenhum (a H4 liga). */
  returnEffects?: FiscalReturnEffectsPort;
  /** R27: dinheiro e estoque da devolução guardada. Sem ele, a devolução que a trava recusa não é guardada (503). */
  effects?: HeldReturnEffectsPort<unknown>;
  /** F4-H3: AccountingEvent da devolução/complementar autorizada. Padrão: o gravador com `calculations`; a junção passa o MESMO da emissão. */
  accounting?: FiscalAccountingPort;
  /** Notas recebidas + XML guardado. Padrão: Postgres + `app.storage`. */
  received?: ReceivedReturnSource;
  clock?: { now(): Date };
  /** Serviços prontos (testes); quando presentes, as peças acima não são usadas. */
  services?: { returns: FiscalReturnService; complementary: FiscalComplementaryService };
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
};

type Session = { scope: FiscalScope; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const idParams = z.object({ id: UUID }).strict();
const QUANTITY = z.string().regex(/^\d{1,9}(\.\d{1,4})?$/u, 'Quantidade em texto decimal com ponto e até 4 casas (ex.: "2" ou "1.5").');
const line = z.object({ itemId: z.string().trim().min(1).max(60), quantity: QUANTITY }).strict();
const returnPreviewBody = z.object({ lines: z.array(line).min(1).max(990), operationRuleId: UUID.nullable().optional() }).strict();
const confirm = {
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia.'),
  idempotencyKey: z.string().trim().min(16).max(128),
};
const receivedIssueBody = returnPreviewBody.extend(confirm).strict();
/** `settledByHandCents`: quanto do valor já foi descontado ou devolvido por fora. */
const returnIssueBody = receivedIssueBody.extend({ settledByHandCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional() }).strict();
const heldIssueBody = z.object(confirm).strict();
const heldCancelBody = z.object({ reason: z.string().trim().min(5, 'Conte em poucas palavras por que está desfazendo.').max(500) }).strict();
const emptyBody = z.object({}).strict();
const complementaryPreviewBody = z.object({
  kind: z.enum(['valor', 'imposto', 'frete']),
  itemId: z.string().trim().min(1).max(60),
  // Só aumenta: zero ou negativo nem chega ao serviço.
  amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  reason: z.string().trim().min(5).max(500),
  operationRuleId: UUID.nullable().optional(),
}).strict();
const complementaryIssueBody = complementaryPreviewBody.extend(confirm).strict();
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
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...new Set(codes)] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const returnCodes = (status: number) => FISCAL_RETURN_ERROR_CODES.filter((code) => fiscalReturnErrorStatus(code) === status);
const issueCodes = (status: number) => FISCAL_ISSUANCE_ERROR_CODES.filter((code) => fiscalIssuanceErrorStatus(code) === status);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', ...returnCodes(400), ...issueCodes(400)], 'Pedido inválido (itens, quantidade, valor, chave ou campo desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite devolver/complementar (notas fiscais: criar) ou ver a nota (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, [...returnCodes(404), ...issueCodes(404)], 'Nota original ou estabelecimento não encontrado nesta empresa');
const E409 = errorEnvelope(409, [...returnCodes(409), ...issueCodes(409), 'FISCAL_RELEASE_BLOCKED', ...PUBLIC_BUYER_CODES, 'FISCAL_PROVIDER_NOT_CONNECTED'],
  'Conflito (nota não autorizada, modelo sem devolução, saldo excedido, prévia velha, chave reusada, emissor sem a finalidade)');
const E422 = errorEnvelope(422, [...returnCodes(422), 'TAX_CALCULATION_GAPS', 'FISCAL_CALCULATION_DRAFT_MISSING'],
  'Falta regra de operação, o cálculo recusou ou o complemento não é suportado');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED', ...returnCodes(503), ...issueCodes(503)], 'Trilha ou emissor fora do ar');
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const write = { 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };

const schemas = {
  related: { tags, security, params, summary: 'Devoluções e complementares da nota fiscal e o saldo por item',
    description: 'Lista os pedidos de devolução e de complementar da nota (com a nota de cada um) e, por item, faturado, devolvido (só notas vivas) e disponível. Exige notas fiscais: ver.',
    response: { 200: ok('Devoluções, complementares e saldo'), 400: E400, 401: E401, 403: E403, 404: E404 } },
  returnPreview: { tags, security, params, summary: 'Prévia da devolução (total ou parcial, por item e quantidade)',
    description: 'Impostos da C5 na data da devolução (IBS/CBS com as regras da data da original), saldo por item, regra de operação "Devolução", se o emissor oferece a devolução (com o motivo quando não), consequências e o previewHash. Exige notas fiscais: criar.',
    response: { 200: ok('Prévia'), ...write } },
  returnIssue: { tags, security, params, summary: 'Emite a NF-e de devolução referenciando a original',
    description: 'Mesmo corpo da prévia + previewHash e idempotencyKey (16–128). Mesma chave + mesmo pedido = a mesma nota. Nota travada pela Reforma: a devolução fica guardada (409 FISCAL_RELEASE_BLOCKED com details.held: o que já foi feito e o que falta). settledByHandCents: quanto já foi acertado por fora. Exige notas fiscais: criar.',
    response: { 200: ok('Nota de devolução (estado canônico da D4)'), ...write } },
  heldPreview: { tags, security, params, summary: 'Prévia da nota de uma devolução guardada',
    description: 'O pedido é o que foi guardado; a conta e a trava são as de agora. Traz o previewHash da emissão. Exige notas fiscais: criar.', response: { 200: ok('Prévia'), ...write } },
  heldIssue: { tags, security, params, summary: 'Emite a nota de uma devolução guardada',
    description: 'previewHash e idempotencyKey (16–128). O dinheiro que já entrou não entra de novo. Exige notas fiscais: criar.', response: { 200: ok('Nota de devolução'), ...write } },
  heldCancel: { tags, security, params, summary: 'Desfaz uma devolução guardada, antes de a nota sair',
    description: 'Estorna o dinheiro e a mercadoria que já tinham entrado e devolve o saldo da nota. Repetir devolve o mesmo. Exige notas fiscais: excluir.', response: { 200: ok('Devolução desfeita'), ...write } },
  complementaryPreview: { tags, security, params, summary: 'Prévia da nota complementar (só aumenta valor)',
    description: 'Complemento de preço de um item da original (amountCents > 0). Imposto ou frete sozinhos: 422 FISCAL_COMPLEMENTARY_KIND_NOT_SUPPORTED. Exige notas fiscais: criar.',
    response: { 200: ok('Prévia'), ...write } },
  complementaryIssue: { tags, security, params, summary: 'Emite a NF-e complementar referenciando a original',
    description: 'Mesmo corpo da prévia + previewHash e idempotencyKey. Exige notas fiscais: criar.', response: { 200: ok('Nota complementar'), ...write } },
  receivedPreview: { tags, security, params, summary: 'Prévia da devolução de uma nota recebida (devolução de compra)',
    description: 'Itens lidos do XML completo guardado; CFOP de saída da regra "Devolução". Exige notas fiscais: criar e notas recebidas: ver.',
    response: { 200: ok('Prévia'), ...write } },
  receivedIssue: { tags, security, params, summary: 'Emite a NF-e de devolução de uma nota recebida',
    description: 'Mesmo corpo da prévia + previewHash e idempotencyKey. Exige notas fiscais: criar e notas recebidas: ver.',
    response: { 200: ok('Nota de devolução'), ...write } },
} as const;

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil. */
const accessFirst = (action: 'view' | 'create' | 'delete', received = false) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireAccess(request, { resource: 'fiscal', action });
  // F4-H6: a recebida não tem dono na empresa — "só os seus" não devolve nota de fornecedor (403 ACCESS_OWN_ONLY).
  if (received) await requireCompanyWideAccess(request, { resource: 'fiscal_received', action: 'view' });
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

/** Sem a prévia da C5 ligada, nada é calculado (nunca imposto inventado). */
const previewNotReady: Pick<FiscalPreviewService, 'preview'> = {
  async preview() {
    throw new FiscalIssuanceError('FISCAL_ENGINE_NOT_READY');
  },
};

function servicesOf(app: FastifyInstance, dependencies: FiscalReturnPluginDependencies) {
  if (dependencies.services) return dependencies.services;
  const clock = dependencies.clock ?? { now: () => new Date() };
  const backend = dependencies.backend ?? (postgresFiscalReturnBackend(app.database) as FiscalReturnBackend<unknown>);
  const documents = dependencies.documents ?? (postgresFiscalIssuanceBackend(app.database) as FiscalIssuanceBackend<unknown>);
  const origins = dependencies.origins ?? manualFiscalOriginReader();
  const drafts = dependencies.drafts ?? postgresOriginDraftDependencies(app.database, clock);
  const calculations = dependencies.calculations
    ?? (new PostgresTaxCalculationRepository() as unknown as FiscalCalculationSink & Pick<TaxCalculationRepository<unknown>, 'get'>);
  const providers = dependencies.providers ?? notConnectedFiscalProviders;
  const routing = withFiscalReturns({ origins, composer: dependencies.composer ?? notReadyFiscalComposer }, backend, drafts);
  const issuance = new FiscalIssuanceService({
    backend: documents, origins: routing.origins, composer: routing.composer, calculations, providers,
    quota: dependencies.quota ?? fiscalIssueQuota(app), clock, logger: { error: (payload, message) => app.log.error(payload, message) },
    ...(dependencies.archive ? { archive: dependencies.archive } : {}),
    ...(dependencies.cancellation ? { cancellation: dependencies.cancellation } : {}),
    ...(dependencies.returnEffects ? { returnEffects: dependencies.returnEffects } : {}),
    // F4-E5: o mesmo cofre das outras rotas de emissão (o reenvio com a mesma referência vale para a devolução também).
    requestVault: providerRequestVaultFromSecret(app.config.get('JWT_SECRET')),
    accounting: dependencies.accounting ?? new FiscalAccountingRecorder({ calculations }),
  });
  const storage = app.hasDecorator('storage') ? app.storage : undefined;
  const deps: FiscalReturnServiceDeps = {
    backend, documents, originals: emittedReturnOriginals({ documents, origins, drafts, calculations }),
    ...(dependencies.effects ? { effects: dependencies.effects } : {}),
    received: dependencies.received ?? postgresReceivedReturnSource(app.database, storage),
    drafts, preview: dependencies.preview ?? previewNotReady, issuance, providers, clock,
  };
  return { returns: new FiscalReturnService(deps), complementary: new FiscalComplementaryService(deps) };
}

export async function registerFiscalReturnRoutes(app: FastifyInstance, dependencies: FiscalReturnPluginDependencies = {}): Promise<void> {
  const { returns, complementary } = servicesOf(app, dependencies);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, session: Session, action: AccessAction): Promise<FiscalActorContext> => {
    const hook = auditHook(request, sink);
    return {
      ...session.scope, actorId: session.actorId, actorKind: 'pessoa', requestId: request.id, ownOnly: await ownOnlyFor(request, action),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id.toLowerCase();

  app.get('/api/fiscal/v2/documents/:id/returns', { schema: schemas.related, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const id = idOf(request);
    emptyQuery.parse(request.query ?? {});
    return successResponse(await returns.related(await contextOf(request, session, 'view'), id), request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/returns/preview', { schema: schemas.returnPreview, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = returnPreviewBody.parse(request.body);
    return successResponse({ preview: await returns.preview(await contextOf(request, session, 'create'), { source: 'emitida', documentId: id }, body) }, request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/returns', { schema: schemas.returnIssue, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = returnIssueBody.parse(request.body);
    return successResponse(await returns.issue(await contextOf(request, session, 'create'), { source: 'emitida', documentId: id }, body), request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/complementary/preview', { schema: schemas.complementaryPreview, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = complementaryPreviewBody.parse(request.body);
    return successResponse({ preview: await complementary.preview(await contextOf(request, session, 'create'), id, body) }, request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/complementary', { schema: schemas.complementaryIssue, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = complementaryIssueBody.parse(request.body);
    return successResponse(await complementary.issue(await contextOf(request, session, 'create'), id, body), request.id);
  });

  app.post('/api/fiscal/v2/returns/:id/preview', { schema: schemas.heldPreview, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    emptyBody.parse(request.body ?? {});
    return successResponse({ preview: await returns.previewHeld(await contextOf(request, session, 'create'), id) }, request.id);
  });

  app.post('/api/fiscal/v2/returns/:id/issue', { schema: schemas.heldIssue, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = heldIssueBody.parse(request.body);
    return successResponse(await returns.issueHeld(await contextOf(request, session, 'create'), id, body), request.id);
  });

  app.post('/api/fiscal/v2/returns/:id/cancel', { schema: schemas.heldCancel, preValidation: accessFirst('delete') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = heldCancelBody.parse(request.body);
    return successResponse({ held: await returns.undoHeld(await contextOf(request, session, 'delete'), id, body.reason) }, request.id);
  });

  app.post('/api/fiscal/v2/received/:id/returns/preview', { schema: schemas.receivedPreview, preValidation: accessFirst('create', true) }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = returnPreviewBody.parse(request.body);
    return successResponse({ preview: await returns.preview(await contextOf(request, session, 'create'), { source: 'recebida', receivedId: id }, body) }, request.id);
  });

  app.post('/api/fiscal/v2/received/:id/returns', { schema: schemas.receivedIssue, preValidation: accessFirst('create', true) }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = receivedIssueBody.parse(request.body);
    return successResponse(await returns.issue(await contextOf(request, session, 'create'), { source: 'recebida', receivedId: id }, body), request.id);
  });
}
