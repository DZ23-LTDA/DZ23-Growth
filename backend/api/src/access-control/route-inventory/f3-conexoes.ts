import { deny, reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-D3: conexões de Open Finance e o aviso do agregador. As rotas da empresa decidem pelo perfil ANTES
 * do corpo (preValidation): perfil sem a ação → 403 ACCESS_*. Depois, ESCOPO DE CONTA: conexão com conta
 * ligada fora do escopo do perfil responde 404 e não aparece na lista; "nova" conta exige ver todas as
 * contas e contas bancárias: criar. O retorno do banco só vale para a empresa e a pessoa do state.
 */
const SCOPE = 'F3-D3: só conexões cujas contas ligadas estão no escopo de contas do perfil (fora → 404).';

export const bankConnectionsRouteAccess: RouteAccessFragment = {
  name: 'f3-conexoes',
  routes: {
    'GET /api/finance/bank-connections': deny([['bank_accounts', 'view']], SCOPE),
    'POST /api/finance/bank-connections': deny([['bank_accounts', 'create']], 'F3-D3: o state do link amarra a empresa e a pessoa da sessão (10 min, uso único).'),
    'POST /api/finance/bank-connections/callback': deny([['bank_accounts', 'create']], 'F3-D3: empresa e pessoa vêm do state; sessão de outra empresa ou pessoa → 403 e nada ligado.'),
    'POST /api/finance/bank-connections/:id/accounts': deny([['bank_accounts', 'edit']], `${SCOPE} Conta existente fora do escopo → 404; "nova" exige bank_accounts.create e todas as contas.`),
    'POST /api/finance/bank-connections/:id/sync': deny([['reconciliation', 'create']], SCOPE),
    'DELETE /api/finance/bank-connections/:id': deny([['bank_accounts', 'delete']], SCOPE),
    'POST /api/webhooks/open-finance/:token': reason('public', 'F3-D3: aviso do agregador de Open Finance; token secreto no caminho (tempo constante; errado → 404) e assinatura/formato (inválido → 400, nada gravado); evento repetido → 200 sem efeito; só agenda consulta autenticada ao provedor.'),
  },
};
