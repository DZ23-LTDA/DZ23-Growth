/**
 * F5-B2 (ADR-0007 §2.7): escolha de lote por FEFO ("vence primeiro, sai primeiro"), função pura. O razão chama DENTRO do
 * `post`, depois de travar todas as linhas (depósito, produto) — a escolha nunca fica velha antes do commit. A B3 consome.
 *
 * - Ordem: validade crescente; sem validade por último; empate pelo código do lote e depois pelo id (determinístico).
 * - Vencido = validade ANTES de `today` (vence hoje ainda sai). Vencido não sai por venda, OS, produção nem transferência
 *   (`allowExpired: false`); ajuste, saída manual e devolução de compra podem tirá-lo (`allowExpired: true`).
 * - `today` é a data de negócio INJETADA (AAAA-MM-DD), nunca `new Date()` aqui.
 * - Falta: sem o bastante entre os lotes que podem sair → `INVENTORY_INSUFFICIENT_STOCK`; se o que falta está em lote vencido →
 *   `INVENTORY_LOT_EXPIRED`. Nada é escolhido pela metade.
 */
import { formatQuantityBR } from '../../../../shared/src/quantity.js';
import { InventoryLedgerError } from './stock-ledger.types.js';

export interface FefoCandidate {
  lotId: string;
  lotCode?: string | null;
  /** AAAA-MM-DD ou nulo (sem validade). */
  expiresOn: string | null;
  /** Disponível do lote no depósito (em mãos − reservado − bloqueado), em milésimos. */
  availableQtyMilli: number;
}

export interface FefoPick {
  lotId: string;
  qtyMilli: number;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/u;

export function isExpired(expiresOn: string | null, today: string): boolean {
  return expiresOn !== null && expiresOn < today;
}

export function pickFefo(candidates: readonly FefoCandidate[], qtyMilli: number, today: string, options: { allowExpired?: boolean } = {}): FefoPick[] {
  if (!Number.isSafeInteger(qtyMilli) || qtyMilli <= 0) {
    throw new InventoryLedgerError('INVENTORY_QUANTITY_INVALID', 'Saída sem quantidade: informe a quantidade que sai (milésimos maiores que zero).');
  }
  if (!DATE.test(today)) throw new InventoryLedgerError('INVENTORY_REQUEST_INVALID', 'Data de negócio fora do formato AAAA-MM-DD para escolher o lote.');
  const ordered = [...candidates]
    .filter((candidate) => candidate.availableQtyMilli > 0)
    .sort((left, right) => compareExpiry(left.expiresOn, right.expiresOn)
      || (left.lotCode ?? '').localeCompare(right.lotCode ?? '')
      || left.lotId.localeCompare(right.lotId));
  const usable = options.allowExpired ? ordered : ordered.filter((candidate) => !isExpired(candidate.expiresOn, today));
  const usableTotal = usable.reduce((sum, candidate) => sum + candidate.availableQtyMilli, 0);
  if (usableTotal < qtyMilli) {
    const expiredTotal = ordered.filter((candidate) => isExpired(candidate.expiresOn, today)).reduce((sum, candidate) => sum + candidate.availableQtyMilli, 0);
    if (!options.allowExpired && usableTotal + expiredTotal >= qtyMilli) {
      throw new InventoryLedgerError('INVENTORY_LOT_EXPIRED',
        `Só há ${formatQuantityBR(usableTotal)} em lotes dentro da validade; o resto está vencido e não sai por esta operação. Descarte o vencido por ajuste ou reduza a quantidade.`,
        { availableQtyMilli: usableTotal, expiredQtyMilli: expiredTotal, requestedQtyMilli: qtyMilli });
    }
    throw new InventoryLedgerError('INVENTORY_INSUFFICIENT_STOCK',
      `Estoque insuficiente nos lotes: disponível ${formatQuantityBR(usableTotal)}, pedido ${formatQuantityBR(qtyMilli)}. Lance uma entrada, transfira de outro depósito ou reduza a quantidade.`,
      { availableQtyMilli: usableTotal, requestedQtyMilli: qtyMilli });
  }
  const picks: FefoPick[] = [];
  let missing = qtyMilli;
  for (const candidate of usable) {
    if (missing === 0) break;
    const take = Math.min(candidate.availableQtyMilli, missing);
    picks.push({ lotId: candidate.lotId, qtyMilli: take });
    missing -= take;
  }
  return picks;
}

function compareExpiry(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left < right ? -1 : 1;
}
