import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { assertOriginReach, originNotFound } from '../fiscal/origins/sale-origin.reader.js';
import { blockedBy, releaseNotices } from '../fiscal/issuance/issue-day.js';
import { gateTaxpayerOfCalculation } from '../fiscal/release-gates/index.js';
import {
  NFCOM_SERVICE_TYPES,
  NFCOM_SUBSCRIBER_TYPES,
  NFCOM_UFS,
  NFCOM_UNITS,
  NfcomSetupService,
  TELECOM_ERROR_CODES,
  postgresTelecomBackend,
  telecomErrorStatus,
  utilityPreviewNotWired,
} from '../fiscal/telecom/index.js';
import { PostgresFiscalReferenceRepository } from '../fiscal-reference/fiscal-reference.repository.js';
import { fiscalCodeLookupFromRepository } from '../fiscal/tax-engine/engine-ports.js';
import { PostgresTaxRuleRepository, createTaxRuleResolver } from '../fiscal/tax-rules/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { postgresFiscalPreviewContext } from './fiscal-preview.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessResource } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { ReleaseNotice } from '../fiscal/issuance/issue-day.js';
import type { FiscalPreviewDependencies } from '../fiscal/tax-engine/preview.service.js';
import type { TaxClock } from '../fiscal/tax-rules/index.js';
import type { TelecomActorContext, TelecomBackend, UtilityComposition, UtilityPreviewPort } from '../fiscal/telecom/index.js';

/**
 * F4-M5: cadastros da NFCom e a prévia da NFCom do ciclo do contrato.
 *
 *   GET  /api/fiscal/v2/telecom/product-profiles               notas fiscais: ver
 *   PUT  /api/fiscal/v2/telecom/product-profiles/:productId    configurações fiscais: editar (versão)
 *   GET  /api/fiscal/v2/telecom/subscribers                    notas fiscais: ver
 *   PUT  /api/fiscal/v2/telecom/subscribers/:contractId        configurações fiscais: editar (versão)
 *   POST /api/fiscal/v2/telecom/nfcom/preview                  notas fiscais: criar ("só os seus" pelo dono do contrato)
 *
 * Emitir a NFCom é o `POST /api/fiscal/v2/documents` da D4 com `origin: { kind: 'contrato_ciclo', id: '<contrato>:<ciclo>' }`,
 * `type: 'nfcom'` e o `previewHash` desta prévia (regra 6). Ordem (padrão F2/F3): sessão (401) → empresa → RBAC → perfil
 * (403 ACCESS_*) no `preValidation`, antes do corpo → zod (400) → serviço com a trilha na mesma transação → `successResponse`.
 * Junção: `app.ts` registra depois da D4, com a porta da prévia montada sobre as MESMAS peças da emissão.
 */
export const TELECOM_READ_RESOURCE: AccessResource = 'fiscal';
export const TELECOM_WRITE_RESOURCE: AccessResource = 'fiscal_setup';

export type FiscalTelecomPluginDependencies = {
  /** Padrão: Postgres (`app.database`). */
  backend?: TelecomBackend<unknown>;
  clock?: { now(): Date };
  audit?: AuditSink;
  /** Prévia da NFCom (o app liga sobre o leitor de origem e o compositor da emissão). Padrão: 409 com o motivo. */
  preview?: UtilityPreviewPort;
  /** Motor da NFCom/NFGas (perfil, regras, tabelas e relógio) lido pelo app.ts ao montar os compositores. Padrão: Postgres. */
  engine?: FiscalPreviewDependencies;
};

/** Relógio do processo: só nesta borda (o cálculo recebe o relógio injetado). */
const processClock: TaxClock = { now: () => new Date() };

/** O motor da NFCom e da NFGas sobre o Postgres: as MESMAS peças da prévia da C5 (perfil, regras da C1, tabelas oficiais). */
export function defaultUtilityEngine(app: FastifyInstance, clock: TaxClock = processClock): FiscalPreviewDependencies {
  const references = new PostgresFiscalReferenceRepository(app.database);
  return {
    context: postgresFiscalPreviewContext(app, clock),
    resolver: createTaxRuleResolver({ repository: new PostgresTaxRuleRepository(app.database), clock }),
    codes: (tenantId) => fiscalCodeLookupFromRepository(references, tenantId),
    clock,
  };
}

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: { tenantId: string; companyId: string }; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const VERSION = z.number().int().min(1).max(1_000_000);
const profileBody = z.object({
  cClass: z.string().regex(/^[0-9]{7}$/u, 'cClass com 7 dígitos (MOC NFCom 1.00a Anexo I, campo 94).'),
  prepaid: z.boolean(),
  unit: z.enum(NFCOM_UNITS),
  fustFunttel: z.boolean(),
  expectedRowVersion: VERSION.optional(),
}).strict();
const subscriberBody = z.object({
  subscriberCode: z.string().min(1).max(15),
  subscriberType: z.enum(NFCOM_SUBSCRIBER_TYPES),
  serviceType: z.enum(NFCOM_SERVICE_TYPES),
  serviceAddressCityIbge: z.string().regex(/^[0-9]{7}$/u, 'Município IBGE com 7 dígitos.'),
  mainTerminal: z.string().regex(/^[0-9]{7,12}$/u).nullable().optional(),
  mainTerminalUf: z.enum(NFCOM_UFS).nullable().optional(),
  expectedRowVersion: VERSION.optional(),
}).strict();
const previewBody = z.object({ contractId: UUID, cycleId: UUID, establishmentId: UUID }).strict();
const listQuery = z.object({
  contractId: UUID.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
}).strict();
/** FIX-O9 (20): a lista de perfis não filtra por contrato — `contractId` é recusado (400), nunca descartado calado. */
const profileListQuery = listQuery.omit({ contractId: true }).strict();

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

const codesWith = (status: number) => TELECOM_ERROR_CODES.filter((code) => telecomErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'TAX_CALCULATION_INPUT_INVALID', 'TAX_KNOWN_AT_INVALID'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, [...codesWith(404), 'FISCAL_ORIGIN_NOT_FOUND', 'FISCAL_ESTABLISHMENT_NOT_FOUND', 'FISCAL_OPERATION_RULE_NOT_FOUND'], 'Serviço, contrato, ciclo ou estabelecimento não encontrado nesta empresa');
const E409 = errorEnvelope(409, [...codesWith(409), 'CONTRACT_CYCLE_NOT_BILLED', 'SALE_NOT_CONFIRMED', 'FISCAL_ENGINE_NOT_READY', 'FISCAL_PROFILE_MISSING',
  'FISCAL_ORIGIN_KIND_NOT_AVAILABLE'], 'Conflito (versão velha, ciclo sem cobrança, prévia não ligada)');
const E422 = errorEnvelope(422, [...codesWith(422), 'TAX_CALCULATION_GAPS', 'TAX_KNOWN_AT_IN_FUTURE'], 'Fora do leiaute da NFCom ou o cálculo recusou: lista do que falta em details');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'Trilha fora do ar; nada foi gravado');
const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403 };
const write = { 200: ok('Gravado (versão nova)'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];

const schemas = {
  profileList: { tags, security, summary: 'Perfis da NFCom por serviço do catálogo', description: 'Filtros: limit, offset. Exige notas fiscais: ver.', response: read },
  profilePut: { tags, security, summary: 'Grava o perfil da NFCom do serviço (cClass, pré-pago, uMed, FUST/FUNTTEL)', response: write,
    params: { type: 'object', properties: { productId: { type: 'string', format: 'uuid' } } },
    description: 'Corpo { cClass (7 dígitos), prepaid, unit (1 minuto, 2 MB, 3 GB, 4 unidade), fustFunttel, expectedRowVersion? (obrigatória para alterar) }. '
      + 'O cClass é conferido na tabela oficial na emissão. Exige configurações fiscais: editar.' },
  subscriberList: { tags, security, summary: 'Assinantes da NFCom por contrato', description: 'Filtros: contractId, limit, offset. Exige notas fiscais: ver.', response: read },
  subscriberPut: { tags, security, summary: 'Grava o assinante da NFCom do contrato', response: write,
    params: { type: 'object', properties: { contractId: { type: 'string', format: 'uuid' } } },
    description: 'Corpo { subscriberCode (1-15), subscriberType (1-8, 99), serviceType (1-7), serviceAddressCityIbge, mainTerminal? (7-12 dígitos), mainTerminalUf?, '
      + 'expectedRowVersion? (obrigatória para alterar) }. Exige configurações fiscais: editar.' },
  preview: { tags, security, summary: 'Prévia da NFCom do ciclo do contrato (impostos com a fonte; nada é gravado)', response: { ...write, 200: ok('Prévia calculada (nada gravado)') },
    description: 'Corpo { contractId, cycleId, establishmentId }. Devolve previewHash, por item ICMS/PIS/COFINS/IBSCBS no leiaute, totais, regras com a fonte, avisos e '
      + 'as lacunas (FUST/FUNTTEL aguardando ato oficial, cClass fora da tabela). Exige notas fiscais: criar.' },
} as const;

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

const readFirst = async (request: FastifyRequest) => {
  sessionOf(request, 'workspace:data:read');
  await requireCompanyWideAccess(request, { resource: TELECOM_READ_RESOURCE, action: 'view' }); // FIX-O9: perfis e assinantes são da empresa
};
const writeFirst = async (request: FastifyRequest) => {
  sessionOf(request, 'workspace:data:write');
  await requireCompanyWideAccess(request, { resource: TELECOM_WRITE_RESOURCE, action: 'edit' }); // FIX-O9: configuração não tem dono
};
const createFirst = async (request: FastifyRequest) => {
  sessionOf(request, 'workspace:data:read');
  await requireAccess(request, { resource: TELECOM_READ_RESOURCE, action: 'create' });
};

/** "Só os seus" na ação criar: true quando TODA concessão é só dos seus (o dono nunca). Sessão sem empresa: true (falha fechada); outro erro propaga. */
export async function fiscalCreateOwnOnly(request: FastifyRequest): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return false;
    if (!decideAccess(request.actor?.id ?? '', access, { resource: 'fiscal', action: 'create' }).allowed) return true;
    const grants = access.grants.filter((grant) => grant.resource === 'fiscal' && grant.actions.includes('create'));
    return grants.length === 0 || grants.every((grant) => grant.ownOnly === true);
  } catch (error) {
    // FIX-O9 (20): só "sem empresa na sessão" falha fechada; qualquer outro erro propaga (500 com log).
    if (!(error instanceof AccessContextError)) throw error;
    return true;
  }
}

/** O que a tela mostra da prévia (o insumo inteiro e o snapshot ficam no servidor). */
export function utilityPreviewView(origin: { kind: string; id: string }, composition: UtilityComposition) {
  return {
    previewHash: composition.previewHash,
    model: composition.model,
    origin: { kind: origin.kind, id: origin.id },
    factDate: composition.factDate,
    knownAt: composition.knownAt,
    items: composition.taxes.items.map((item) => ({ itemId: item.itemId, icms: item.icms, pis: item.pis, cofins: item.cofins, ibsCbs: item.ibsCbs, ibsCbsBaseCents: item.baseCents })),
    totals: composition.totals,
    rules: composition.rules,
    warnings: composition.warnings,
  };
}

/** Prévia com o aviso da trava da Reforma na frente, quando a nota não vai sair (R-27-25). */
export async function utilityPreviewWithNotice(releaseNotice: ReleaseNotice, scope: Session['scope'], origin: { kind: string; id: string }, composition: UtilityComposition) {
  const view = utilityPreviewView(origin, composition);
  const notices = await releaseNotice(scope, { establishmentId: composition.calculation.establishmentId, model: composition.model, purpose: 'normal', factDate: composition.factDate,
    taxpayer: gateTaxpayerOfCalculation(composition.calculation.input) });
  return { ...view, warnings: [...notices, ...view.warnings], ...blockedBy(notices) };
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

export async function registerFiscalTelecomRoutes(app: FastifyInstance, dependencies: FiscalTelecomPluginDependencies = {}): Promise<void> {
  const clock = dependencies.clock ?? { now: () => new Date() };
  const backend = dependencies.backend ?? (postgresTelecomBackend(app.database) as unknown as TelecomBackend<unknown>);
  const service = new NfcomSetupService({ backend, clock });
  const releaseNotice = releaseNotices(app.database, clock);
  const preview = dependencies.preview ?? utilityPreviewNotWired;
  const sink = dependencies.audit ?? auditSinkOf(app);

  const ctx = (request: FastifyRequest, session: Session): TelecomActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session.scope, actorId: session.actorId,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };

  app.get('/api/fiscal/v2/telecom/product-profiles', { schema: schemas.profileList, preValidation: readFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = profileListQuery.parse(request.query ?? {});
    return successResponse(await service.listProfiles(session.scope, withoutUndefined(query)), request.id);
  });

  app.put('/api/fiscal/v2/telecom/product-profiles/:productId', { schema: schemas.profilePut, preValidation: writeFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { productId } = z.object({ productId: UUID }).strict().parse(request.params ?? {});
    const body = profileBody.parse(request.body);
    const result = await service.upsertProfile(ctx(request, session), withoutUndefined({ ...body, productId: productId.toLowerCase() }));
    return successResponse({ profile: result.profile, created: result.created }, request.id);
  });

  app.get('/api/fiscal/v2/telecom/subscribers', { schema: schemas.subscriberList, preValidation: readFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse(await service.listSubscribers(session.scope, withoutUndefined(listQuery.parse(request.query ?? {}))), request.id);
  });

  app.put('/api/fiscal/v2/telecom/subscribers/:contractId', { schema: schemas.subscriberPut, preValidation: writeFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { contractId } = z.object({ contractId: UUID }).strict().parse(request.params ?? {});
    const body = subscriberBody.parse(request.body);
    const result = await service.upsertSubscriber(ctx(request, session), withoutUndefined({ ...body, contractId: contractId.toLowerCase() }));
    return successResponse({ subscriber: result.subscriber, created: result.created }, request.id);
  });

  app.post('/api/fiscal/v2/telecom/nfcom/preview', { schema: schemas.preview, preValidation: createFirst }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const body = previewBody.parse(request.body);
    const ownOnly = await fiscalCreateOwnOnly(request);
    const { origin, composition } = await preview.preview(session.scope, session.actorId, body, ownOnly);
    assertOriginReach({ actorId: session.actorId, ownOnly }, origin.ownerUserId, () => originNotFound('O contrato'));
    return successResponse(await utilityPreviewWithNotice(releaseNotice, session.scope, origin, composition), request.id);
  });
}
