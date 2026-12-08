import { deny, reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-E7: régua de cobrança. Antes do corpo, a rota exige o recurso (perfil vazio: 403 ACCESS_*). Depois, sobre a
 * PARCELA: escopo de centro de custo (todo o rateio) e de conta do perfil (fora → 404, como inexistente) e "só os
 * seus" pelo dono da parcela (403 ACCESS_OWN_ONLY); sobre o CLIENTE: "só os seus" pelo dono do cadastro. A lista
 * só traz mensagens de parcelas visíveis. O link "não quero mais receber" não tem sessão: o token (32 bytes, só o
 * hash no banco) é o acesso; 10/min por IP.
 */
const INSTALLMENT = 'F3-E7: depois, a parcela a receber precisa estar no escopo de centro de custo e conta do perfil (senão 404) e, em "só os seus", ser do ator (senão 403 ACCESS_OWN_ONLY).';

export const dunningRouteAccess: RouteAccessFragment = {
  name: 'f3-regua',
  routes: {
    'GET /api/finance/dunning-policy': deny([['finance_setup', 'view']]),
    'PUT /api/finance/dunning-policy': deny([['finance_setup', 'edit']]),
    'GET /api/finance/installments/:id/dunning': deny([['charges', 'view']], INSTALLMENT),
    'POST /api/finance/installments/:id/dunning/pause': deny([['charges', 'edit']], INSTALLMENT),
    'POST /api/finance/installments/:id/dunning/resume': deny([['charges', 'edit']], INSTALLMENT),
    'PUT /api/parties/:id/dunning-prefs': deny([['customers', 'edit']], 'F3-E7: depois, o cliente precisa ter o papel de cliente (senão 404) e, em "só os seus", ser do ator (senão 403 ACCESS_OWN_ONLY).'),
    'GET /api/finance/dunning/messages': deny([['charges', 'view']], 'F3-E7: depois, só mensagens de parcelas visíveis ao perfil ("só os seus", centro de custo e conta).'),
    'POST /api/public/dunning/opt-out/:token': reason('public', 'Link "não quero mais receber" da mensagem da régua: o token (32 bytes, só o SHA-256 no banco) é o acesso; só marca o cliente para não receber; 10/min por IP.'),
  },
};
