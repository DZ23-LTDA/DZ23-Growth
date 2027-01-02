/**
 * F4-H1: leitor de origem `venda` (porta `FiscalOriginReader` da D4). Lê a venda NO SERVIDOR, travada, na transação da
 * emissão; o dono da operação ("só os seus") é o dono da venda.
 *
 * - Só venda CONFIRMADA (orçamento, pedido ou venda cancelada → 409 SALE_NOT_CONFIRMED).
 * - Venda gerada pelo PDV ou pelo ciclo do contrato → 409 FISCAL_ORIGIN_USE_OTHER: a nota sai pela origem dela (venda do
 *   PDV ou ciclo), para nunca haver duas notas vivas da mesma operação por caminhos diferentes. A venda nascida de um orçamento do caixa não
 *   existe no caixa: a nota dela sai por aqui, que é a única origem que ela tem.
 * - `payloadFromSale` é o mesmo para o contrato e o PDV (itens, cliente, regra de operação e parcelas da venda).
 */

import { hiddenRecord } from '../../access-control/record-access.js';
import { bornFromPosQuote } from '../../../../shared/src/sales.js';
import { posConsumerPartyId } from '../../pos/pos-consumer.js';
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { installmentsOf, itemFromLine, paymentMethodsOf, recipientFromParty } from './origin-mapping.js';
import { FiscalOriginError, ORIGIN_LINKS } from './origin.types.js';

import type { SalesDocument } from '../../../../shared/src/sales.js';
import type { CompositionOriginRef } from '../price-composition/composition.repository.js';
import type { FiscalOriginActor, FiscalOriginReader, FiscalOriginSnapshot, FiscalScope } from '../issuance/fiscal-document.types.js';
import type { FiscalOriginSources } from './origin-sources.js';
import type { OriginFiscalPayload } from './origin.types.js';

export const ORIGIN_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * "Só os seus": a operação de outra pessoa responde o mesmo que a inexistente (`notFound` é o erro que o leitor dá quando não
 * acha nada), logo depois da leitura e antes de qualquer conferência de estado.
 */
export function assertOriginReach(actor: FiscalOriginActor, ownerUserId: string, notFound: () => Error): void {
  if (actor.ownOnly !== true || ownerUserId === actor.actorId) return;
  throw hiddenRecord(notFound(), { code: 'ACCESS_OWN_ONLY', resource: 'fiscal', action: 'create' });
}

export function originNotFound(what: string): FiscalIssuanceError {
  return new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND', `${what} não foi encontrada nesta empresa. Confira a lista e tente de novo.`);
}

export function assertConfirmedSale(sale: SalesDocument): void {
  if (sale.kind !== 'venda' || sale.status !== 'confirmada') {
    throw new FiscalOriginError('SALE_NOT_CONFIRMED', undefined, { kind: sale.kind, status: sale.status });
  }
}

/** Itens, cliente e parcelas da venda; `consumer` = a pessoa é o consumidor não identificado (PDV ou orçamento dele). */
export async function payloadFromSale<Tx>(sources: FiscalOriginSources<Tx>, tx: Tx, scope: FiscalScope, sale: SalesDocument, extra: {
  label: string; contractId?: string | null; contractBillingId?: string | null; posSaleId?: string | null; consumer?: boolean; posQuote?: boolean;
  serviceCompetenceDate?: string | null;
  /** F4-FIX-O8 (item 9): data do fato da nota (a mesma do snapshot); a pessoa é lida nela (nome do país vigente). */
  factDate: string;
  /** Operação dona da composição do preço. */
  priceOrigin: CompositionOriginRef;
}): Promise<OriginFiscalPayload> {
  const products = new Map<string, Awaited<ReturnType<FiscalOriginSources<Tx>['product']>>>();
  for (const line of sale.items) {
    if (!products.has(line.itemId)) products.set(line.itemId, await sources.product(tx, scope, line.itemId));
  }
  let recipient: OriginFiscalPayload['recipient'] = null;
  if (!extra.consumer) {
    const party = await sources.party(tx, scope, sale.partyId, extra.factDate);
    recipient = party ? recipientFromParty(party) : {
      partyId: sale.partyId, name: 'Cliente', kind: 'pf', uf: null, cityIbge: null, icmsTaxpayer: '9', finalConsumer: true,
      gaps: [{ code: 'CUSTOMER_FISCAL_DATA_MISSING', itemId: null, field: 'partyId',
        message: 'O cliente da venda não está mais no cadastro. Cadastre-o de novo ou refaça a venda.', link: ORIGIN_LINKS.sale(sale.id) }],
    };
  }
  const recorded = await sources.priceComposition(tx, scope, extra.priceOrigin);
  // PEND-146: a diferença de IPI e ICMS-ST cobrada depois, num título à parte, também paga esta nota.
  const later = recorded ? null : (await sources.taxSupplement?.(tx, scope, sale.id)) ?? null;
  const number = Math.max(0, ...sale.installments.map((installment) => installment.number)) + 1;
  return {
    label: extra.label,
    salesDocumentId: sale.id,
    contractId: extra.contractId ?? null,
    contractBillingId: extra.contractBillingId ?? null,
    posSaleId: extra.posSaleId ?? null,
    ...(extra.posQuote ? { posQuote: true as const } : {}),
    operationRuleId: sale.fiscalOperationRuleId ?? null,
    operationNature: sale.fiscalOperationNature ?? null,
    recipient,
    items: sale.items.map((line) => itemFromLine(line, products.get(line.itemId) ?? null)),
    freightCents: sale.freightCents,
    otherCents: sale.otherCostsCents,
    totalCents: sale.totals.totalCents + (later?.amountCents ?? 0),
    ...(recorded ? { price: { mode: recorded.mode, recorded } } : {}),
    installments: [...installmentsOf(sale), ...(later ? [{ number, dueDate: later.dueDate, amountCents: later.amountCents }] : [])],
    paymentMethods: [...paymentMethodsOf(sale), ...(later ? [later.method] : [])],
    serviceCompetenceDate: extra.serviceCompetenceDate ?? null,
    fiscalNotes: sale.fiscalNotes ?? null,
  };
}

export function createSaleOriginReader<Tx>(sources: FiscalOriginSources<Tx>): FiscalOriginReader {
  return {
    async read(tx, scope, origin, actor): Promise<FiscalOriginSnapshot> {
      if (origin.kind !== 'venda') throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', undefined, { originKind: origin.kind });
      if (!ORIGIN_UUID.test(origin.id)) throw originNotFound('A venda');
      const sale = await sources.sale(tx as Tx, scope, origin.id.toLowerCase());
      if (!sale) throw originNotFound('A venda');
      assertOriginReach(actor, sale.ownerId, () => originNotFound('A venda'));
      assertConfirmedSale(sale);
      if ((sale.origin === 'pdv' && !bornFromPosQuote(sale)) || (sale.origin === 'contrato' && sale.contractId)) {
        throw new FiscalOriginError('FISCAL_ORIGIN_USE_OTHER', undefined, { saleOrigin: sale.origin });
      }
      const posQuote = bornFromPosQuote(sale);
      const consumer = posQuote && sale.partyId === posConsumerPartyId(scope);
      const payload = await payloadFromSale(sources, tx as Tx, scope, sale, { label: `Venda nº ${sale.number}`, factDate: sale.issueDate, posQuote, consumer,
        // A venda que faturou uma ordem de serviço tem a composição gravada pela ordem.
        priceOrigin: sale.serviceOrderId ? { kind: 'ordem_servico', id: sale.serviceOrderId } : { kind: 'venda', id: sale.id } });
      return {
        kind: 'venda',
        id: sale.id,
        ownerUserId: sale.ownerId,
        factDate: sale.issueDate,
        recordedAt: sale.createdAt,
        recipientPartyId: consumer ? null : sale.partyId,
        referencedDocumentId: null,
        payload: { origin: payload },
      };
    },
  };
}
