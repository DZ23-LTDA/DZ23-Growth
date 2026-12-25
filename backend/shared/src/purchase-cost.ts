/**
 * F5-A5 (decisão 6 do plano da F5; ADR-0007): custo de aquisição de cada item de uma compra (pedido recebido ou nota
 * recebida por XML), em centavos inteiros:
 *
 *   custo = vProd − vDesc + vFrete + vSeg + vOutro + vIPI + vICMSST
 *
 * FIX-PEND-78 (CPC 16; `acquisition-credits.ts`): quem chama pode informar por linha o crédito RECUPERÁVEL pelo regime do
 * estabelecimento (`recoverableCreditCents`: ICMS no Presumido; ICMS, PIS e COFINS no Real não cumulativo; nada no Simples). Ele
 * é abatido DEPOIS do rateio (as despesas do cabeçalho continuam rateadas pelo líquido), então
 *   custo = vProd − vDesc + vFrete + vSeg + vOutro + vIPI + vICMSST − crédito recuperável.
 * Ausente = 0 (o recebimento manual e a importação F2-I2 não têm valor de crédito com origem confiável: custo como antes).
 * FIX-CUSTO-2027: `addedTaxCents` = impostos por fora da nota de 2027 que o regime não recupera (`acquisition-reform.ts`); soma exata
 * depois do rateio (ausente = 0, a nota de 2026).
 * IPI e ICMS-ST nunca são abatidos aqui. Crédito maior que o custo da linha → `PURCHASE_COST_CREDIT_EXCEEDS_COST`.
 *
 * Despesas do CABEÇALHO (`PurchaseHeaderCosts`) são as que NÃO vieram por item. Elas são rateadas só por
 * `allocateProportionally` (`money.ts`: maior resto; empate → menor índice; soma sempre exata):
 * - desconto do cabeçalho: entre todas as linhas, pelo LÍQUIDO da linha (produto − desconto da linha). FIX-F5-O0
 *   item 4: o rateio pelo valor bruto do produto podia dar a uma linha muito descontada mais desconto do que ela tem de
 *   líquido e recusar uma nota válida culpando o item. Pelo líquido, se `desconto do cabeçalho ≤ Σ líquido`, nenhuma
 *   parte passa do líquido da sua linha (cada parte ≤ teto(D × l / L) ≤ l quando D ≤ L), logo nenhum custo é negativo;
 * - frete, seguro e outras do cabeçalho: entre as linhas que NÃO trazem o valor próprio (`null`), pelo líquido
 *   (produto − desconto da linha − desconto do cabeçalho rateado). Valor próprio `0` conta como "veio por item".
 * Como o total da NF-e é a soma dos itens, quem chama passa no cabeçalho só o que sobrou sem item (nunca o total de
 * novo), senão o mesmo frete entraria duas vezes.
 *
 * Nada é perdido em silêncio: despesa do cabeçalho sem linha que possa recebê-la → `PURCHASE_COST_HEADER_UNALLOCATED`;
 * desconto do item maior que o produto do item, ou desconto do cabeçalho maior que a soma dos líquidos →
 * `PURCHASE_COST_DISCOUNT_EXCEEDS_PRODUCT` (custo nunca negativo), sempre com o `field` de quem errou (`discountCents`
 * do item ou `header.discountCents`). As mensagens são para a pessoa: em português, sem nome técnico de campo.
 */

import { allocateProportionally, formatBRL, MAX_MONEY_CENTS } from './money.js';

export interface PurchaseLineInput {
  lineId: string;
  productCents: number;
  discountCents: number;
  freightCents: number | null;
  insuranceCents: number | null;
  otherCents: number | null;
  ipiCents: number;
  icmsStCents: number;
  /** FIX-PEND-78: crédito recuperável da linha (centavos; ausente = 0), abatido depois do rateio. */
  recoverableCreditCents?: number;
  /** FIX-CUSTO-2027: CBS, IBS, monofásico e Imposto Seletivo que entram no custo (centavos; ausente = 0). */
  addedTaxCents?: number;
}

export interface PurchaseHeaderCosts {
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  discountCents: number;
}

export type PurchaseCostErrorCode =
  | 'PURCHASE_COST_INVALID'
  | 'PURCHASE_COST_DISCOUNT_EXCEEDS_PRODUCT'
  | 'PURCHASE_COST_HEADER_UNALLOCATED'
  | 'PURCHASE_COST_CREDIT_EXCEEDS_COST';

/** Erro de domínio do custo de compra: `code` estável para a API e `message` em português com a próxima ação. */
export class PurchaseCostError extends Error {
  readonly field: string | undefined;

  constructor(readonly code: PurchaseCostErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'PurchaseCostError';
    this.field = field;
  }
}

const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
type ExpenseField = 'freightCents' | 'insuranceCents' | 'otherCents';
type LineMoneyField = 'productCents' | 'discountCents' | 'ipiCents' | 'icmsStCents' | 'recoverableCreditCents' | 'addedTaxCents' | ExpenseField;
type HeaderField = keyof PurchaseHeaderCosts;

const EXPENSE_FIELDS: ReadonlyArray<{ field: ExpenseField; label: string }> = [
  { field: 'freightCents', label: 'frete' },
  { field: 'insuranceCents', label: 'seguro' },
  { field: 'otherCents', label: 'outras despesas' },
];

/** Nome de cada campo de dinheiro como a pessoa o vê na nota (a mensagem nunca mostra o nome técnico). */
const FIELD_LABELS: Readonly<Record<LineMoneyField, string>> = {
  productCents: 'valor do produto',
  discountCents: 'desconto',
  ipiCents: 'IPI',
  icmsStCents: 'ICMS-ST',
  freightCents: 'frete',
  insuranceCents: 'seguro',
  otherCents: 'outras despesas',
  recoverableCreditCents: 'crédito de imposto recuperável',
  addedTaxCents: 'imposto cobrado por fora',
};

export function allocatePurchaseCosts(
  lines: PurchaseLineInput[],
  header: PurchaseHeaderCosts,
): Array<{ lineId: string; costCents: number }> {
  validateLines(lines);
  validateHeader(header);

  // 1. Líquido de cada linha (produto − desconto da linha; nunca negativo, conferido em validateLines) e o desconto do
  //    cabeçalho rateado por ele. O desconto do cabeçalho não pode passar da soma dos líquidos (erro no CABEÇALHO) —
  //    inclusive quando todos os líquidos são zero (FIX-F5-O1: antes caía em "despesa sem linha").
  const lineNet = lines.map((line) => line.productCents - line.discountCents);
  const netTotal = lineNet.reduce((total, value) => total + BigInt(value), 0n);
  if (header.discountCents > 0 && BigInt(header.discountCents) > netTotal) {
    throw new PurchaseCostError(
      'PURCHASE_COST_DISCOUNT_EXCEEDS_PRODUCT',
      `O desconto do cabeçalho da nota (${formatBRL(header.discountCents)}) é maior que a soma dos itens já com os descontos de cada item (${formatBRL(Number(netTotal))}): o custo seria negativo. Confira o desconto do cabeçalho.`,
      'header.discountCents',
    );
  }
  const headerDiscounts = allocateHeader(header.discountCents, lineNet, 'desconto', 'discountCents');
  const net = lineNet.map((value, index) => value - headerDiscounts[index]!);

  // 2. Frete, seguro e outras: o valor próprio da linha ou o rateio do cabeçalho entre as linhas sem valor próprio.
  const costs = net.map((value, index) => BigInt(value) + BigInt(lines[index]!.ipiCents) + BigInt(lines[index]!.icmsStCents)
    + BigInt(lines[index]!.addedTaxCents ?? 0));
  for (const { field, label } of EXPENSE_FIELDS) {
    const allocated = allocateHeader(
      header[field],
      lines.map((line, index) => (line[field] === null ? net[index]! : 0)),
      label,
      field,
    );
    lines.forEach((line, index) => {
      costs[index] = costs[index]! + BigInt(line[field] ?? allocated[index]!);
    });
  }

  return lines.map((line, index) => {
    // 3. FIX-PEND-78: o crédito recuperável sai do custo já com as despesas (nunca deixa o custo negativo).
    const credit = BigInt(line.recoverableCreditCents ?? 0);
    if (credit > costs[index]!) {
      throw new PurchaseCostError(
        'PURCHASE_COST_CREDIT_EXCEEDS_COST',
        `O crédito de imposto recuperável do item ${line.lineId} (${formatBRL(Number(credit))}) é maior que o custo do item (${formatBRL(Number(costs[index]!))}): o custo seria negativo. Confira os valores de ICMS, PIS e COFINS da nota.`,
        'recoverableCreditCents',
      );
    }
    const cost = costs[index]! - credit;
    if (cost > MAX_SAFE_BIG) {
      throw new PurchaseCostError(
        'PURCHASE_COST_INVALID',
        `O custo do item ${line.lineId} passou do limite seguro de centavos. Divida a compra em notas menores.`,
        'costCents',
      );
    }
    return { lineId: line.lineId, costCents: Number(cost) };
  });
}

function allocateHeader(totalCents: number, weights: number[], label: string, field: HeaderField): number[] {
  if (totalCents === 0) return weights.map(() => 0);
  if (weights.every((weight) => weight === 0)) {
    throw new PurchaseCostError(
      'PURCHASE_COST_HEADER_UNALLOCATED',
      `O valor de ${label} do cabeçalho da nota não tem item que possa recebê-lo (todos trazem o valor próprio ou têm valor zero). Informe o valor por item ou zere o do cabeçalho.`,
      `header.${field}`,
    );
  }
  return allocateProportionally(totalCents, weights);
}

function validateLines(lines: PurchaseLineInput[]): void {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new PurchaseCostError('PURCHASE_COST_INVALID', 'A compra precisa de pelo menos um item para calcular o custo.', 'lines');
  }
  const seen = new Set<string>();
  for (const line of lines) {
    if (typeof line?.lineId !== 'string' || line.lineId.trim() === '' || seen.has(line.lineId)) {
      throw new PurchaseCostError(
        'PURCHASE_COST_INVALID',
        'Cada item da compra precisa de um identificador próprio, sem repetição.',
        'lineId',
      );
    }
    seen.add(line.lineId);
    for (const field of ['productCents', 'discountCents', 'ipiCents', 'icmsStCents'] as const) {
      assertCents(line[field], field, `no item ${line.lineId}`);
    }
    for (const { field } of EXPENSE_FIELDS) {
      if (line[field] !== null) assertCents(line[field], field, `no item ${line.lineId}`);
    }
    if (line.recoverableCreditCents !== undefined) assertCents(line.recoverableCreditCents, 'recoverableCreditCents', `no item ${line.lineId}`);
    if (line.addedTaxCents !== undefined) assertCents(line.addedTaxCents, 'addedTaxCents', `no item ${line.lineId}`);
    if (line.discountCents > line.productCents) {
      throw new PurchaseCostError(
        'PURCHASE_COST_DISCOUNT_EXCEEDS_PRODUCT',
        `O desconto do item ${line.lineId} é maior que o valor do produto: o custo seria negativo. Confira o desconto do item.`,
        'discountCents',
      );
    }
  }
}

function validateHeader(header: PurchaseHeaderCosts): void {
  if (typeof header !== 'object' || header === null) {
    throw new PurchaseCostError('PURCHASE_COST_INVALID', 'Faltam as despesas do cabeçalho da nota (use zero quando não houver).', 'header');
  }
  for (const field of ['freightCents', 'insuranceCents', 'otherCents', 'discountCents'] as const) {
    assertCents(header[field], field, 'no cabeçalho da nota', `header.${field}`);
    if (header[field] > MAX_MONEY_CENTS) {
      throw new PurchaseCostError(
        'PURCHASE_COST_INVALID',
        `O valor de ${FIELD_LABELS[field]} do cabeçalho da nota passa do limite de R$ 999.999.999.999,99. Confira o valor da nota.`,
        `header.${field}`,
      );
    }
  }
}

function assertCents(value: unknown, field: LineMoneyField, where: string, errorField: string = field): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PurchaseCostError(
      'PURCHASE_COST_INVALID',
      `Valor de ${FIELD_LABELS[field]} fora do formato ${where}: use centavos inteiros maiores ou iguais a zero.`,
      errorField,
    );
  }
}
