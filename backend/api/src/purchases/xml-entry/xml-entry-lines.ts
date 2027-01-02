import { createHash } from 'node:crypto';

import { NO_ACQUISITION_CREDIT, acquisitionCreditRules, creditWithheldReason, recoverableCredits } from '../../../../shared/src/acquisition-credits.js';
import { NO_REFORM_TAXES, outsideTaxesCents, reformItemOutcome } from '../../../../shared/src/acquisition-reform.js';
import { allocateProportionally } from '../../../../shared/src/money.js';
import { PurchaseCostError, allocatePurchaseCosts } from '../../../../shared/src/purchase-cost.js';
import { InventoryMathError, multiplyQty } from '../../../../shared/src/quantity.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { purchaseFingerprint } from '../purchase-fingerprint.js';
import { PurchaseXmlError } from './xml-entry.errors.js';

import type { AcquisitionCreditRules, AcquisitionItemTaxes, CreditWithheldReason, RecoverableCredits } from '../../../../shared/src/acquisition-credits.js';
import type { NoteAmountDueSource, ReformCostRules, ReformItemTaxes } from '../../../../shared/src/acquisition-reform.js';
import type { Divergence, ReceiptLineReform, ReceiptLot } from '../receipts/receipt.types.js';
import type { XmlHeader, XmlItem } from './xml-items.js';

/**
 * F5-C3: contas puras da entrada por XML (sem banco), provadas em `purchase-xml-items.test.ts`/`purchase-xml-entry-service`.
 *
 * - Custo de aquisição por ITEM do XML = `allocatePurchaseCosts` (A5; decisão 6 do plano; FIX-PEND-78) com os valores DO XML:
 *   vProd − vDesc + vFrete + vSeg + vOutro + vIPI + vICMSST − crédito recuperável pelo regime (CPC 16) — frete/seguro/outras do
 *   item quando o item traz, senão a parte do cabeçalho (o que o total da nota tem a mais que a soma dos itens), rateada pelo
 *   líquido. Σ custos = vNF − Σ créditos recuperáveis — exato, pelo maior resto.
 * - FIX-CUSTO-2027 (nota emitida desde o início da cobrança da CBS): os impostos por fora que o regime não recupera somam ao custo do item depois
 *   do rateio, então Σ custos = vNF + Σ impostos somados − Σ créditos de ICMS. A parte de cada item no valor devido ao fornecedor
 *   (`xmlItemPayables`) soma exatamente o vNFTot: é por ela que a devolução abate a conta.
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
  /** FIX-CUSTO-2027: só na nota de 2027 em diante. */
  reform?: ReceiptLineReform;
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
 * o ICMS e as situações do PIS e da COFINS são opcionais (a importação F2-I2 não os lê; ausentes = nada abatido).
 */
export type XmlCostItem = Pick<XmlItem, 'itemNumber' | 'productCents' | 'discountCents' | 'freightCents' | 'insuranceCents' | 'otherCents' | 'ipiCents' | 'icmsStCents'>
  & Partial<Pick<XmlItem, 'icmsCents' | 'pisCst' | 'cofinsCst' | 'ncm'>> & { ownUse?: boolean };
/** O que vale para a nota inteira: os totais sem dono entre os itens e o regime (CRT) do fornecedor, que decide o crédito de PIS e COFINS. */
type CostHeader = Pick<XmlHeader, 'freightCents' | 'insuranceCents' | 'otherCents' | 'discountCents'> & { emitterCrt?: string | null };

const costInput = (item: XmlCostItem) => ({
  lineId: String(item.itemNumber), productCents: item.productCents, discountCents: item.discountCents, freightCents: item.freightCents,
  insuranceCents: item.insuranceCents, otherCents: item.otherCents, ipiCents: item.ipiCents, icmsStCents: item.icmsStCents,
});

/** O rateio do custo (A5) por item; conta que não fecha recusa a nota com o motivo. */
function allocate(lines: Parameters<typeof allocatePurchaseCosts>[0], header: CostHeader): Map<number, number> {
  try {
    const costs = allocatePurchaseCosts(lines, { freightCents: header.freightCents, insuranceCents: header.insuranceCents, otherCents: header.otherCents, discountCents: header.discountCents });
    return new Map(costs.map((cost) => [Number(cost.lineId), cost.costCents]));
  } catch (error) {
    if (error instanceof PurchaseCostError) throw new PurchaseXmlError('PURCHASE_XML_INVALID', error.message, { field: error.field ?? null, reason: error.code });
    throw error;
  }
}

const itemTaxes = (item: XmlCostItem, header: CostHeader, acquisitionCents = 0): AcquisitionItemTaxes => ({
  icmsCents: item.icmsCents ?? 0, pisCst: item.pisCst ?? null, cofinsCst: item.cofinsCst ?? null, emitterCrt: header.emitterCrt ?? null, acquisitionCents,
  ncm: item.ncm ?? null, ownUse: item.ownUse === true,
});

/** O item que ficou sem um crédito que a compra comum daria, com o motivo para avisar. */
export function xmlItemWithheldCredits(items: readonly XmlCostItem[], rules: AcquisitionCreditRules, header: CostHeader): Map<number, CreditWithheldReason> {
  return new Map(items.flatMap((item) => {
    const reason = creditWithheldReason(rules, itemTaxes(item, header));
    return reason === null ? [] : [[item.itemNumber, reason] as const];
  }));
}

/**
 * FIX-PEND-78: o crédito recuperável de cada item pelo regime. Sem regras = nada abatido. O PIS e a COFINS saem do valor da aquisição do item,
 * com a parte dele no frete, no seguro, nas outras despesas e no desconto do total: o mesmo rateio do custo, sem IPI e sem ICMS-ST.
 */
export function xmlItemCredits(items: readonly XmlCostItem[], rules: AcquisitionCreditRules, header: CostHeader): Map<number, RecoverableCredits> {
  const acquisitions = rules.abates.pisCofins
    ? allocate(items.map((item) => ({ ...costInput(item), ipiCents: 0, icmsStCents: 0 })), header) : null;
  return new Map(items.map((item) => [item.itemNumber, recoverableCredits(rules, itemTaxes(item, header, acquisitions?.get(item.itemNumber) ?? 0))]));
}

/**
 * Custo de aquisição de cada item do XML (centavos), pela regra da A5 com os valores do próprio XML. FIX-F5-O4 (M3): a
 * importação de produtos da NF-e da F2-I2 usa ESTA função (a mesma nota pelos dois caminhos dá o mesmo custo).
 * FIX-PEND-78 (CPC 16): `rules` = as regras do regime do estabelecimento que recebe a nota; o crédito recuperável do item sai do
 * custo depois do rateio. Sem `rules` (importação F2-I2, que desde a F5-L1 não grava estoque) → nada abatido.
 * FIX-CUSTO-2027: `addedTaxes` = imposto por fora que entra no custo de cada item (nota de 2027; ausente = nada somado).
 */
export function xmlItemCosts(items: readonly XmlCostItem[], header: CostHeader,
  rules: AcquisitionCreditRules = acquisitionCreditRules(NO_ACQUISITION_CREDIT), addedTaxes?: ReadonlyMap<number, number>): Map<number, number> {
  const credits = xmlItemCredits(items, rules, header);
  return allocate(items.map((item) => ({
    ...costInput(item), recoverableCreditCents: credits.get(item.itemNumber)!.totalCents, addedTaxCents: addedTaxes?.get(item.itemNumber) ?? 0,
  })), header);
}

/** FIX-CUSTO-2027: os impostos da reforma de um item da nota, o que cada um virou e a parte do item no valor devido ao fornecedor. */
export type XmlItemReform = Omit<ReceiptLineReform, 'amountDueSource' | 'treatment' | 'issuedOn'>;
export interface XmlReformInput { rules: ReformCostRules; issuedOn: string; amountDue: { cents: number; source: Exclude<NoteAmountDueSource, 'vnf'> }; taxes: ReadonlyMap<number, ReformItemTaxes> }

/** O que cada item da nota de 2027 tem a mais no valor cobrado e no custo. `grossCents`: o item com todos os impostos, antes dos créditos. */
export function xmlItemReforms(items: readonly XmlCostItem[], header: CostHeader,
  input: XmlReformInput): { reforms: Map<number, XmlItemReform>; grossCents: number } {
  const taxesOf = (itemNumber: number) => input.taxes.get(itemNumber) ?? NO_REFORM_TAXES;
  const plain = xmlItemCosts(items, header);
  const gross = items.map((item) => plain.get(item.itemNumber)! + outsideTaxesCents(taxesOf(item.itemNumber)));
  // A soma das partes é sempre o valor devido; quando a nota fecha, a parte de cada item é o próprio item com os impostos.
  const weights = gross.some((value) => value > 0) ? gross : gross.map(() => 1);
  const payables = allocateProportionally(input.amountDue.cents, weights);
  const reforms = new Map(items.map((item, index) => {
    const taxes = taxesOf(item.itemNumber);
    const outcome = reformItemOutcome(input.rules, taxes);
    return [item.itemNumber, {
      cbsCents: taxes.cbsCents, ibsCents: taxes.ibsCents, monoCbsCents: taxes.monoCbsCents, monoIbsCents: taxes.monoIbsCents, selectiveCents: taxes.selectiveCents,
      ...outcome, creditStatus: outcome.cbsCreditCents + outcome.ibsCreditCents > 0 ? 'a_confirmar' as const : 'sem_credito' as const, payableCents: payables[index]!,
    }];
  }));
  return { reforms, grossCents: gross.reduce((sum, value) => sum + value, 0) };
}

const REFORM_MONEY = ['cbsCents', 'ibsCents', 'monoCbsCents', 'monoIbsCents', 'selectiveCents', 'cbsCreditCents', 'ibsCreditCents', 'payableCents'] as const;

/** Reparte os valores do item entre as linhas dos lotes (maior resto; a soma de cada valor é a do item). */
function splitReform(reform: ReceiptLineReform, weights: readonly number[]): ReceiptLineReform[] {
  const parts = Object.fromEntries(REFORM_MONEY.map((field) => [field, allocateProportionally(reform[field], [...weights])])) as Record<(typeof REFORM_MONEY)[number], number[]>;
  const added = allocateProportionally(reform.addedToCostCents, [...weights]);
  return weights.map((_weight, index) => {
    const values = Object.fromEntries(REFORM_MONEY.map((field) => [field, parts[field][index]!])) as Record<(typeof REFORM_MONEY)[number], number>;
    return { ...reform, ...values, addedToCostCents: added[index]!, creditStatus: values.cbsCreditCents + values.ibsCreditCents > 0 ? 'a_confirmar' : 'sem_credito' };
  });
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
  tracksLots: (productId: string) => boolean, reforms?: ReadonlyMap<number, ReceiptLineReform>): XmlEntryLine[] {
  const lines: XmlEntryLine[] = [];
  for (const item of items) {
    const choice = choices.get(item.itemNumber);
    if (!choice) continue;
    const cost = costs.get(item.itemNumber) ?? 0;
    const reform = reforms?.get(item.itemNumber);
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
        ...(reform ? { reform } : {}),
      });
      continue;
    }
    const weights = item.lots.map((lot) => lot.qtyMilli);
    const products = allocateProportionally(item.productCents, weights);
    const discounts = splitCapped(item.discountCents, weights, products);
    const ipis = allocateProportionally(item.ipiCents, weights);
    const sts = allocateProportionally(item.icmsStCents, weights);
    const lineCosts = allocateProportionally(cost, weights);
    const lineReforms = reform ? splitReform(reform, weights) : null;
    item.lots.forEach((lot, index) => {
      lines.push({
        ...base, id: xmlLineId(receiptId, item.itemNumber, index + 1), lotIndex: index + 1, qtyMilli: lot.qtyMilli,
        stockQtyMilli: stockQty(lot.qtyMilli, choice.conversionFactor4, item.itemNumber), unitPriceCents: unitPrice(products[index]!, lot.qtyMilli),
        productCents: products[index]!, discountCents: discounts[index]!, ipiCents: ipis[index]!, icmsStCents: sts[index]!, costCents: lineCosts[index]!,
        lot: { code: lot.code, ...(lot.expiresOn ? { expiresOn: lot.expiresOn } : {}), ...(lot.manufacturedOn ? { manufacturedOn: lot.manufacturedOn } : {}) },
        ...(lineReforms ? { reform: lineReforms[index]! } : {}),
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
  /** Itens comprados para uso da empresa; vazio = o hash é o de sempre. */
  ownUseItems?: readonly number[];
  divergences: readonly Pick<Divergence, 'id' | 'kind' | 'lineId' | 'expected' | 'received' | 'blocking'>[];
  /** FIX-CUSTO-2027: valor devido e conferências da nota de 2027 (ausente na de 2026: o hash é o de sempre). */
  reform?: { treatment: string; amountDueCents: number; amountDueSource: string; reviews: readonly { id: string; blocking: boolean; expectedCents?: number; foundCents?: number }[] };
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
    ...(input.ownUseItems?.length ? { ownUseItems: [...input.ownUseItems] } : {}),
    lines: input.lines.map((line) => ({
      id: line.id, xmlItemNumber: line.xmlItemNumber, lotIndex: line.lotIndex, orderLineId: line.orderLineId, productId: line.productId, qtyMilli: line.qtyMilli,
      purchaseUnit: line.purchaseUnit, conversionFactor4: line.conversionFactor4, stockQtyMilli: line.stockQtyMilli, unitPriceCents: line.unitPriceCents,
      productCents: line.productCents, discountCents: line.discountCents, ipiCents: line.ipiCents, icmsStCents: line.icmsStCents, costCents: line.costCents,
      lot: line.lot ? { code: line.lot.code, expiresOn: line.lot.expiresOn ?? null, manufacturedOn: line.lot.manufacturedOn ?? null } : null,
      ...(line.reform ? { reform: { ...line.reform } } : {}),
    })),
    ...(input.reform ? { reform: { ...input.reform, reviews: input.reform.reviews.map((item) => ({ id: item.id, blocking: item.blocking, expected: item.expectedCents ?? null, found: item.foundCents ?? null })) } } : {}),
    divergences: input.divergences.map((item) => ({ id: item.id, kind: item.kind, lineId: item.lineId, expected: item.expected, received: item.received, blocking: item.blocking })),
  });
}
