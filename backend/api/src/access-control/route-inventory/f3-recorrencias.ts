import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-B8: lançamentos recorrentes (despesa e receita fixa). Antes do corpo, a rota exige a ação em contas a
 * receber OU a pagar (perfil vazio: 403 ACCESS_*); depois, com o corpo lido (POST) ou a regra carregada,
 * a ação no recurso da DIREÇÃO (receber → finance_receivables, pagar → finance_payables; sem ela → 403) e a
 * visibilidade igual à dos títulos (title-visibility.ts): "só os seus" pelo dono da regra, todo o rateio no
 * escopo de centro de custo e conta esperada no escopo (fora → 404, como inexistente); gravar rateio ou
 * conta fora do escopo → 403 FINANCE_SCOPE_DENIED. Quem lança os títulos é a rotina `recorrencias` do
 * worker (como sistema), nunca estas rotas.
 */
const VIEW = [['finance_receivables', 'view'], ['finance_payables', 'view']] as const;
const CREATE = [['finance_receivables', 'create'], ['finance_payables', 'create']] as const;
const EDIT = [['finance_receivables', 'edit'], ['finance_payables', 'edit']] as const;

const RECORD = 'F3-B8: depois, a ação na direção da recorrência (403) e a visibilidade: "só os seus" pelo dono, todo o rateio no escopo de centro e conta esperada no escopo (fora → 404).';

export const financeRecurrencesRouteAccess: RouteAccessFragment = {
  name: 'f3-recorrencias',
  routes: {
    'GET /api/finance/recurrences': deny(VIEW, 'F3-B8: com direction, exige ver aquela direção (403); sem, junta as direções que o perfil vê, só as recorrências visíveis (partial quando a visão é restrita).'),
    'POST /api/finance/recurrences': deny(CREATE, 'F3-B8: depois, create na direção do corpo (403); dono = o ator; rateio e conta no escopo (403 FINANCE_SCOPE_DENIED); idempotente pela idempotencyKey.'),
    'GET /api/finance/recurrences/:id': deny(VIEW, `${RECORD} Traz as ocorrências geradas.`),
    'PATCH /api/finance/recurrences/:id': deny(EDIT, `${RECORD} Novo rateio/conta no escopo (403 FINANCE_SCOPE_DENIED); encerrada → 409.`),
    'POST /api/finance/recurrences/:id/pause': deny(EDIT, `${RECORD} Só a ativa (409).`),
    'POST /api/finance/recurrences/:id/resume': deny(EDIT, `${RECORD} Só a pausada (409); pula o que venceu parado.`),
    'POST /api/finance/recurrences/:id/end': deny(EDIT, `${RECORD} Final (409 depois).`),
  },
};
