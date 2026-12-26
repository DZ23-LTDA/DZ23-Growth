import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/** Confirmação do e-mail antes do teste grátis: roda antes de existir conta ou empresa. */
export const trialVerificationRouteAccess: RouteAccessFragment = {
  name: 'f7-teste-gratis',
  routes: {
    'POST /api/billing/checkout/trial-verification': reason('public', 'Código que confirma o e-mail antes do teste grátis (antes de existir empresa).'),
  },
};
