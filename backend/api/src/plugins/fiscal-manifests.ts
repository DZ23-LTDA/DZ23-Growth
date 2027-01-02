import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { fiscalReferenceMunicipalityNames } from '../fiscal/dce/index.js';
import { FiscalReferenceService, PostgresFiscalReferenceRepository } from '../fiscal-reference/index.js';
import { notConnectedFiscalProviders, postgresFiscalIssuanceBackend } from '../fiscal/issuance/index.js';
import { blockedBy, releaseNotices } from '../fiscal/issuance/issue-day.js';
import {
  MANIFEST_CARGO_TYPES,
  MANIFEST_CARGO_UNITS,
  MANIFEST_CARRIER_TYPES,
  MANIFEST_EMITTER_TYPES,
  MANIFEST_ERROR_CODES,
  MANIFEST_INSURANCE_RESPONSIBLES,
  ManifestService,
  MdfeEventsService,
  manifestErrorStatus,
  postgresManifestBackend,
  previewMdfeIssue,
} from '../fiscal/manifest/index.js';
import { transportEmitterChoice } from '../fiscal/transport/carrier-settings.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { partyReach } from '../parties/party-reach.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalActorContext, FiscalIssuanceBackend, FiscalProviderResolver } from '../fiscal/issuance/index.js';
import type { ManifestActorContext, ManifestBackend, ManifestInput, ManifestListQuery, ManifestPatch, MdfeAddDocumentsInput, MdfeEventArchivePort } from '../fiscal/manifest/index.js';
import type { FiscalEmitterChoice } from '../fiscal/providers/router.js';

/**
 * F4-M3: API do manifesto (origem do MDF-e, modelo 58) e dos eventos do MDF-e que são da M3.
 *
 *   POST  /api/fiscal/v2/manifests                          fiscal: criar   (idempotencyKey; regras do MOC MDF-e 3.00b)
 *   GET   /api/fiscal/v2/manifests                          fiscal: ver     ("só os seus" pelo dono do manifesto)
 *   GET   /api/fiscal/v2/manifests/open-alerts              fiscal: ver     (alertas "manifesto aberto há N dias", sino)
 *   GET   /api/fiscal/v2/manifests/:id                      fiscal: ver
 *   PATCH /api/fiscal/v2/manifests/:id                      fiscal: editar  (409 FISCAL_ORIGIN_LOCKED com MDF-e vivo)
 *   POST  /api/fiscal/v2/manifests/:id/preview              fiscal: criar   (prévia da emissão: previewHash, sem tributo)
 *   GET   /api/fiscal/v2/documents/:id/mdfe                 fiscal: ver     (encerrado? condutores incluídos)
 *   POST  /api/fiscal/v2/documents/:id/mdfe/close/preview   fiscal: editar  (prévia do encerramento 110112)
 *   POST  /api/fiscal/v2/documents/:id/mdfe/close           fiscal: editar  (encerramento 110112, previewHash)
 *   POST  /api/fiscal/v2/documents/:id/mdfe/drivers/preview fiscal: editar  (prévia da inclusão de condutor 110114)
 *   POST  /api/fiscal/v2/documents/:id/mdfe/drivers         fiscal: editar  (inclusão de condutor 110114, previewHash)
 *   POST  /api/fiscal/v2/documents/:id/mdfe/documents/preview fiscal: editar (prévia da inclusão de DF-e 110115)
 *   POST  /api/fiscal/v2/documents/:id/mdfe/documents       fiscal: editar  (inclusão de DF-e 110115, carregamento posterior)
 *
 * EMITIR o MDF-e é o `POST /api/fiscal/v2/documents` da D4 com `origin: { kind: 'manifesto', id }` e `type: 'mdfe'`
 * (junção no despachante de origem e modelo: nenhuma rota de emissão paralela). Cancelar é a rota da E1.
 * Recurso de acesso: `fiscal` (os recursos fiscais da A1) — decisão da M3, igual à M1, em vez de um recurso
 * `fiscal_manifest` novo (custo de troca: a constante `MANIFEST_ACCESS_RESOURCE` + o fragmento `f4-manifestos` + uma
 * migração de presets). Ordem (padrão F2/F3): sessão (401) → empresa → RBAC → perfil (403 ACCESS_*) no `preValidation`,
 * antes do corpo → zod (400) → serviço com a trilha na mesma transação → `successResponse`. Nenhuma resposta traz CPF
 * inteiro. Junção: `app.ts` chama `registerFiscalManifestRoutes(app, { documents, providers })` depois de
 * `registerFiscalDocumentRoutes`.
 */
export const MANIFEST_ACCESS_RESOURCE: AccessResource = 'fiscal';

export type FiscalManifestPluginDependencies = {
  /** Padrão: Postgres (`app.database`), nomes de município pela tabela oficial (`app.fiscalReference`). */
  backend?: ManifestBackend<unknown>;
  /** Documentos fiscais da D4 (eventos do MDF-e). Padrão: Postgres. */
  documents?: FiscalIssuanceBackend<unknown>;
  /** Padrão: o roteador da D5 (`app.fiscalProviders.router`). */
  providers?: FiscalProviderResolver;
  clock?: { now(): Date };
  audit?: AuditSink;
  /** FIX-CODEX-O6 (C8): G1 (`FiscalArchiveService`, usa `store`) — guarda o XML do evento lido na resposta do pedido. Padrão: nenhum. */
  archive?: MdfeEventArchivePort<unknown>;
  /** FIX-O10 (5): emissor do MDF-e no estabelecimento (portão do RNTRC na prévia). Padrão: o perfil de `app.fiscalProviders`. */
  emitter?: FiscalEmitterChoice;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: { tenantId: string; companyId: string }; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const KEY = z.string().trim().min(16).max(128);
const IBGE = z.string().regex(/^\d{7}$/u, 'Município IBGE de 7 dígitos.');
const UF = z.string().regex(/^[A-Z]{2}$/u, 'UF em duas letras.');
const ACCESS_KEY = z.string().max(44);
const HASH = z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash da prévia.');
const idParams = z.object({ id: UUID }).strict();

const unloading = z.object({ cityIbge: IBGE, cteKeys: z.array(ACCESS_KEY).max(10_000).default([]), nfeKeys: z.array(ACCESS_KEY).max(10_000).default([]) }).strict();
const insurance = z.object({
  responsible: z.enum(MANIFEST_INSURANCE_RESPONSIBLES),
  responsibleDocument: z.string().max(18).nullable().optional(),
  insurerName: z.string().max(30).nullable().optional(),
  insurerCnpj: z.string().max(18).nullable().optional(),
  policy: z.string().max(20).nullable().optional(),
  endorsements: z.array(z.string().max(40)).max(50).optional(),
}).strict();
const cargo = z.object({
  valueCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  quantityDec: z.string().max(20),
  unit: z.enum(MANIFEST_CARGO_UNITS),
  predominantProduct: z.string().max(120).nullable().optional(),
  cargoType: z.enum(MANIFEST_CARGO_TYPES).nullable().optional(),
  ncm: z.string().max(8).nullable().optional(),
}).strict();

const manifestFields = {
  emitterType: z.enum(MANIFEST_EMITTER_TYPES),
  carrierType: z.enum(MANIFEST_CARRIER_TYPES).nullable().optional(),
  laterLoading: z.boolean().optional(),
  startUf: UF,
  endUf: UF,
  route: z.array(UF).max(25).optional(),
  loadingCities: z.array(IBGE).min(1).max(50),
  unloading: z.array(unloading).min(1).max(1000),
  vehicleId: UUID,
  trailerIds: z.array(UUID).max(3).optional(),
  driverIds: z.array(UUID).max(10),
  contractorPartyIds: z.array(UUID).max(20).optional(),
  cargo,
  insurance: z.array(insurance).max(20).optional(),
  factDate: DATE,
};
const createBody = z.object({ idempotencyKey: KEY, establishmentId: UUID, ...manifestFields }).strict();
const patchBody = z.object({
  idempotencyKey: KEY,
  expectedRowVersion: z.number().int().min(1),
  ...Object.fromEntries(Object.entries(manifestFields).map(([name, schema]) => [name, schema.optional()])) as {
    [K in keyof typeof manifestFields]: z.ZodOptional<(typeof manifestFields)[K]>
  },
}).strict();
const listQuery = z.object({
  establishmentId: UUID.optional(),
  from: DATE.optional(),
  to: DATE.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
}).strict();
const alertsQuery = z.object({ from: DATE.optional() }).strict();
const closeFields = { uf: UF, cityIbge: IBGE, closedOn: DATE };
const closePreviewBody = z.object(closeFields).strict();
const closeBody = z.object({ ...closeFields, previewHash: HASH, idempotencyKey: KEY }).strict();
const driverPreviewBody = z.object({ driverId: UUID }).strict();
const driverBody = z.object({ driverId: UUID, previewHash: HASH, idempotencyKey: KEY }).strict();
const documentsFields = { loadingCityIbge: IBGE.optional(), cityIbge: IBGE, keys: z.array(ACCESS_KEY).min(1).max(2000) };
const documentsPreviewBody = z.object(documentsFields).strict();
const documentsBody = z.object({ ...documentsFields, previewHash: HASH, idempotencyKey: KEY }).strict();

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
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => MANIFEST_ERROR_CODES.filter((code) => manifestErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, [...codesWith(404), 'FISCAL_DOCUMENT_NOT_FOUND', 'FISCAL_ORIGIN_NOT_FOUND', 'FISCAL_ESTABLISHMENT_NOT_FOUND'],
  'Manifesto, MDF-e ou estabelecimento não encontrado nesta empresa');
const E409 = errorEnvelope(409, [...codesWith(409), 'FISCAL_PROVIDER_NOT_CONNECTED', 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE'],
  'Conflito (MDF-e vivo, chave reusada, versão velha, MDF-e não autorizado ou já encerrado, prévia velha, RNTRC, emissor não conectado ou que não '
  + 'pôde confirmar agora o RNTRC)');
const E422 = errorEnvelope(422, codesWith(422), 'Fora da regra do MDF-e (MOC MDF-e 3.00b); detalhes com a fonte');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED', 'FISCAL_PROVIDER_UNAVAILABLE'], 'Trilha ou emissor fora do ar; nada foi gravado');
const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };
const preview = { 200: ok('Prévia (previewHash)'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422 };
const write = { 200: ok('O mesmo de antes (mesma chave) ou atualizado'), 201: ok('Criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  create: { tags, security, summary: 'Registra um manifesto (origem do MDF-e)', response: write,
    description: 'Corpo { idempotencyKey, establishmentId, emitterType, carrierType?, startUf, endUf, route?, loadingCities[], unloading[{ cityIbge, cteKeys, '
      + 'nfeKeys }], vehicleId, trailerIds?, driverIds[], contractorPartyIds?, cargo, insurance?, factDate }. Exige notas fiscais: criar.' },
  list: { tags, security, summary: 'Lista os manifestos', description: 'Filtros: establishmentId, from, to, limit, offset. Exige notas fiscais: ver.', response: read },
  alerts: { tags, security, summary: 'Alertas de manifesto aberto (um por MDF-e por dia)', description: 'Filtro: from. Exige notas fiscais: ver.', response: read },
  get: { tags, security, params, summary: 'Manifesto', description: 'Exige notas fiscais: ver.', response: read },
  patch: { tags, security, params, summary: 'Altera o manifesto (sem MDF-e vivo)', response: write,
    description: 'Corpo { idempotencyKey, expectedRowVersion (obrigatória: a versão lida), campos a mudar }. Com MDF-e vivo: 409 FISCAL_ORIGIN_LOCKED. Exige notas fiscais: editar.' },
  issuePreview: { tags, security, params, summary: 'Prévia da emissão do MDF-e (sem tributo)', response: preview,
    description: 'Devolve o previewHash que o POST /api/fiscal/v2/documents exige (origin manifesto, type mdfe). Exige notas fiscais: criar.' },
  status: { tags, security, params, summary: 'Situação do MDF-e (encerrado? condutores incluídos)', description: 'Exige notas fiscais: ver.', response: read },
  closePreview: { tags, security, params, summary: 'Prévia do encerramento do MDF-e (110112)', response: preview,
    description: 'Corpo { uf, cityIbge, closedOn }. Exige notas fiscais: editar.' },
  close: { tags, security, params, summary: 'Encerra o MDF-e (evento 110112)', response: write,
    description: 'Corpo { uf, cityIbge, closedOn, previewHash, idempotencyKey }. "Encerrado" só com o protocolo do evento. Exige notas fiscais: editar.' },
  driverPreview: { tags, security, params, summary: 'Prévia da inclusão de condutor (110114)', response: preview,
    description: 'Corpo { driverId }. Exige notas fiscais: editar.' },
  driver: { tags, security, params, summary: 'Inclui condutor no MDF-e (evento 110114)', response: write,
    description: 'Corpo { driverId, previewHash, idempotencyKey }. Exige notas fiscais: editar.' },
  documentsPreview: { tags, security, params, summary: 'Prévia da inclusão de DF-e (110115, carregamento posterior)', response: preview,
    description: 'Corpo { loadingCityIbge?, cityIbge, keys[] } (NF-e modelo 55). Exige notas fiscais: editar.' },
  documents: { tags, security, params, summary: 'Inclui NF-e no MDF-e com carregamento posterior (evento 110115)', response: write,
    description: 'Corpo { loadingCityIbge?, cityIbge, keys[], previewHash, idempotencyKey }. A NF-e conta só com o protocolo do evento. Exige notas fiscais: editar.' },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

const accessFirst = (action: Extract<AccessAction, 'view' | 'create' | 'edit'>) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireAccess(request, { resource: MANIFEST_ACCESS_RESOURCE, action });
};

/** "Só os seus": true quando TODA concessão da ação é só dos seus (o dono nunca). Sessão sem empresa: true (falha fechada); outro erro propaga. */
async function ownOnlyFor(request: FastifyRequest, action: AccessAction): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return false;
    if (!decideAccess(request.actor?.id ?? '', access, { resource: MANIFEST_ACCESS_RESOURCE, action }).allowed) return true;
    const grants = access.grants.filter((grant) => grant.resource === MANIFEST_ACCESS_RESOURCE && grant.actions.includes(action));
    return grants.length === 0 || grants.every((grant) => grant.ownOnly === true);
  } catch (error) {
    // FIX-O9 (20): só "sem empresa na sessão" falha fechada; qualquer outro erro propaga (500 com log).
    if (!(error instanceof AccessContextError)) throw error;
    return true;
  }
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerFiscalManifestRoutes(app: FastifyInstance, dependencies: FiscalManifestPluginDependencies = {}): Promise<void> {
  const clock = dependencies.clock ?? { now: () => new Date() };
  const backend = dependencies.backend ?? (postgresManifestBackend(app.database,
    fiscalReferenceMunicipalityNames(new FiscalReferenceService({ repository: new PostgresFiscalReferenceRepository(app.database) }))) as unknown as ManifestBackend<unknown>);
  const service = new ManifestService({ backend, clock });
  const releaseNotice = releaseNotices(app.database, clock);
  const documents = dependencies.documents ?? (postgresFiscalIssuanceBackend(app.database) as FiscalIssuanceBackend<unknown>);
  const providers = (): FiscalProviderResolver => dependencies.providers
    ?? (app.hasDecorator('fiscalProviders') ? app.fiscalProviders.router as unknown as FiscalProviderResolver : notConnectedFiscalProviders);
  const events = () => new MdfeEventsService({
    backend: documents, manifests: backend, providers: providers(), clock,
    ...(dependencies.archive ? { archive: dependencies.archive } : {}),
    logger: { error: (payload, message) => app.log.error(payload, message) },
  });
  const sink = dependencies.audit ?? auditSinkOf(app);

  const writer = (request: FastifyRequest) => {
    const hook = auditHook(request, sink);
    return async (event: { action: string; resource: string; recordId: string; summary: string; before?: Record<string, unknown>; after?: Record<string, unknown> },
      transaction: unknown) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await hook([event], transaction as Parameters<typeof hook>[1]);
    };
  };
  const manifestCtx = async (request: FastifyRequest, session: Session, action: AccessAction): Promise<ManifestActorContext> => ({
    ...session.scope, actorId: session.actorId, ownOnly: await ownOnlyFor(request, action), audit: writer(request),
    reachesParty: partyReach(session.actorId, await request.server.access.forRequest(request), session.scope),
  });
  const fiscalCtx = async (request: FastifyRequest, session: Session, action: AccessAction): Promise<FiscalActorContext> => ({
    ...session.scope, actorId: session.actorId, actorKind: 'pessoa', requestId: request.id, ownOnly: await ownOnlyFor(request, action), audit: writer(request),
  });
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id.toLowerCase();

  app.post('/api/fiscal/v2/manifests', { schema: schemas.create, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey, ...body } = createBody.parse(request.body);
    const result = await service.create(await manifestCtx(request, session, 'create'), { ...(withoutUndefined(body) as ManifestInput), idempotencyKey });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ manifest: result.manifest }, request.id));
  });

  app.get('/api/fiscal/v2/manifests', { schema: schemas.list, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = withoutUndefined(listQuery.parse(request.query ?? {})) as ManifestListQuery;
    return successResponse(await service.list(await manifestCtx(request, session, 'view'), query), request.id);
  });

  app.get('/api/fiscal/v2/manifests/open-alerts', { schema: schemas.alerts, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = withoutUndefined(alertsQuery.parse(request.query ?? {})) as { from?: string };
    // "Só os seus" vale também para o sino: só os alertas de manifesto do próprio ator.
    const owner = (await ownOnlyFor(request, 'view')) ? session.actorId : undefined;
    const alerts = await backend.transaction(session.scope, (tx) => backend.repository.listOpenAlerts(tx, session.scope, query, owner));
    return successResponse({ items: alerts, total: alerts.length }, request.id);
  });

  app.get('/api/fiscal/v2/manifests/:id', { schema: schemas.get, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ manifest: await service.get(await manifestCtx(request, session, 'view'), idOf(request)) }, request.id);
  });

  app.patch('/api/fiscal/v2/manifests/:id', { schema: schemas.patch, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const { idempotencyKey, ...patch } = patchBody.parse(request.body);
    const updated = await service.update(await manifestCtx(request, session, 'edit'), id, withoutUndefined(patch) as ManifestPatch & { expectedRowVersion: number },
      idempotencyKey);
    return successResponse({ manifest: updated }, request.id);
  });

  app.post('/api/fiscal/v2/manifests/:id/preview', { schema: schemas.issuePreview, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const ctx = await manifestCtx(request, session, 'create');
    // FIX-O15: o mesmo leitor do cofre do open_notas_br da emissão (capacidades, ONB-T29), perguntado fora da transação da prévia.
    const emitter = dependencies.emitter ?? (app.hasDecorator('fiscalProviders')
      ? transportEmitterChoice(app.fiscalProviders, { warn: (payload) => app.log.warn(payload, 'fiscal.capacidades.rntrc_indisponivel') }) : undefined);
    const preview = await previewMdfeIssue(backend, ctx, idOf(request), emitter ? { emitter } : {});
    // R-27-25: `taxpayer: null` como na emissão, que não tem perfil no MDF-e.
    const warnings = await releaseNotice(session.scope, { establishmentId: preview.establishmentId, model: 'mdfe', purpose: 'normal', factDate: preview.factDate, taxpayer: null });
    return successResponse({ ...preview, warnings, ...blockedBy(warnings) }, request.id);
  });

  app.get('/api/fiscal/v2/documents/:id/mdfe', { schema: schemas.status, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse(await events().status(await fiscalCtx(request, session, 'view'), idOf(request)), request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/mdfe/close/preview', { schema: schemas.closePreview, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = closePreviewBody.parse(request.body);
    return successResponse(await events().previewClose(await fiscalCtx(request, session, 'edit'), id, body), request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/mdfe/close', { schema: schemas.close, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = closeBody.parse(request.body);
    const result = await events().close(await fiscalCtx(request, session, 'edit'), id, body);
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  app.post('/api/fiscal/v2/documents/:id/mdfe/drivers/preview', { schema: schemas.driverPreview, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = driverPreviewBody.parse(request.body);
    return successResponse(await events().previewAddDriver(await fiscalCtx(request, session, 'edit'), id, body), request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/mdfe/drivers', { schema: schemas.driver, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = driverBody.parse(request.body);
    const result = await events().addDriver(await fiscalCtx(request, session, 'edit'), id, body);
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  app.post('/api/fiscal/v2/documents/:id/mdfe/documents/preview', { schema: schemas.documentsPreview, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = withoutUndefined(documentsPreviewBody.parse(request.body)) as { loadingCityIbge?: string; cityIbge: string; keys: string[] };
    return successResponse(await events().previewAddDocuments(await fiscalCtx(request, session, 'edit'), id, body), request.id);
  });

  app.post('/api/fiscal/v2/documents/:id/mdfe/documents', { schema: schemas.documents, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = withoutUndefined(documentsBody.parse(request.body)) as MdfeAddDocumentsInput;
    const result = await events().addDocuments(await fiscalCtx(request, session, 'edit'), id, body);
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });
}