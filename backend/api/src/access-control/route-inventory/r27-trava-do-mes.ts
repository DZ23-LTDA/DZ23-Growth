import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/** R27 DIN-1 (REQ-F8-140): fechar e reabrir o mês no financeiro e as pendências de fatos com data de mês fechado. */
export const financePeriodLockRouteAccess: RouteAccessFragment = {
  name: 'r27-trava-do-mes',
  routes: {
    'GET /api/finance/period-lock': deny([['finance_setup', 'view']]),
    'POST /api/finance/period-lock/preview': deny([['finance_setup', 'edit'], ['finance_setup', 'approve']], 'R27 DIN-1: editar OU aprovar (uma basta). Não grava.'),
    'POST /api/finance/period-lock/close': deny([['finance_setup', 'edit']]),
    'POST /api/finance/period-lock/reopen': deny([['finance_setup', 'approve']], 'R27 DIN-1: com motivo; fica no histórico.'),
    'GET /api/finance/late-facts': deny([['finance_setup', 'view']], 'R27 DIN-1: só a direção que o perfil vê em contas a receber e a pagar ("só os seus" → só onde é responsável).'),
    'POST /api/finance/late-facts/:id/resolve': deny([['finance_setup', 'edit']], 'R27 DIN-1: fora do que o perfil vê → 404.'),
    'GET /api/finance/cancelled-returns': deny([['finance_setup', 'approve']], 'R27 DIN-1: prévia das notas de devolução canceladas; não grava.'),
    'POST /api/finance/cancelled-returns/fix': deny([['finance_setup', 'approve']], 'R27 DIN-1: confirma a prévia; prévia velha → 409.'),
  },
};
