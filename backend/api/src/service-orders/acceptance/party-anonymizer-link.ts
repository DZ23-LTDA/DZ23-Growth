/**
 * Junção F5 onda 1 (E1, juncoes.md item 8): liga a anonimização do aceite da ordem de serviço ao pedido do titular
 * (F2-H3/F3-H1, `PrivacySubjectsService.anonymize`). Anonimizar a pessoa troca nome e documento de quem aceitou as OS dela
 * pelo rótulo, sem apagar a OS e sem mudar o SHA-256 do conteúdo (o hash não cobre quem assina).
 *
 * `serviceOrderAcceptanceAnonymizer`: DENTRO da transação do pedido (o Tx do pedido é o mesmo do backend da OS — no
 * Postgres, `DatabaseTransaction` com o escopo da empresa): um só COMMIT, nenhuma segunda conexão. Não lê nem grava
 * arquivo: o armazenamento do módulo aqui recusa qualquer uso (falha fechada).
 * FIX-O11D (REQ-F5-121) e FIX-PEND-88 (decisão da dona de 22/12/2026): o traço da assinatura e as fotos da OS NÃO são apagados aqui —
 * ficam guardados 5 anos depois do fechamento da OS e quem os apaga no fim do prazo é a rotina `expurgo-midia-os`
 * (`attachments/media-retention.job.ts`); por isso o armazenamento segue recusado.
 * FIX-F5-O1: a variante com transação própria (só serve ao app de teste em memória, em que o Tx do pedido e o da OS são de
 * lojas diferentes) saiu da produção para `backend/tests/helpers/service-order-anonimizador-memoria.ts`.
 */
import { createServiceOrderModule } from '../index.js';

import type { LinkedPartyAnonymizer } from '../../privacy/subject-requests/subject-requests.types.js';
import type { ServiceOrderBackend } from '../orders/order.repository.js';
import type { ServiceOrderClock, ServiceOrderContext, ServiceOrderStorage } from '../service-order.types.js';

type LinkInput = Parameters<LinkedPartyAnonymizer>[1];

export const NO_STORAGE: ServiceOrderStorage = {
  putObject: async () => { throw new Error('armazenamento não usado na anonimização do titular'); },
  deleteObject: async () => { throw new Error('armazenamento não usado na anonimização do titular'); },
  createSignedDownloadUrl: async () => { throw new Error('armazenamento não usado na anonimização do titular'); },
};

/** Quem anonimiza é o pedido do titular: vê todas as OS da empresa (nem "só os seus", nem recorte de unidade). */
export function linkedAnonymizationContext(input: LinkInput): ServiceOrderContext {
  return {
    tenantId: input.scope.tenantId,
    companyId: input.scope.companyId,
    actorId: input.actorId,
    requestId: `lgpd:${input.requestId}`,
    ownOnly: false,
    unitIds: null,
    audit: async (event) => { await input.audit(event); },
  };
}

export function serviceOrderAcceptanceAnonymizer<Tx>(backend: ServiceOrderBackend<Tx>, clock: ServiceOrderClock = { now: () => new Date() }): LinkedPartyAnonymizer<Tx> {
  const { acceptance } = createServiceOrderModule({ backend, storage: NO_STORAGE, clock });
  return async (tx, input) => {
    const { anonymized } = await acceptance.anonymizeCustomerInTransaction(tx, linkedAnonymizationContext(input), input.partyId);
    return { resource: 'service_orders', anonymized };
  };
}
