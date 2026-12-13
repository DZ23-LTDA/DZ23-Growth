import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-D6: certificado A1 e CSC da NFC-e, só no backend (a rota antiga POST /api/fiscal/certificate, em settings.edit,
 * fica no inventário herdado e responde 410 RESOURCE_MOVED desde a F4-L1). Tudo decide pelo perfil ANTES do corpo (preParsing no envio do arquivo de até
 * 7 MB, preValidation nas demais): perfil sem a ação recebe 403 ACCESS_*.
 *   - ler (só metadados, dias até vencer, alertas e "CSC configurado"): configurações fiscais (fiscal_setup): ver;
 *   - enviar certificado e gravar CSC: configurações fiscais (fiscal_setup): editar;
 *   - remover o certificado (F4-H2, I5): configurações fiscais (fiscal_setup): aprovar.
 * Só a empresa da sessão (RLS); estabelecimento de outra empresa → 404. Escopo de perfil por estabelecimento: H6.
 */
const UPLOAD = 'F4-D6: senha e arquivo só em memória até o emissor; guarda só metadados; outra raiz de CNPJ → 422 CERTIFICATE_CNPJ_MISMATCH.';
const CSC = 'F4-D6: CSC cifrado no cofre (AES-256-GCM) e nunca devolvido; a resposta diz só "configurado".';
const REMOVE = 'F4-H2: o emissor apaga o A1 do cofre dele; recusa com nota em envio/incerta ou emissão automática ligada; trilha fiscal_setup.certificate.remove.';

export const fiscalCertificatesRouteAccess: RouteAccessFragment = {
  name: 'f4-certificados',
  routes: {
    'POST /api/fiscal/v2/certificates': deny([['fiscal_setup', 'edit']], UPLOAD),
    'GET /api/fiscal/v2/certificates/:establishmentId': deny([['fiscal_setup', 'view']]),
    'POST /api/fiscal/v2/nfce-csc': deny([['fiscal_setup', 'edit']], CSC),
    'DELETE /api/fiscal/v2/certificates/:establishmentId': deny([['fiscal_setup', 'approve']], REMOVE),
  },
};
