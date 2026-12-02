import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-H3: LGPD do titular (cliente, fornecedor ou transportadora). Antes do corpo, a rota exige
 * `privacy_requests.<ação>`: perfil vazio recebe 403. Registrar e acompanhar pedidos = `create`/`view`
 * (atendente); concluir, recusar, exportar e anonimizar = `approve` (dono e administrador). Exportar e
 * anonimizar exigem, depois, ver a pessoa (view em customers/suppliers pelos papéis, "só os seus" pelo
 * dono) — reconferido na transação com a pessoa travada.
 */
export const lgpdTitularRouteAccess: RouteAccessFragment = {
  name: 'f2-lgpd-titular',
  routes: {
    'POST /api/privacy/subject-requests': deny([['privacy_requests', 'create']], 'F2-H3: registra o pedido do titular (protocolo LGPD-AAAA-000123, prazo de 15 dias); com pessoa, exige ver o cadastro.'),
    'GET /api/privacy/subject-requests': deny([['privacy_requests', 'view']], 'F2-H3: fila de pedidos com prazo; ?dueWithinDays=3 destaca os que vencem.'),
    'POST /api/privacy/subject-requests/:id/complete': deny([['privacy_requests', 'approve']], 'F2-H3: conclui o pedido com a resposta; fechado não reabre.'),
    'POST /api/privacy/subject-requests/:id/refuse': deny([['privacy_requests', 'approve']], 'F2-H3: recusa o pedido com o motivo; fechado não reabre.'),
    'GET /api/parties/:id/personal-data': deny([['privacy_requests', 'approve']], 'F2-H3: exporta os dados pessoais do titular (JSON); exige ver a pessoa. Auditado sem os dados.'),
    'POST /api/parties/:id/anonymize': deny([['privacy_requests', 'approve']], 'F2-H3: anonimiza pelo pedido (confirm: true); 409 com título em aberto; guarda nome e documento só onde a lei exige.'),
  },
};
