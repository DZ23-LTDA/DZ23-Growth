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
 * - Quando o servidor gravou: o registro da venda no caixa (a sem internet, quando chegou). A hora do aparelho e a do espelho não servem de prova.
 * - Cliente "Consumidor final" (o do PDV) = consumidor NÃO identificado: o destinatário fica vazio e a NFC-e sai sem CPF
 *   até o limite do Ajuste SINIEF 19/16, cl. 4ª, VII, "a" (compositor).
 */

import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { posFactDateOf } from '../../commissions/pos-commission.bridge.js';
import { posConsumerPartyId } from '../../pos/pos-consumer.js';
import { posMirrorSaleId } from '../../pos/pos-sales.bridge.js';
import { ORIGIN_UUID, assertConfirmedSale, originNotFound, payloadFromSale, assertOriginReach } from './sale-origin.reader.js';
import { FiscalOriginError } from './origin.types.js';

import type { FiscalOriginReader, FiscalOriginSnapshot } from '../issuance/fiscal-document.types.js';
import type { Dz23PaymentIntegration } from '../providers/translation/dz23-document.js';
import type { FiscalOriginSources, PosCardCharge } from './origin-sources.js';
import type { OriginFiscalPayload } from './origin.types.js';

export function createPosOriginReader<Tx>(sources: FiscalOriginSources<Tx>): FiscalOriginReader {
  return {
    async read(tx, scope, origin, actor): Promise<FiscalOriginSnapshot> {
      if (origin.kind !== 'pdv') throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', undefined, { originKind: origin.kind });
      if (!ORIGIN_UUID.test(origin.id)) throw originNotFound('A venda do PDV');
      const posSaleId = origin.id.toLowerCase();
      const sale = await sources.sale(tx as Tx, scope, posMirrorSaleId(scope, posSaleId));
      if (!sale) throw new FiscalOriginError('FISCAL_ORIGIN_NOT_SYNCED');
      assertOriginReach(actor, sale.ownerId, () => new FiscalOriginError('FISCAL_ORIGIN_NOT_SYNCED'));
      if (sale.origin !== 'pdv') throw originNotFound('A venda do PDV');
      assertConfirmedSale(sale);
      const status = await sources.posSaleStatus(tx as Tx, scope, posSaleId);
      if (status === null) {
        throw new FiscalOriginError('SALE_NOT_CONFIRMED', 'Esta venda não foi encontrada no caixa. Sem ela, a NFC-e não sai.', { kind: sale.kind, status: null, source: 'caixa' });
      }
      if (status === 'cancelada') {
        throw new FiscalOriginError('SALE_NOT_CONFIRMED', 'Esta venda foi cancelada no caixa. Venda cancelada não emite NFC-e.', { kind: sale.kind, status: 'cancelada', source: 'caixa' });
      }
      const sold = await sources.posSaleDay(tx as Tx, scope, posSaleId);
      const factDate = sold?.day ?? posFactDateOf(sale);
      const consumer = sale.partyId === posConsumerPartyId(scope);
      const changeCents = await sources.posSaleChange(tx as Tx, scope, posSaleId);
      const charges = await sources.posCardCharges?.(tx as Tx, scope, posSaleId) ?? [];
      const payload = await payloadFromSale(sources, tx as Tx, scope, sale, { label: 'Venda do PDV', posSaleId, consumer, factDate, priceOrigin: { kind: 'pdv', id: posSaleId } });
      return {
        kind: 'pdv',
        id: posSaleId,
        ownerUserId: sale.ownerId,
        factDate,
        ...(sold ? { recordedOn: sold.provenOn } : {}),
        recipientPartyId: consumer ? null : sale.partyId,
        referencedDocumentId: null,
        payload: {
          origin: { ...payload, ...(changeCents > 0 ? { changeCents } : {}), ...chargesOf(payload, charges) },
        },
      };
    },
  };
}

const CARD_METHOD: Readonly<Record<PosCardCharge['method'], string>> = { credito: 'cartao_credito', debito: 'cartao_debito' };

/**
 * Liga cada cobrança da maquininha a um pagamento da venda com a mesma forma e o mesmo valor, na ordem; primeiro as que têm o CNPJ da credenciadora.
 * O que sobra dos dois lados fica sem ligação. A cobrança sem o CNPJ não entra na nota: só marca a parcela para o aviso.
 */
function chargesOf(payload: OriginFiscalPayload, charges: readonly PosCardCharge[]): Pick<OriginFiscalPayload, 'paymentIntegrations' | 'approvedWithoutAcquirer'> {
  const free = [...charges.filter((charge) => charge.acquirerCnpj !== null), ...charges.filter((charge) => charge.acquirerCnpj === null)];
  const matched = payload.installments.map((installment, position) => {
    const index = free.findIndex((charge) => CARD_METHOD[charge.method] === payload.paymentMethods?.[position] && charge.amountCents === installment.amountCents);
    return index < 0 ? null : free.splice(index, 1)[0]!;
  });
  const paymentIntegrations = matched.map((charge): Dz23PaymentIntegration | null => (charge?.acquirerCnpj ? { cnpj: charge.acquirerCnpj, autorizacao: charge.authorizationCode } : null));
  const approvedWithoutAcquirer = matched.map((charge) => charge !== null && charge.acquirerCnpj === null);
  return { ...(paymentIntegrations.some(Boolean) ? { paymentIntegrations } : {}), ...(approvedWithoutAcquirer.includes(true) ? { approvedWithoutAcquirer } : {}) };
}
