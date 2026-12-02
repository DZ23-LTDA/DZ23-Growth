import { byRecord } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-FIX7: títulos a receber de uma pessoa (ficha do cliente, G1). Mesmo critério do resumo da C8:
 * só quem vê TODAS as contas a receber (`finance_receivables.view` sem "só os seus" e sem limite de
 * conta/centro de custo) ou o dono; o resto recebe 403 antes de qualquer leitura da pessoa (não
 * revela se ela existe). Além disso, quem pede precisa ver a pessoa (papéis → customers/suppliers,
 * com o dono para "só os seus"); senão 404, como a inexistente.
 */
export const partyReceivablesRouteAccess: RouteAccessFragment = {
  name: 'f2-recebiveis-pessoa',
  routes: {
    'GET /api/parties/:id/receivables': byRecord(
      [['customers', 'view'], ['suppliers', 'view'], ['finance_receivables', 'view']],
      'F2-FIX7: finance_receivables.view livre (sem "só os seus", sem limite de conta/centro de custo) ou dono, senão 403 sem ler a pessoa; ver a pessoa (papéis + dono), senão 404; lista paginada por vencimento, filtro status=aberta|vencida|paga|cancelada|em_aberto.',
    ),
  },
};
