import { createHash } from 'node:crypto';

import { NO_ACQUISITION_CREDIT, acquisitionCreditRules, recoverableCredits } from '../../../../shared/src/acquisition-credits.js';
import { allocateProportionally } from '../../../../shared/src/money.js';
import { PurchaseCostError, allocatePurchaseCosts } from '../../../../shared/src/purchase-cost.js';
import { InventoryMathError, multiplyQty } from '../../../../shared/src/quantity.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { purchaseFingerprint } from '../purchase-fingerprint.js';
import { PurchaseXmlError } from './xml-entry.errors.js';

import type { AcquisitionCreditRules, RecoverableCredits } from '../../../../shared/src/acquisition-credits.js';
import type { Divergence, ReceiptLot } from '../receipts/receipt.types.js';
import type { XmlHeader, XmlItem } from './xml-items.js';

/**
 * F5-C3: contas puras da entrada por XML (sem banco), provadas em `purchase-xml-items.test.ts`/`purchase-xml-entry-service`.
 *
 * - Custo de aquisição por ITEM do XML = `allocatePurchaseCosts` (A5; decisão 6 do plano; FIX-PEND-78) com os valores DO XML:
 *   vProd − vDesc + vFrete + vSeg + vOutro + vIPI + vICMSST − crédito recuperável pelo regime (CPC 16) — frete/seguro/outras do
 *   item quando o item traz, senão a parte do cabeçalho (o que o total da nota tem a mais que a soma dos itens), rateada pelo
 *   líquido. Σ custos = vNF − Σ créditos recuperáveis — exato, pelo maior resto.
 * - Item com mais de um lote (`rastro`) vira UMA linha por lote; produto, desconto, IPI, ST e custo do item são repartidos
 *   pelas quantidades dos lotes (`allocateProportionally`: soma exata; o desconto nunca passa do produto da linha).
 * - Quantidade de estoque = `multiplyQty(qtdComercial, fator4)` ("CX com 12" = 120000: 2 CX → 24,000 UN); o VALOR não
 *   depende da conversão (é o total da linha, ADR-0007 §2.3).
 * - Ids determinísticos (formato UUID, versão 8) da nota na empresa: o recebimento e as linhas que a confirmação grava são os
 *   mesmos da prévia, então as divergências com o pedido (id pelo conteúdo, C2) também são.
 * - `previewHash`: a nota (id, chave, sha256 do XML), o pedido, o fornecedor, o depósito e o que a pessoa decide/informa
 *   (produto, linha do pedido, fator, quantidades, lote) com os valores INFORMADOS do XML e as divergências; o custo médio
 *   novo fica FORA (estimado, R-F5-04).
 */
export interface XmlLineChoice {
  productId: string;
  orderLineId: string | null;
  conversionFactor4: number;
  /** Lote informado pela pessoa (produto com lote e item sem `rastro`). */
  newLot: ReceiptLot | null;
}

export interface XmlEntryLine {
  id: string;
  xmlItemNumber: number;
  /** 0 quando o item não tem lote no XML; senão 1…k na ordem do `rastro`. */
  lotIndex: number;
  orderLineId: string | null;
  productId: string;
  /** Na unidade comercial (= de compra), em milésimos. */
  qtyMilli: number;
  purchaseUnit: string;
  conversionFactor4: number;
  stockQtyMilli: number;
  /** Referência para a divergência de preço: vProd ÷ quantidade, meio-par (o valor é o produto da linha). */
  unitPriceCents: number;
  productCents: number;
  discountCents: number;
  ipiCents: number;
  icmsStCents: number;
  costCents: number;
  lot: ReceiptLot | null;
}

const deterministicUuid = (seed: string): string => {
  const hex = createHash('sha256').update(seed, 'utf8').digest('hex');
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** Id do recebimento da nota nesta empresa (uma entrada por nota: o mesmo id na prévia e na confirmação). */
export function xmlReceiptId(scope: { tenantId: string; companyId: string }, receivedDocumentId: string): string {
  return deterministicUuid(`purchase-xml-receipt:v1|${scope.tenantId}|${scope.companyId}|${receivedDocumentId.toLowerCase()}`);
}

export function xmlLineId(receiptId: string, itemNumber: number, lotIndex: number): string {
  return deterministicUuid(`purchase-xml-receipt-line:v1|${receiptId}|${itemNumber}|${lotIndex}`);
}

/**
 * Os valores de um item da nota que entram no custo de aquisição (o XML da C3 e a importação F2-I2 usam os mesmos). FIX-PEND-78:
 * ICMS, PIS e COFINS do item são opcionais (a importação F2-I2 não os lê; ausentes = 0, nada abatido).
 */
export type XmlCostItem = Pick<XmlItem, 'itemNumber' | 'productCents' | 'discountCents' | 'freightCents' | 'insuranceCents' | 'otherCents' | 'ipiCents' | 'icmsStCents'>
  & Partial<Pick<XmlItem, 'icmsCents' | 'pisCents' | 'cofinsCents'>>;

/** FIX-PEND-78: o crédito recuperável de cada item pelo regime (centavos do XML, sem rateio). Sem regras = nada abatido. */
export function xmlItemCredits(items: readonly XmlCostItem[], rules: AcquisitionCreditRules = acquisitionCreditRules(NO_ACQUISITION_CREDIT)): Map<number, RecoverableCredits> {
  return new Map(items.map((item) => [item.itemNumber, recoverableCredits(rules, { icmsCents: item.icmsCents ?? 0, pisCents: item.pisCents ?? 0, cofinsCents: item.cofinsCents ?? 0 })]));
}

/**
 * Custo de aquisição de cada item do XML (centavos), pela regra da A5 com os valores do próprio XML. FIX-F5-O4 (M3): a
 * importação de produtos da NF-e da F2-I2 usa ESTA função (a mesma nota pelos dois caminhos dá o mesmo custo).
 * FIX-PEND-78 (CPC 16): `rules` = as regras do regime do estabelecimento que recebe a nota; o crédito recuperável do item sai do
 * custo depois do rateio. Sem `rules` (importação F2-I2, que desde a F5-L1 não grava estoque) → nada abatido.
 */
export function xmlItemCosts(items: readonly XmlCostItem[], header: Pick<XmlHeader, 'freightCents' | 'insuranceCents' | 'otherCents' | 'discountCents'>,
  rules?: AcquisitionCreditRules): Map<number, number> {
  try {
    const credits = xmlItemCredits(items, rules);
    const costs = allocatePurchaseCosts(items.map((item) => ({
      lineId: String(item.itemNumber), productCents: item.productCents, discountCents: item.discountCents, freightCents: item.freightCents,
      insuranceCents: item.insuranceCents, otherCents: item.otherCents, ipiCents: item.ipiCents, icmsStCents: item.icmsStCents,
      recoverableCreditCents: credits.get(item.itemNumber)!.totalCents,
    })), { freightCents: header.freightCents, insuranceCents: header.insuranceCents, otherCents: header.otherCents, discountCents: header.discountCents });
    return new Map(costs.map((cost) => [Number(cost.lineId), cost.costCents]));
  } catch (error) {
    if (error instanceof PurchaseCostError) throw new PurchaseXmlError('PURCHASE_XML_INVALID', error.message, { field: error.field ?? null, reason: error.code });
    throw error;
  }
}

/** Reparte `total` pelos pesos (maior resto), com teto por parte (o desconto nunca passa do produto da linha). */
function splitCapped(total: number, weights: readonly number[], caps: readonly number[]): number[] {
  const parts = allocateProportionally(total, [...weights]);
  let excess = 0;
  const capped = parts.map((part, index) => {
    if (part <= caps[index]!) return part;
    excess += part - caps[index]!;
    return caps[index]!;
  });
  for (let index = 0; excess > 0 && index < capped.length; index += 1) {
    const room = caps[index]! - capped[index]!;
    const moved = Math.min(room, excess);
    capped[index] = capped[index]! + moved;
    excess -= moved;
  }
  if (excess > 0) throw new PurchaseXmlError('PURCHASE_XML_INVALID', 'O desconto do item é maior que o valor do produto repartido entre os lotes. Confira o XML.');
  return capped;
}

function stockQty(qtyMilli: number, factor4: number, itemNumber: number): number {
  try {
    const value = multiplyQty(qtyMilli, factor4);
    if (value <= 0) throw new PurchaseXmlError('PURCHASE_XML_CHOICE_INVALID', `Item ${itemNumber}: a quantidade convertida para o estoque ficou zero. Confira o fator de conversão.`, { xmlItem: itemNumber });
    return value;
  } catch (error) {
    if (error instanceof InventoryMathError) throw new PurchaseXmlError('PURCHASE_XML_CHOICE_INVALID', `Item ${itemNumber}: ${error.message}`, { xmlItem: itemNumber });
    throw error;
  }
}

function unitPrice(productCents: number, qtyMilli: number): number {
  return Number(divideRoundHalfEven(BigInt(productCents) * 1000n, BigInt(qtyMilli)));
}

/**
 * Linhas do recebimento a partir dos itens do XML e das escolhas (um item sem escolha não vira linha: quem chama recusa a
 * confirmação com `PURCHASE_XML_ITEM_UNMATCHED`). `tracksLots`: o produto escolhido controla lote (então o lote vem do
 * `rastro` do XML ou da escolha; produto sem lote ignora o `rastro`).
 */
export function buildXmlLines(receiptId: string, items: readonly XmlItem[], costs: ReadonlyMap<number, number>, choices: ReadonlyMap<number, XmlLineChoice>,
  tracksLots: (productId: string) => boolean): XmlEntryLine[] {
  const lines: XmlEntryLine[] = [];
  for (const item of items) {
    const choice = choices.get(item.itemNumber);
    if (!choice) continue;
    const cost = costs.get(item.itemNumber) ?? 0;
    const withLots = tracksLots(choice.productId);
    if (!withLots && choice.newLot) {
      throw new PurchaseXmlError('PURCHASE_XML_CHOICE_INVALID', `Item ${item.itemNumber}: este produto não controla lote; tire o lote da escolha.`, { xmlItem: item.itemNumber });
    }
    if (withLots && item.lots.length > 0 && choice.newLot) {
      throw new PurchaseXmlError('PURCHASE_XML_CHOICE_INVALID', `Item ${item.itemNumber}: o lote vem do XML (rastro); não informe outro.`, { xmlItem: item.itemNumber });
    }
    const base = { xmlItemNumber: item.itemNumber, orderLineId: choice.orderLineId, productId: choice.productId, purchaseUnit: item.purchaseUnit, conversionFactor4: choice.conversionFactor4 };
    if (!withLots || item.lots.length <= 1) {
      const fromXml = withLots && item.lots.length === 1 ? item.lots[0]! : null;
      const lot: ReceiptLot | null = fromXml
        ? { code: fromXml.code, ...(fromXml.expiresOn ? { expiresOn: fromXml.expiresOn } : {}), ...(fromXml.manufacturedOn ? { manufacturedOn: fromXml.manufacturedOn } : {}) }
        : withLots ? choice.newLot : null;
      lines.push({
        ...base, id: xmlLineId(receiptId, item.itemNumber, fromXml ? 1 : 0), lotIndex: fromXml ? 1 : 0, qtyMilli: item.qtyMilli,
        stockQtyMilli: stockQty(item.qtyMilli, choice.conversionFactor4, item.itemNumber), unitPriceCents: unitPrice(item.productCents, item.qtyMilli),
        productCents: item.productCents, discountCents: item.discountCents, ipiCents: item.ipiCents, icmsStCents: item.icmsStCents, costCents: cost, lot,
      });
      continue;
    }
    const weights = item.lots.map((lot) => lot.qtyMilli);
    const products = allocateProportionally(item.productCents, weights);
    const discounts = splitCapped(item.discountCents, weights, products);
    const ipis = allocateProportionally(item.ipiCents, weights);
    const sts = allocateProportionally(item.icmsStCents, weights);
    const lineCosts = allocateProportionally(cost, weights);
    item.lots.forEach((lot, index) => {
      lines.push({
        ...base, id: xmlLineId(receiptId, item.itemNumber, index + 1), lotIndex: index + 1, qtyMilli: lot.qtyMilli,
        stockQtyMilli: stockQty(lot.qtyMilli, choice.conversionFactor4, item.itemNumber), unitPriceCents: unitPrice(products[index]!, lot.qtyMilli),
        productCents: products[index]!, discountCents: discounts[index]!, ipiCents: ipis[index]!, icmsStCents: sts[index]!, costCents: lineCosts[index]!,
        lot: { code: lot.code, ...(lot.expiresOn ? { expiresOn: lot.expiresOn } : {}), ...(lot.manufacturedOn ? { manufacturedOn: lot.manufacturedOn } : {}) },
      });
    });
  }
  return lines;
}

export interface XmlPreviewHashInput {
  receivedDocumentId: string;
  accessKey: string;
  xmlSha256: string;
  purchaseOrderId: string | null;
  supplierPartyId: string;
  locationId: string;
  header: Pick<XmlHeader, 'freightCents' | 'insuranceCents' | 'otherCents' | 'discountCents'>;
  lines: readonly XmlEntryLine[];
  unmatchedItems: readonly number[];
  divergences: readonly Pick<Divergence, 'id' | 'kind' | 'lineId' | 'expected' | 'received' | 'blocking'>[];
}

export function xmlPreviewHash(input: XmlPreviewHashInput): string {
  return purchaseFingerprint({
    kind: 'purchase-xml-entry-preview:v1',
    receivedDocumentId: input.receivedDocumentId,
    accessKey: input.accessKey,
    xmlSha256: input.xmlSha256,
    purchaseOrderId: input.purchaseOrderId,
    supplierPartyId: input.supplierPartyId,
    locationId: input.locationId,
    header: { ...input.header },
    unmatchedItems: [...input.unmatchedItems],
    lines: input.lines.map((line) => ({
      id: line.id, xmlItemNumber: line.xmlItemNumber, lotIndex: line.lotIndex, orderLineId: line.orderLineId, productId: line.productId, qtyMilli: line.qtyMilli,
      purchaseUnit: line.purchaseUnit, conversionFactor4: line.conversionFactor4, stockQtyMilli: line.stockQtyMilli, unitPriceCents: line.unitPriceCents,
      productCents: line.productCents, discountCents: line.discountCents, ipiCents: line.ipiCents, icmsStCents: line.icmsStCents, costCents: line.costCents,
      lot: line.lot ? { code: line.lot.code, expiresOn: line.lot.expiresOn ?? null, manufacturedOn: line.lot.manufacturedOn ?? null } : null,
    })),
    divergences: input.divergences.map((item) => ({ id: item.id, kind: item.kind, lineId: item.lineId, expected: item.expected, received: item.received, blocking: item.blocking })),
  });
}
