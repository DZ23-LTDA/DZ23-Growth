/**
 * F4-F2: o emissor da manifestação do destinatário. Pelo roteador da D5 (`forDocument`): SEMPRE o emissor e o ambiente
 * que entregaram a nota recebida (hoje o `open_notas_br`, DEC-69; a Focus só como reserva desligada), com a credencial da
 * empresa. O XML do evento ainda não tem rota publicada no contrato do `open_notas_br` (nem na porta v2): `eventXml` fica
 * ausente e o XML fica pendente (a rotina tenta de novo quando a rota existir) — `BLOCKED_BY_EXTERNAL_DEPENDENCY`.
 */
import { ProviderError } from '../providers/provider-errors.js';

import type { FiscalProviderResolver } from '../issuance/fiscal-document.types.js';
import type { ReceivedManifestSender } from './manifestation.types.js';

export function routerManifestSender(router: FiscalProviderResolver): ReceivedManifestSender {
  return {
    async send(scope, target, req) {
      const resolved = await router.forDocument(scope, { providerId: target.providerId, environment: target.environment, establishmentId: target.establishmentId, type: 'nfe' });
      return resolved.client.manifest(resolved.context, {
        accessKey: target.accessKey, kind: req.kind, ...(req.justification === undefined ? {} : { justification: req.justification }),
      });
    },
  };
}

/** Emissor desligado (padrão quando o servidor não tem o roteador fiscal). */
export const notConnectedManifestSender: ReceivedManifestSender = {
  async send() {
    throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', { message: 'A manifestação ainda não foi ligada neste servidor. Nada foi enviado.' });
  },
};
