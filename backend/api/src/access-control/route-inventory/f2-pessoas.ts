import { byRecord, deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-B3: API de pessoas (clientes, fornecedores e transportadoras). Papel → recurso de acesso:
 * cliente → `customers`; fornecedor e transportadora → `suppliers` (A2). Antes do corpo, a rota exige
 * a ação em ALGUM dos dois recursos (perfil vazio: 403); depois decide com os papéis do pedido ou da
 * pessoa gravada (`routes/parties/party-access.ts`).
 */
const VIEW = [['customers', 'view'], ['suppliers', 'view']] as const;
const EDIT = [['customers', 'edit'], ['suppliers', 'edit']] as const;

export const partiesRouteAccess: RouteAccessFragment = {
  name: 'f2-pessoas',
  routes: {
    'GET /api/parties': deny(VIEW, 'F2-B3: role=customer exige customers.view; supplier e carrier exigem suppliers.view; concessão só "só os seus" filtra lista e total pelo dono; CPF mascarado para quem não edita a pessoa.'),
    'GET /api/parties/:id': byRecord(VIEW, 'F2-B3: view em ALGUM recurso dos papéis da pessoa (com o dono para "só os seus").'),
    'GET /api/parties/by-document/:document': byRecord(VIEW, 'F2-B3: só { id, name, roles }; cadastro que quem pergunta não pode ver responde 404 como o inexistente.'),
    'POST /api/parties': deny([['customers', 'create'], ['suppliers', 'create']], 'F2-B3: create nos recursos de TODOS os papéis pedidos.'),
    'PATCH /api/parties/:id': byRecord(EDIT, 'F2-B3: edit nos recursos de TODOS os papéis que a pessoa tem e dos que ganha; reconferido na transação com a pessoa travada.'),
    'DELETE /api/parties/:id': byRecord([['customers', 'delete'], ['suppliers', 'delete']], 'F2-B3: delete nos recursos de TODOS os papéis da pessoa; pessoa com vendas: 409 PARTY_IN_USE.'),
    'POST /api/parties/:id/roles': byRecord(EDIT, 'F2-B3: edit nos recursos de TODOS os papéis que a pessoa tem e dos que ganha.'),
  },
};
