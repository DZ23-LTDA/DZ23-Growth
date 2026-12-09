import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-B6: saldos e fluxo de caixa (previsto × realizado), lidos só do razão e das parcelas.
 * Decide pelo perfil ANTES da query (preValidation): exige contas bancárias: ver E (contas a receber: ver
 * OU contas a pagar: ver); faltando qualquer parte → 403 ACCESS_ACTION_DENIED.
 *   - escopo de conta do perfil: conta fora some do saldo e do fluxo (pedir a conta no filtro → 404);
 *   - escopo de centro, "só os seus" e direção sem visão (vê só a receber ou só a pagar): soma só o
 *     visível, a outra direção vem zerada e a resposta traz `partial: true`.
 */
const NOTE = 'F3-B6: contas bancárias: ver E (contas a receber: ver OU contas a pagar: ver). Só o escopo do perfil; o que ficou de fora → partial: true.';
const CHECKS = [['bank_accounts', 'view'], ['finance_receivables', 'view'], ['finance_payables', 'view']] as const;

export const cashFlowRouteAccess: RouteAccessFragment = {
  name: 'f3-fluxo',
  routes: {
    'GET /api/finance/balances': deny(CHECKS, NOTE),
    'GET /api/finance/cash-flow': deny(CHECKS, `${NOTE} Conta pedida fora do escopo → 404 CASH_FLOW_ACCOUNT_NOT_FOUND.`),
    'GET /api/finance/bank-accounts/:id/ledger': deny(CHECKS, `F3-FIX11: extrato do razão da conta com saldo corrido (bate com /balances). ${NOTE} Conta fora do escopo → 404 CASH_FLOW_ACCOUNT_NOT_FOUND.`),
  },
};
