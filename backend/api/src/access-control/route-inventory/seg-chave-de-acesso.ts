import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

const LOGIN = 'Sem sessão: passo seguinte da entrada com chave de acesso; exige o desafio que a chave conferida abriu.';
const PASSWORD_FIRST = 'Sem sessão: a senha, com os limites do login, vem antes da lista de chaves; o passo seguinte exige o desafio que ela abriu.';
const REVIEW = 'Sem sessão: revisão das chaves suspensas logo depois de redefinir a senha; exige o bilhete de uso único entregue na resposta.';
const OWN = 'Conta da própria pessoa: confirma quem ela é, guarda os códigos de recuperação dela ou reativa a própria chave.';

/** Entrada com chave de acesso em passos, confirmação de identidade e códigos de recuperação da conta. */
export const passkeyIdentityRouteAccess: RouteAccessFragment = {
  name: 'f7-chave-de-acesso',
  routes: {
    'POST /api/auth/passkeys/authentication/tenant': reason('public', LOGIN),
    'POST /api/auth/passkeys/authentication/password': reason('public', LOGIN),
    'POST /api/auth/passkeys/authentication/password-first/options': reason('public', PASSWORD_FIRST),
    'POST /api/auth/passkeys/authentication/password-first/verify': reason('public', PASSWORD_FIRST),
    'POST /api/auth/passkeys/review/options': reason('public', REVIEW),
    'POST /api/auth/passkeys/review/verify': reason('public', REVIEW),
    'POST /api/auth/passkeys/review/finish': reason('public', REVIEW),
    'POST /api/auth/passkeys/:id/reactivation/options': reason('self', OWN),
    'POST /api/auth/passkeys/:id/reactivation/verify': reason('self', OWN),
    'GET /api/auth/step-up': reason('self', OWN),
    'POST /api/auth/step-up/code': reason('self', OWN),
    'POST /api/auth/step-up/password': reason('self', OWN),
    'GET /api/auth/recovery-codes': reason('self', OWN),
    'POST /api/auth/recovery-codes': reason('self', OWN),
  },
};
