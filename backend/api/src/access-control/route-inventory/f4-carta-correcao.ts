import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-E2: carta de correção (CC-e) da NF-e, do CT-e e do CT-e OS. Tudo decide pelo perfil ANTES do corpo (preValidation):
 * perfil sem `fiscal: editar` recebe 403 ACCESS_* (pelos perfis prontos: dono, administrador, financeiro e contador — o A1 dá
 * ao contador a "carta de correção e reconsulta"; vendedor, atendente e somente leitura não).
 *   - prévia: pode corrigir?, número da próxima carta (1–20), condição de uso, o que a carta não corrige, avisos e previewHash
 *     (o texto vai no corpo, nunca na URL);
 *   - enviar: texto 15–1000, previewHash e idempotencyKey (mesma chave + mesmo pedido = o mesmo resultado); "só os seus" pelo
 *     dono da operação de origem (nota de outra pessoa → 404).
 * Só a empresa da sessão (RLS); nota de outra empresa → 404.
 */
const CCE = 'F4-E2 (regra 6): carta só com prévia + previewHash; registrada só com o protocolo do evento; sequência 1–20 controlada pelo DZ23 e conferida com o emissor.';

export const fiscalCorrectionLetterRouteAccess: RouteAccessFragment = {
  name: 'f4-carta-correcao',
  routes: {
    'POST /api/fiscal/v2/documents/:id/correction-letters/preview': deny([['fiscal', 'edit']],
      'F4-E2: prévia da carta de correção (condição de uso, o que não se corrige, cartas anteriores, avisos e previewHash); o texto vai no corpo.'),
    'POST /api/fiscal/v2/documents/:id/correction-letters': deny([['fiscal', 'edit']], CCE),
  },
};
