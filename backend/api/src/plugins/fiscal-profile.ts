import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  CRT_VALUES,
  EMISSION_ENVIRONMENTS,
  FISCAL_PROFILE_ERROR_CODES,
  FISCAL_PROVIDER_MODELS,
  FISCAL_PROVIDER_OVERRIDES,
  FiscalProfileError,
  FiscalProfileService,
  IBS_CBS_REGIMES,
  OPERATION_DOCUMENT_TYPES,
  OPERATION_PURPOSES,
  PIS_COFINS_REGIMES,
  TAX_REGIMES,
  fiscalProfileErrorStatus,
  postgresFiscalProfileBackend,
} from '../fiscal/profile/index.js';
import { issueDayReader } from '../fiscal/issuance/issue-day.js';
import { gateTaxpayerOf, productionReleaseGates, profileReleaseStatus } from '../fiscal/release-gates/index.js';
import { REFORM_CHARGE_SINCE } from '../fiscal/tax-rules/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalProfileActorContext, FiscalProfileBackend, FiscalProfileScope, OperationRuleInput } from '../fiscal/profile/index.js';
import type { TaxClock } from '../fiscal/tax-rules/index.js';

/**
 * F4-C2: API do perfil fiscal versionado do estabelecimento e das regras por operação (natureza de operação).
 *
 *   GET  /api/fiscal/profile/:establishmentId/regime?on=&knownAt=        fiscal_setup: ver      perfil da data + linha do tempo
 *   POST /api/fiscal/profile/:establishmentId/regime                     fiscal_setup: editar   versão nova (idempotencyKey 16–128)
 *   GET  /api/fiscal/profile/:establishmentId/release?on=&ibsCbsRegime=  fiscal_setup: ver      R27-A5: estado da trava da Reforma na data
 *   POST /api/fiscal/profile/:establishmentId/activation/preview         fiscal_setup: aprovar  o que vai acontecer + previewHash
 *   POST /api/fiscal/profile/:establishmentId/activation                 fiscal_setup: aprovar  liga produção/Focus (ponte, por modelo) com o previewHash
 *   GET  /api/fiscal/operation-rules?on=&knownAt=                        fiscal_setup: ver      regras vigentes na data
 *   POST /api/fiscal/operation-rules                                     fiscal_setup: editar   regra nova ou versão nova
 *   POST /api/fiscal/operation-rules/defaults                            fiscal_setup: editar   regras padrão que faltam (sem alíquota)
 *
 * Ordem (padrão de rota da F2/F3): sessão (401) → empresa ativa da sessão → RBAC `workspace:data:read|write` → perfil
 * (403 ACCESS_*) — tudo no `preValidation`, antes de ler o corpo — → zod (400) → serviço numa transação da empresa com a
 * trilha `fiscal_rule.*` na mesma transação → `successResponse`.
 *
 * Inventário de acesso: fragmento `f4-perfil-fiscal`. Junção: `app.ts` chama `registerFiscalProfileRoutes(app)` depois
 * de `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export type FiscalProfilePluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). App de teste: `inMemoryFiscalProfileBackend({ clock })`. */
  backend?: FiscalProfileBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** Relógio injetado (o "agora" do `knownAt` padrão). Padrão: o relógio do processo, só nesta borda HTTP. */
  clock?: TaxClock;
};

type Session = { scope: FiscalProfileScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400). Regras do domínio voltam do serviço como 4xx.
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use AAAA-MM-DD.');
const KEY = z.string().trim().min(16).max(128);
const REASON = z.string().max(500);
const CODE = z.string().max(20).nullable();
const PPM = z.number().int().min(0).max(1_000_000);
const establishmentParams = z.object({ establishmentId: UUID }).strict();
const readQuery = z.object({ on: DATE.optional(), knownAt: z.string().max(40).optional() }).strict();
const releaseQuery = z.object({ on: DATE, ibsCbsRegime: z.enum(IBS_CBS_REGIMES).optional() }).strict();
const rulesQuery = z.object({ on: DATE, knownAt: z.string().max(40).optional() }).strict();

const regimeBody = z.object({
  idempotencyKey: KEY,
  regime: z.enum(TAX_REGIMES),
  validFrom: DATE,
  reason: REASON,
  crt: z.enum(CRT_VALUES).optional(),
  pisCofinsRegime: z.enum(PIS_COFINS_REGIMES).optional(),
  ibsCbsRegime: z.enum(IBS_CBS_REGIMES).optional(),
  issRetentionDefault: z.boolean().optional(),
  expectedVersionId: UUID.nullable().optional(),
}).strict();

const activationFields = {
  emissionEnvironment: z.enum(EMISSION_ENVIRONMENTS).optional(),
  fiscalProviderOverride: z.enum(FISCAL_PROVIDER_OVERRIDES).nullable().optional(),
  fiscalProviderModels: z.array(z.enum(FISCAL_PROVIDER_MODELS)).min(1).max(FISCAL_PROVIDER_MODELS.length).nullable().optional(),
  validFrom: DATE,
  reason: REASON,
};
const previewBody = z.object(activationFields).strict();
const activationBody = z.object({ ...activationFields, previewHash: z.string().regex(/^[0-9a-f]{64}$/u), idempotencyKey: KEY }).strict();

const ruleBody = z.object({
  idempotencyKey: KEY,
  ruleId: UUID.optional(),
  expectedVersion: z.number().int().min(1).optional(),
  name: z.string().max(200),
  documentType: z.enum(OPERATION_DOCUMENT_TYPES),
  purpose: z.enum(OPERATION_PURPOSES),
  cfopInternal: CODE.optional(),
  cfopInterstate: CODE.optional(),
  cfopExport: CODE.optional(),
  icms: z.object({ cst: CODE.optional(), csosn: CODE.optional(), ratePpm: PPM.nullable().optional(), baseReductionPpm: PPM.optional(), cBenef: CODE.optional() })
    .strict().optional(),
  // ONB-T13: cEnq = enquadramento legal do IPI (3 dígitos; a regra confere a forma e a faixa do CST).
  ipi: z.object({ cst: CODE.optional(), useTipi: z.boolean().optional(), cEnq: CODE.optional() }).strict().optional(),
  pisCofins: z.object({ cst: CODE.optional() }).strict().optional(),
  iss: z.object({ lc116: CODE.optional(), ratePpm: PPM.nullable().optional(), retained: z.boolean().nullable().optional(), municipalTaxCode: CODE.optional() })
    .strict().optional(),
  ibsCbs: z.object({ cstIbsCbs: CODE.optional(), cclasstrib: CODE.optional() }).strict().optional(),
  validFrom: DATE,
  validTo: DATE.nullable().optional(),
  validatedBy: z.string().max(200).nullable().optional(),
}).strict();

const defaultsBody = z.object({}).strict();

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

const codesWith = (status: number) => FISCAL_PROFILE_ERROR_CODES.filter((code) => fiscalProfileErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido inválido (campo fora do formato, campo desconhecido, data torta)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, codesWith(404), 'Estabelecimento ou regra não encontrado nesta empresa');
const E409 = errorEnvelope(409, codesWith(409), 'Conflito com o que já está gravado (versão, nome, chave reusada, prévia vencida, perfil ausente)');
const E422 = errorEnvelope(422, codesWith(422), 'Regra do domínio (CRT × regime, CFOP × abrangência, ppm, vigência, knownAt no futuro)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');

const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422 };
const write = { 200: ok('O mesmo de antes, com a mesma chave'), 201: ok('Versão gravada'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const params = { type: 'object', properties: { establishmentId: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  readRegime: {
    tags, security, params, summary: 'Perfil fiscal do estabelecimento na data e linha do tempo',
    description: 'Query on (AAAA-MM-DD, opcional) e knownAt (ISO, opcional, nunca no futuro). Sem perfil na data: profile null e missing com a próxima ação. '
      + 'Exige configurações fiscais: ver.',
    response: read,
  },
  changeRegime: {
    tags, security, params, summary: 'Muda o regime tributário a partir de uma data (versão nova)',
    description: 'Corpo { idempotencyKey, regime, validFrom, reason, crt?, pisCofinsRegime?, ibsCbsRegime?, issRetentionDefault?, expectedVersionId? }. Versões anteriores ficam; '
      + 'notas de antes de validFrom não mudam. CBS e IBS por fora (simples_hibrido): só Simples Nacional, sem MEI, de 1º de janeiro ou 1º de julho, do primeiro semestre com a opção em diante; '
      + 'ausente, a opção da data continua. expectedVersionId (a versão que a pessoa viu nessa data; null = nenhuma) mudou → 409 FISCAL_PROFILE_VERSION_CONFLICT. Exige configurações fiscais: editar.',
    response: write,
  },
  readRelease: {
    tags, security, params, summary: 'Estado da trava de emissão da Reforma Tributária na data',
    description: 'Query on (AAAA-MM-DD, a data da operação) e ibsCbsRegime? (pergunta "e se", sem gravar). Diz, por modelo, se existe liberação para o contribuinte (open, gateId, '
      + 'message, nextStep), o resumo e o estado: liberada, parcial ou travada. Só lê; a emissão confere de novo. Sem perfil na data: release null e missing. Exige configurações fiscais: ver.',
    response: read,
  },
  previewActivation: {
    tags, security, params, summary: 'Prévia de ligar produção ou a Focus NFe (ponte) por modelo',
    description: 'Corpo { emissionEnvironment?, fiscalProviderOverride? (focus_nfe ou null = emissor fiscal), fiscalProviderModels? (modelos que saem pela '
      + 'Focus; null = todos; só com a Focus ligada), validFrom, reason }. Devolve o que vai acontecer, cada vigência afetada '
      + '(affected: validFrom, validTo, current, proposed) e o previewHash. Nenhuma vigência muda → 409 FISCAL_PROFILE_UNCHANGED. '
      + 'Exige configurações fiscais: aprovar.',
    response: { ...read, 409: E409 },
  },
  activate: {
    tags, security, params, summary: 'Liga/desliga produção ou a Focus NFe (ponte) por modelo (com o previewHash da prévia)',
    description: 'Mesmo corpo da prévia + previewHash + idempotencyKey. Perfil mudou depois da prévia → 409 FISCAL_PREVIEW_STALE. Exige configurações fiscais: aprovar.',
    response: write,
  },
  listRules: { tags, security, summary: 'Regras por operação vigentes na data', description: 'Query on (AAAA-MM-DD) e knownAt?. Exige configurações fiscais: ver.', response: read },
  saveRule: {
    tags, security, summary: 'Grava regra por operação (nova ou versão nova)',
    description: 'CFOP por abrangência (interno 1/5, interestadual 2/6, exportação 3/7), CST/CSOSN, cClassTrib, alíquotas em ppm inteiro (configuração da empresa). '
      + 'Com ruleId: expectedVersion obrigatório. Exige configurações fiscais: editar.',
    response: write,
  },
  installDefaults: {
    tags, security, summary: 'Cria as regras por operação padrão que faltam (sem alíquota)', description: 'Idempotente. Exige configurações fiscais: editar.',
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
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil. */
const accessFirst = (action: Extract<AccessAction, 'view' | 'edit' | 'approve'>) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireCompanyWideAccess(request, { resource: 'fiscal_setup', action }); // FIX-O9: configuração não tem dono
};

/** Relógio do processo: só nesta borda HTTP (o motor e o perfil recebem o relógio injetado). */
const processClock: TaxClock = { now: () => new Date() };

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerFiscalProfileRoutes(app: FastifyInstance, dependencies: FiscalProfilePluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresFiscalProfileBackend(app.database) as FiscalProfileBackend<unknown>);
  const service = new FiscalProfileService({ backend, clock: dependencies.clock ?? processClock });
  const today = issueDayReader(app.database, dependencies.clock ?? processClock);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = (request: FastifyRequest, session: Session): FiscalProfileActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };
  const establishmentOf = (request: FastifyRequest) => establishmentParams.parse(request.params ?? {}).establishmentId;

  app.get('/api/fiscal/profile/:establishmentId/regime', { schema: schemas.readRegime, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const establishmentId = establishmentOf(request);
    const query = readQuery.parse(request.query ?? {});
    const versions = await service.timeline(session.scope, establishmentId, query.knownAt);
    const profile = query.on === undefined ? null : await service.findAt(session.scope, establishmentId, query.on, query.knownAt);
    const missing = query.on !== undefined && profile === null
      ? { code: 'FISCAL_PROFILE_MISSING', message: new FiscalProfileError('FISCAL_PROFILE_MISSING').message }
      : null;
    return successResponse({ profile, versions, missing, chargeStartsOn: REFORM_CHARGE_SINCE }, request.id);
  });

  app.post('/api/fiscal/profile/:establishmentId/regime', { schema: schemas.changeRegime, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const establishmentId = establishmentOf(request);
    const { idempotencyKey, ...body } = regimeBody.parse(request.body);
    const result = await service.changeRegimeWithReplay(contextOf(request, session), establishmentId, exact(body), idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ profile: result.profile }, request.id));
  });

  app.get('/api/fiscal/profile/:establishmentId/release', { schema: schemas.readRelease, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const establishmentId = establishmentOf(request);
    const { on, ibsCbsRegime } = releaseQuery.parse(request.query ?? {});
    const profile = await service.findAt(session.scope, establishmentId, on);
    if (!profile) return successResponse({ release: null, missing: { code: 'FISCAL_PROFILE_MISSING', message: new FiscalProfileError('FISCAL_PROFILE_MISSING').message } }, request.id);
    const taxpayer = gateTaxpayerOf(ibsCbsRegime === undefined ? profile : { ...profile, ibsCbsRegime });
    return successResponse({ release: profileReleaseStatus(productionReleaseGates, taxpayer, on, await today(session.scope, establishmentId), profile.emissionEnvironment), missing: null }, request.id);
  });

  app.post('/api/fiscal/profile/:establishmentId/activation/preview', { schema: schemas.previewActivation, preValidation: accessFirst('approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const establishmentId = establishmentOf(request);
    const body = previewBody.parse(request.body);
    return successResponse({ preview: await service.previewActivation(session.scope, establishmentId, exact(body)) }, request.id);
  });

  app.post('/api/fiscal/profile/:establishmentId/activation', { schema: schemas.activate, preValidation: accessFirst('approve') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const establishmentId = establishmentOf(request);
    const { idempotencyKey, ...body } = activationBody.parse(request.body);
    const result = await service.activateWithReplay(contextOf(request, session), establishmentId, exact(body), idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ profile: result.profile }, request.id));
  });

  app.get('/api/fiscal/operation-rules', { schema: schemas.listRules, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = rulesQuery.parse(request.query ?? {});
    return successResponse({ items: await service.listOperationRules(session.scope, query.on, query.knownAt) }, request.id);
  });

  app.post('/api/fiscal/operation-rules', { schema: schemas.saveRule, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey, ...body } = ruleBody.parse(request.body);
    const result = await service.saveOperationRuleWithReplay(contextOf(request, session), exact(body) as OperationRuleInput, idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ rule: result.rule }, request.id));
  });

  app.post('/api/fiscal/operation-rules/defaults', { schema: schemas.installDefaults, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    defaultsBody.parse(request.body ?? {});
    return successResponse(await service.installDefaultOperationRules(contextOf(request, session)), request.id);
  });
}

/** Opcional exato: tira as chaves `undefined` (o domínio distingue ausente de `null`). */
function exact<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}
