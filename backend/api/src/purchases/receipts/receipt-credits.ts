import { CREDIT_WITHHELD_MESSAGES, NO_RECOVERABLE_CREDITS, acquisitionCreditRules, creditWithheldReason, recoverableCredits } from '../../../../shared/src/acquisition-credits.js';
import { allocatePurchaseCosts } from '../../../../shared/src/purchase-cost.js';
import { PurchaseReceiptError } from './receipt.errors.js';
import { computeReceiptLines, receiptLineProductCents } from './receipt-math.js';
import { REFORM_CHARGE_SINCE, reformCharges } from '../../fiscal/tax-rules/index.js';

import type { ACQUISITION_TAX_REGIMES, AcquisitionCreditPolicy, AcquisitionCreditRules, AcquisitionItemTaxes } from '../../../../shared/src/acquisition-credits.js';
import type { Receipt, ReceiptAcquisitionCredit, ReceiptHeaderCosts, ReceiptInvoiceInput, ReceiptInvoiceSupplier, ReceiptLineInput, ReceiptLineInvoiceTax } from './receipt.types.js';

/**
 * O crédito de imposto do recebimento feito à mão (sem o XML). A pessoa informa o que lê na nota de papel: a data, o tipo do fornecedor, o ICMS
 * destacado, se o item tem PIS e Cofins comuns e se a compra é para uso da empresa. O NCM vem do cadastro do produto. A conta é a MESMA da entrada por XML (`acquisition-credits.ts`), com a mesma data de corte.
 * Sem esses dados, nada é abatido: crédito não se presume.
 */

/** O CRT equivalente ao tipo do fornecedor (1 e 2 = Simples; 3 = regime normal; 4 = MEI). */
const CRT_OF: Readonly<Record<ReceiptInvoiceSupplier, string>> = { normal: '3', simples: '1', mei: '4' };
/**
 * Situações do PIS e da Cofins equivalentes à resposta da pessoa: tributado pela alíquota comum ou sem crédito (monofásico, zero, isento). A nota
 * do Simples não mostra a diferença: a resposta vale como a situação genérica (49), e o produto decide.
 */
const TAXED_CST: Readonly<Record<ReceiptInvoiceSupplier, string>> = { normal: '01', simples: '49', mei: '49' };
const UNTAXED_CST = '06';
const MIXED_MESSAGE = 'Os estabelecimentos desta empresa têm regimes diferentes na data da nota: o custo ficou sem abater créditos. Use a entrada pelo XML da nota, que sabe qual deles comprou.';

/** `asksPisCofinsBefore`: a nota emitida antes deste dia pede a resposta do PIS e da Cofins; ausente = o regime não pede. */
export type ReceiptCreditRules = { rules: AcquisitionCreditRules; mixed: boolean; asksPisCofinsBefore?: string };
/** O NCM do cadastro de cada produto. */
export type ProductNcms = ReadonlyMap<string, string | null>;
export const NO_NCMS: ProductNcms = new Map();

/** As regras na data da nota. Regimes diferentes entre os estabelecimentos ativos: nada é abatido (não dá para saber quem comprou). */
export function receiptCreditRules(policies: readonly AcquisitionCreditPolicy[], issuedOn: string): ReceiptCreditRules {
  const options = { reform2027: reformCharges(issuedOn) };
  const all = policies.map((policy) => acquisitionCreditRules(policy, options));
  const mixed = new Set(all.map((rules) => `${rules.abates.icms}|${rules.abates.pisCofins}`)).size > 1;
  return { rules: mixed || all.length === 0 ? acquisitionCreditRules(null) : all[0]!, mixed,
    ...(policies.some((policy) => acquisitionCreditRules(policy).abates.pisCofins) ? { asksPisCofinsBefore: REFORM_CHARGE_SINCE } : {}) };
}

type CreditLine = Pick<ReceiptLineInput, 'productId' | 'qtyMilli' | 'unitPriceCents' | 'discountCents' | 'invoiceTax'>;

function itemTaxes(line: CreditLine, supplier: ReceiptInvoiceSupplier, ncms: ProductNcms, acquisitionCents = 0): AcquisitionItemTaxes {
  const { icmsCents, pisCofinsTaxed, ownUse } = line.invoiceTax!;
  const cst = pisCofinsTaxed ? TAXED_CST[supplier] : UNTAXED_CST;
  return { icmsCents, pisCst: cst, cofinsCst: cst, emitterCrt: CRT_OF[supplier], acquisitionCents, ncm: ncms.get(line.productId) ?? null, ownUse };
}

/** O imposto da nota e o crédito de cada linha. O PIS e a Cofins saem do valor do item com a parte dele nas despesas, como no XML. */
export function receiptLineTaxes(lines: readonly CreditLine[], header: ReceiptHeaderCosts, invoice: ReceiptInvoiceInput, rules: AcquisitionCreditRules,
  ncms: ProductNcms): ReceiptLineInvoiceTax[] {
  const acquisitions = allocatePurchaseCosts(lines.map((line, index) => ({
    lineId: String(index + 1), productCents: receiptLineProductCents(line.qtyMilli, line.unitPriceCents), discountCents: line.discountCents, freightCents: null, insuranceCents: null,
    otherCents: null, ipiCents: 0, icmsStCents: 0,
  })), header);
  return lines.map((line, index) => {
    const acquisitionCents = acquisitions[index]!.costCents;
    const { icmsCents, pisCofinsTaxed, ownUse } = line.invoiceTax!;
    if (icmsCents > 0 && icmsCents >= acquisitionCents) {
      throw new PurchaseReceiptError('PURCHASE_RECEIPT_INVALID', `Item ${index + 1}: o ICMS da nota precisa ser menor que o valor do item. Confira a coluna "Valor do ICMS".`);
    }
    const credits = recoverableCredits(rules, itemTaxes(line, invoice.supplierRegime, ncms, acquisitionCents));
    return { ...invoice, icmsCents, pisCofinsTaxed, ownUse, credits: { icmsCents: credits.icmsCents, pisCents: credits.pisCents, cofinsCents: credits.cofinsCents } };
  });
}

/** O custo de cada linha com o crédito já abatido. Sem a nota (`invoice` nulo), o custo é o de sempre. */
export function computeWithCredits(lines: ReadonlyArray<Omit<ReceiptLineInput, 'lot'> & { id: string }>, header: ReceiptHeaderCosts, invoice: ReceiptInvoiceInput | null,
  rules: AcquisitionCreditRules | null, ncms: ProductNcms): { taxes: ReceiptLineInvoiceTax[] | null; computed: ReturnType<typeof computeReceiptLines> } {
  // A primeira conta confere os valores digitados e recusa com a mensagem certa; a segunda abate o crédito.
  const gross = computeReceiptLines(lines, header);
  if (!invoice || !rules) return { taxes: null, computed: gross };
  const taxes = receiptLineTaxes(lines, header, invoice, rules, ncms);
  return { taxes, computed: computeReceiptLines(lines, header, taxes.map(invoiceTaxCreditCents)) };
}

export const invoiceTaxCreditCents = (tax: Pick<ReceiptLineInvoiceTax, 'credits'> | undefined): number => {
  const { icmsCents, pisCents, cofinsCents } = tax?.credits ?? NO_RECOVERABLE_CREDITS;
  return icmsCents + pisCents + cofinsCents;
};

/** Quanto cada linha custou ao fornecedor (o custo do estoque mais o crédito abatido dele): a conta e a devolução usam este valor. */
export const receiptLineBilledCents = (receipt: Pick<Receipt, 'lines'>): number[] => receipt.lines.map((line) => line.costCents + invoiceTaxCreditCents(line.invoiceTax));

/** O valor digitado da compra, sem abater crédito. Sem crédito, é o custo total. */
export const receiptBilledCents = (receipt: Pick<Receipt, 'lines' | 'totalCostCents'>): number =>
  receipt.totalCostCents + receipt.lines.reduce((sum, line) => sum + invoiceTaxCreditCents(line.invoiceTax), 0);

/** Os créditos gravados na conferência ainda são os da regra de agora? (o regime ou o NCM do produto pode ter sido corrigido depois) */
export function receiptCreditsCurrent(receipt: Pick<Receipt, 'lines' | 'header'>, rules: AcquisitionCreditRules, ncms: ProductNcms): boolean {
  const first = receipt.lines[0]?.invoiceTax;
  if (!first) return true;
  const fresh = receiptLineTaxes(receipt.lines, receipt.header, { issuedOn: first.issuedOn, supplierRegime: first.supplierRegime }, rules, ncms);
  return fresh.every((tax, index) => invoiceTaxCreditCents(tax) === invoiceTaxCreditCents(receipt.lines[index]!.invoiceTax));
}

const REGIME_NAMES: Readonly<Partial<Record<(typeof ACQUISITION_TAX_REGIMES)[number], string>>> = { lucro_presumido: 'Lucro Presumido', lucro_real: 'Lucro Real' };

/** O que a prévia diz sobre o crédito; `null` = o regime não tem crédito e não há o que avisar. */
export function receiptCreditNotice(receipt: Pick<Receipt, 'lines'>, { rules, mixed, asksPisCofinsBefore }: ReceiptCreditRules, ncms: ProductNcms): ReceiptAcquisitionCredit | null {
  const asks = asksPisCofinsBefore === undefined ? {} : { asksPisCofinsBefore };
  const informed = receipt.lines.some((line) => line.invoiceTax);
  if (mixed) return { status: 'sem_credito', message: MIXED_MESSAGE, ...asks };
  if (!rules.abates.icms) return informed ? { status: 'sem_credito', message: rules.message, ...asks } : null;
  if (informed) {
    const items = receipt.lines.flatMap((line) => {
      const reason = line.invoiceTax ? creditWithheldReason(rules, itemTaxes(line, line.invoiceTax.supplierRegime, ncms)) : null;
      return reason === null ? [] : [{ lineId: line.id, reason, message: CREDIT_WITHHELD_MESSAGES[reason] }];
    });
    return { status: 'calculado', message: rules.message, ...asks, ...(items.length > 0 ? { items } : {}) };
  }
  return { status: 'nao_informado', ...asks, message: `${REGIME_NAMES[rules.regime!] ?? 'O regime da empresa'}: o custo está sem abater os créditos de imposto. Informe a data da nota, o tipo do fornecedor e o ICMS de cada item para o DZ23 calcular, `
    + 'ou dê entrada pelo XML da nota.' };
}
