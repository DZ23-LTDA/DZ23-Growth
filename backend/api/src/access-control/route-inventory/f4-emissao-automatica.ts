import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-H2 (REQ-F4-051): emissão automática ao receber, ligada pelo dono, e as pendências dela. Tudo decide pelo perfil ANTES
 * do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - ver a configuração: configurações fiscais (fiscal_setup): ver;
 *   - prévia e ligar (autorização permanente com o previewHash e a confirmação): configurações fiscais: aprovar;
 *   - desligar (revoga na hora; falha segura): configurações fiscais: editar;
 *   - pendências: notas fiscais (fiscal): ver a lista; editar para resolver. "Só os seus" não vê nem resolve (falha fechada).
 * Só a empresa da sessão (RLS forçada nas tabelas novas).
 */
const ENABLE = 'F4-H2: ligar exige o previewHash da prévia e confirm: true; grava a autorização permanente (só-inserção); mudar o escopo revoga a anterior.';
const DISABLE = 'F4-H2: desligar revoga a autorização na hora (o consumidor para de emitir).';
const PENDINGS = 'F4-H2: pendência é da empresa: perfil "só os seus" recebe lista vazia (restricted) e não resolve.';

export const fiscalAutoIssueRouteAccess: RouteAccessFragment = {
  name: 'f4-emissao-automatica',
  routes: {
    'GET /api/fiscal/v2/auto-issue/:establishmentId': deny([['fiscal_setup', 'view']]),
    'POST /api/fiscal/v2/auto-issue/:establishmentId/preview': deny([['fiscal_setup', 'approve']]),
    'POST /api/fiscal/v2/auto-issue/:establishmentId/enable': deny([['fiscal_setup', 'approve']], ENABLE),
    'POST /api/fiscal/v2/auto-issue/:establishmentId/disable': deny([['fiscal_setup', 'edit']], DISABLE),
    'GET /api/fiscal/v2/auto-issue/pendings': deny([['fiscal', 'view']], PENDINGS),
    'POST /api/fiscal/v2/auto-issue/pendings/:id/resolve': deny([['fiscal', 'edit']], PENDINGS),
  },
};
