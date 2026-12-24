import { deny, reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F7-C2: a API REST v1 e a empresa de teste. Nas rotas `/api/v1/*` quem decide é o perfil da pessoa por trás da credencial ∩ o escopo, lido a
 * cada chamada (`public-api/v1/auth.ts`); sessão da tela não entra. `public-api-contract.test.ts` confere que esta lista é a do contrato.
 */
const key = (scope: string, screen: string) => reason('api-key', `F7-C2: token de aplicativo ou chave de API com ${scope}, dentro do perfil de quem autorizou ou criou; ${screen}`);

export const publicApiV1RouteAccess: RouteAccessFragment = {
  name: 'f7-api-v1',
  routes: {
    'GET /api/v1/contacts': key('contacts:read', 'mesma lista da tela de clientes (CPF mascarado conforme o perfil).'),
    'GET /api/v1/contacts/:id': key('contacts:read', 'outra empresa, fornecedor ou inexistente → 404.'),
    'POST /api/v1/contacts': key('contacts:write e contacts:read', 'clientes: criar; Idempotency-Key.'),
    'PATCH /api/v1/contacts/:id': key('contacts:write e contacts:read', 'clientes: editar; Idempotency-Key.'),
    'GET /api/v1/products': key('products:read', 'custo só para quem o vê na tela.'),
    'GET /api/v1/products/:id': key('products:read', 'custo só para quem o vê na tela.'),
    'POST /api/v1/products': key('products:write e products:read', 'produtos: criar; Idempotency-Key.'),
    'PATCH /api/v1/products/:id': key('products:write e products:read', 'produtos: editar; Idempotency-Key.'),
    'GET /api/v1/sales': key('sales:read', '"só os seus" como na tela.'),
    'GET /api/v1/sales/:id': key('sales:read', 'venda de colega, para quem vê só as suas → 404.'),
    'POST /api/v1/sales': key('sales:write e sales:read', 'só orçamento e pedido; Idempotency-Key.'),
    'PATCH /api/v1/sales/:id': key('sales:write e sales:read', 'só orçamento e pedido (venda → 409); alçada de desconto como na tela; Idempotency-Key.'),
    'GET /api/v1/receivables': key('receivables:read', 'contas a receber: "só os seus", conta e centro de custo como na tela.'),
    'GET /api/v1/receivables/:id': key('receivables:read', 'conta a pagar ou fora do recorte → 404.'),
    'GET /api/v1/inventory/balances': key('inventory:read', 'depósitos da unidade da pessoa; custo e contagem cega como na tela.'),
    'GET /api/v1/fiscal-documents': key('fiscal:read', '"só os seus" pela origem, como na tela.'),
    'GET /api/v1/fiscal-documents/:id': key('fiscal:read', 'fora do recorte → 404.'),
    'GET /api/v1/reports': key('reports:read', 'só os relatórios cujo assunto a credencial também alcança.'),
    'GET /api/v1/reports/:key': key('reports:read e o do assunto', 'recorte por pessoa e unidade da biblioteca.'),
    'GET /api/v1/webhooks': key('webhooks:manage', 'configurações: ver; sem segredo.'),
    'GET /api/developer/test-company': deny([['settings', 'view']], 'F7-C2: a empresa é de teste? Só com sessão.'),
    'POST /api/developer/test-company': deny([['settings', 'edit']], 'F7-C2: marca definitiva; o banco recusa empresa que já tem movimento. Só com sessão.'),
  },
};
