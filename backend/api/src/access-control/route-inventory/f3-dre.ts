import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-B7: DRE por competência e por caixa e os modelos do DRE gerencial. Tudo decide pelo perfil ANTES
 * do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - DRE: relatórios: ver E contas a receber: ver E contas a pagar: ver, todos sem "só os seus" (o DRE
 *     soma a empresa inteira; quem só vê os próprios títulos recebe 403 ACCESS_OWN_ONLY); perfil restrito
 *     a centros de custo (e, no caixa, a contas) soma só o visível e recebe `partial: true`; filtrar por
 *     centro fora do escopo → 403 ACCESS_SCOPE_DENIED;
 *   - modelos: ler com relatórios: ver OU configurações do financeiro: ver; gravar com configurações do
 *     financeiro: editar (o padrão não é apagado nem desmarcado → 409).
 */
const REPORT = 'F3-B7: relatórios: ver E contas a receber: ver E contas a pagar: ver, sem "só os seus" (403 ACCESS_OWN_ONLY); escopo de centro (e de conta no caixa) → soma só o visível, partial: true.';
const LAYOUT_READ = 'F3-B7: relatórios: ver OU configurações do financeiro: ver (uma basta).';
const EDIT = [['finance_setup', 'edit']] as const;

export const financeDreRouteAccess: RouteAccessFragment = {
  name: 'f3-dre',
  routes: {
    'GET /api/finance/dre': deny([['reports', 'view'], ['finance_receivables', 'view'], ['finance_payables', 'view']], REPORT),
    'GET /api/finance/dre-layouts': deny([['reports', 'view'], ['finance_setup', 'view']], LAYOUT_READ),
    'GET /api/finance/dre-layouts/:id': deny([['reports', 'view'], ['finance_setup', 'view']], LAYOUT_READ),
    'POST /api/finance/dre-layouts': deny(EDIT, 'F3-B7: modelo validado (fórmula, chave e categoria) antes de gravar (422 DRE_LAYOUT_INVALID).'),
    'PATCH /api/finance/dre-layouts/:id': deny(EDIT, 'F3-B7: troca nome, padrão e/ou a lista inteira de linhas; desmarcar o padrão → 409.'),
    'DELETE /api/finance/dre-layouts/:id': deny(EDIT, 'F3-B7: o modelo padrão não é apagado (409 DRE_LAYOUT_DEFAULT_LOCKED).'),
    'POST /api/finance/dre-layouts/:id/duplicate': deny(EDIT, 'F3-B7: cópia idempotente pela idempotencyKey.'),
  },
};
