/**
 * Contagem cega (R-F6-22, R-F6-30; J2-D1): a linha chega com `contagemCega: true` e os números `null`. A tela e o arquivo exportado
 * escrevem o motivo pela MESMA regra, nunca traço, vazio ou zero. O número nunca sai do servidor.
 */
export const BLIND_COUNT_TEXT = 'Oculto (contagem cega)';

const QUANTITY_KEYS: ReadonlySet<string> = new Set(['quantidade', 'quantidadeMilli', 'giroQuantidade', 'situacaoReposicao']);
const COST_KEYS: ReadonlySet<string> = new Set(['valorCents', 'custoMedioExibido']);

/** A célula está vazia por causa da contagem? Com `custoRestrito`, o custo está vazio pelo acesso da pessoa, não pela contagem. */
export function isBlindCountCell(row: Readonly<Record<string, unknown>>, key: string): boolean {
  if (row.contagemCega !== true || row[key] !== null) return false;
  return QUANTITY_KEYS.has(key) || (COST_KEYS.has(key) && row.custoRestrito !== true);
}