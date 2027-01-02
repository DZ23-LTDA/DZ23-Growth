/**
 * R27-B6: parcelas e imposto por fora, a mesma regra no servidor e na tela. Quem divide o pagamento pensa no preço combinado; o que soma
 * por fora entra em cada parcela na mesma proporção, ao centavo, e a soma fecha com o total.
 */
import { allocateProportionally } from './money.js';

import type { SalesTotals } from './sales.js';

const sumOf = (rows: ReadonlyArray<{ amountCents: number }>) => rows.reduce((sum, row) => sum + row.amountCents, 0);

/** Itens − desconto + frete + outros: o preço combinado, sem o que soma por fora. */
export function agreedCentsOf(totals: Pick<SalesTotals, 'totalCents' | 'taxesOnTopCents'>): number {
  return totals.totalCents - (totals.taxesOnTopCents ?? 0);
}

/** Mesmas datas e formas, valores na mesma proporção, somando `totalCents`. */
export function rescaleInstallments<T extends { amountCents: number }>(totalCents: number, installments: readonly T[]): T[] {
  if (installments.length === 0 || sumOf(installments) === totalCents) return [...installments];
  const amounts = allocateProportionally(totalCents, installments.map((row) => row.amountCents));
  return installments.map((row, index) => ({ ...row, amountCents: amounts[index]! }));
}

/** Parcelas que somam o combinado recebem o imposto; as outras ficam como vieram (quem grava confere a soma com o total). */
export function installmentsWithTaxes<T extends { amountCents: number }>(agreedCents: number, totalCents: number, installments: readonly T[]): T[] {
  return sumOf(installments) === agreedCents ? rescaleInstallments(totalCents, installments) : [...installments];
}
