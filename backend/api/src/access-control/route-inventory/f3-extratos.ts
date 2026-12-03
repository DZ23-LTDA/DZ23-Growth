import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-D1: extratos bancários. Antes do corpo, a rota exige `reconciliation.create` (importar o
 * arquivo; decidido no `preParsing`, antes de ler o multipart) ou `reconciliation.view` (ler):
 * perfil vazio recebe 403. Depois, o ESCOPO DE CONTA do perfil: conta fora do escopo responde 404
 * (como inexistente) e os lançamentos dela não aparecem na lista.
 */
export const bankStatementsRouteAccess: RouteAccessFragment = {
  name: 'f3-extratos',
  routes: {
    'POST /api/finance/bank-accounts/:id/statements': deny([['reconciliation', 'create']], 'F3-D1: no preParsing, antes de ler o arquivo; depois, a conta precisa estar no escopo de contas do perfil (senão 404). PDF → 415.'),
    'GET /api/finance/bank-accounts/:id/statements': deny([['reconciliation', 'view']], 'F3-D1: depois, a conta precisa estar no escopo de contas do perfil (senão 404).'),
    'GET /api/finance/bank-transactions': deny([['reconciliation', 'view']], 'F3-D1: só lançamentos das contas do escopo do perfil; bankAccountId fora do escopo → 404.'),
  },
};
