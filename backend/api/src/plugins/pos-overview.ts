import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { PosOverviewService, PostgresPosOverviewReader } from '../pos/overview/index.js';
import { requirePosModule } from '../routes/pos/pos-module.js';
import { canApproveCompanySales } from '../sales/sales-access.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { companyBusinessUnitIds } from './pos-v2-sales.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { PosOverviewReader, PosOverviewScope } from '../pos/overview/index.js';

/**
 * F5-H3 (REQ-F5-110): visão agregada do caixa para o Início e o sino.
 *
 *   GET /api/pos/v2/overview   caixa: ver   { generatedAt, openShifts: { count, longOpen: { thresholdHours, count, items } }, offlinePending: { count } }
 *
 * Os números são do servidor (turnos abertos e fechando, os abertos há mais de 14 h e as vendas offline com pendência), nunca somados no
 * navegador. Ordem (padrão de rota da F4): sessão (401) → empresa ativa → RBAC `workspace:data:read` → perfil (403 ACCESS_*) → módulo PDV
 * ligado — tudo no `preValidation`, antes de ler a consulta e de qualquer leitura que revele existência — → zod estrito (400) → leitura
 * numa transação da empresa. "Só os seus": só os turnos que a pessoa abriu e as vendas offline do turno dela. Unidade de negócio: a
 * lista da sessão vai SEMPRE como lista; só o DONO vê todas as unidades (mesmo sem vínculo).
 * Inventário de acesso: fragmento `f5-pdv-visao`. Junção: `app.ts` chama `registerPosOverviewRoutes(app, posOverview)` depois de
 * `registerAccessControl` (usa `app.access` e `app.database`).
 */
export type PosOverviewPluginDependencies = {
  /** Padrão: Postgres (`app.database`). */
  reader?: PosOverviewReader;
  /** Módulo PDV ligado na empresa e na licença. Padrão: `requirePosModule`. */
  requireModule?: (app: FastifyInstance, scope: PosOverviewScope) => Promise<void>;
  /** Unidades da empresa, para o dono (padrão: lê no Postgres). */
  ownerBusinessUnitIds?: (scope: { tenantId: string; companyId: string }) => Promise<string[]>;
  now?: () => Date;
};

const query = z.object({}).strict();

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

/** FIX-O9 F-02: forma fechada do 200 (envelope padrão + a visão); campo a mais não sai e campo obrigatório ausente é erro 500. */
const longShiftSchema = {
  type: 'object',
  required: ['id', 'terminalId', 'terminalName', 'operator', 'openedAt', 'hoursOpen'],
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    terminalId: { type: ['string', 'null'] },
    terminalName: { type: ['string', 'null'] },
    operator: { type: 'string' },
    openedAt: { type: 'string', format: 'date-time' },
    hoursOpen: { type: 'integer', minimum: 0 },
  },
} as const;

const overviewSchema = {
  type: 'object',
  required: ['generatedAt', 'openShifts', 'offlinePending'],
  additionalProperties: false,
  properties: {
    generatedAt: { type: 'string', format: 'date-time' },
    openShifts: {
      type: 'object',
      required: ['count', 'longOpen'],
      additionalProperties: false,
      properties: {
        count: { type: 'integer', minimum: 0 },
        longOpen: {
          type: 'object',
          required: ['thresholdHours', 'count', 'items'],
          additionalProperties: false,
          properties: {
            thresholdHours: { type: 'integer', minimum: 1 },
            count: { type: 'integer', minimum: 0 },
            items: { type: 'array', items: longShiftSchema },
          },
        },
      },
    },
    offlinePending: {
      type: 'object',
      required: ['count'],
      additionalProperties: false,
      properties: { count: { type: 'integer', minimum: 0 } },
    },
    // SEG-13: só para quem aprova as vendas da empresa inteira (ausente para os outros).
    offlineApprovals: {
      type: 'object',
      required: ['count'],
      additionalProperties: false,
      properties: { count: { type: 'integer', minimum: 0 } },
    },
    offlineUnusual: {
      type: 'object',
      required: ['count'],
      additionalProperties: false,
      properties: { count: { type: 'integer', minimum: 0 } },
    },
  },
} as const;

const schema = {
  tags: ['PDV'],
  security: [{ bearerAuth: [] }],
  summary: 'Visão do caixa para o Início e o sino (turnos abertos, turnos longos, vendas offline pendentes)',
  description: 'Sem parâmetros. Exige caixa: ver e o módulo PDV ligado. Devolve { generatedAt, openShifts { count, longOpen { thresholdHours (14), count, items [{ id, terminalId, '
    + 'terminalName, operator, openedAt, hoursOpen }] } }, offlinePending { count } }. Turno aberto = aberto ou em fechamento. Pendência offline = venda com pendência de estoque '
    + 'ou recusada, ainda sem resolver. Para quem pode aprovar as vendas da empresa inteira, offlineApprovals { count } traz as vendas offline abaixo da alçada à espera de aprovação e offlineUnusual { count }, as fora do normal dos últimos 7 dias. "Só os seus": só os turnos que a pessoa abriu e as vendas offline do turno dela.',
  response: {
    200: {
      description: 'Números do caixa',
      type: 'object',
      required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'],
      additionalProperties: false,
      properties: {
        success: { type: 'boolean', enum: [true] },
        data: overviewSchema,
        error: { type: 'null' },
        meta: { type: 'object', additionalProperties: true },
        requestId: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
      },
    },
    400: errorEnvelope(400, ['VALIDATION_ERROR'], 'Consulta com campo desconhecido'),
    401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
    403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'MODULE_DISABLED'],
      'O perfil de acesso não permite ver o caixa (ACCESS_ACTION_DENIED) ou o módulo PDV está desligado'),
  },
} as const;

function sessionOf(request: FastifyRequest): { scope: PosOverviewScope; actorId: string } {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  // Unidades da sessão SEMPRE como lista (vazia = só registros sem unidade; nunca "sem filtro").
  const businessUnitIds = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  return { scope: { ...scope, businessUnitIds }, actorId: actor.id };
}

/** A visão vale só nos próprios turnos (nenhuma concessão de "caixa: ver" é da empresa inteira e a pessoa não é o dono). */
function ownOnly(actorId: string, access: EffectiveAccess): boolean {
  return !decideAccess(actorId, access, { resource: 'pos', action: 'view', record: {} }).allowed;
}

export async function registerPosOverviewRoutes(app: FastifyInstance, dependencies: PosOverviewPluginDependencies = {}): Promise<void> {
  const service = new PosOverviewService({
    reader: dependencies.reader ?? new PostgresPosOverviewReader(app.database),
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const requireModule = dependencies.requireModule ?? requirePosModule;
  const ownerBusinessUnitIds = dependencies.ownerBusinessUnitIds ?? ((scope: { tenantId: string; companyId: string }) => companyBusinessUnitIds(app.database, scope));
  const decided = new WeakMap<FastifyRequest, { ownerOnly: boolean; ownerUnits: string[] | null; approvals: boolean }>();

  /** Barreiras antes de ler a consulta: sessão → empresa → RBAC → perfil → módulo (+ unidades da empresa, só para o dono). */
  const accessFirst = async (request: FastifyRequest): Promise<void> => {
    const session = sessionOf(request);
    const access = await requireAccess(request, { resource: 'pos', action: 'view' });
    await requireModule(app, session.scope);
    const ownerUnits = access.isOwner === true ? await ownerBusinessUnitIds({ tenantId: session.scope.tenantId, companyId: session.scope.companyId }) : null;
    decided.set(request, { ownerOnly: ownOnly(session.actorId, access), ownerUnits, approvals: canApproveCompanySales(session.actorId, access) });
  };

  app.get('/api/pos/v2/overview', { schema, preValidation: accessFirst }, async (request) => {
    query.parse(request.query ?? {});
    const session = sessionOf(request);
    const choice = decided.get(request);
    if (!choice) throw new Error('POS_OVERVIEW_ACCESS_NOT_RESOLVED');
    // Só o DONO vê todas as unidades (mesmo sem vínculo); para os outros, a lista da sessão — SEMPRE lista, mesmo vazia.
    const scope = choice.ownerUnits
      ? { ...session.scope, businessUnitIds: [...new Set([...session.scope.businessUnitIds, ...choice.ownerUnits])].sort() }
      : session.scope;
    return successResponse(await service.overview(scope, { ownerId: choice.ownerOnly ? session.actorId : null, approvals: choice.approvals }), request.id);
  });
}
