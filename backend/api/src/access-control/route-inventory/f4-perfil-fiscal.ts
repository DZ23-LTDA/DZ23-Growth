import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-C2: perfil fiscal versionado do estabelecimento e regras por operação (natureza de operação).
 * Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - ler: configurações fiscais (fiscal_setup): ver;
 *   - configurar regime e regras: fiscal_setup: editar;
 *   - ligar/desligar produção e a reserva Focus (DEC-69): fiscal_setup: aprovar, com prévia e confirmação pelo
 *     previewHash (regra 6; 409 FISCAL_PREVIEW_STALE se o perfil mudou).
 * Só a empresa da sessão (RLS); estabelecimento de outra empresa → 404. Escopo de perfil por estabelecimento: H6.
 */
const VERSIONED = 'F4-C2: gravar = versão nova (nunca UPDATE); trilha fiscal_rule.* na mesma transação.';
const APPROVE = 'F4-C2 (regra 6, DEC-69): ligar produção ou a reserva Focus só com prévia + confirmação ligada ao previewHash.';

export const fiscalProfileRouteAccess: RouteAccessFragment = {
  name: 'f4-perfil-fiscal',
  routes: {
    'GET /api/fiscal/profile/:establishmentId/regime': deny([['fiscal_setup', 'view']]),
    'POST /api/fiscal/profile/:establishmentId/regime': deny([['fiscal_setup', 'edit']], VERSIONED),
    'GET /api/fiscal/profile/:establishmentId/release': deny([['fiscal_setup', 'view']]),
    'POST /api/fiscal/profile/:establishmentId/activation/preview': deny([['fiscal_setup', 'approve']], APPROVE),
    'POST /api/fiscal/profile/:establishmentId/activation': deny([['fiscal_setup', 'approve']], APPROVE),
    'GET /api/fiscal/operation-rules': deny([['fiscal_setup', 'view']]),
    'POST /api/fiscal/operation-rules': deny([['fiscal_setup', 'edit']], VERSIONED),
    'POST /api/fiscal/operation-rules/defaults': deny([['fiscal_setup', 'edit']], 'F4-C2: regras padrão sem alíquota; idempotente.'),
  },
};
