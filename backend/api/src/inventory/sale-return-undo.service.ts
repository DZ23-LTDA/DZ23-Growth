import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { formatQuantityBR, numericToQtyMilli } from '../../../shared/src/quantity.js';
import { InventoryLedgerError, PostgresStockLedgerRepository, StockLedgerService } from './ledger/index.js';
import { uuidList } from './ledger/sql-lists.js';
import { SALES_INVENTORY_ORIGIN_KIND, SALE_RETURN_EFFECT, SALE_RETURN_UNDO_EFFECT } from './sales-inventory.adapter.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { InventoryScope, StockMovementRequest } from './ledger/index.js';

/**
 * PEND-328: a nota de devolução foi cancelada, então o cliente ficou com a mercadoria. O que a pessoa tinha posto de volta no estoque por essa nota sai
 * de novo, na transação do cancelamento: do mesmo depósito e lote, pelo valor exato da volta, uma vez só (chave única do banco por movimento estornado).
 *
 * O cancelamento já aconteceu na Sefaz e não pode ser recusado aqui. O produto que não tem saldo para sair (foi vendido de novo, está reservado, o
 * depósito foi desativado) fica como está, nunca negativo, e vira uma tarefa para a pessoa decidir. Produto a produto: a falta de um não segura os
 * outros. Com a tarefa aberta a decisão é da pessoa: repetir o cancelamento não mexe mais no saldo.
 *
 * A devolução guardada, que ainda não tem nota, é desfeita do mesmo jeito, pelo id do pedido (`returnId`).
 */
export type SaleReturnUndoInput = { cancelledBy: string | null } & ({ fiscalDocumentId: string; returnId?: undefined } | { returnId: string; fiscalDocumentId?: undefined });
export interface SaleReturnUndoOutcome { undone: number; pending: number }
type Audit = (event: AuditEvent, tx: DatabaseTransaction) => Promise<void>;

export const SALE_RETURN_UNDO_ACTOR = 'sistema:devolucao-cancelada';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

type Back = { id: string; saleId: string; productId: string; locationId: string; lotId: string | null; qtyMilli: number };

/** "2,000" → "2"; "0,500" → "0,5". */
const plain = (qtyMilli: number) => formatQuantityBR(qtyMilli).replace(/,?0+$/u, '');

export class SaleReturnUndoService {
  private readonly ledger: StockLedgerService<DatabaseTransaction>;

  constructor(private readonly deps: { audit: Audit; now?: () => Date }) {
    this.ledger = new StockLedgerService(new PostgresStockLedgerRepository(), deps.now ? { now: deps.now } : {});
  }

  async undoReturn(tx: DatabaseTransaction, scope: InventoryScope, input: SaleReturnUndoInput): Promise<SaleReturnUndoOutcome> {
    const request = await this.lockSales(tx, scope, input);
    if (!request) return { undone: 0, pending: 0 };
    const { returnId } = request;
    const backs = await this.standing(tx, scope, returnId, request.saleIds);
    if (backs.length === 0 || await this.alreadyHandedOver(tx, scope, returnId)) return { undone: 0, pending: 0 };

    const stuck = new Map<string, InventoryLedgerError>();
    let todo = backs;
    while (todo.length > 0) {
      const attempt = todo;
      try {
        await tx.transaction((inner) => this.ledger.post(inner, scope, input.cancelledBy ?? SALE_RETURN_UNDO_ACTOR, attempt.map((back) => requestOf(returnId, back, WORDS[input.returnId === undefined ? 'nota' : 'guardada'].reason))));
        break;
      } catch (error) {
        // Outra operação mexia no mesmo saldo: a transação volta inteira e o cancelamento é tentado de novo.
        if (!(error instanceof InventoryLedgerError) || error.code === 'INVENTORY_CONCURRENT_UPDATE') throw error;
        const { productId, locationId } = (error.details ?? {}) as { productId?: unknown; locationId?: unknown };
        const named = attempt.filter((back) => (typeof productId === 'string' ? back.productId === productId : typeof locationId === 'string' && back.locationId === locationId));
        for (const back of named.length > 0 ? named : attempt) stuck.set(back.productId, error);
        todo = attempt.filter((back) => !stuck.has(back.productId));
      }
    }
    const left = backs.filter((back) => stuck.has(back.productId));
    if (left.length > 0) await this.handOver(tx, scope, returnId, input, left, stuck);
    return { undone: todo.length, pending: left.length };
  }

  /** O pedido de devolução da nota e as vendas dele, travadas: quem decide a volta trava a mesma venda. */
  private async lockSales(tx: DatabaseTransaction, scope: InventoryScope, input: SaleReturnUndoInput): Promise<{ returnId: string; saleIds: string[] } | null> {
    const { rows } = await tx.execute(sql`
      SELECT r.id::text AS id, r.lines FROM public.fiscal_return_requests AS r
       WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND r.kind = 'devolucao'
         AND r.id = ${input.returnId !== undefined ? sql`${input.returnId}::uuid` : sql`(SELECT f.origin_id::uuid FROM public.fiscal_documents AS f
                      WHERE f.tenant_id = ${scope.tenantId}::uuid AND f.company_id = ${scope.companyId}::uuid AND f.id = ${input.fiscalDocumentId}::uuid AND f.origin_kind = 'devolucao')`}`);
    const row = rows[0] as { id: string; lines: Array<{ itemId?: unknown }> } | undefined;
    const items = (row?.lines ?? []).map((line) => line.itemId).filter((id): id is string => typeof id === 'string' && UUID.test(id));
    if (!row || items.length === 0) return null;
    const sales = await tx.execute(sql`
      SELECT s.id::text AS id FROM public.sales_documents AS s WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId}
         AND s.id IN (SELECT i.document_id FROM public.sales_document_items AS i WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.id = ANY(${uuidList(items)}))
       ORDER BY s.id FOR UPDATE`);
    return { returnId: row.id, saleIds: (sales.rows as Array<{ id: string }>).map((sale) => sale.id) };
  }

  /** O que ainda está de volta, num comando à parte (quem esperou a trava lê o que o outro gravou). Venda cancelada já teve a saída toda estornada. */
  private async standing(tx: DatabaseTransaction, scope: InventoryScope, returnId: string, saleIds: readonly string[]): Promise<Back[]> {
    const { rows } = await tx.execute(sql`
      SELECT m.id::text AS id, m.origin_id, m.product_id::text AS product_id, m.location_id::text AS location_id, m.lot_id::text AS lot_id, m.quantity::text AS quantity
        FROM public.sales_documents AS s JOIN public.inventory_stock_movements AS m ON m.tenant_id = s.tenant_id AND m.company_id = s.company_id AND m.origin_id = s.id::text
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.id = ANY(${uuidList(saleIds)}) AND s.status = 'confirmada'
         AND m.origin_kind = ${SALES_INVENTORY_ORIGIN_KIND} AND m.movement_type = 'sale_reversal' AND m.location_id IS NOT NULL AND m.returned_movement_id IS NOT NULL
         AND m.effect_key LIKE ${`${SALE_RETURN_EFFECT}:${returnId}:%`}
         AND NOT EXISTS (SELECT 1 FROM public.inventory_stock_movements AS u WHERE u.tenant_id = m.tenant_id AND u.company_id = m.company_id AND u.reverses_movement_id = m.id)
       ORDER BY m.created_at, m.id`);
    return (rows as Array<Record<string, string | null>>).map((row) => ({ id: row.id!, saleId: row.origin_id!, productId: row.product_id!, locationId: row.location_id!, lotId: row.lot_id ?? null,
      qtyMilli: Math.abs(numericToQtyMilli(row.quantity!)) }));
  }

  private async alreadyHandedOver(tx: DatabaseTransaction, scope: InventoryScope, returnId: string): Promise<boolean> {
    const { rows } = await tx.execute(sql`SELECT 1 FROM public.workspace_records WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND resource = 'tasks' AND id = ${taskId(scope, returnId)}::uuid`);
    return rows.length > 0;
  }

  /** A tarefa e a trilha do que não pôde sair. Da venda, só o número: nada do cliente. */
  private async handOver(tx: DatabaseTransaction, scope: InventoryScope, returnId: string, input: SaleReturnUndoInput, left: readonly Back[], stuck: ReadonlyMap<string, InventoryLedgerError>): Promise<void> {
    const products = [...new Set(left.map((back) => back.productId))];
    const ids = uuidList(products);
    const names = new Map(((await tx.execute(sql`
      SELECT id::text AS id, name FROM public.catalog_items WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ANY(${ids})
      UNION ALL SELECT v.id::text, c.name FROM public.catalog_item_variants AS v JOIN public.catalog_items AS c ON c.tenant_id = v.tenant_id AND c.company_id = v.company_id AND c.id = v.item_id
       WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId} AND v.id = ANY(${ids})`)).rows as Array<{ id: string; name: string }>).map((row) => [row.id, row.name]));
    const free = new Map(((await tx.execute(sql`
      SELECT product_id::text || '|' || location_id::text || '|' || COALESCE(lot_id::text, '') AS place, sum(on_hand - reserved - blocked)::text AS free FROM public.inventory_location_balances
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND product_id = ANY(${ids}) GROUP BY 1`)).rows as Array<{ place: string; free: string }>)
      .map((row) => [row.place, Math.max(0, numericToQtyMilli(row.free))]));
    const sales = (await tx.execute(sql`SELECT id::text AS id, number, COALESCE(owner_id, created_by) AS owner FROM public.sales_documents
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ANY(${uuidList([...new Set(left.map((back) => back.saleId))])}) ORDER BY number, id`)).rows as Array<{ id: string; number: number; owner: string }>;

    const lines = products.map((productId) => {
      const mine = left.filter((back) => back.productId === productId);
      const needed = mine.reduce((sum, back) => sum + back.qtyMilli, 0);
      const available = [...new Set(mine.map((back) => `${productId}|${back.locationId}|${back.lotId ?? ''}`))].reduce((sum, place) => sum + (free.get(place) ?? 0), 0);
      return { productId, productName: names.get(productId) ?? 'Produto removido', neededMilli: needed, availableMilli: available, code: stuck.get(productId)!.code };
    });
    const numbers = sales.map((sale) => `nº ${sale.number}`).join(', ');
    const details = lines.map((line) => line.code === 'INVENTORY_INSUFFICIENT_STOCK'
      ? `${line.productName}: precisa sair ${plain(line.neededMilli)}, há ${plain(line.availableMilli)} no depósito e lote em que entrou`
      : `${line.productName}: precisa sair ${plain(line.neededMilli)}. ${stuck.get(line.productId)!.message}`.replace(/\.$/u, '')).join('; ');
    const words = WORDS[input.returnId === undefined ? 'nota' : 'guardada'];
    const now = new Date();
    const data = {
      type: 'estoque_aviso', kind: 'devolucao_cancelada', title: `Devolução ${words.short} sem baixa de estoque: venda ${numbers}`.slice(0, 200),
      description: `A ${words.subject} da venda ${numbers} foi ${words.short}, então a mercadoria ficou com o cliente e teria de sair de novo do estoque. Não saiu: ${details}. `
        + 'O saldo não foi mexido. Confira a prateleira e acerte em Estoque, por contagem ou ajuste; se a mercadoria foi vendida a outro cliente e não existe, resolva a outra venda.',
      status: 'open', priority: 'alta', source: 'estoque', ownerId: input.cancelledBy ?? sales[0]?.owner ?? SALE_RETURN_UNDO_ACTOR, returnId, ...(input.fiscalDocumentId === undefined ? {} : { fiscalDocumentId: input.fiscalDocumentId }),
      saleIds: sales.map((sale) => sale.id), lines,
    };
    await tx.execute(sql`
      INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
      VALUES (${taskId(scope, returnId)}::uuid, ${scope.tenantId}, ${scope.companyId}, 'tasks', ${JSON.stringify(data)}::jsonb, ${SALE_RETURN_UNDO_ACTOR}, ${SALE_RETURN_UNDO_ACTOR}, ${now}, ${now})
      ON CONFLICT (id) DO NOTHING`);
    await this.deps.audit({ action: 'inventory.sale_return.undo_pending', resource: 'inventory_stock_movements', recordId: returnId, scope: { tenantId: scope.tenantId, companyId: scope.companyId },
      summary: `Devolução ${words.short} sem baixa de estoque: ${lines.length} produto(s) da venda ${numbers} esperam a decisão de uma pessoa`.slice(0, 500),
      after: { ...(input.fiscalDocumentId === undefined ? { returnId } : { fiscalDocumentId: input.fiscalDocumentId }), cancelledBy: input.cancelledBy, lines: lines.map(({ productId, neededMilli, availableMilli, code }) => ({ productId, neededMilli, availableMilli, code })) } }, tx);
  }
}

const WORDS = {
  nota: { short: 'cancelada', subject: 'nota de devolução', reason: 'Nota de devolução cancelada: a mercadoria que tinha voltado sai de novo' },
  guardada: { short: 'desfeita', subject: 'devolução guardada', reason: 'Devolução guardada desfeita: a mercadoria que tinha voltado sai de novo' },
} as const;

function requestOf(returnId: string, back: Back, reason: string): StockMovementRequest {
  return { kind: 'sale_output', productId: back.productId, locationId: back.locationId, lotId: back.lotId, qtyMilli: back.qtyMilli, reversesMovementId: back.id,
    origin: { kind: SALES_INVENTORY_ORIGIN_KIND, id: back.saleId, lineId: back.id }, effectKey: `${SALE_RETURN_UNDO_EFFECT}:${returnId}:${back.id}`,
    reason };
}

/** Uma tarefa por devolução: o id sai dela. */
function taskId(scope: InventoryScope, returnId: string): string {
  const hex = createHash('sha256').update(JSON.stringify(['sale-return-undo', scope.tenantId, scope.companyId, returnId])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
