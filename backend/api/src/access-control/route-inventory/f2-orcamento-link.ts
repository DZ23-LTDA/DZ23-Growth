import { deny, reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-C9: orçamento por link. Gerar, revogar e enviar por e-mail decidem pelo perfil em `sales.edit`
 * ANTES do corpo (perfil vazio e quem só vê vendas: 403 ACCESS_*); depois, o dono do orçamento decide
 * "só os seus" (de outro dono → 404 como o inexistente). As duas rotas públicas não têm sessão: o
 * acesso é o próprio token (32 bytes aleatórios, só o hash no banco), com 30 tentativas por minuto por IP.
 */
const OWN = 'F2-C9: depois da ação, confere o dono do orçamento ("só os seus": de outro dono → 404).';

export const quoteShareRouteAccess: RouteAccessFragment = {
  name: 'f2-orcamento-link',
  routes: {
    'POST /api/sales/documents/:id/share': deny([['sales', 'edit']], `${OWN} Gera o link (revoga o anterior); o token só aparece nesta resposta.`),
    'DELETE /api/sales/documents/:id/share': deny([['sales', 'edit']], `${OWN} Revoga o link ativo.`),
    'POST /api/sales/documents/:id/send-email': deny([['sales', 'edit']], `${OWN} Exige o link ativo do orçamento; 20 e-mails por hora por empresa; auditado.`),
    'GET /api/public/quotes/:token': reason('public', 'Página pública do orçamento: o token do link (32 bytes, só o hash no banco) é o acesso; mostra só o que o cliente precisa; 30/min por IP.'),
    'POST /api/public/quotes/:token/decision': reason('public', 'Aprovação ou recusa do cliente pelo token do link; decisão final e auditada como sistema com o nome informado; 30/min por IP.'),
  },
};
