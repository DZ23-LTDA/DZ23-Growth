import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/** F7-B1 (R-F7-32): autorização do cliente na cobrança por WhatsApp. Tudo decide no `preValidation`, antes do corpo. */
export const outboundMessagingRouteAccess: RouteAccessFragment = {
  name: 'f7-saida-mensagens',
  routes: {
    'GET /api/finance/dunning/whatsapp-consent': deny([['finance_setup', 'view']], 'F7-B1: só contagens; nenhum nome de cliente.'),
    'GET /api/finance/dunning/whatsapp-consent/alerts': deny([['finance_setup', 'view']], 'F7-B7: aviso do prazo no sino; só contagem e data.'),
    'POST /api/finance/dunning/whatsapp-consent/activate': deny([['finance_setup', 'edit']], 'F7-B1: só de ida; confirma a contagem vista.'),
    'GET /api/finance/dunning/manual-collection': deny([['charges', 'view']], 'F7-B1: depois, só parcelas visíveis ao perfil ("só os seus", centro de custo e conta).'),
    'POST /api/finance/dunning/consents': deny([['customers', 'edit']], 'F7-B1: "só os seus" → cadastro de outro dono volta como não encontrado, igual ao inexistente.'),
  },
};
