/**
 * F4-H1: leitor de origem `contrato_ciclo` — a nota do ciclo (competência) de um contrato recorrente, em regra NFS-e.
 *
 * - Id da origem: `<contrato>:<ciclo>` (o ciclo é a cobrança da competência, `sales_contract_billings`); cabe no formato de
 *   `fiscal_documents.origin_id` e deixa o leitor achar o contrato sem varrer cobranças.
 * - Só ciclo com a cobrança GERADA e a venda dela confirmada (`CONTRACT_CYCLE_NOT_BILLED` / `SALE_NOT_CONFIRMED`).
 * - Itens e valores: os da venda gerada pela cobrança (o que foi faturado na competência, já com reajuste e desconto).
 * - Data do fato e competência do serviço: o 1º dia da competência (AAAA-MM-01). Dono ("só os seus"): o dono do contrato.
 * - Quando o servidor gravou: a venda gerada pela cobrança, e não o contrato nem a competência.
 * - Enriquecedores (adendo DEC-69): `enrichers/index.ts` (junção: M5 NFCom e M6 NFGas entregam a linha) acrescentam os
 *   dados do modelo no ciclo (`payload.enrichments[<nome>]`).
 */

import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { FISCAL_ORIGIN_ENRICHERS } from './enrichers/index.js';
import { ORIGIN_UUID, assertConfirmedSale, assertOriginReach, originNotFound, payloadFromSale } from './sale-origin.reader.js';
import { FiscalOriginError } from './origin.types.js';

import type { FiscalOriginReader, FiscalOriginSnapshot } from '../issuance/fiscal-document.types.js';
import type { FiscalOriginEnricher } from './enrichers/index.js';
import type { FiscalOriginSources } from './origin-sources.js';

/** Id da origem do ciclo: `<contrato>:<ciclo>`. */
export const contractCycleOriginId = (contractId: string, cycleId: string) => `${contractId.toLowerCase()}:${cycleId.toLowerCase()}`;

export function parseContractCycleOriginId(id: string): { contractId: string; cycleId: string } | null {
  const [contractId, cycleId, ...rest] = id.split(':');
  if (rest.length > 0 || !contractId || !cycleId || !ORIGIN_UUID.test(contractId) || !ORIGIN_UUID.test(cycleId)) return null;
  return { contractId: contractId.toLowerCase(), cycleId: cycleId.toLowerCase() };
}

export function createContractOriginReader<Tx>(sources: FiscalOriginSources<Tx>, options: { enrichers?: readonly FiscalOriginEnricher[] } = {}): FiscalOriginReader {
  const enrichers = options.enrichers ?? FISCAL_ORIGIN_ENRICHERS;
  return {
    async read(tx, scope, origin, actor): Promise<FiscalOriginSnapshot> {
      if (origin.kind !== 'contrato_ciclo') throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', undefined, { originKind: origin.kind });
      const ids = parseContractCycleOriginId(origin.id);
      if (!ids) throw originNotFound('A competência do contrato');
      const contract = await sources.contract(tx as Tx, scope, ids.contractId);
      if (!contract) throw originNotFound('O contrato');
      assertOriginReach(actor, contract.ownerId, () => originNotFound('O contrato'));
      const billing = (await sources.contractBillings(tx as Tx, scope, contract.id)).find((entry) => entry.id.toLowerCase() === ids.cycleId);
      if (!billing) throw originNotFound('A competência do contrato');
      if (billing.status !== 'gerada' || !billing.salesDocumentId) {
        throw new FiscalOriginError('CONTRACT_CYCLE_NOT_BILLED', undefined, { status: billing.status });
      }
      const sale = await sources.sale(tx as Tx, scope, billing.salesDocumentId);
      if (!sale) throw originNotFound('A venda da competência');
      // F4-FIX-DS-D (item 10): a cobrança é lida de novo DEPOIS da trava da venda. Cancelar a cobrança trava a mesma venda
      // (gatilho 20261210001240); se o cancelamento terminou enquanto esta emissão esperava, ela vê a cobrança cancelada.
      const locked = (await sources.contractBillings(tx as Tx, scope, contract.id)).find((entry) => entry.id.toLowerCase() === ids.cycleId);
      if (!locked || locked.status !== 'gerada' || locked.salesDocumentId !== billing.salesDocumentId) {
        throw new FiscalOriginError('CONTRACT_CYCLE_NOT_BILLED', undefined, { status: locked?.status ?? 'removida' });
      }
      assertConfirmedSale(sale);
      const competenceDate = `${billing.competence}-01`;
      const payload = await payloadFromSale(sources, tx as Tx, scope, sale, {
        label: `Contrato nº ${contract.number} — competência ${billing.competence}`, contractId: contract.id, contractBillingId: billing.id,
        serviceCompetenceDate: competenceDate, factDate: competenceDate, priceOrigin: { kind: 'contrato_ciclo', id: contractCycleOriginId(contract.id, billing.id) },
      });
      const snapshot: FiscalOriginSnapshot = {
        kind: 'contrato_ciclo',
        id: contractCycleOriginId(contract.id, billing.id),
        ownerUserId: contract.ownerId,
        factDate: competenceDate,
        recordedAt: sale.createdAt,
        recipientPartyId: sale.partyId,
        referencedDocumentId: null,
        payload: { origin: payload },
      };
      if (enrichers.length === 0) return snapshot;
      const enrichments: Record<string, unknown> = {};
      for (const enricher of enrichers) {
        const extra = await enricher.enrich(tx, scope, { snapshot, contract, billing, actorId: actor.actorId });
        if (extra !== null) enrichments[enricher.name] = extra;
      }
      // F4-M5/M6: ciclo sem dado de modelo (ex.: contrato de NFS-e, sem assinante nem unidade consumidora) fica como antes.
      if (Object.keys(enrichments).length === 0) return snapshot;
      return { ...snapshot, payload: { ...snapshot.payload, enrichments } };
    },
  };
}
