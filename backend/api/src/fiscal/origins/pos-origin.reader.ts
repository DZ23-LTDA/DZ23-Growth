/**
 * F4-H1: leitor de origem `pdv` — a NFC-e da venda do caixa (REQ-F4-002).
 *
 * - Id da origem: o id da venda do PDV (`pos_sales.id`). Os valores vêm do ESPELHO da venda no domínio de vendas
 *   (`posMirrorSaleId`, F2-F1): centavos inteiros, itens do catálogo e cliente — o PDV guarda valores em reais.
 * - Espelho ainda não gravado (a sincronização roda depois do caixa) → 409 FISCAL_ORIGIN_NOT_SYNCED. Venda do caixa
 *   cancelada (espelho cancelado) → 409 SALE_NOT_CONFIRMED.
 * - F4-FIX-DS-D (item 9): venda cancelada (ou apagada) NO CAIXA com o espelho ainda confirmado (a sincronização do
 *   cancelamento ainda não rodou) → o mesmo 409 SALE_NOT_CONFIRMED, na prévia e na emissão. A situação do caixa é lida
 *   depois da trava do espelho: o cancelamento no caixa trava o mesmo espelho, então um espera o outro.
 * - Cliente "Consumidor final" (o do PDV) = consumidor NÃO identificado: o destinatário fica vazio e a NFC-e sai sem CPF
 *   até o limite do Ajuste SINIEF 19/16, cl. 4ª, VII, "a" (compositor).
 */

import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { posFactDateOf } from '../../commissions/pos-commission.bridge.js';
import { posConsumerPartyId, posMirrorSaleId } from '../../pos/pos-sales.bridge.js';
import { ORIGIN_UUID, assertConfirmedSale, originNotFound, payloadFromSale } from './sale-origin.reader.js';
import { FiscalOriginError } from './origin.types.js';

import type { FiscalOriginReader, FiscalOriginSnapshot } from '../issuance/fiscal-document.types.js';
import type { FiscalOriginSources } from './origin-sources.js';

export function createPosOriginReader<Tx>(sources: FiscalOriginSources<Tx>): FiscalOriginReader {
  return {
    async read(tx, scope, origin): Promise<FiscalOriginSnapshot> {
      if (origin.kind !== 'pdv') throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', undefined, { originKind: origin.kind });
      if (!ORIGIN_UUID.test(origin.id)) throw originNotFound('A venda do PDV');
      const posSaleId = origin.id.toLowerCase();
      const sale = await sources.sale(tx as Tx, scope, posMirrorSaleId(scope, posSaleId));
      if (!sale) throw new FiscalOriginError('FISCAL_ORIGIN_NOT_SYNCED');
      if (sale.origin !== 'pdv') throw originNotFound('A venda do PDV');
      assertConfirmedSale(sale);
      if ((await sources.posSaleStatus(tx as Tx, scope, posSaleId)) === 'cancelada') {
        throw new FiscalOriginError('SALE_NOT_CONFIRMED', 'Esta venda foi cancelada no caixa. Venda cancelada não emite NFC-e.', { kind: sale.kind, status: 'cancelada', source: 'caixa' });
      }
      const factDate = posFactDateOf(sale);
      const consumer = sale.partyId === posConsumerPartyId(scope);
      const changeCents = await sources.posSaleChange(tx as Tx, scope, posSaleId);
      const payload = await payloadFromSale(sources, tx as Tx, scope, sale, { label: 'Venda do PDV', posSaleId, consumer, factDate, priceOrigin: { kind: 'pdv', id: posSaleId } });
      return {
        kind: 'pdv',
        id: posSaleId,
        ownerUserId: sale.ownerId,
        factDate,
        recipientPartyId: consumer ? null : sale.partyId,
        referencedDocumentId: null,
        payload: { origin: { ...payload, ...(changeCents > 0 ? { changeCents } : {}) } },
      };
    },
  };
}
