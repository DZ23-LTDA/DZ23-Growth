import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-D3: API de contratos recorrentes (cobrança recorrente). Tudo decide pelo perfil em `contracts`
 * ANTES do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_* (o vendedor pronto não tem
 * `contracts`). Depois, o dono do contrato (usuário do vendedor, senão quem criou) decide "só os
 * seus": a lista sai filtrada pelo dono no repositório; contrato de outro dono responde 404 como o
 * inexistente. Ativar, suspender, retomar e encerrar são `contracts.edit`.
 */
const OWN = 'F2-D3: depois da ação, confere o dono do contrato ("só os seus": de outro dono → 404).';

export const contractsRouteAccess: RouteAccessFragment = {
  name: 'f2-contratos',
  routes: {
    'GET /api/sales/contracts': deny([['contracts', 'view']], 'F2-D3: perfil com "só os seus" em contratos vê só os contratos dele.'),
    'GET /api/sales/contracts/:id': deny([['contracts', 'view']], OWN),
    'GET /api/sales/contracts/:id/preview': deny([['contracts', 'view']], `${OWN} Projeção só lê o cache de índices (index_rates), nunca o Banco Central.`),
    'POST /api/sales/contracts': deny([['contracts', 'create']], 'F2-D3: nasce rascunho; idempotente por idempotencyKey.'),
    'PATCH /api/sales/contracts/:id': deny([['contracts', 'edit']], OWN),
    'POST /api/sales/contracts/:id/activate': deny([['contracts', 'edit']], OWN),
    'POST /api/sales/contracts/:id/suspend': deny([['contracts', 'edit']], OWN),
    'POST /api/sales/contracts/:id/resume': deny([['contracts', 'edit']], OWN),
    'POST /api/sales/contracts/:id/end': deny([['contracts', 'edit']], OWN),
  },
};
