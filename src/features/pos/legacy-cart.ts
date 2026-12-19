import { toCents } from "@/lib/money";
import type { SaleItem } from "@/stores/posStore";

import { divideRoundHalfEven } from "../../../backend/shared/src/rounding";
import type { CartLine } from "./CartPanel";
import { plural } from "./format";

/**
 * F5-D7 — ponte da aba "Avançado" (venda suspensa e orçamento, ainda no serviço antigo em reais) para o carrinho novo em
 * centavos e milésimos. Só converte unidades (reais → centavos; quantidade decimal → milésimos); o total continua sendo o da
 * prévia do servidor. G-13: nada some calado — a quantidade com ruído de ponto flutuante (0,30000000000000004) é arredondada a 3
 * casas (meio para o par) e o que não é levado (quantidade inválida, desconto por item) vira aviso. A L1 remove esta ponte junto
 * com o serviço antigo.
 */
const NANO_DIGITS = 9;

export function quantityToMilli(quantity: number): number | null {
  if (!Number.isFinite(quantity) || !(quantity > 0)) return null;
  // Lê a quantidade com 9 casas (bem além do ruído do `float`) e arredonda para milésimos com meio para o par.
  const match = /^(\d+)\.(\d{9})$/u.exec(quantity.toFixed(NANO_DIGITS));
  if (!match) return null;
  const nanos = BigInt(match[1]!) * 1_000_000_000n + BigInt(match[2]!);
  const milli = Number(divideRoundHalfEven(nanos, 1_000_000n));
  return milli > 0 ? milli : null;
}

export interface LegacyCart {
  lines: Array<Omit<CartLine, "key">>;
  /** O que não foi levado ao carrinho novo, para a pessoa conferir antes de cobrar (`null` = tudo levado). */
  warning: string | null;
}

export function legacyItemsToCart(items: readonly SaleItem[]): LegacyCart {
  let dropped = 0;
  let discounts = 0;
  const lines = items.flatMap((item) => {
    const qtyMilli = quantityToMilli(item.quantity);
    if (qtyMilli === null) {
      dropped += 1;
      return [];
    }
    if ((item.discount ?? 0) > 0) discounts += 1;
    return [{ productId: item.productId, name: item.name, qtyMilli, unitPriceCents: toCents(item.unitPrice), labelCents: null, fixedQty: false }];
  });
  const parts = [
    dropped > 0 ? `${plural(dropped, "item sem quantidade válida ficou", "itens sem quantidade válida ficaram")} de fora` : null,
    discounts > 0 ? `o desconto por item de ${plural(discounts, "item não foi levado", "itens não foi levado")} (use o desconto da venda)` : null,
  ].filter((part): part is string => part !== null);
  return { lines, warning: parts.length > 0 ? `Confira o carrinho antes de cobrar: ${parts.join(" e ")}.` : null };
}
