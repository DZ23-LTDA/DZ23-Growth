import { z } from 'zod';

import { AuditWriteError, auditHook } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  EXPIRY_ALERT_DAYS_MAX,
  EXPIRY_ALERT_DAYS_MIN,
  INVENTORY_SETTINGS_ERROR_CODES,
  InventorySettingsService,
  inventorySettingsErrorStatus,
} from '../inventory/settings/index.js';
import { inventoryAccessFirst as accessFirst, inventorySessionOf as sessionOf } from './inventory-route-access.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { InventorySettingsActorContext, InventorySettingsBackend, InventorySettingsErrorCode } from '../inventory/settings/index.js';

/**
 * FIX-O7 (P-e): configurações do estoque da empresa (Configurações → Estoque).
 *
 *   GET /api/inventory/v2/settings   estoque: ver      { settings: { reserveOnSalesOrder, expiryAlertDays, version } }
 *   PUT /api/inventory/v2/settings   estoque: editar   corpo { reserveOnSalesOrder?, expiryAlertDays? (1–365), expectedVersion }
 *
 * Ordem (a dos plugins do estoque): sessão (401) → empresa ativa → RBAC `workspace:data:read|write` → perfil `inventory` (403
 * ACCESS_*; dado da empresa inteira: "só os seus" → 403 ACCESS_OWN_ONLY) — no `preValidation`, antes de ler o corpo — → zod
 * (400) → serviço numa transação da empresa, com a trilha `inventory.settings.update` na mesma transação. Versão velha → 409.
 * A rotina do alerta de validade (B3) e a reserva do pedido de venda (B8) já leem a tabela: a mudança vale na próxima rodada.
 *
 * Registro: chamado por `registerInventoryLocationRoutes` (mesma página de Configurações → Estoque, mesmas dependências do app de
 * teste), para não exigir mudança no `app.ts` nesta correção. Inventário de acesso: fragmento `f5-depositos`.
 */
export type InventorySettingsPluginDependencies = {
  backend: InventorySettingsBackend<unknown>;
  /** Trilha; sem ela, toda gravação é recusada (503 AUDIT_WRITE_FAILED). */
  audit: AuditSink | undefined;
};

const emptyQuery = z.object({}).strict();
const updateBody = z.object({
  reserveOnSalesOrder: z.boolean().optional(),
  expiryAlertDays: z.number().int().min(EXPIRY_ALERT_DAYS_MIN).max(EXPIRY_ALERT_DAYS_MAX).optional(),
  expectedVersion: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict().refine((body) => body.reserveOnSalesOrder !== undefined || body.expiryAlertDays !== undefined, {
  message: 'Envie "reservar no pedido de venda" (reserveOnSalesOrder) ou os dias de alerta de validade (expiryAlertDays).',
});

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

const only = (status: number, codes: readonly InventorySettingsErrorCode[]): InventorySettingsErrorCode[] => {
  for (const code of codes) {
    if (!INVENTORY_SETTINGS_ERROR_CODES.includes(code) || inventorySettingsErrorStatus(code) !== status) throw new Error(`código ${code} não é ${status}`);
  }
  return [...codes];
};
const settingsSchema = { type: 'object', additionalProperties: true } as const;
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação no estoque (ACCESS_ACTION_DENIED), ou permite só nos registros da pessoa (ACCESS_OWN_ONLY: a configuração é da empresa inteira)');
const schemas = {
  get: {
    tags: ['Estoque'], security: [{ bearerAuth: [] }], summary: 'Configurações do estoque da empresa',
    description: 'Reservar o estoque no pedido de venda e antecedência (dias) do alerta de validade. Sem nada gravado: não reserva, 30 dias, versão 0. Exige estoque: ver (empresa inteira).',
    response: { 200: { description: 'Configurações', ...settingsSchema }, 400: errorEnvelope(400, ['VALIDATION_ERROR'], 'Consulta desconhecida'), 401: E401, 403: E403 },
  },
  update: {
    tags: ['Estoque'], security: [{ bearerAuth: [] }], summary: 'Altera as configurações do estoque',
    description: `Corpo { reserveOnSalesOrder?, expiryAlertDays? (${EXPIRY_ALERT_DAYS_MIN} a ${EXPIRY_ALERT_DAYS_MAX}), expectedVersion (a versão lida; 0 sem nada gravado) }. `
      + 'Ao menos um campo. Versão diferente da gravada → 409 INVENTORY_SETTINGS_CONCURRENT_UPDATE. Trilha inventory.settings.update. Exige estoque: editar (empresa inteira).',
    response: {
      200: { description: 'Configurações gravadas', ...settingsSchema },
      400: errorEnvelope(400, ['VALIDATION_ERROR', ...only(400, ['INVENTORY_SETTINGS_PATCH_EMPTY'])], 'Corpo fora do formato, campo desconhecido ou nada para alterar'),
      401: E401, 403: E403,
      409: errorEnvelope(409, only(409, ['INVENTORY_SETTINGS_CONCURRENT_UPDATE']), 'Outra pessoa gravou depois da leitura (versão diferente)'),
      422: errorEnvelope(422, only(422, ['INVENTORY_SETTINGS_INVALID']), 'Valores fora das regras'),
      503: errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado'),
    },
  },
} as const;

export async function registerInventorySettingsRoutes(app: FastifyInstance, dependencies: InventorySettingsPluginDependencies): Promise<void> {
  const service = new InventorySettingsService(dependencies.backend);
  const sink = dependencies.audit;

  const contextOf = (request: FastifyRequest): InventorySettingsActorContext => {
    const session = sessionOf(request, 'workspace:data:write');
    const hook = auditHook(request, sink);
    return {
      ...session,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  app.get('/api/inventory/v2/settings', { schema: { ...schemas.get, ...documentQuery(emptyQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    emptyQuery.parse(request.query ?? {});
    return successResponse({ settings: await service.get(session.scope) }, request.id);
  });

  app.put('/api/inventory/v2/settings', { schema: schemas.update, preValidation: accessFirst('edit') }, async (request) => {
    const context = contextOf(request);
    const { expectedVersion, ...patch } = updateBody.parse(request.body ?? {});
    const settings = await service.update(context, {
      ...(patch.reserveOnSalesOrder === undefined ? {} : { reserveOnSalesOrder: patch.reserveOnSalesOrder }),
      ...(patch.expiryAlertDays === undefined ? {} : { expiryAlertDays: patch.expiryAlertDays }),
    }, expectedVersion);
    return successResponse({ settings }, request.id);
  });
}
