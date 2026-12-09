import { deny, reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-E1: cobranças. Antes do corpo, a rota exige `charges.<ação>` (perfil vazio: 403 ACCESS_*). Depois,
 * sobre a PARCELA: escopo de centro de custo (todo o rateio) e de conta esperada do perfil (fora → 404,
 * como inexistente) e "só os seus" pelo dono da parcela (403 ACCESS_OWN_ONLY). A lista só traz o visível.
 * A rota pública não tem sessão: o token (32 bytes, só o hash no banco) é o acesso; 30/min por IP.
 */
const RECORD = 'F3-E1: depois, a parcela precisa estar no escopo de centro de custo e conta do perfil (senão 404) e, em "só os seus", ser do ator (senão 403 ACCESS_OWN_ONLY).';

export const chargesRouteAccess: RouteAccessFragment = {
  name: 'f3-cobrancas',
  routes: {
    'POST /api/finance/installments/:id/charges': deny([['charges', 'create']], `${RECORD} Sem provedor: 503 "Pronto, aguardando credencial".`),
    'GET /api/finance/charges': deny([['charges', 'view']], 'F3-E1: depois, só cobranças de parcelas visíveis ao perfil ("só os seus", centro de custo e conta).'),
    'GET /api/finance/charges/:id': deny([['charges', 'view']], RECORD),
    'GET /api/finance/charges/availability': deny([['charges', 'view']], 'F3-FIX11: por tipo (boleto_pix, pix, cartao_link), se o provedor da empresa está configurado; sem nome de provedor nem credencial.'),
    'POST /api/finance/charges/:id/cancel': deny([['charges', 'delete']], RECORD),
    'POST /api/finance/charges/:id/reissue': deny([['charges', 'edit']], RECORD),
    'POST /api/finance/charges/:id/refresh': deny([['charges', 'view']], `${RECORD} Paga no provedor não dá baixa aqui (E5).`),
    'GET /api/public/charges/:token': reason('public', 'Página pública da cobrança: o token do link (32 bytes, só o hash no banco) é o acesso; só primeiro nome, valor, vencimento e meios de pagar, sem documento nem contato; 30/min por IP.'),
  },
};
