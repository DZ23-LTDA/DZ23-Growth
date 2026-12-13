/**
 * F4-M6: enriquecedor do ciclo de contrato para a NFGas (junção `fiscal/origins/enrichers/index.ts`). Lê, na transação da
 * emissão, a unidade consumidora do contrato, a leitura do medidor da competência (data da leitura dentro do mês do ciclo;
 * havendo mais de uma, a mais recente) e a linha digitável da cobrança; devolve `payload.enrichments.nfgas`. Contrato SEM
 * unidade consumidora → `null`. Só lê.
 */
import { databaseOnly } from '../telecom/nfcom-origin.enricher.js';
import { PostgresGasRepository } from './gas-units.repository.js';
import { nextMonthStart } from './nfgas.types.js';

import type { FiscalOriginEnricher } from '../origins/enrichers/index.js';
import type { GasRepository } from './gas-units.repository.js';
import type { NfgasEnrichment } from './nfgas.types.js';

export const NFGAS_ENRICHMENT = 'nfgas';

export function createNfgasOriginEnricher(repository: GasRepository<unknown>): FiscalOriginEnricher {
  return {
    name: NFGAS_ENRICHMENT,
    async enrich(tx, scope, input): Promise<Record<string, unknown> | null> {
      const unit = await repository.findUnitByContract(tx, scope, input.contract.id);
      if (!unit) return null;
      const competence = input.billing.competence;
      const from = `${competence}-01`;
      const until = nextMonthStart(competence);
      const reading = (await repository.readingsOf(tx, scope, unit.id)).filter((entry) => entry.readOn >= from && entry.readOn < until).at(-1) ?? null;
      const barcode = input.billing.salesDocumentId ? await repository.billingCode(tx, scope, input.billing.salesDocumentId) : null;
      const { id: _id, rowVersion: _version, createdAt: _created, updatedAt: _updated, contractId: _contract, ...unitView } = unit;
      const enrichment: NfgasEnrichment = {
        unit: unitView,
        reading: reading ? {
          previousReadOn: reading.previousReadOn, previousDec: reading.previousDec, readOn: reading.readOn, currentDec: reading.currentDec,
          consumptionDec: reading.consumptionDec, correctionFactorDec: reading.correctionFactorDec, nextReadOn: reading.nextReadOn,
        } : null,
        contract: { number: String(input.contract.number) },
        billing: { competence, dueDate: input.billing.dueDate, barcode },
      };
      return enrichment as unknown as Record<string, unknown>;
    },
  };
}

/** Linha da junção (Postgres). */
export const nfgasOriginEnricher: FiscalOriginEnricher = databaseOnly(createNfgasOriginEnricher(new PostgresGasRepository() as unknown as GasRepository<unknown>));
