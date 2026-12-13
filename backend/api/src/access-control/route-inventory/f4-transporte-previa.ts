import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-M2: prévia de impostos da prestação de transporte (ICMS da prestação e IBS/CBS do CT-e). Nada é gravado.
 * Decide pelo perfil ANTES do corpo (preValidation): perfil sem notas fiscais: criar → 403 ACCESS_*. "Só os seus"
 * (vendedor) filtra pelo DONO DA PRESTAÇÃO; prestação de outra pessoa → 404. Só a empresa da sessão (RLS).
 */
export const fiscalTransportPreviewRouteAccess: RouteAccessFragment = {
  name: 'f4-transporte-previa',
  routes: {
    'POST /api/fiscal/v2/transport-services/:id/tax-preview': deny([['fiscal', 'create']],
      'F4-M2: prévia do ICMS e do IBS/CBS do CT-e (mesmo previewHash da emissão); "só os seus" pelo dono da prestação.'),
  },
};
