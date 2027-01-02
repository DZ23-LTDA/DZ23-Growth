import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

const PLATFORM = 'Administração master, com segundo fator recente: não usa o perfil da empresa.';
const BILLING = 'Assinatura da empresa: RBAC billing:manage (dono), não o perfil.';

/** Assinatura do DZ23: pagamentos sem acesso (administração master), confirmação do e-mail antes do teste grátis, troca de plano e o que as rotinas deixaram de gerar sem assinatura. */
export const trialVerificationRouteAccess: RouteAccessFragment = {
  name: 'f7-teste-gratis',
  routes: {
    'POST /api/billing/checkout/trial-verification': reason('public', 'Código que confirma o e-mail antes do teste grátis (antes de existir empresa).'),
    'GET /api/billing/subscriptions/plan-change': reason('role', BILLING),
    'POST /api/billing/subscriptions/plan-change/preview': reason('role', BILLING),
    'POST /api/billing/subscriptions/plan-change/undo': reason('role', BILLING),
    'GET /api/platform/unreleased-payments': reason('platform', PLATFORM),
    'POST /api/platform/unreleased-payments/:id/close': reason('platform', PLATFORM),
    'GET /api/platform/unknown-refunds': reason('platform', 'REQ-F3-020: estornos de cobranças que o DZ23 não conhece. Administração master, com segundo fator recente: não usa o perfil da empresa.'),
    'POST /api/platform/unknown-refunds/:id/close': reason('platform', 'REQ-F3-020: encerra, com motivo, um estorno de cobrança desconhecida; quem e quando ficam na linha, que não muda mais.'),
    'GET /api/billing/paused-generation': reason('role', BILLING),
    'POST /api/billing/paused-generation/confirm': reason('role', BILLING),
  },
};
