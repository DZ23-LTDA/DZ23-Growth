import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { PostgresFiscalReferenceRepository } from '../fiscal-reference/fiscal-reference.repository.js';
import { blockedBy, releaseNotices } from '../fiscal/issuance/issue-day.js';
import { gateTaxpayerOf } from '../fiscal/release-gates/index.js';
import { fiscalCodeLookupFromRepository } from '../fiscal/tax-engine/engine-ports.js';
import { FISCAL_PREVIEW_ERROR_CODES, fiscalPreviewErrorStatus } from '../fiscal/tax-engine/preview.service.js';
import { TransportTaxPreviewService } from '../fiscal/tax-engine/transport/index.js';
import { PostgresTaxRuleRepository, createTaxRuleResolver } from '../fiscal/tax-rules/index.js';
import { TransportServiceError, createCteOriginReader, postgresTransportServiceBackend } from '../fiscal/transport/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { postgresFiscalPreviewContext } from './fiscal-preview.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessResource } from '../access-control/access.types.js';
import type { TransportTaxPreview } from '../fiscal/tax-engine/transport/index.js';
import type { TaxClock } from '../fiscal/tax-rules/index.js';
import type { CteOriginPayload, TransportServiceBackend, TransportTaxPort } from '../fiscal/transport/index.js';

/**
 * F4-M2: prévia de impostos da prestação de transporte (a prestação ganha prévia igual à da venda, C5). Nada é gravado.
 *
 *   POST /api/fiscal/v2/transport-services/:id/tax-preview   notas fiscais: criar   ("só os seus" pelo dono da prestação)
 *
 * Lê a prestação no servidor (o MESMO leitor de origem da emissão, `cteOriginReader`), calcula o ICMS da prestação e o
 * IBS/CBS do CT-e (`fiscal/tax-engine/transport`) e devolve os grupos do leiaute, por imposto a regra que decidiu e a fonte,
 * avisos e o `previewHash` que a emissão (`POST /api/fiscal/v2/documents`, origem `prestacao_transporte`) confere — se a
 * prestação, o perfil, a regra de operação ou uma regra mudar, 409 FISCAL_PREVIEW_STALE. Recusa: 422 TAX_CALCULATION_GAPS
 * com `details.gaps` (inclusive TAX_RULE_PENDING_OFFICIAL_SOURCE com a regra que falta) e `details.items[].missing`.
 *
 * Ordem (padrão F2/F3): sessão (401) → empresa → RBAC → perfil (403 ACCESS_*) no `preValidation`, antes do corpo → zod
 * (400) → leitura da prestação (404) → cálculo → `successResponse`. Inventário: fragmento `f4-transporte-previa`.
 * Junção: `app.ts` chama `registerFiscalTransportPreviewRoutes(app, { service, backend: transportBackend })` com o MESMO
 * serviço passado ao compositor do CT-e (`createCteDocumentComposer({ taxes: createTransportTaxPort(service) })`).
 */
export const TRANSPORT_PREVIEW_ACCESS_RESOURCE: AccessResource = 'fiscal';

export type FiscalTransportPreviewPluginDependencies = {
  /** Padrão: Postgres (estabelecimento, perfil e regra de operação, regras e tabelas oficiais). */
  service?: TransportTaxPreviewService;
  /** Prestações (padrão: Postgres). O app passa o MESMO da M1. */
  backend?: TransportServiceBackend<unknown>;
  /** Relógio injetado. Padrão: o relógio do processo, só nesta borda HTTP. */
  clock?: TaxClock;
  /**
   * Porta do imposto do CT-e na EMISSÃO (lida pelo app.ts ao montar o compositor da M1). Padrão no app:
   * `createTransportTaxPort(service)` — o mesmo cálculo da prévia. O app de teste pode trocar (ex.: `transportTaxNotAvailable`).
   */
  taxes?: TransportTaxPort;
};

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const params = z.object({ id: UUID }).strict();
const body = z.object({}).strict();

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

const codesWith = (status: number) => FISCAL_PREVIEW_ERROR_CODES.filter((code) => fiscalPreviewErrorStatus(code) === status);
const schema = {
  tags: ['Fiscal'],
  security: [{ bearerAuth: [] }],
  summary: 'Prévia dos impostos da prestação de transporte (ICMS e IBS/CBS do CT-e; nada é gravado)',
  description: 'Sem corpo (ou {}). Devolve o grupo imp/ICMS, o IBSCBS (por entrega no simplificado), PIS/COFINS da prestação, totais (vTPrest, '
    + 'vTotDFe), por imposto a regra que decidiu e a fonte, avisos e o previewHash que a emissão confere. Exige notas fiscais: criar.',
  params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
  response: {
    200: { description: 'Prévia calculada (nada gravado)', type: 'object', additionalProperties: true },
    400: errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400), 'TAX_KNOWN_AT_INVALID'], 'Pedido inválido'),
    401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
    403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)'),
    404: errorEnvelope(404, [...codesWith(404), 'FISCAL_ORIGIN_NOT_FOUND', 'FISCAL_TRANSPORT_SERVICE_NOT_FOUND', 'FISCAL_OPERATION_RULE_NOT_FOUND',
      'FISCAL_PROFILE_ESTABLISHMENT_NOT_FOUND'], 'Prestação, estabelecimento ou regra de operação não encontrado'),
    409: errorEnvelope(409, [...codesWith(409), 'FISCAL_PROFILE_MISSING'], 'Sem regime tributário na data'),
    422: errorEnvelope(422, [...codesWith(422), 'TAX_KNOWN_AT_IN_FUTURE', 'TAX_RULE_SOURCE_HASH_MISMATCH'], 'O cálculo recusou: lista do que falta em details'),
  },
} as const;

type Session = { scope: { tenantId: string; companyId: string }; actorId: string };

function sessionOf(request: FastifyRequest): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

const accessFirst = async (request: FastifyRequest) => {
  sessionOf(request);
  await requireAccess(request, { resource: TRANSPORT_PREVIEW_ACCESS_RESOURCE, action: 'create' });
};

/** "Só os seus" na ação criar: true quando TODA concessão é só dos seus (o dono nunca). Sessão sem empresa: true (falha fechada); outro erro propaga. */
async function ownOnly(request: FastifyRequest): Promise<boolean> {
  try {
    const access = await request.server.access.forRequest(request);
    if (access.isOwner === true) return false;
    if (!decideAccess(request.actor?.id ?? '', access, { resource: TRANSPORT_PREVIEW_ACCESS_RESOURCE, action: 'create' }).allowed) return true;
    const grants = access.grants.filter((grant) => grant.resource === TRANSPORT_PREVIEW_ACCESS_RESOURCE && grant.actions.includes('create'));
    return grants.length === 0 || grants.every((grant) => grant.ownOnly === true);
  } catch (error) {
    // FIX-O9 (20): só "sem empresa na sessão" falha fechada; qualquer outro erro propaga (500 com log).
    if (!(error instanceof AccessContextError)) throw error;
    return true;
  }
}

/** Relógio do processo: só nesta borda HTTP (o cálculo recebe o relógio injetado). */
const processClock: TaxClock = { now: () => new Date() };

/** Serviço da prévia do transporte com as dependências do banco (o MESMO vai para a porta do compositor do CT-e). */
export function defaultTransportTaxPreviewService(app: FastifyInstance, clock: TaxClock = processClock): TransportTaxPreviewService {
  const references = new PostgresFiscalReferenceRepository(app.database);
  return new TransportTaxPreviewService({
    context: postgresFiscalPreviewContext(app, clock),
    resolver: createTaxRuleResolver({ repository: new PostgresTaxRuleRepository(app.database), clock }),
    codes: (tenantId) => fiscalCodeLookupFromRepository(references, tenantId),
    clock,
  });
}

/** O que vai na resposta: sem o insumo inteiro (perfil e regra de operação ficam no servidor). */
function view(preview: TransportTaxPreview) {
  const { result } = preview;
  return {
    previewHash: preview.previewHash,
    establishmentId: preview.establishmentId,
    model: preview.model,
    factDate: preview.factDate,
    knownAt: preview.knownAt,
    icms: result.icms,
    pisCofins: result.pisCofins,
    ibsCbs: result.ibsCbs,
    totals: result.totals,
    rules: preview.rules,
    warnings: preview.warnings,
  };
}

export async function registerFiscalTransportPreviewRoutes(app: FastifyInstance, dependencies: FiscalTransportPreviewPluginDependencies = {}): Promise<void> {
  const clock = dependencies.clock ?? processClock;
  const service = dependencies.service ?? defaultTransportTaxPreviewService(app, clock);
  const releaseNotice = releaseNotices(app.database, clock);
  const backend = dependencies.backend ?? (postgresTransportServiceBackend(app.database) as unknown as TransportServiceBackend<unknown>);
  const reader = createCteOriginReader(backend.repository);

  app.post('/api/fiscal/v2/transport-services/:id/tax-preview', { schema, preValidation: accessFirst }, async (request) => {
    const session = sessionOf(request);
    const id = params.parse(request.params ?? {}).id.toLowerCase();
    body.parse(request.body ?? {});
    const origin = await backend.transaction(session.scope, (tx) => reader.read(tx, session.scope, { kind: 'prestacao_transporte', id }, { actorId: session.actorId }));
    if (await ownOnly(request) && origin.ownerUserId !== session.actorId) throw new TransportServiceError('FISCAL_TRANSPORT_SERVICE_NOT_FOUND');
    const preview = await service.preview(session.scope, origin.payload as unknown as CteOriginPayload);
    const notices = await releaseNotice(session.scope, { establishmentId: preview.establishmentId, model: preview.model, purpose: 'normal', factDate: preview.factDate,
      taxpayer: gateTaxpayerOf(preview.input.establishment.profile) });
    return successResponse({ preview: { ...view(preview), warnings: [...notices, ...preview.warnings], ...blockedBy(notices) } }, request.id);
  });
}
