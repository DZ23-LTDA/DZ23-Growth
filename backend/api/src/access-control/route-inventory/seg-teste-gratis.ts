import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

const BILLING = 'Assinatura da empresa: RBAC billing:manage (dono), não o perfil.';

/** Assinatura do DZ23: confirmação do e-mail antes do teste grátis e o que as rotinas deixaram de gerar sem assinatura. */
export const trialVerificationRouteAccess: RouteAccessFragment = {
  name: 'f7-teste-gratis',
  routes: {
    'POST /api/billing/checkout/trial-verification': reason('public', 'Código que confirma o e-mail antes do teste grátis (antes de existir empresa).'),
    'GET /api/billing/paused-generation': reason('role', BILLING),
    'POST /api/billing/paused-generation/confirm': reason('role', BILLING),
  },
};
