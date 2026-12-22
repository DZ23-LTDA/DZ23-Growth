import { sql } from 'drizzle-orm';

import { CatalogError } from './catalog.errors.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { CatalogScope } from './catalog.types.js';

/**
 * FIX-O11B (REQ-F5-023, ADR-0007 §2.7): ligar e desligar "controla lote" (`catalog_items.tracks_lots`) e "controla validade"
 * (`tracks_expiry`) no cadastro do produto sem deixar o estoque num estado que o razão não sabe tratar.
 *
 * - **Ligar o lote** com saldo SEM lote é recusado: depois de ligado, a entrada exige lote e a saída sai por FEFO só dos lotes —
 *   o saldo sem lote ficaria preso. Próxima ação: zerar esse saldo (saída/ajuste) e dar entrada informando o lote.
 * - **Desligar o lote** com saldo EM lote é recusado: o razão passaria a ignorar o lote e o saldo por lote (e o alerta de
 *   vencimento) ficaria órfão. Próxima ação: zerar o saldo dos lotes.
 * - **Exigir validade** com lote com saldo e sem validade é recusado: a validade do lote trava no 1º movimento
 *   (`INVENTORY_LOT_EXPIRY_LOCKED`), então esse lote nunca ganharia a data. Desligar a validade sempre pode.
 * - Validade sem lote e lote fora de produto são regra do cadastro (422, `catalog-rules.ts`), não daqui.
 *
 * Quem decide é a função pura `assertInventoryControlChange`; quem lê o estoque é o `InventoryControlReader` (Postgres abaixo,
 * na transação da edição, com o item já travado). O app de memória sem estoque não tem leitor: sem estoque, nada a conferir.
 */
export interface InventoryControlFlags {
  tracksLots: boolean;
  tracksExpiry: boolean;
}

/** O que a conferência precisa saber do estoque do item (o item e TODAS as variações dele). */
export interface InventoryControlSnapshot {
  /** Há saldo da empresa fora de lote (empresa − Σ saldo em lote > 0). */
  stockWithoutLot: boolean;
  /** Lotes com saldo (em mãos, reservado ou bloqueado). */
  lotsWithStock: number;
  /** Códigos (até 10) dos lotes com saldo em mãos e sem validade. */
  lotsWithoutExpiry: string[];
}

export interface InventoryControlReader<Tx> {
  read(tx: Tx, scope: CatalogScope, itemId: string): Promise<InventoryControlSnapshot>;
}

export function inventoryControlChanged(before: InventoryControlFlags, next: InventoryControlFlags): boolean {
  return before.tracksLots !== next.tracksLots || before.tracksExpiry !== next.tracksExpiry;
}

/** Recusa (CatalogError 409) a mudança das marcas que deixaria saldo sem tratamento. Sem mudança: nada. */
export function assertInventoryControlChange(before: InventoryControlFlags, next: InventoryControlFlags, snapshot: InventoryControlSnapshot): void {
  if (!before.tracksLots && next.tracksLots && snapshot.stockWithoutLot) {
    throw new CatalogError('LOT_CONTROL_STOCK_WITHOUT_LOT', { details: { field: 'tracksLots' } });
  }
  if (before.tracksLots && !next.tracksLots && snapshot.lotsWithStock > 0) {
    throw new CatalogError('LOT_CONTROL_LOTS_WITH_STOCK', { details: { field: 'tracksLots', lotsWithStock: snapshot.lotsWithStock } });
  }
  if (!before.tracksExpiry && next.tracksExpiry && snapshot.lotsWithoutExpiry.length > 0) {
    throw new CatalogError('EXPIRY_CONTROL_LOTS_WITHOUT_EXPIRY', { details: { field: 'tracksExpiry', lotCodes: snapshot.lotsWithoutExpiry.slice(0, 10) } });
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

type Row = Record<string, unknown>;

/**
 * Leitura no Postgres, na transação da edição (escopo da empresa, RLS do dz23_app). Produtos = o item e todas as variações
 * dele (inclusive excluídas: saldo antigo de variação também conta). Trava as linhas de saldo da empresa
 * (`inventory_item_stock`, a T3 do razão, ADR-0007 §2.9) em ordem de produto antes de ler: um lançamento em andamento termina
 * antes e o que ele gravou entra na conferência; o próximo espera esta edição.
 */
export class PostgresInventoryControlReader implements InventoryControlReader<DatabaseTransaction> {
  async read(tx: DatabaseTransaction, scope: CatalogScope, itemId: string): Promise<InventoryControlSnapshot> {
    if (!UUID_PATTERN.test(itemId)) return { stockWithoutLot: false, lotsWithStock: 0, lotsWithoutExpiry: [] };
    const products = sql`(
      SELECT ${itemId}::uuid AS product_id
      UNION
      SELECT v.id FROM public.catalog_item_variants AS v
       WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId} AND v.item_id = ${itemId}::uuid
    )`;
    await tx.execute(sql`
      SELECT s.product_id FROM public.inventory_item_stock AS s
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.product_id IN ${products}
       ORDER BY s.product_id
       FOR UPDATE
    `);
    const totals = await tx.execute(sql`
      SELECT
        (SELECT COALESCE(pg_catalog.sum(s.stock), 0) FROM public.inventory_item_stock AS s
          WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.product_id IN ${products})
        > (SELECT COALESCE(pg_catalog.sum(b.on_hand), 0) FROM public.inventory_location_balances AS b
          WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.product_id IN ${products} AND b.lot_id IS NOT NULL) AS stock_without_lot,
        (SELECT pg_catalog.count(DISTINCT b.lot_id) FROM public.inventory_location_balances AS b
          WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.product_id IN ${products} AND b.lot_id IS NOT NULL
            AND (b.on_hand > 0 OR b.reserved > 0 OR b.blocked > 0)) AS lots_with_stock
    `);
    const missing = await tx.execute(sql`
      SELECT l.code FROM public.inventory_lots AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.product_id IN ${products} AND l.expires_on IS NULL
         AND EXISTS (SELECT 1 FROM public.inventory_location_balances AS b
                      WHERE b.tenant_id = l.tenant_id AND b.company_id = l.company_id AND b.lot_id = l.id AND b.on_hand > 0)
       ORDER BY l.code, l.id
       LIMIT 10
    `);
    const row = (totals.rows[0] ?? {}) as Row;
    return {
      stockWithoutLot: row.stock_without_lot === true,
      lotsWithStock: Number(row.lots_with_stock ?? 0),
      lotsWithoutExpiry: (missing.rows as Row[]).map((lot) => String(lot.code)),
    };
  }
}
