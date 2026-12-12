/**
 * F4-M5: enriquecedor do ciclo de contrato para a NFCom (junção `fiscal/origins/enrichers/index.ts`). Lê, na transação da
 * emissão, o assinante do contrato, o perfil da NFCom de cada serviço da venda do ciclo e a linha digitável da cobrança da
 * competência; devolve `payload.enrichments.nfcom`. Contrato SEM assinante → `null` (o ciclo segue como NFS-e/NF-e). Só
 * lê: não decide imposto nem estado; nunca lê nada do navegador.
 *
 * Período de uso (gFat/dPerUsoIni e dPerUsoFim, campos 229–230): o mês da competência do ciclo, do dia 1 ao último dia
 * [decisão DZ23: o ciclo do contrato é mensal por competência; o contador confirma para ciclo diferente].
 */
import { PostgresNfcomRepository } from './nfcom-profile.repository.js';
import { lastDayOf } from './nfcom.types.js';

import type { FiscalOriginEnricher } from '../origins/enrichers/index.js';
import type { OriginFiscalPayload } from '../origins/origin.types.js';
import type { NfcomRepository } from './nfcom-profile.repository.js';
import type { NfcomEnrichment } from './nfcom.types.js';

export const NFCOM_ENRICHMENT = 'nfcom';

export function createNfcomOriginEnricher(repository: NfcomRepository<unknown>): FiscalOriginEnricher {
  return {
    name: NFCOM_ENRICHMENT,
    async enrich(tx, scope, input): Promise<Record<string, unknown> | null> {
      const subscriber = await repository.findSubscriberByContract(tx, scope, input.contract.id);
      if (!subscriber) return null;
      const origin = (input.snapshot.payload as { origin?: OriginFiscalPayload }).origin;
      const productIds = [...new Set((origin?.items ?? []).map((item) => item.catalogItemId.toLowerCase()))];
      const profiles = await repository.profilesByProducts(tx, scope, productIds);
      const barcode = input.billing.salesDocumentId ? await repository.billingCode(tx, scope, input.billing.salesDocumentId) : null;
      const competence = input.billing.competence;
      const enrichment: NfcomEnrichment = {
        subscriber: {
          subscriberCode: subscriber.subscriberCode, subscriberType: subscriber.subscriberType, serviceType: subscriber.serviceType,
          serviceAddressCityIbge: subscriber.serviceAddressCityIbge, mainTerminal: subscriber.mainTerminal, mainTerminalUf: subscriber.mainTerminalUf,
        },
        contract: { number: String(input.contract.number), startDate: input.contract.billing?.startDate ?? null },
        billing: { competence, dueDate: input.billing.dueDate, periodStart: `${competence}-01`, periodEnd: lastDayOf(competence), barcode },
        profiles: Object.fromEntries(profiles.map((profile) => [profile.productId.toLowerCase(),
          { cClass: profile.cClass, prepaid: profile.prepaid, unit: profile.unit, fustFunttel: profile.fustFunttel }])),
      };
      return enrichment as unknown as Record<string, unknown>;
    },
  };
}

/**
 * O enriquecedor de produção só lê o Postgres: na transação do banco (`execute`). Fora dele (fontes em memória do app de
 * teste, sem banco) não há cadastro da NFCom a ler → `null`.
 */
export function databaseOnly(enricher: FiscalOriginEnricher): FiscalOriginEnricher {
  return {
    name: enricher.name,
    enrich: (tx, scope, input) => (typeof (tx as { execute?: unknown } | null | undefined)?.execute === 'function'
      ? enricher.enrich(tx, scope, input) : Promise.resolve(null)),
  };
}

/** Linha da junção (Postgres). */
export const nfcomOriginEnricher: FiscalOriginEnricher = databaseOnly(createNfcomOriginEnricher(new PostgresNfcomRepository() as unknown as NfcomRepository<unknown>));
