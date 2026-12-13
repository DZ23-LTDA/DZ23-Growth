import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-D5: aviso (webhook) do provedor fiscal. Rota pública (sem sessão): a prova de origem é DUPLA — o token secreto no
 * caminho (por empresa e provedor: id da conexão validada + HMAC do servidor, conferido em tempo constante; diz a
 * empresa) e a autenticação do provedor no cabeçalho (HMAC com janela de 300 s e rotação no open_notas_br; cabeçalho de
 * autorização na Focus). O corpo nunca muda estado: só agenda a reconsulta da referência.
 */
const PUBLIC_FISCAL = 'F4-D5: aviso do provedor fiscal; token secreto no caminho (empresa) + assinatura do provedor; inválido → 400 sem detalhe e nada gravado; '
  + 'repetido → 200 sem efeito; corpo até 256 KB; só agenda a reconsulta (next_check_at) da nota pendente — o estado vem da consulta ao provedor, nunca do corpo.';

export const fiscalWebhooksRouteAccess: RouteAccessFragment = {
  name: 'f4-webhooks-fiscais',
  routes: {
    'POST /api/fiscal/webhooks/:provider/:token': reason('public', PUBLIC_FISCAL),
  },
};
