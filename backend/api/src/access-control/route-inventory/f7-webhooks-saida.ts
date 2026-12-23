import { deny, filter } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/** F7-B5: andamento, reenvio e retomada dos webhooks de saída. Outra empresa → 404. */
export const outboundWebhooksRouteAccess: RouteAccessFragment = {
  name: 'f7-webhooks-saida',
  routes: {
    'GET /api/developer/webhooks/deliveries': filter([['settings', 'view']], 'F7-B5: canViewAllOf(settings); sem, lista vazia. Só ids, tipo, situação e código do erro.'),
    'POST /api/developer/webhooks/deliveries/:id/resend': deny([['settings', 'edit']], 'F7-B5: só a entrega que esgotou as tentativas.'),
    'GET /api/developer/webhooks/alerts': deny([['settings', 'edit']], 'F7-B7: destino pausado no sino; só quem pode retomar.'),
    'POST /api/developer/webhooks/:id/resume': deny([['settings', 'edit']], 'F7-B5: quem retoma precisa ver a área de cada evento e passa a responder pelo destino.'),
  },
};
