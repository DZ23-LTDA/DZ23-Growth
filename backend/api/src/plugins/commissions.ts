import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { CommissionsService, drizzleCommissionStore } from '../commissions/index.js';
import {
  commissionsAccessFirst,
  handleCancelPayout,
  handleCommissionSummary,
  handleCreatePayout,
  handleListCommissions,
} from '../routes/commissions/commissions.handlers.js';
import {
  cancelPayoutRouteSchema,
  commissionSummaryRouteSchema,
  createPayoutRouteSchema,
  listCommissionsRouteSchema,
  listCommissionsQuerySchema,
  commissionSummaryQuerySchema,
} from '../routes/commissions/commissions.schemas.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { CommissionReceivablesReader, CommissionStore } from '../commissions/index.js';

export type CommissionsPluginDependencies = {
  /**
   * Estado das parcelas da venda (base "recebimento"). Obrigatório: em produção, o adaptador de
   * recebíveis do razão (`LedgerReceivablesAdapter`, F3-C1), o mesmo das vendas.
   */
  receivables: CommissionReceivablesReader;
  /** Sem ele: Postgres (`app.database`, Drizzle, RLS por empresa). App de teste: `inMemoryCommissionStore(...)`. */
  store?: CommissionStore<unknown>;
  /** Sem ela: a trilha da app (`app.auditTrail`). Sem nenhuma, todo pagamento responde 503 (falha fechada). */
  audit?: AuditSink;
  /**
   * O mesmo serviço já entregue à C4 como `CommissionsPort` (opcional): sem ele, o plugin monta um
   * sobre o mesmo `store`/`receivables` (sem estado próprio, dá no mesmo).
   */
  service?: CommissionsService<unknown>;
};

/**
 * F2-C6: comissão automática.
 *   GET  /api/commissions?salespersonId=&from=&to=&status=&page=&pageSize=   commissions: ver
 *   GET  /api/commissions/summary?from=&to=                                   commissions: ver
 *   POST /api/commissions/payouts                     → 201 (idempotencyKey)   commissions: aprovar
 *   POST /api/commissions/payouts/:id/cancel                                   commissions: aprovar
 * "Só os seus" (vendedor): só as próprias, inclusive no resumo e nos totais.
 * Inventário de acesso: fragmento `f2-comissoes`. Junção: `app.ts` chama
 * `registerCommissionsRoutes(app, { receivables })` depois do controle de acesso e de
 * `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export async function registerCommissionsRoutes(app: FastifyInstance, dependencies: CommissionsPluginDependencies): Promise<void> {
  const store = dependencies.store ?? (drizzleCommissionStore(app.database) as CommissionStore<unknown>);
  const routeDependencies = {
    service: dependencies.service ?? new CommissionsService<unknown>(store, { receivables: dependencies.receivables }),
    audit: dependencies.audit ?? auditSinkOf(app),
  };

  app.get('/api/commissions', { schema: { ...listCommissionsRouteSchema, ...documentQuery(listCommissionsQuerySchema) }, preValidation: commissionsAccessFirst('view') },
    async (request) => handleListCommissions(request, routeDependencies));

  app.get('/api/commissions/summary', { schema: { ...commissionSummaryRouteSchema, ...documentQuery(commissionSummaryQuerySchema) }, preValidation: commissionsAccessFirst('view') },
    async (request) => handleCommissionSummary(request, routeDependencies));

  app.post('/api/commissions/payouts', { schema: createPayoutRouteSchema, preValidation: commissionsAccessFirst('approve') },
    async (request, reply) => handleCreatePayout(request, reply, routeDependencies));

  app.post('/api/commissions/payouts/:id/cancel', { schema: cancelPayoutRouteSchema, preValidation: commissionsAccessFirst('approve') },
    async (request) => handleCancelPayout(request, routeDependencies));
}
