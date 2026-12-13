/**
 * F4-F1: fonte das notas recebidas por estabelecimento. Pelo roteador da D5 (`forIssue` do modelo NF-e): ambiente do
 * perfil (simulação quando o servidor está no simulador) e a credencial da empresa no `open_notas_br`. As recebidas vêm
 * SEMPRE do `open_notas_br` (DEC-69); se o perfil ligou a reserva Focus, o ambiente vem dela e a credencial é a do
 * `open_notas_br` (`forDocument`). Sem cliente `/v2/recebidos` (OPEN_NOTAS_BR_MODE=none) → "não ligado".
 */
import { ProviderError } from '../providers/provider-errors.js';

import type { FiscalProviderResolver } from '../issuance/fiscal-document.types.js';
import type { ReceivedDistributionClient, ReceivedSource } from './received.types.js';

export function routerReceivedSource(router: FiscalProviderResolver, client: ReceivedDistributionClient | null): ReceivedSource {
  return {
    async resolve(scope, establishment) {
      if (!client) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', { message: 'O emissor fiscal (open_notas_br) está desligado neste servidor. Nada foi consultado.' });
      let resolved = await router.forIssue(scope, { type: 'nfe', establishmentId: establishment.id, cityIbge: null });
      if (resolved.providerId !== client.providerId) {
        resolved = await router.forDocument(scope, { providerId: client.providerId, environment: resolved.environment, establishmentId: establishment.id, type: 'nfe' });
      }
      return { client, providerId: client.providerId, environment: resolved.environment, context: resolved.context };
    },
  };
}

/** Fonte desligada (padrão do plugin até a junção ligar a real). */
export const notConnectedReceivedSource: ReceivedSource = {
  async resolve() {
    throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED', { message: 'A captura das notas recebidas ainda não foi ligada neste servidor. Nada foi consultado.' });
  },
};
