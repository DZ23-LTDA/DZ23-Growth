import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-D5: conciliação bancária e regras de conciliação. Antes do corpo (preValidation), a rota exige a ação
 * em `reconciliation` (A1: view lê, create concilia — confirmar, criar título, transferência e lote —, edit
 * ignora linha e mantém regras, approve desfaz): perfil vazio recebe 403 ACCESS_*. Depois, o ESCOPO DE
 * CONTA do perfil em tudo: linha, conta ou regra de conta fora do escopo responde 404 (como inexistente) e
 * não aparece nas listas; os títulos e baixas passam pela visibilidade da B5 e pelo escopo de centro de
 * custo e conta do razão (403 FINANCE_SCOPE_DENIED).
 */
const LINE = 'F3-D5: depois, a linha precisa ser de conta no escopo de contas do perfil (senão 404 RECONCILIATION_TRANSACTION_NOT_FOUND); títulos e baixas pela visibilidade da B5.';
const RULE = 'F3-D5: depois, a regra precisa ser sem conta ou de conta no escopo do perfil (senão 404 RECONCILIATION_RULE_NOT_FOUND); conta nova da regra fora do escopo → 404.';

export const reconciliationRouteAccess: RouteAccessFragment = {
  name: 'f3-conciliacao',
  routes: {
    'GET /api/finance/reconciliation': deny([['reconciliation', 'view']], 'F3-D5: só linhas das contas do escopo do perfil; bankAccountId fora do escopo → 404. Sugestões só com os títulos que o perfil vê (B5).'),
    'GET /api/finance/reconciliation/summary': deny([['reconciliation', 'view']], 'F3-D5: a conta precisa estar no escopo de contas do perfil (senão 404).'),
    'POST /api/finance/reconciliation/confirm': deny([['reconciliation', 'create']], LINE),
    'POST /api/finance/reconciliation/create-title': deny([['reconciliation', 'create']], `${LINE} Centro de custo do título no escopo do perfil (403 FINANCE_SCOPE_DENIED).`),
    'POST /api/finance/reconciliation/transfer': deny([['reconciliation', 'create']], 'F3-D5: depois, as DUAS linhas de contas no escopo de contas do perfil (senão 404).'),
    'POST /api/finance/reconciliation/ignore': deny([['reconciliation', 'edit']], LINE),
    'POST /api/finance/reconciliation/batch': deny([['reconciliation', 'create']], 'F3-D5: depois, item a item na sua transação: linha fora do escopo volta ok:false com RECONCILIATION_TRANSACTION_NOT_FOUND.'),
    'POST /api/finance/reconciliations/:id/undo': deny([['reconciliation', 'approve']], 'F3-D5: depois, toda linha da conciliação (as duas da transferência) de conta no escopo do perfil (senão 404 RECONCILIATION_NOT_FOUND); motivo 5–500 (422).'),
    'GET /api/finance/reconciliation-rules': deny([['reconciliation', 'view']], 'F3-D5: regras de conta fora do escopo do perfil não aparecem.'),
    'POST /api/finance/reconciliation-rules': deny([['reconciliation', 'edit']], 'F3-D5: depois, a conta da regra (se houver) no escopo do perfil (senão 404); centro de custo no escopo (403 FINANCE_SCOPE_DENIED).'),
    'PATCH /api/finance/reconciliation-rules/:id': deny([['reconciliation', 'edit']], RULE),
    'POST /api/finance/reconciliation-rules/:id/deactivate': deny([['reconciliation', 'edit']], RULE),
  },
};
