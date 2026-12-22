import { byRecord } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-E4: faturamento da ordem de serviço pela venda. Prévia e faturar decidem pelo perfil ANTES do corpo (preValidation):
 * sessão → empresa → RBAC → `service_orders: aprovar` (A1: aprovar fatura; o técnico e o vendedor não faturam). "Só os
 * seus" (concessão só dos seus) = OS em que a pessoa é o técnico OU o vendedor; OS alheia, de outra empresa, de unidade
 * fora do alcance ou inexistente → o MESMO 404. A venda nasce pelo serviço de Vendas em nome de quem fatura (sem pedir o
 * perfil de Vendas de novo); a nota sai pela venda (rotas fiscais da F4).
 */
const OWN = 'F5-E4: "só os seus" pelo técnico OU vendedor da OS; alheia, de outra empresa, de unidade fora do alcance ou inexistente → o mesmo 404.';

export const serviceOrderBillingRouteAccess: RouteAccessFragment = {
  name: 'f5-os-faturamento',
  routes: {
    'GET /api/service-orders/:id/billing/preview': byRecord([['service_orders', 'approve']], `${OWN} Prévia: linhas da venda, total da OS, parcelas e previewHash; OS faturada traz a venda.`),
    'POST /api/service-orders/:id/billing': byRecord([['service_orders', 'approve']], `${OWN} Fatura (previewHash + idempotencyKey): venda de origem ordem_servico, conta a receber da F3 e OS faturada.`),
  },
};
