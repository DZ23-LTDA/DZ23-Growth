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
    'POST /api/parties/:id/anonymize': deny([['privacy_requests', 'approve']], 'F2-H3: anonimiza pelo pedido (confirm: true); 409 com título em aberto; guarda nome e documento só onde a lei exige; com processo aberto, nada é apagado e o pedido espera.'),
    'GET /api/parties/:id/legal-holds': deny([['privacy_requests', 'approve']], 'R-SEG-19: processos ligados à pessoa; exige ver a pessoa.'),
    'POST /api/parties/:id/legal-holds': deny([['privacy_requests', 'approve']], 'R-SEG-19: registra o processo que faz o apagamento esperar; exige ver a pessoa.'),
    'POST /api/privacy/legal-holds/:id/release': deny([['privacy_requests', 'approve']], 'R-SEG-19: encerra o processo e retoma os apagamentos que ele segurava; exige ver a pessoa.'),
    'POST /api/privacy/subject-requests/:id/legal-decision': deny([['privacy_requests', 'approve']], 'R-SEG-19: decide seguir com o apagamento mesmo com processo aberto; motivo na trilha.'),
    'GET /api/privacy/subject-requests/:id/doubts': deny([['privacy_requests', 'approve']], 'SEG-13: o que pode ser do titular e espera decisão; exige ver a pessoa.'),
    'POST /api/privacy/subject-requests/:id/doubts/:doubtId': deny([['privacy_requests', 'approve']], 'SEG-13: decide um item em dúvida (apagar ou manter); exige ver a pessoa, espera processo aberto e fica na trilha.'),
  },
};
