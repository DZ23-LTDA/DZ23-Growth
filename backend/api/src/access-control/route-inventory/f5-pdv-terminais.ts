import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-D1: terminais do PDV ("Caixa 1", "Caixa 2"), ADR-0008 §2.1 e §2.2. Tudo decide pelo perfil ANTES do corpo
 * (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - ver: caixa (pos): ver — o operador "só os seus" também vê os terminais (o terminal não tem dono);
 *   - criar e alterar (nome, estabelecimento, depósito padrão, desativar): caixa (pos): aprovar, da empresa inteira
 *     ("só os seus" não configura terminal: 403 ACCESS_OWN_ONLY).
 * Só a empresa da sessão e as unidades da sessão (RLS); terminal de outra empresa → 404 igual ao inexistente.
 */
const CONFIG = 'F5-D1: configurar terminal exige pos.approve da empresa inteira (ADR-0008 §2.2); código único por empresa (409 POS_TERMINAL_CODE_TAKEN).';

export const posTerminalsRouteAccess: RouteAccessFragment = {
  name: 'f5-pdv-terminais',
  routes: {
    'GET /api/pos/v2/terminals': deny([['pos', 'view']]),
    'POST /api/pos/v2/terminals': deny([['pos', 'approve']], CONFIG),
    'PATCH /api/pos/v2/terminals/:id': deny([['pos', 'approve']], `${CONFIG} Terminal com turno aberto não desativa (409 POS_TERMINAL_HAS_OPEN_SHIFT).`),
    // Correção O8 (P-D7-c): Configurações › Caixa (`pos_settings`, uma linha por empresa).
    'GET /api/pos/v2/settings': deny([['pos', 'view']], 'Correção O8 (P-D7-c): o operador "só os seus" também lê (venda offline ligada e formato da etiqueta).'),
    'PUT /api/pos/v2/settings': deny([['pos', 'approve']],
      'Correção O8 (P-D7-c): empresa inteira ("só os seus" → 403 ACCESS_OWN_ONLY); expectedUpdatedAt velho → 409 POS_SETTINGS_STALE; trilha pos.settings.updated.'),
  },
};
