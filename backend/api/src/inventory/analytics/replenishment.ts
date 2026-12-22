/**
 * F5-B7 (REQ-F5-029): mínimo/máximo e sugestão de compra, contas puras em milésimos inteiros.
 *
 * - Dispara só quando o DISPONÍVEL (em mãos − reservado − bloqueado, sem lote vencido; quem chama já desconta) está no mínimo
 *   ou abaixo. Sem mínimo (nulo) não sugere.
 * - Sugestão = alvo − (disponível + pedidos de compra em aberto), alvo = máximo (sem máximo: o próprio mínimo); nunca negativa.
 * - Arredondada PARA CIMA ao múltiplo de compra (caixa com 12 → 12,000): compra-se caixa inteira; pode passar do máximo em
 *   menos de um múltiplo. Sem múltiplo conhecido, a quantidade exata.
 */
import { MAX_QTY_MILLI } from '../../../../shared/src/quantity.js';
import { InventoryAnalyticsError } from './analytics.types.js';

/** `no_minimo`: disponível exatamente no mínimo, alvo já atingido e nada pedido; `coberto_por_pedidos` só com pedido em aberto. */
export type ReplenishmentStatus = 'sem_minimo' | 'acima_do_minimo' | 'no_minimo' | 'coberto_por_pedidos' | 'comprar';

export interface ReplenishmentInput {
  availableMilli: number;
  minMilli: number | null;
  maxMilli: number | null;
  openPurchaseMilli: number;
  multipleMilli?: number | null;
}

function qty(value: number | null | undefined, field: string, options: { nullable?: boolean; positive?: boolean } = {}): number | null {
  if ((value === null || value === undefined) && options.nullable) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (options.positive ? 1 : 0) || value > MAX_QTY_MILLI) {
    throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_INVALID', `Reposição com ${field} fora do formato: use milésimos inteiros${options.positive ? ' maiores que zero' : ' maiores ou iguais a zero'}.`);
  }
  return value;
}

function checked(input: ReplenishmentInput) {
  const available = qty(input.availableMilli, 'o disponível')!;
  const minimum = qty(input.minMilli, 'o mínimo', { nullable: true });
  const maximum = qty(input.maxMilli, 'o máximo', { nullable: true });
  const open = qty(input.openPurchaseMilli, 'o que está pedido')!;
  const multiple = qty(input.multipleMilli, 'o múltiplo de compra', { nullable: true, positive: true });
  if (minimum !== null && maximum !== null && maximum < minimum) {
    throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_INVALID', 'Reposição com máximo abaixo do mínimo: corrija os limites do produto.');
  }
  return { available, minimum, maximum, open, multiple };
}

function rawSuggestion(values: ReturnType<typeof checked>): number {
  if (values.minimum === null || values.available > values.minimum) return 0;
  const target = values.maximum ?? values.minimum;
  return Math.max(0, target - (values.available + values.open));
}

export function suggestPurchase(input: ReplenishmentInput): number {
  const values = checked(input);
  const raw = rawSuggestion(values);
  if (raw === 0 || values.multiple === null) return raw;
  const rounded = BigInt(raw) % BigInt(values.multiple) === 0n ? raw : Number((BigInt(raw) / BigInt(values.multiple) + 1n) * BigInt(values.multiple));
  return qty(rounded, 'a sugestão arredondada ao múltiplo')!;
}

export function replenishmentStatus(input: ReplenishmentInput): ReplenishmentStatus {
  const values = checked(input);
  if (values.minimum === null) return 'sem_minimo';
  if (values.available > values.minimum) return 'acima_do_minimo';
  if (rawSuggestion(values) > 0) return 'comprar';
  // Alvo atingido sem sugestão: só é "coberto por pedidos" se HÁ pedido em aberto; senão está no mínimo, sem o que comprar.
  return values.open > 0 ? 'coberto_por_pedidos' : 'no_minimo';
}
