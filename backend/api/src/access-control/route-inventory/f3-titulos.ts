import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-B5: títulos (contas a receber e a pagar), baixas, estornos, parcelas, renegociação, transferências,
 * anexos e sugestão de categoria. Antes do corpo, a rota exige a ação em contas a receber OU a pagar
 * (perfil vazio: 403 ACCESS_*); depois, com o título carregado, a ação no recurso da DIREÇÃO dele
 * (receber → finance_receivables, pagar → finance_payables; sem ela → 403) e a visibilidade
 * (title-visibility.ts): "só os seus" pelo dono da parcela, escopo de centro de custo (todo o rateio) e
 * de conta (fora → 404, como inexistente; baixa em conta fora some do detalhe e a ação nela → 403
 * FINANCE_SCOPE_DENIED). Ações: create lança, edit edita/baixa/reprograma/anexa, delete cancela parcela,
 * approve estorna baixa e renegocia (A1). Transferências: bank_accounts create e approve.
 */
const VIEW = [['finance_receivables', 'view'], ['finance_payables', 'view']] as const;
const CREATE = [['finance_receivables', 'create'], ['finance_payables', 'create']] as const;
const EDIT = [['finance_receivables', 'edit'], ['finance_payables', 'edit']] as const;
const DELETE = [['finance_receivables', 'delete'], ['finance_payables', 'delete']] as const;
const APPROVE = [['finance_receivables', 'approve'], ['finance_payables', 'approve']] as const;

const RECORD = 'F3-B5: depois, a ação no recurso da direção do título (403) e a visibilidade: "só os seus", todo o rateio no escopo de centro e conta esperada no escopo (fora → 404).';
const LIST = 'F3-B5: com direction, exige ver aquela direção (403); sem, junta as direções que o perfil vê. Só parcelas visíveis ("só os seus", centro de custo de todo o rateio, conta esperada); totais somam só o visível.';

export const financeTitlesRouteAccess: RouteAccessFragment = {
  name: 'f3-titulos',
  routes: {
    'GET /api/finance/titles': deny(VIEW, LIST),
    'POST /api/finance/documents': deny(CREATE, 'F3-B5: depois, create na direção do corpo (e edit quando settleNow); origem sempre manual; dono "só os seus" = o ator; rateio e conta no escopo (403 FINANCE_SCOPE_DENIED).'),
    'GET /api/finance/documents/:id': deny(VIEW, `${RECORD} Baixas em conta fora do escopo somem e a conta esperada fora vira null.`),
    'PATCH /api/finance/documents/:id': deny(EDIT, `${RECORD} Título de venda/contrato/PDV/comissão: só descrição, número e observação (409 FINANCE_TITLE_LOCKED_BY_ORIGIN).`),
    'POST /api/finance/documents/:id/clone': deny(CREATE, `${RECORD} Só devolve o rascunho; não grava.`),
    'GET /api/finance/installments/:id/amount-due': deny(VIEW, RECORD),
    'POST /api/finance/installments/:id/settle': deny(EDIT, `${RECORD} Conta da baixa fora do escopo → 403 FINANCE_SCOPE_DENIED.`),
    'POST /api/finance/installments/:id/reschedule': deny(EDIT, `${RECORD} Cancela a cobrança viva da parcela a receber (fora da transação).`),
    'POST /api/finance/installments/cancel': deny(DELETE, `${RECORD} Cancela a cobrança viva de cada parcela a receber (fora da transação).`),
    'POST /api/finance/settlements/:id/reverse': deny(APPROVE, `${RECORD} Baixa em conta fora do escopo → 403 FINANCE_SCOPE_DENIED.`),
    'POST /api/finance/renegotiations': deny(APPROVE, `${RECORD} Cancela as cobranças vivas das parcelas renegociadas.`),
    'POST /api/finance/transfers': deny([['bank_accounts', 'create']], 'F3-B5: as duas contas no escopo de conta do perfil (403 FINANCE_SCOPE_DENIED).'),
    'POST /api/finance/transfers/:id/reverse': deny([['bank_accounts', 'approve']], 'F3-B5: as duas contas no escopo de conta do perfil (403 FINANCE_SCOPE_DENIED).'),
    'GET /api/finance/transfers': deny([['bank_accounts', 'view']], 'F3-FIX11: só transferências com as DUAS contas no escopo do perfil (partial); conta pedida fora → 404.'),
    'POST /api/finance/documents/:id/attachments': deny(EDIT, `${RECORD} PDF/PNG/JPEG pelos primeiros bytes (415), até 10 MB (413).`),
    'GET /api/finance/documents/:id/attachments/:attachmentId': deny(VIEW, RECORD),
    'DELETE /api/finance/documents/:id/attachments/:attachmentId': deny(EDIT, `${RECORD} Só antes de qualquer baixa do título (409 FINANCE_ATTACHMENT_LOCKED).`),
    'GET /api/finance/suggestions/category': deny(VIEW, 'F3-B5: exige ver a direção pedida; só sugestão (nada gravado).'),
    'GET /api/finance/parties/:id/titles': deny(VIEW, `${LIST} Substitui GET /api/parties/:id/receivables (sai no C5).`),
  },
};
