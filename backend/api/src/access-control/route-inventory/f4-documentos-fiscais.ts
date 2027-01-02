import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-D4: documentos fiscais v2 (emissão por origem, estado canônico, idempotência e reconsulta).
 * Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - ver: fiscal: ver — "só os seus" (vendedor) filtra pelo DONO DA OPERAÇÃO DE ORIGEM; nota de outro → 404;
 *   - emitir e tentar de novo depois de rejeição: fiscal: criar, com prévia ligada ao previewHash (regra 6;
 *     409 FISCAL_PREVIEW_STALE) e idempotencyKey (mesma chave + mesmo corpo = a mesma nota);
 *   - reconsultar: fiscal: editar (só consulta; nunca reenvia).
 * Só a empresa da sessão (RLS); nota de outra empresa → 404. Escopo de perfil por estabelecimento: H6.
 */
const ISSUE = 'F4-D4 (regra 6): emitir só com prévia + previewHash; uma nota viva por origem (409 FISCAL_DOCUMENT_ALREADY_ISSUED); idempotencyKey 16–128.';
const OWN = 'F4-D4 (R-F4-01): "só os seus" pelo dono da operação de origem; nota de outra pessoa → 404.';

export const fiscalDocumentsRouteAccess: RouteAccessFragment = {
  name: 'f4-documentos-fiscais',
  routes: {
    'POST /api/fiscal/v2/documents': deny([['fiscal', 'create']], ISSUE),
    'GET /api/fiscal/v2/documents': deny([['fiscal', 'view']], OWN),
    'GET /api/fiscal/v2/documents/:id': deny([['fiscal', 'view']], OWN),
    'GET /api/fiscal/v2/documents/:id/calculation': deny([['fiscal', 'view']],
      `F4-SRV-TELAS: impostos por item e fonte de cada alíquota, do snapshot do cálculo da própria nota. ${OWN}`),
    'POST /api/fiscal/v2/documents/:id/refresh': deny([['fiscal', 'edit']], 'F4-D4: reconsulta no provedor que emitiu; nunca reenvia.'),
    'POST /api/fiscal/v2/documents/:id/authority-divergences/review': deny([['fiscal', 'edit']],
      'F4-102: marca como conferida a diferença entre o valor do DZ23 e o da autoridade; não muda a nota nem o financeiro.'),
    'POST /api/fiscal/v2/documents/:id/retry': deny([['fiscal', 'create']],
      'F4-D4 (ONB-021): nova tentativa só de rejeitada, denegada ou erro de envio; referência nova com substitui_referencia.'),
  },
};
