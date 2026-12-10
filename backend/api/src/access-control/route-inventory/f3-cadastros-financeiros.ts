import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-B4: cadastros do financeiro (categorias, centros de custo, contas bancárias e configurações).
 * Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - categorias, centros de custo e configurações: ler com contas a receber: ver OU contas a pagar:
 *     ver OU configurações do financeiro: ver; gravar com configurações do financeiro: editar;
 *   - centros de custo: lista e detalhe só no escopo de centro do perfil (fora → 404);
 *   - contas: contas bancárias ver | criar | editar | excluir (desativar), só no escopo de conta do
 *     perfil (fora → 404).
 */
const READ = 'F3-B4: contas a receber: ver OU contas a pagar: ver OU configurações do financeiro: ver (uma basta).';
const COST_CENTER_SCOPE = `${READ} Só os centros de custo do escopo do perfil (fora → 404).`;
const ACCOUNT_SCOPE = 'F3-B4: só as contas do escopo do perfil (fora → 404 FINANCE_BANK_ACCOUNT_NOT_FOUND).';
const READERS = [['finance_receivables', 'view'], ['finance_payables', 'view'], ['finance_setup', 'view']] as const;

export const financeSetupRouteAccess: RouteAccessFragment = {
  name: 'f3-cadastros-financeiros',
  routes: {
    'GET /api/finance/categories': deny(READERS, READ),
    'GET /api/finance/categories/:id': deny(READERS, READ),
    'POST /api/finance/categories': deny([['finance_setup', 'edit']]),
    'PATCH /api/finance/categories/:id': deny([['finance_setup', 'edit']]),
    'POST /api/finance/categories/:id/deactivate': deny([['finance_setup', 'edit']], 'F3-B4: categoria do sistema não desativa (409 FINANCE_SYSTEM_CATEGORY_LOCKED).'),
    'GET /api/finance/cost-centers': deny(READERS, COST_CENTER_SCOPE),
    'GET /api/finance/cost-centers/:id': deny(READERS, COST_CENTER_SCOPE),
    'POST /api/finance/cost-centers': deny([['finance_setup', 'edit']]),
    'PATCH /api/finance/cost-centers/:id': deny([['finance_setup', 'edit']], 'F3-B4: centro fora do escopo do perfil → 404.'),
    'POST /api/finance/cost-centers/:id/deactivate': deny([['finance_setup', 'edit']], 'F3-B4: centro fora do escopo do perfil → 404.'),
    'GET /api/finance/bank-accounts': deny([['bank_accounts', 'view']], ACCOUNT_SCOPE),
    'GET /api/finance/bank-accounts/:id': deny([['bank_accounts', 'view']], ACCOUNT_SCOPE),
    'POST /api/finance/bank-accounts': deny([['bank_accounts', 'create']]),
    'PATCH /api/finance/bank-accounts/:id': deny([['bank_accounts', 'edit']], `${ACCOUNT_SCOPE} Abertura depois do 1º lançamento de caixa → 409.`),
    'POST /api/finance/bank-accounts/:id/deactivate': deny([['bank_accounts', 'delete']], `${ACCOUNT_SCOPE} Saldo ≠ 0 → 409 BANK_ACCOUNT_HAS_BALANCE.`),
    'GET /api/finance/settings': deny(READERS, READ),
    'PATCH /api/finance/settings': deny([['finance_setup', 'edit']]),
  },
};
