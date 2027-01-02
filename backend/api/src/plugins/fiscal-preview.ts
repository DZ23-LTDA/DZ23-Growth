import { z } from 'zod';

import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { EstablishmentError, EstablishmentService, postgresEstablishmentBackend } from '../establishments/index.js';
import { PostgresFiscalReferenceRepository } from '../fiscal-reference/fiscal-reference.repository.js';
import { blockedBy, releaseNotices } from '../fiscal/issuance/issue-day.js';
import { FiscalProfileService, OPERATION_PURPOSES, postgresFiscalProfileBackend } from '../fiscal/profile/index.js';
import { gateTaxpayerOf } from '../fiscal/release-gates/index.js';
import { fiscalCodeLookupFromRepository } from '../fiscal/tax-engine/engine-ports.js';
import {
  FISCAL_PREVIEW_ERROR_CODES,
  FiscalPreviewService,
  PREVIEW_DOCUMENT_MODELS,
  fiscalCalculationDraftSchema,
  fiscalPreviewErrorStatus,
} from '../fiscal/tax-engine/preview.service.js';
import { PostgresTaxRuleRepository, createTaxRuleResolver } from '../fiscal/tax-rules/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource } from '../access-control/access.types.js';
import type { FiscalPreview, FiscalPreviewContext, FiscalPreviewScope } from '../fiscal/tax-engine/preview.service.js';
import type { TaxClock } from '../fiscal/tax-rules/index.js';

/**
 * F4-C5: API de prévia e simulação de impostos (REQ-F4-028, REQ-F4-092). Nada é gravado: a prévia só calcula.
 *
 *   POST /api/fiscal/preview      notas fiscais: criar         prévia de quem vai emitir (devolve o previewHash que a
 *                                                              emissão confere — regra 6)
 *   POST /api/fiscal/simulation   configurações fiscais: ver   simulação com itens soltos para o contador conferir as
 *                                                              regras; aceita knownAt do passado (recálculo)
 *
 * Corpo: { establishmentId, type (nfe, nfce, nfse, nfse_nacional), purpose?, factDate, draft { operationRuleId, recipient,
 * header?, originalFactDate?, items[] } } (+ knownAt? só na simulação). Resposta: o cálculo, por item e imposto a regra
 * que decidiu e a fonte dela, avisos e o previewHash; recusa 422 TAX_CALCULATION_GAPS com `details.gaps` e
 * `details.items[].missing` (o que falta, com a próxima ação).
 *
 * Ordem (padrão da F2/F3): sessão (401) → empresa da sessão → RBAC `workspace:data:read` → perfil (403 ACCESS_*) — tudo
 * no `preValidation`, antes de ler o corpo — → zod (400) → serviço → `successResponse`. Escopo por estabelecimento: H6.
 * Inventário: fragmento `f4-previa-fiscal`. Junção: `app.ts` chama `registerFiscalPreviewRoutes(app, fiscalPreview)` depois
 * de `registerAccessControl`.
 */
export type FiscalPreviewPluginDependencies = {
  /** Padrão: Postgres (estabelecimentos, perfil fiscal, regras e tabelas oficiais no escopo da empresa). */
  service?: FiscalPreviewService;
  /** Relógio injetado (o "agora" da prévia). Padrão: o relógio do processo, só nesta borda HTTP. */
  clock?: TaxClock;
};

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use AAAA-MM-DD.');
const common = {
  establishmentId: UUID,
  type: z.enum(PREVIEW_DOCUMENT_MODELS),
  purpose: z.enum(OPERATION_PURPOSES).default('normal'),
  factDate: DATE,
  draft: fiscalCalculationDraftSchema,
};
const previewBody = z.object(common).strict();
const simulationBody = z.object({
  ...common,
  knownAt: z.string().max(40).refine((value) => !Number.isNaN(Date.parse(value)), 'knownAt: instante ISO 8601.').optional(),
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
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => FISCAL_PREVIEW_ERROR_CODES.filter((code) => fiscalPreviewErrorStatus(code) === status);
const responses = {
  200: { description: 'Prévia calculada (nada gravado)', type: 'object', additionalProperties: true },
  400: errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400), 'TAX_KNOWN_AT_INVALID'], 'Pedido inválido (campo fora do formato ou desconhecido)'),
  401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
  403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)'),
  404: errorEnvelope(404, [...codesWith(404), 'FISCAL_OPERATION_RULE_NOT_FOUND', 'FISCAL_PROFILE_ESTABLISHMENT_NOT_FOUND'], 'Estabelecimento ou regra de operação não encontrado'),
  409: errorEnvelope(409, [...codesWith(409), 'FISCAL_PROFILE_MISSING'], 'Sem regime tributário na data ou modelo sem cálculo ligado'),
  422: errorEnvelope(422, [...codesWith(422), 'TAX_KNOWN_AT_IN_FUTURE', 'TAX_RULE_SOURCE_HASH_MISMATCH'], 'O cálculo recusou: lista do que falta em details'),
};
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const schemas = {
  preview: {
    tags, security, summary: 'Prévia dos impostos antes de emitir (nada é gravado)',
    description: 'Corpo { establishmentId, type, purpose?, factDate, draft }. Devolve por item e imposto a regra que decidiu e a fonte, avisos e o '
      + 'previewHash que a emissão confere (409 FISCAL_PREVIEW_STALE se algo mudar). Exige notas fiscais: criar.',
    response: responses,
  },
  simulation: {
    tags, security, summary: 'Simulação de impostos com itens soltos (conferência das regras)',
    description: 'Mesmo corpo da prévia + knownAt opcional (instante do passado: recálculo com as regras conhecidas naquele instante). '
      + 'Exige configurações fiscais: ver.',
    response: responses,
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest): FiscalPreviewScope {
  requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  return scope;
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil. */
const accessFirst = (resource: AccessResource, action: AccessAction) => async (request: FastifyRequest) => {
  sessionOf(request);
  // FIX-O9: a simulação lê a configuração da empresa inteira (fiscal_setup) — "só os seus" recusa.
    await (resource === 'fiscal_setup' ? requireCompanyWideAccess : requireAccess)(request, { resource, action });
};

/** Relógio do processo: só nesta borda HTTP (o motor recebe o relógio injetado). */
const processClock: TaxClock = { now: () => new Date() };

/** Contexto padrão (Postgres): estabelecimento (A3), perfil e regra de operação (C2). */
export function postgresFiscalPreviewContext(app: Pick<FastifyInstance, 'database'>, clock: TaxClock): FiscalPreviewContext {
  const establishments = new EstablishmentService(postgresEstablishmentBackend(app.database));
  const profiles = new FiscalProfileService({ backend: postgresFiscalProfileBackend(app.database), clock });
  return {
    async establishment(scope, id) {
      try {
        const found = await establishments.get(scope, id);
        return { id: found.id, uf: found.uf, cityIbge: found.cityIbge, active: found.active };
      } catch (error) {
        if (error instanceof EstablishmentError && error.code === 'ESTABLISHMENT_NOT_FOUND') return null;
        throw error;
      }
    },
    profileAt: (scope, id, factDate, knownAt) => profiles.profileAt(scope, id, factDate, knownAt),
    operationRuleAt: (scope, ruleId, factDate, knownAt) => profiles.operationRuleAt(scope, ruleId, factDate, knownAt),
  };
}

/** Serviço da prévia com as dependências do banco (também usado pelo compositor da emissão, na junção). */
export function defaultFiscalPreviewService(app: Pick<FastifyInstance, 'database'>, clock: TaxClock = processClock): FiscalPreviewService {
  const references = new PostgresFiscalReferenceRepository(app.database);
  return new FiscalPreviewService({
    context: postgresFiscalPreviewContext(app, clock),
    resolver: createTaxRuleResolver({ repository: new PostgresTaxRuleRepository(app.database), clock }),
    codes: (tenantId) => fiscalCodeLookupFromRepository(references, tenantId),
    clock,
  });
}

/** O que vai na resposta: sem o insumo inteiro (perfil e regra de operação ficam no servidor). */
function view(preview: FiscalPreview) {
  const { input: _input, ...rest } = preview;
  return rest;
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerFiscalPreviewRoutes(app: FastifyInstance, dependencies: FiscalPreviewPluginDependencies = {}): Promise<void> {
  const clock = dependencies.clock ?? processClock;
  const service = dependencies.service ?? defaultFiscalPreviewService(app, clock);
  const releaseNotice = releaseNotices(app.database, clock);

  app.post('/api/fiscal/preview', { schema: schemas.preview, preValidation: accessFirst('fiscal', 'create') }, async (request) => {
    const scope = sessionOf(request);
    const body = previewBody.parse(request.body);
    const preview = await service.preview(scope, { establishmentId: body.establishmentId, model: body.type, purpose: body.purpose, factDate: body.factDate,
      draft: body.draft });
    // R-27-25: a nota que a trava vai recusar avisa já na prévia (a simulação, que só confere regras, não).
    const notices = await releaseNotice(scope, { establishmentId: preview.establishmentId, model: preview.model, purpose: preview.purpose === 'remessa' ? 'normal' : preview.purpose,
      factDate: body.purpose === 'devolucao' || body.purpose === 'complementar' ? body.draft.originalFactDate ?? preview.factDate : preview.factDate,
      taxpayer: gateTaxpayerOf(preview.input.emitter.profile), environment: preview.input.emitter.profile.emissionEnvironment });
    return successResponse({ preview: { ...view({ ...preview, warnings: [...notices, ...preview.warnings] }), ...blockedBy(notices) } }, request.id);
  });

  app.post('/api/fiscal/simulation', { schema: schemas.simulation, preValidation: accessFirst('fiscal_setup', 'view') }, async (request) => {
    const scope = sessionOf(request);
    const body = simulationBody.parse(request.body);
    const simulation = await service.preview(scope, { establishmentId: body.establishmentId, model: body.type, purpose: body.purpose, factDate: body.factDate,
      draft: body.draft }, body.knownAt === undefined ? {} : { knownAt: new Date(body.knownAt) });
    return successResponse({ simulation: view(simulation) }, request.id);
  });
}
