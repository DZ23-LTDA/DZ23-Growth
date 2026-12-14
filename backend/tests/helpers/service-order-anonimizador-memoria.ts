/*
 * FIX-F5-O1: anonimizador do aceite da OS com transação PRÓPRIA — só para o app de teste em memória, em que o Tx do pedido
 * do titular (loja de privacidade em memória) e o da OS (backend em memória) são de lojas diferentes. Saiu do código de
 * produção (`service-orders/acceptance/party-anonymizer-link.ts`): em produção o anonimizador roda SEMPRE na transação do
 * pedido (`serviceOrderAcceptanceAnonymizer`), provado por `service-order-anonimizador-composicao.test.ts`.
 */
import { createServiceOrderModule } from '../../api/src/service-orders/index.js';
import { NO_STORAGE, linkedAnonymizationContext } from '../../api/src/service-orders/acceptance/party-anonymizer-link.js';

import type { LinkedPartyAnonymizer } from '../../api/src/privacy/subject-requests/index.js';
import type { ServiceOrderBackend, ServiceOrderClock } from '../../api/src/service-orders/index.js';

export function serviceOrderAcceptanceAnonymizerOwnTransaction<Tx>(backend: ServiceOrderBackend<Tx>, clock: ServiceOrderClock = { now: () => new Date() }): LinkedPartyAnonymizer<unknown> {
  const { acceptance } = createServiceOrderModule({ backend, storage: NO_STORAGE, clock });
  return async (_tx, input) => {
    const { anonymized } = await acceptance.anonymizeCustomer(linkedAnonymizationContext(input), input.partyId);
    return { resource: 'service_orders', anonymized };
  };
}
