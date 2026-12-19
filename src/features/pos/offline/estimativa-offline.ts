import { divideRoundHalfEven } from "../../../../backend/shared/src/rounding";

/**
 * F5-D7 — EXCEÇÃO DECLARADA à regra "nada de cálculo no navegador" (a varredura `sem-calculo-no-navegador.test.ts` a conhece
 * pelo nome e exige que continue sendo um arquivo só).
 *
 * Sem internet não existe prévia do servidor, mas o caixa precisa dizer ao cliente quanto cobrar. Só nesse caso a tela mostra
 * este total, com o rótulo "Total estimado sem internet — o servidor confere ao enviar". A regra é a do servidor (linha =
 * qtd × preço ÷ 1000, meio para o par; sem desconto, porque desconto manual só vale com internet — ADR-0008 §2.7). Na
 * sincronização o servidor recalcula tudo e decide (§2.8): se a conta dele der outra, a venda volta com o motivo em "Pendências
 * do caixa". Com internet esta função NÃO é usada: o total é sempre o da prévia (`POST /api/pos/v2/sales/preview`).
 */
export function estimateOfflineTotal(lines: ReadonlyArray<{ qtyMilli: number; unitPriceCents: number }>): number {
  let estimate = 0n;
  for (const line of lines) {
    estimate += divideRoundHalfEven(BigInt(line.qtyMilli) * BigInt(line.unitPriceCents), 1000n);
  }
  return Number(estimate);
}
