/**
 * F5-B7 (REQ-F5-027): curva ABC pura.
 *
 * - Peso = valor consumido/vendido no período (ou a quantidade, para quem não vê custo), inteiro ≥ 0.
 * - Ordem: peso decrescente; empate → `productId` crescente (determinístico, a entrada fora de ordem não muda nada).
 * - Cortes (padrão A até 800.000 ppm e B até 950.000 ppm do acumulado): a classe sai do acumulado ANTES do produto — o produto
 *   que cruza o corte fica na classe de cima (A se o acumulado antes dele < A; B se < B; senão C). Assim o maior produto nunca
 *   fica fora da A, mesmo sozinho acima de 80%. Produto sem consumo (peso 0) é sempre C.
 * - Participação e acumulado em ppm pela NBR 5891 (`divideRoundHalfEven`); o acumulado sai da SOMA exata dos pesos (o último
 *   fecha em 1.000.000). Comparação dos cortes em BigInt exato (sem arredondar antes de comparar). Total zero → tudo C com 0.
 */
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { InventoryAnalyticsError } from './analytics.types.js';

export type AbcClass = 'A' | 'B' | 'C';

export const ABC_DEFAULT_CUTS = Object.freeze({ aPpm: 800_000, bPpm: 950_000 });
const PPM = 1_000_000n;

export interface AbcInputRow {
  productId: string;
  weight: number;
}

export interface AbcRow {
  productId: string;
  weight: number;
  rank: number;
  cls: AbcClass;
  sharePpm: number;
  cumulativePpm: number;
}

function checkedWeight(value: number): bigint {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_INVALID', 'Peso da curva ABC fora do formato: use um inteiro maior ou igual a zero (centavos ou milésimos).');
  }
  return BigInt(value);
}

export function classifyAbc(rows: readonly AbcInputRow[], cuts: { aPpm: number; bPpm: number } = ABC_DEFAULT_CUTS): AbcRow[] {
  if (!Number.isSafeInteger(cuts.aPpm) || !Number.isSafeInteger(cuts.bPpm) || cuts.aPpm <= 0 || cuts.bPpm <= cuts.aPpm || cuts.bPpm > 1_000_000) {
    throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_INVALID', 'Cortes da curva ABC fora da regra: use ppm com 0 < A < B ≤ 1.000.000 (padrão 800.000 e 950.000).');
  }
  const seen = new Set<string>();
  const weighted = rows.map((row) => {
    if (typeof row.productId !== 'string' || row.productId.length === 0 || seen.has(row.productId)) {
      throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_INVALID', 'Curva ABC com produto repetido ou sem identificação: some o consumo por produto antes de classificar.');
    }
    seen.add(row.productId);
    return { productId: row.productId, weight: row.weight, big: checkedWeight(row.weight) };
  });
  weighted.sort((left, right) => (left.big === right.big ? (left.productId < right.productId ? -1 : left.productId > right.productId ? 1 : 0) : left.big > right.big ? -1 : 1));
  const total = weighted.reduce((sum, row) => sum + row.big, 0n);
  const a = BigInt(cuts.aPpm);
  const b = BigInt(cuts.bPpm);
  let cumulative = 0n;
  return weighted.map((row, index) => {
    const before = cumulative;
    cumulative += row.big;
    let cls: AbcClass = 'C';
    if (total > 0n && row.big > 0n) {
      // acumulado antes / total < corte ⇔ antes × 10⁶ < corte × total (exato).
      if (before * PPM < a * total) cls = 'A';
      else if (before * PPM < b * total) cls = 'B';
    }
    return {
      productId: row.productId,
      weight: row.weight,
      rank: index + 1,
      cls,
      sharePpm: total === 0n ? 0 : Number(divideRoundHalfEven(row.big * PPM, total)),
      cumulativePpm: total === 0n ? 0 : Number(divideRoundHalfEven(cumulative * PPM, total)),
    };
  });
}
