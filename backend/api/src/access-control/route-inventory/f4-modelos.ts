import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-M7: catálogo de modelos de documento fiscal da empresa (ramo, subtipo e emissor).
 * Decide pelo perfil ANTES do pedido (preValidation): perfil sem "fiscal: ver" recebe 403 ACCESS_*.
 * Só leitura; a empresa e o ramo são os da sessão (RLS). Não existe rota de emissão para NF3e, NFAg, BP-e e GTV-e
 * (REQ-F4-114): eles aparecem aqui só como "ainda não disponível".
 */
export const fiscalModelsRouteAccess: RouteAccessFragment = {
  name: 'f4-modelos',
  routes: {
    'GET /api/fiscal/v2/models': deny([['fiscal', 'view']],
      'F4-M7 (REQ-F4-114): só leitura; modelos sem motor (nf3e, nfag, bpe, gtve) aparecem como ainda não disponíveis e nunca emitíveis.'),
  },
};
