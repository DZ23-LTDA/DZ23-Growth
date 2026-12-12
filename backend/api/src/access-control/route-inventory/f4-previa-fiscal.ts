import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-C5: prévia e simulação de impostos (nada é gravado). Decide pelo perfil ANTES do corpo (preValidation):
 *   - prévia para emitir: notas fiscais: criar — quem pode emitir vê a prévia e recebe o previewHash que a emissão
 *     confere (regra 6; 409 FISCAL_PREVIEW_STALE se a venda, o perfil ou uma regra mudar);
 *   - simulação com itens soltos (e recálculo com knownAt do passado): configurações fiscais: ver — o contador confere
 *     as regras sem poder emitir.
 * Só a empresa da sessão; estabelecimento de outra empresa → 404. Escopo de perfil por estabelecimento: H6.
 */
const PREVIEW = 'F4-C5 (regra 6): prévia de quem emite; devolve a regra e a fonte de cada imposto e o previewHash; nada gravado.';
const SIMULATION = 'F4-C5: simulação para conferir regras (contador); knownAt do passado recalcula; nada gravado.';

export const fiscalPreviewRouteAccess: RouteAccessFragment = {
  name: 'f4-previa-fiscal',
  routes: {
    'POST /api/fiscal/preview': deny([['fiscal', 'create']], PREVIEW),
    'POST /api/fiscal/simulation': deny([['fiscal_setup', 'view']], SIMULATION),
  },
};
