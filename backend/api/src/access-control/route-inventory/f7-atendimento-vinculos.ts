import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F7-B2: da conversa ao negócio. Cada ação exige ver o atendimento E a ação da fonte, antes do corpo. Conversa de outra empresa, ou de
 * colega para quem só vê as suas → 404 igual ao da inexistente.
 */
const NEEDS_PARTY = 'Exige também ver clientes ou fornecedores; cadastro invisível → 404. Negócio já feito não muda.';
const ONE_RECORD = 'Um registro por chave, gravado junto com o vínculo; contato só sugerido → 409.';

export const inboxLinksRouteAccess: RouteAccessFragment = {
  name: 'f7-atendimento-vinculos',
  routes: {
    'GET /api/inbox/v2/conversations': deny([['inbox', 'view']], '"Só as suas": só as atribuídas a quem pede, filtradas antes da página.'),
    'GET /api/inbox/v2/conversations/:id/panel': deny([['inbox', 'view']], 'Cada bloco só com o acesso da fonte (customers/suppliers, sales, charges, finance_receivables, fiscal) e com "só os seus"; sem acesso → { restricted: true }.'),
    'POST /api/inbox/v2/conversations/:id/contact/confirm': deny([['inbox', 'view'], ['inbox', 'edit']], NEEDS_PARTY),
    'POST /api/inbox/v2/conversations/:id/contact/link': deny([['inbox', 'view'], ['inbox', 'edit']], NEEDS_PARTY),
    'POST /api/inbox/v2/conversations/:id/contact/refuse': deny([['inbox', 'view'], ['inbox', 'edit']], NEEDS_PARTY),
    'PUT /api/inbox/v2/conversations/:id/chosen-opportunity': deny([['inbox', 'view'], ['inbox', 'edit'], ['sales', 'view']], 'Oportunidade invisível → 404. Troca só o que quem pede pode ver.'),
    'POST /api/inbox/v2/conversations/:id/actions/opportunity': deny([['inbox', 'view'], ['sales', 'create']], 'Um registro por chave, gravado junto com o vínculo. Pode nascer sem cadastro.'),
    'POST /api/inbox/v2/conversations/:id/actions/quote': deny([['inbox', 'view'], ['sales', 'create']], ONE_RECORD),
    'POST /api/inbox/v2/conversations/:id/actions/sale': deny([['inbox', 'view'], ['sales', 'create']], ONE_RECORD),
    'POST /api/inbox/v2/conversations/:id/actions/charge': deny([['inbox', 'view'], ['charges', 'create']], `${ONE_RECORD} Só parcela do cadastro ligado; escopo de centro e conta do serviço de cobranças.`),
    'POST /api/inbox/v2/conversations/:id/actions/invoice-preview': deny([['inbox', 'view'], ['fiscal', 'create']], 'Só venda do cadastro ligado; não grava nada.'),
    'POST /api/inbox/v2/conversations/:id/actions/invoice': deny([['inbox', 'view'], ['fiscal', 'create']], `${ONE_RECORD} Só venda do cadastro ligado e com a prévia conferida.`),
    'GET /api/inbox/v2/conversations/:id/assignees': deny([['inbox', 'view']], 'Só id e nome de quem trabalha na empresa. Conversa de outra empresa ou invisível → 404 igual ao da inexistente.'),
    'GET /api/inbox/v2/attendants': deny([['settings', 'edit']], 'Só id e nome das pessoas da empresa da sessão que podem atender; serve ao cadastro da fila.'),
    'GET /api/inbox/queues/:id/response-time': deny([['inbox', 'view']]),
    'PUT /api/inbox/queues/:id/response-time': deny([['settings', 'edit']]),
  },
};
