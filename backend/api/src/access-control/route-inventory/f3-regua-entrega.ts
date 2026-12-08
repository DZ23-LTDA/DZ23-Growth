import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-FIX4 (E7): aviso de entrega da régua de cobrança. Sem sessão: a origem é conferida antes de ler o banco —
 * Zenvia pelo cabeçalho secreto da assinatura, Meta pelo HMAC do corpo com o app secret, Resend pela assinatura
 * Svix (carimbo até 5 min). A empresa vem do id do provedor (função SECURITY DEFINER, só tenant/company); só grava
 * a situação de entrega da mensagem já enviada, para a frente; nenhum dado pessoal em log.
 */
export const dunningDeliveryRouteAccess: RouteAccessFragment = {
  name: 'f3-regua-entrega',
  routes: {
    'POST /api/webhooks/dunning/:provider': reason('public', 'Aviso de entrega da régua (Zenvia, Meta, Resend): assinatura/token do provedor conferido antes de ler o banco; só marca a mensagem enviada como entregue, lida ou não entregue; 600/min.'),
  },
};
