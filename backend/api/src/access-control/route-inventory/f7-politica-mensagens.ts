import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F7-A3: consentimento e modelos de mensagem. Tudo decide no `preValidation`, antes do corpo: sessão (401) → empresa → RBAC →
 * perfil (403). Depois, contato ou cadastro de outra empresa, inexistente ou fora do "só os seus" → o mesmo 404.
 */
export const messagingPolicyRouteAccess: RouteAccessFragment = {
  name: 'f7-politica-mensagens',
  routes: {
    'GET /api/messaging/contacts/:id/consents': deny([['inbox', 'view']], 'F7-A3: "só as suas" → só contato com conversa atribuída a quem pede.'),
    'POST /api/messaging/contacts/:id/consents': deny([['inbox', 'edit']], 'F7-A3: conceder e revogar pedem o mesmo acesso.'),
    'GET /api/messaging/parties/:id/consents': deny([['customers', 'view']], 'F7-A3: "só os seus" → só cadastro de quem pede.'),
    'POST /api/messaging/parties/:id/consents': deny([['customers', 'edit']], 'F7-A3: para o cliente que nunca escreveu (cobrança por WhatsApp).'),
    'GET /api/messaging/templates': deny([['inbox', 'view']], 'F7-A3: só leitura; quem atende escolhe o modelo.'),
    'POST /api/messaging/templates/sync': deny([['settings', 'edit']], 'F7-A3: lê os modelos da Meta com a conexão da própria empresa; não cria modelo.'),
  },
};
