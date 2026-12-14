import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-D2: turno do PDV (API nova `/api/pos/v2/shifts*`), ADR-0008 §2.2. Tudo decide pelo perfil ANTES do corpo
 * (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - abrir, sangria/suprimento: caixa (pos): criar — "só os seus": só no turno que a pessoa abriu;
 *   - iniciar/cancelar fechamento, fechar: caixa (pos): editar — "só os seus": só o próprio turno;
 *   - prévia do fechamento: caixa (pos): editar ou aprovar;
 *   - reabrir, forçar fechamento, aceitar divergência: caixa (pos): aprovar, da empresa inteira ("só os seus" → 403
 *     ACCESS_OWN_ONLY), com motivo, prévia e previewHash;
 *   - ver turno, histórico e turno atual do terminal: caixa (pos): ver.
 * "Só os seus": turno de outro operador → 404 POS_SHIFT_NOT_FOUND igual ao inexistente (conferido sob a trava do turno);
 * turno atual de outro operador → nenhum. Turno de outra empresa → 404.
 */
const OWN = 'F5-D2: "só os seus" = turno aberto pela pessoa (created_by); turno alheio → 404 POS_SHIFT_NOT_FOUND, conferido sob a trava do turno (ADR-0008 §2.2, §5).';
const APPROVE = 'F5-D2: pos.approve da empresa inteira, motivo (10–500), prévia e previewHash (ADR-0008 §2.2, §2.4); "só os seus" → 403 ACCESS_OWN_ONLY.';

export const posShiftRouteAccess: RouteAccessFragment = {
  name: 'f5-pdv-turno',
  routes: {
    'POST /api/pos/v2/shifts': deny([['pos', 'create']], 'F5-D2: abrir turno no terminal (idempotente); terminal com turno aberto → 409 POS_SHIFT_ALREADY_OPEN.'),
    'GET /api/pos/v2/shifts/current': deny([['pos', 'view']], `${OWN} Turno atual de outro operador volta como nenhum (null).`),
    'GET /api/pos/v2/shifts/:id': deny([['pos', 'view']], OWN),
    'GET /api/pos/v2/shifts/:id/history': deny([['pos', 'view']], OWN),
    'GET /api/pos/v2/shifts/:id/closing-preview': deny([['pos', 'edit'], ['pos', 'approve']], `${OWN} Basta editar ou aprovar.`),
    'POST /api/pos/v2/shifts/:id/cash-movements': deny([['pos', 'create']], `${OWN} Sangria acima do dinheiro esperado → 409 POS_CASH_INSUFFICIENT.`),
    'POST /api/pos/v2/shifts/:id/start-closing': deny([['pos', 'edit']], OWN),
    'POST /api/pos/v2/shifts/:id/cancel-closing': deny([['pos', 'edit']], OWN),
    'POST /api/pos/v2/shifts/:id/close': deny([['pos', 'edit']], `${OWN} Diferença sem justificativa → 422; prévia velha → 409.`),
    'POST /api/pos/v2/shifts/:id/accept-divergence': deny([['pos', 'approve']], APPROVE),
    'POST /api/pos/v2/shifts/:id/reopen': deny([['pos', 'approve']], `${APPROVE} Só o último turno do terminal (409 POS_SHIFT_REOPEN_NOT_LATEST).`),
    'POST /api/pos/v2/shifts/:id/force-close': deny([['pos', 'approve']], APPROVE),
  },
};
