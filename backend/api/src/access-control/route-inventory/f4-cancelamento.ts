import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-E1: cancelamento do documento fiscal v2 (só com o protocolo do evento e dentro do prazo legal do modelo).
 * Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem `fiscal: excluir` recebe 403 ACCESS_* (pelos perfis
 * prontos, só dono e administrador cancelam; financeiro e contador não — A1).
 *   - prévia: prazo, fonte, consequências e o previewHash da confirmação vinculada (regra 6);
 *   - cancelar: justificativa do leiaute (15–255), previewHash e idempotencyKey (mesma chave + mesmo pedido = o mesmo
 *     resultado); "só os seus" pelo dono da operação de origem (nota de outra pessoa → 404).
 * Só a empresa da sessão (RLS); nota de outra empresa → 404.
 */
const CANCEL = 'F4-E1 (regra 6): cancelar só com prévia + previewHash; cancelada só com o protocolo do evento; prazo da fonte (409 FISCAL_CANCEL_DEADLINE_PASSED).';

export const fiscalCancellationRouteAccess: RouteAccessFragment = {
  name: 'f4-cancelamento',
  routes: {
    'GET /api/fiscal/v2/documents/:id/cancellation': deny([['fiscal', 'delete']], 'F4-E1: prévia do cancelamento (prazo, fonte, consequências e previewHash).'),
    'POST /api/fiscal/v2/documents/:id/cancel': deny([['fiscal', 'delete']], CANCEL),
  },
};
