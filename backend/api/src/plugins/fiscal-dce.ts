import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  DCE_ERROR_CODES,
  DCE_EMITTER_ROLES,
  DCE_LIMITS,
  DCE_TRANSPORT_MODES,
  DceDeclarationService,
  createDceOriginReader,
  dceErrorStatus,
  dceItemValueCents,
  fiscalReferenceMunicipalityNames,
  liveDceRoleCapabilities,
  pendingDceRoleCapabilities,
  postgresDceBackend,
} from '../fiscal/dce/index.js';
import { FiscalReferenceService, PostgresFiscalReferenceRepository } from '../fiscal-reference/index.js';
import { blockedBy, releaseNotices } from '../fiscal/issuance/issue-day.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { partyReach } from '../parties/party-reach.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalOriginReader } from '../fiscal/issuance/index.js';
import type { DceActorContext, DceBackend, DceDeclarationInput, DceListQuery, DceRoleCapabilities } from '../fiscal/dce/index.js';

/**
 * F4-M4: API da declaração de conteúdo (a operação de origem da DC-e, modelo 99). Recurso de acesso `fiscal` (os recursos
 * fiscais da A1; nenhum recurso novo).
 *
 *   POST /api/fiscal/v2/dce/declarations               fiscal: criar   (valida pelo Manual DC-e Anexo I e NT 2024.001 v1.40)
 *   GET  /api/fiscal/v2/dce/declarations               fiscal: ver     ("só os seus" pelo dono da declaração)
 *   GET  /api/fiscal/v2/dce/declarations/:id           fiscal: ver
 *   PUT  /api/fiscal/v2/dce/declarations/:id           fiscal: editar  (409 DCE_DECLARATION_LOCKED com DC-e emitida)
 *   POST /api/fiscal/v2/dce/declarations/:id/preview   fiscal: criar   (previewHash, erros e avisos com a fonte, papel credenciado)
 *
 * EMITIR a DC-e é o `POST /api/fiscal/v2/documents` da D4 com `origin: { kind: 'declaracao_conteudo', id }`, `type: 'dce'` e
 * o `previewHash` desta prévia (junção no plugin da D4: nenhuma rota de emissão paralela; leitor e compositor da DC-e em
 * `fiscal/dce`). Sem credenciamento do papel pelo `open_notas_br`: 409 FISCAL_CAPABILITY_UNAVAILABLE.
 *
 * Ordem (padrão F2/F3): sessão (401) → empresa → RBAC → perfil (403 ACCESS_*) no `preValidation`, antes do corpo → zod (400) →
 * serviço com a trilha `fiscal.dce.declaration.*` na mesma transação → `successResponse`.
 * Junção: `app.ts` chama `registerFiscalDceRoutes(app)` depois de `registerFiscalDocumentRoutes`.
 */
export type FiscalDcePluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). */
  backend?: DceBackend<unknown>;
  /** Papéis credenciados pelo provedor (ONB-181). Padrão: credenciamento pendente (nenhum papel). */
  capabilities?: DceRoleCapabilities;
  clock?: { now(): Date };
  audit?: AuditSink;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: { tenantId: string; companyId: string }; actorId: string };

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400). Regras da fonte voltam do serviço como 422 com a lista.
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const idParams = z.object({ id: UUID }).strict();
const item = z.object({
  description: z.string().max(DCE_LIMITS.descriptionMax + 40),
  ncm: z.string().regex(/^(\d{2}|\d{8})$/u, 'NCM de 2 ou 8 dígitos.').nullable().optional(),
  quantityDec: z.string().max(20),
  unitValueCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  additionalInfo: z.string().max(DCE_LIMITS.itemInfoMax + 100).nullable().optional(),
}).strict();
const declarationBody = z.object({
  establishmentId: UUID,
  emitterRole: z.enum(DCE_EMITTER_ROLES),
  senderPartyId: UUID.nullable(),
  recipientPartyId: UUID,
  factDate: DATE,
  items: z.array(item).min(1).max(DCE_LIMITS.maxItems + 1),
  transport: z.object({ mode: z.enum(DCE_TRANSPORT_MODES), carrierCnpj: z.string().max(14).nullable().optional() }).strict(),
  additionalInfo: z.string().max(DCE_LIMITS.additionalInfoMax + 100).nullable().optional(),
  marketplaceSite: z.string().max(DCE_LIMITS.siteMax + 40).nullable().optional(),
}).strict();
const previewBody = z.object({}).strict();
const listQuery = z.object({
  establishmentId: UUID.optional(),
  recipientPartyId: UUID.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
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
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => DCE_ERROR_CODES.filter((code) => dceErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, codesWith(404), 'Declaração, pessoa ou estabelecimento não encontrado nesta empresa');
const E409 = errorEnvelope(409, codesWith(409), 'Declaração já tem DC-e emitida, credenciamento pendente ou emissor que não pôde confirmar agora');
const E422 = errorEnvelope(422, codesWith(422), 'A declaração está fora das regras da DC-e (Manual DC-e Anexo I e NT 2024.001 v1.40); detalhes com a fonte');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'Trilha fora do ar; nada foi gravado');
const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };
const write = { 200: ok('Atualizado'), 201: ok('Criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  create: { tags, security, summary: 'Cria uma declaração de conteúdo (origem da DC-e)', response: write,
    description: 'Corpo { establishmentId, emitterRole (marketplace | transportadora | proprio), senderPartyId (nulo só na emissão própria), recipientPartyId, '
      + 'factDate, items[{ description, ncm?, quantityDec, unitValueCents, additionalInfo? }], transport { mode (correios | conta_propria | transportadora), '
      + 'carrierCnpj? }, additionalInfo?, marketplaceSite? (obrigatório no marketplace) }. Sem tributo: DC-e não é nota fiscal. Exige notas fiscais: criar.' },
  list: { tags, security, summary: 'Lista as declarações de conteúdo', response: read,
    description: 'Filtros: establishmentId, recipientPartyId, limit, offset. Exige notas fiscais: ver ("só os seus" pelo dono).' },
  get: { tags, security, params, summary: 'Declaração de conteúdo', description: 'Exige notas fiscais: ver. `locked` = já tem DC-e emitida.', response: read },
  replace: { tags, security, params, summary: 'Troca o conteúdo da declaração (sem DC-e emitida)', response: write,
    description: 'Mesmo corpo da criação. Com DC-e emitida: 409 DCE_DECLARATION_LOCKED. Exige notas fiscais: editar.' },
  preview: { tags, security, params, summary: 'Prévia da DC-e', response: write,
    description: 'Devolve o previewHash que a emissão exige, os itens, o total, erros e avisos com a fonte, o aviso de que a DC-e não substitui nota fiscal '
      + 'e o credenciamento do papel (role { role, credentialed, emitterUnavailable, step }: emitterUnavailable = não foi possível perguntar ao '
      + 'emissor agora, diferente de credenciamento pendente). CPF mascarado; nada é enviado nem gravado. Exige notas fiscais: criar.' },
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
  await requireAccess(request, { resource: 'fiscal', action });
};

/** "Só os seus": true quando TODA concessão da ação em `fiscal` é só dos seus (o dono nunca). Sessão sem empresa: true (falha fechada); outro erro propaga. */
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

function inputOf(body: z.infer<typeof declarationBody>): DceDeclarationInput {
  return {
    establishmentId: body.establishmentId,
    emitterRole: body.emitterRole,
    senderPartyId: body.senderPartyId,
    recipientPartyId: body.recipientPartyId,
    factDate: body.factDate,
    items: body.items.map((line) => ({
      description: line.description, ncm: line.ncm ?? null, quantityDec: line.quantityDec, unitValueCents: line.unitValueCents, additionalInfo: line.additionalInfo ?? null,
    })),
    transport: { mode: body.transport.mode, carrierCnpj: body.transport.carrierCnpj ?? null },
    additionalInfo: body.additionalInfo ?? null,
    marketplaceSite: body.marketplaceSite ?? null,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

/**
 * Peças da DC-e montadas uma vez só (Postgres por padrão): o app liga as MESMAS peças nas rotas da declaração e na
 * emissão da D4 (leitor de origem `declaracao_conteudo` e compositor da DC-e), para a prévia e a emissão enxergarem a mesma
 * declaração e o mesmo credenciamento do papel.
 */
export function createDceWiring(app: FastifyInstance, dependencies: FiscalDcePluginDependencies = {}): {
  backend: DceBackend<unknown>;
  capabilities: DceRoleCapabilities;
  originReader: FiscalOriginReader;
} {
  const backend = dependencies.backend ?? (postgresDceBackend(app.database, {
    valueOf: dceItemValueCents,
    municipalities: fiscalReferenceMunicipalityNames(new FiscalReferenceService({ repository: new PostgresFiscalReferenceRepository(app.database) })),
  }) as unknown as DceBackend<unknown>);
  return {
    backend,
    // F4-M9 (achado no navegador): sem injeção, o papel credenciado vem do emissor do modelo (ONB-181, `/v2/capacidades`) pelo
    // roteador; sem o conjunto de emissores montado (app de teste), continua pendente.
    capabilities: dependencies.capabilities ?? (app.hasDecorator('fiscalProviders')
      ? liveDceRoleCapabilities(app.fiscalProviders.router, { warn: (payload) => app.log.warn(payload, 'fiscal.capacidades.dce_indisponivel') })
      : pendingDceRoleCapabilities),
    originReader: createDceOriginReader({ backend }),
  };
}

export async function registerFiscalDceRoutes(app: FastifyInstance, dependencies: FiscalDcePluginDependencies = {}): Promise<void> {
  const { backend, capabilities } = createDceWiring(app, dependencies);
  const clock = dependencies.clock ?? { now: () => new Date() };
  const service = new DceDeclarationService({ backend, clock, capabilities });
  const releaseNotice = releaseNotices(app.database, clock);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, session: Session, action: AccessAction): Promise<DceActorContext> => {
    const hook = auditHook(request, sink);
    return {
      ...session.scope,
      actorId: session.actorId,
      actorKind: 'pessoa',
      requestId: request.id,
      ownOnly: await ownOnlyFor(request, action),
      reachesParty: partyReach(session.actorId, await request.server.access.forRequest(request), session.scope),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id.toLowerCase();

  app.post('/api/fiscal/v2/dce/declarations', { schema: schemas.create, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = declarationBody.parse(request.body);
    const declaration = await service.create(await contextOf(request, session, 'create'), inputOf(body));
    return reply.status(201).send(successResponse({ declaration }, request.id));
  });

  app.get('/api/fiscal/v2/dce/declarations', { schema: schemas.list, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = Object.fromEntries(Object.entries(listQuery.parse(request.query ?? {})).filter(([, value]) => value !== undefined)) as DceListQuery;
    const result = await service.list(await contextOf(request, session, 'view'), query);
    return successResponse({ items: result.rows, total: result.total }, request.id);
  });

  app.get('/api/fiscal/v2/dce/declarations/:id', { schema: schemas.get, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ declaration: await service.get(await contextOf(request, session, 'view'), idOf(request)) }, request.id);
  });

  app.put('/api/fiscal/v2/dce/declarations/:id', { schema: schemas.replace, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = declarationBody.parse(request.body);
    return successResponse({ declaration: await service.replace(await contextOf(request, session, 'edit'), id, inputOf(body)) }, request.id);
  });

  app.post('/api/fiscal/v2/dce/declarations/:id/preview', { schema: schemas.preview, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    previewBody.parse(request.body ?? {});
    const preview = await service.preview(await contextOf(request, session, 'create'), id);
    // R-27-25: a DC-e só é oferecida quando pode sair; travada, a prévia diz por quê. `taxpayer: null` como na emissão (DC-e não tem perfil).
    const warnings = await releaseNotice(session.scope, { establishmentId: preview.establishmentId, model: 'dce', purpose: 'normal', factDate: preview.factDate, taxpayer: null });
    return successResponse({ preview: { ...preview, canEmit: preview.canEmit && warnings.length === 0, warnings, ...blockedBy(warnings) } }, request.id);
  });
}
