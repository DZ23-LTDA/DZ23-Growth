import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/** F7-C4: leitura de arquivo com conferência. Leitura de outra empresa, ou de colega para quem só vê os seus → 404 igual ao da inexistente. */
export const sofiaExtractionsRouteAccess: RouteAccessFragment = {
  name: 'f7-sofia-extracoes',
  routes: {
    'POST /api/sofia/extractions': deny([['finance_receivables', 'create'], ['finance_payables', 'create']], 'Basta uma das duas. Só lê e guarda para conferência; não lança nada.'),
    'GET /api/sofia/extractions/:id': deny([['finance_receivables', 'view'], ['finance_payables', 'view']], 'Basta uma das duas. Perfil restrito (só os seus, centro ou conta) vê só o que enviou.'),
    'POST /api/sofia/extractions/:id/confirm': deny([['finance_receivables', 'create'], ['finance_payables', 'create']], 'Só sessão de pessoa. A direção escolhida exige criar nela e o escopo do serviço de títulos.'),
    'POST /api/sofia/extractions/:id/refuse': deny([['finance_receivables', 'create'], ['finance_payables', 'create']], 'Só sessão de pessoa. Basta uma das duas.'),
  },
};
