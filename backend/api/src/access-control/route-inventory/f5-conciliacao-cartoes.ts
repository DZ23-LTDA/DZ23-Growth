import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-D5: conciliação de cartões pelo arquivo do adquirente. Tudo decide pelo perfil ANTES do corpo (preValidation), na área
 * da conciliação (`reconciliation`, a mesma da conciliação bancária da F3): ver lê arquivos, casamentos e pendências; criar
 * importa, casa, pede a prévia e dá baixa no financeiro; aprovar desfaz (estorna o financeiro). Perfil sem a ação → 403 ACCESS_*.
 * Depois: só a empresa da sessão; casamento de venda de unidade fora do alcance (só o dono vê todas) e conta fora do escopo
 * de contas do perfil → 404 igual ao inexistente. F5-H2: arquivo, casamento e baixa não têm dono por registro — "só os seus"
 * recebe 403 ACCESS_OWN_ONLY em todas as rotas (falha fechada).
 */
const UNIT = 'F5-D5: unidade pela venda (só o dono vê todas; lista vazia = só o que não tem unidade); outra empresa ou unidade fora do alcance → 404.';

export const cardReconciliationRouteAccess: RouteAccessFragment = {
  name: 'f5-conciliacao-cartoes',
  routes: {
    'GET /api/card-reconciliation/files': deny([['reconciliation', 'view']], 'F5-D5: arquivos do adquirente da empresa (mais recentes, depois id).'),
    'POST /api/card-reconciliation/files': deny([['reconciliation', 'create']],
      'F5-D5: importa (idempotencyKey 16–128; mesmo arquivo → 409 CARD_FILE_ALREADY_IMPORTED) e casa; arquivo com número de cartão → 422, nada gravado; conta fora do escopo → 404.'),
    'GET /api/card-reconciliation/files/:id': deny([['reconciliation', 'view']], 'F5-D5: arquivo de outra empresa → 404.'),
    'POST /api/card-reconciliation/files/:id/match': deny([['reconciliation', 'create']], 'F5-D5: casa de novo as linhas sem par; arquivo de outra empresa → 404.'),
    'GET /api/card-reconciliation/matches': deny([['reconciliation', 'view']], `${UNIT} A lista vem filtrada.`),
    'GET /api/card-reconciliation/matches/:id': deny([['reconciliation', 'view']], UNIT),
    'POST /api/card-reconciliation/confirm-preview': deny([['reconciliation', 'create']], `${UNIT} Conta de cartões ou de depósito fora do escopo de contas → 404.`),
    'POST /api/card-reconciliation/confirm': deny([['reconciliation', 'create']], `${UNIT} previewHash obrigatório (prévia mudou → 409 CARD_RECONCILIATION_PREVIEW_STALE).`),
    'POST /api/card-reconciliation/matches/:id/undo': deny([['reconciliation', 'approve']], `${UNIT} Motivo 10–500; estorna o financeiro se confirmado.`),
    'GET /api/card-reconciliation/pending': deny([['reconciliation', 'view']], `${UNIT} Vendas em cartão do PDV sem linha do adquirente depois do prazo.`),
  },
};
