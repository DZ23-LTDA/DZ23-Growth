import { z } from 'zod';

import { AuditWriteError, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  ContractAdjustmentService,
  postgresAdjustmentLocks,
} from '../recurring-contracts/adjustment.service.js';
import { contractNotFound, postgresContractsStore } from '../recurring-contracts/contracts.service.js';
import { canApproveSales } from '../sales/sales-access.js';
import { contractsAccessFirst, decideContractRecord } from '../routes/recurring-contracts/contracts.handlers.js';
import { VERSION } from '../routes/recurring-contracts/contracts.schemas.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { assertRecordDecision } from '../access-control/record-access.js';
import { partyReach } from '../parties/party-reach.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/index.js';
import type { AdjustmentLocks, AdjustmentVersions } from '../recurring-contracts/adjustment.service.js';
import type { ContractsScope } from '../recurring-contracts/contracts.repository.js';
import type { ContractsContext, ContractsStore } from '../recurring-contracts/contracts.service.js';

export type RecurringContractsAdjustmentsPluginDependencies = {
  /** Sem ele: Postgres (`app.database`, RLS por empresa). App de teste: o MESMO `inMemoryContractsStore()` da D3. */
  store?: ContractsStore<unknown>;
  /** Trava da linha do reajuste. Sem ela: Postgres (FOR UPDATE); com store em memória, nenhuma (transações em série). */
  locks?: AdjustmentLocks<unknown>;
  /** Sem ela: a trilha da app (`app.auditTrail`). Sem nenhuma, toda escrita responde 503 (falha fechada). */
  audit?: AuditSink;
  /** Instante da decisão. */
  now?: () => Date;
};

/*
 * Validação (zod, estrita) DEPOIS da decisão de acesso: quem não tem a ação recebe 403 antes de 400.
 * Os esquemas Fastify abaixo são só documentação (OpenAPI).
 */
const ID = z.string().max(100);
const paramsSchema = z.object({ id: ID }).strict();
const adjustmentParamsSchema = z.object({ id: ID, adjId: ID }).strict();
const companyQuerySchema = z.object({ companyId: z.string().optional() }).strict();
const versions = { version: VERSION.optional(), adjustmentVersion: VERSION.optional() };
const rejectBodySchema = z.object(versions).strict();
const editBodySchema = z.object({ percentBp: z.number().int().min(-9_999).max(10_000), ...versions }).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${description} (HTTP ${status}).`,
    type: 'object',
    additionalProperties: true,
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

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'CONTRACT_VERSION_REQUIRED'], 'Pedido inválido: campo fora do formato, ou percentual sem as versões lidas (details.fields)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'CONTRACT_DISCOUNT_APPROVAL_REQUIRED'],
  'O perfil de acesso não permite a ação em contratos (ou só nos contratos próprios)');
const E404 = errorEnvelope(404, ['CONTRACT_NOT_FOUND', 'CONTRACT_ADJUSTMENT_NOT_FOUND'], 'Contrato ou reajuste não encontrado (ou de outro dono para "só os seus")');
const E409 = errorEnvelope(409, ['CONTRACT_ADJUSTMENT_NOT_PENDING', 'CONTRACT_CHANGED'], 'O reajuste já foi decidido (aplicado, recusado ou adiado), ou o contrato ou o reajuste mudou desde a versão lida (details traz o estado atual)');
const E422 = errorEnvelope(422, ['CONTRACT_AMOUNT_INVALID'], 'Com esse percentual o valor do contrato fica inválido');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A auditoria não gravou; nada foi alterado');
const security = [{ bearerAuth: [] }];
const tags = ['sales'];
const params = { type: 'object', properties: { id: { type: 'string', description: 'UUID do contrato' } } } as const;
const versionDocs = {
  version: { type: 'string', description: 'Versão do contrato que você leu (campo version do contrato)' },
  adjustmentVersion: { type: 'string', description: 'Versão do reajuste que você leu (campo version do reajuste)' },
} as const;
const adjustmentParams = {
  type: 'object',
  properties: { id: { type: 'string', description: 'UUID do contrato' }, adjId: { type: 'string', description: 'UUID do reajuste' } },
} as const;

export const listAdjustmentsRouteSchema = {
  tags, security,
  summary: 'Lista os reajustes do contrato (proposto, aplicado, recusado, adiado)',
  description: 'Exige contracts.view; "só os seus": contrato de outro dono responde 404. Cada reajuste: competência, modo, índice, acumulado (6 casas), valor antes e depois (centavos), aviso e decisão. No adiado, deferReason diz o motivo: '
    + 'aviso_curto (o aviso saiu com menos de 15 dias) ou indice_nao_publicado (o índice do período ainda não saiu); ausente quando não dá para saber.',
  params,
  response: { 200: ok('{ items: [{ id, competence, mode, index?, accumulatedPercent?, beforeCents, afterCents?, status, notifiedAt?, decidedBy?, decidedAt?, deferReason?, note? }] }'), 401: E401, 403: E403, 404: E404 },
} as const;

export const rejectAdjustmentRouteSchema = {
  tags, security,
  summary: 'Recusa o reajuste proposto (a cobrança sai pelo valor atual)',
  description: 'Exige contracts.edit; só enquanto proposto (depois: 409 CONTRACT_ADJUSTMENT_NOT_PENDING). Evento contract.adjustment.reject na mesma transação.',
  params: adjustmentParams,
  body: { type: 'object', nullable: true, description: 'Opcional: { version, adjustmentVersion } (POST sem corpo vale).', properties: versionDocs },
  response: { 200: ok('O reajuste recusado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
} as const;

export const editAdjustmentRouteSchema = {
  tags, security,
  summary: 'Edita o percentual do reajuste proposto',
  description: 'Corpo { percentBp, version, adjustmentVersion }, os três obrigatórios (percentBp em pontos-base, −9.999 a 10.000; 525 = 5,25 %). Exige contracts.edit; só enquanto proposto. Recalcula o valor reajustado sobre os itens atuais '
    + '(o mesmo cálculo da aplicação). Evento contract.adjustment.edit na mesma transação.',
  params: adjustmentParams,
  body: { type: 'object', required: ['percentBp', 'version', 'adjustmentVersion'], properties: { percentBp: { type: 'integer', description: 'Pontos-base (525 = 5,25 %)' }, ...versionDocs } },
  response: { 200: ok('O reajuste com o novo percentual'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
} as const;

/** Opcional exato: versão ausente some do objeto. */
function present(read: { version?: string | undefined; adjustmentVersion?: string | undefined }): AdjustmentVersions {
  return {
    ...(read.version === undefined ? {} : { version: read.version }),
    ...(read.adjustmentVersion === undefined ? {} : { adjustmentVersion: read.adjustmentVersion }),
  };
}

type DataPermission = 'workspace:data:read' | 'workspace:data:write';

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC grosso (já conferidos no preValidation). */
function sessionScope(request: FastifyRequest, permission: DataPermission): ContractsScope {
  requireAuthentication(request);
  const parsed = companyQuerySchema.parse(queryObject(request));
  const companyId = parsed.companyId?.trim() ? parsed.companyId.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

/** Contexto da D3: escopo, quem age, trilha na transação e "só os seus" pelo dono do contrato. */
async function contractsContext(request: FastifyRequest, sink: AuditSink | undefined, permission: DataPermission): Promise<ContractsContext> {
  const scope = sessionScope(request, permission);
  const actorId = requireAuthentication(request).id;
  const access = await effectiveAccess(request);
  return {
    scope,
    actorId,
    canApproveDiscount: canApproveSales(actorId, access),
    reachesParty: partyReach(actorId, access, scope),
    audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, request, event, transaction);
    },
    authorize: (ownerId, action) => {
      assertRecordDecision({
        decision: decideContractRecord(actorId, access, ownerId, action),
        target: { resource: 'contracts', action },
        visible: () => action === 'create' || decideContractRecord(actorId, access, ownerId, 'view').allowed,
        notFound: contractNotFound,
      });
    },
  };
}

/**
 * F2-D4: reajustes do contrato recorrente (a geração das cobranças é do agendador,
 * `scheduler/recurring-contracts.main.ts`).
 *
 *   GET  /api/sales/contracts/:id/adjustments                         contracts: ver
 *   POST /api/sales/contracts/:id/adjustments/:adjId/reject           contracts: editar (só proposto)
 *   POST /api/sales/contracts/:id/adjustments/:adjId/edit { percentBp, version, adjustmentVersion } contracts: editar (só proposto)
 *
 * Padrão de rota F2: sessão → empresa da sessão → RBAC → perfil `contracts.<ação>` no preValidation
 * (antes do corpo) → zod → serviço numa transação (trava da linha do reajuste) → trilha na transação.
 * Acesso: fragmento `f2-contratos-reajuste` do inventário de rotas.
 * Junção: `app.ts` chama `registerRecurringContractsAdjustmentsRoutes(app, recurringContracts)` logo
 * depois de `registerRecurringContractsRoutes` (mesmas dependências: o app de teste usa o mesmo store).
 */
export async function registerRecurringContractsAdjustmentsRoutes(app: FastifyInstance, dependencies: RecurringContractsAdjustmentsPluginDependencies = {}): Promise<void> {
  const store = dependencies.store ?? (postgresContractsStore(app.database) as ContractsStore<unknown>);
  const locks: AdjustmentLocks<unknown> = dependencies.locks
    ?? (dependencies.store ? { lock: async () => undefined } : (postgresAdjustmentLocks as AdjustmentLocks<unknown>));
  const service = new ContractAdjustmentService<unknown>({ store, locks, ...(dependencies.now ? { now: dependencies.now } : {}) });
  const sink = (): AuditSink | undefined => dependencies.audit ?? auditSinkOf(app);

  app.get('/api/sales/contracts/:id/adjustments', { schema: listAdjustmentsRouteSchema, preValidation: contractsAccessFirst('view') }, async (request) => {
    const context = await contractsContext(request, sink(), 'workspace:data:read');
    const { id } = paramsSchema.parse(request.params);
    return successResponse({ items: await service.list(context, id) }, request.id);
  });

  app.post('/api/sales/contracts/:id/adjustments/:adjId/reject', { schema: rejectAdjustmentRouteSchema, preValidation: contractsAccessFirst('edit') }, async (request) => {
    const context = await contractsContext(request, sink(), 'workspace:data:write');
    const { id, adjId } = adjustmentParamsSchema.parse(request.params);
    const body = rejectBodySchema.parse(request.body ?? {});
    return successResponse(await service.reject(context, id, adjId, present(body)), request.id);
  });

  // `required` é para quem lê o OpenAPI. `attachValidation` deixa a recusa com o zod e o serviço, que dizem quais versões faltam (CONTRACT_VERSION_REQUIRED).
  app.post('/api/sales/contracts/:id/adjustments/:adjId/edit', { schema: editAdjustmentRouteSchema, attachValidation: true, preValidation: contractsAccessFirst('edit') }, async (request) => {
    const context = await contractsContext(request, sink(), 'workspace:data:write');
    const { id, adjId } = adjustmentParamsSchema.parse(request.params);
    const { percentBp, ...read } = editBodySchema.parse(request.body);
    return successResponse(await service.edit(context, id, adjId, { percentBp, ...present(read) }), request.id);
  });
}
