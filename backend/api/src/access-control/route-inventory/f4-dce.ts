import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-M4: declaração de conteúdo (origem da DC-e, modelo 99). Tudo decide pelo perfil ANTES do corpo (preValidation):
 * perfil sem a ação recebe 403 ACCESS_*. Recurso `fiscal` (notas fiscais) — nenhum recurso novo.
 *   - ver: fiscal: ver — "só os seus" (vendedor) filtra pelo DONO da declaração; declaração de outra pessoa → 404;
 *   - criar e prévia: fiscal: criar (a prévia devolve o previewHash que a emissão da D4 exige, regra 6);
 *   - trocar o conteúdo: fiscal: editar (409 DCE_DECLARATION_LOCKED com DC-e emitida).
 * Só a empresa da sessão (RLS); declaração, pessoa ou estabelecimento de outra empresa → 404. Emitir a DC-e é o
 * `POST /api/fiscal/v2/documents` da D4 (origem `declaracao_conteudo`).
 */
const OWN = 'F4-M4 (R-F4-01): "só os seus" pelo dono da declaração; declaração de outra pessoa → 404.';

export const fiscalDceRouteAccess: RouteAccessFragment = {
  name: 'f4-dce',
  routes: {
    'POST /api/fiscal/v2/dce/declarations': deny([['fiscal', 'create']],
      'F4-M4: cria a declaração de conteúdo; valida pelo Manual DC-e Anexo I e NT 2024.001 v1.40 (422 com a lista e a fonte); sem tributo.'),
    'GET /api/fiscal/v2/dce/declarations': deny([['fiscal', 'view']], OWN),
    'GET /api/fiscal/v2/dce/declarations/:id': deny([['fiscal', 'view']], OWN),
    'PUT /api/fiscal/v2/dce/declarations/:id': deny([['fiscal', 'edit']],
      'F4-M4: troca o conteúdo enquanto não há DC-e emitida (409 DCE_DECLARATION_LOCKED; o banco confere de novo).'),
    'POST /api/fiscal/v2/dce/declarations/:id/preview': deny([['fiscal', 'create']],
      'F4-M4 (regra 6): prévia de quem emite; previewHash, erros e avisos com a fonte, papel credenciado; CPF mascarado; nada gravado.'),
  },
};
