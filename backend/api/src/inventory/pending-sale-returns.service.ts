import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { numericToQtyMilli } from '../../../shared/src/quantity.js';
import { companyTimeZoneSql } from '../companies/business-time-zone.js';
import { heldReturnStands } from '../fiscal/events/returns/live-return.query.js';
import { InventoryLedgerError } from './ledger/index.js';
import { SALES_INVENTORY_ORIGIN_KIND } from './sales-inventory.adapter.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { SalesDocument } from '../../../shared/src/sales.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { SalesStore } from '../sales/sales.service.js';
import type { InventoryScope } from './ledger/index.js';
import type { ReturnedSaleLine, SaleReturnPart, SalesInventoryAdapter } from './sales-inventory.adapter.js';

/**
 * PEND-328: mercadoria devolvida pelo cliente, com nota de devolução autorizada ou com a devolução guardada à espera da nota, de venda que baixou estoque. A nota diz o que o cliente devolveu,
 * não se a mercadoria voltou inteira para a prateleira: a pessoa decide, por produto, entre voltar ao estoque e não mexer. O que volta entra hoje, no
 * depósito e no lote de onde saiu, pela parte exata do valor da saída; o CMV muda no mês de hoje e as margens no dia em que o financeiro lançou a
 * devolução. Nota cancelada depois: a mercadoria sai de novo (`SaleReturnUndoService`).
 *
 * O padrão é voltar, menos quando houve entrada manual, ajuste, saldo inicial ou contagem no dia da devolução ou depois: a mercadoria já deve estar no saldo.
 * Uma nota pode juntar várias vendas: a decisão é por devolução e venda.
 */
export type PendingSaleReturnLine = {
  productId: string; productName: string; qtyMilli: number;
  /** O último acerto do saldo do dia da devolução em diante. */
  correction: { kind: 'contagem' | 'ajuste' | 'saldo_inicial' | 'entrada'; on: string } | null;
  returnsByDefault: boolean;
  /** Em mãos em todos os depósitos. */
  onHandMilli: number;
};
export type PendingSaleReturn = { returnId: string; saleId: string; number: number; returnedOn: string; customerName: string; lines: PendingSaleReturnLine[]; problem: string | null; previewHash: string };
export type PendingSaleReturnKey = { returnId: string; saleId: string };
export type PendingSaleReturnsPreview = { items: PendingSaleReturn[]; next: PendingSaleReturnKey | null };
export type PendingSaleReturnChoice = { productId: string; putBack: boolean };

type ReturnFacts = { returnedOn: string; customerName: string; lines: ReturnedSaleLine[] };
type ProductFacts = { names: ReadonlyMap<string, string>; corrections: ReadonlyMap<string, NonNullable<PendingSaleReturnLine['correction']>>; counting: ReadonlySet<string>; onHand: ReadonlyMap<string, number> };

export interface PendingSaleReturnsBackend<Tx = unknown> {
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Devoluções sem decisão, da mais antiga para a mais nova; `after` = a última já lida. */
  candidates(tx: Tx, scope: InventoryScope, page: { after: PendingSaleReturnKey | null; limit: number }): Promise<PendingSaleReturnKey[]>;
  /** Trava a venda e diz se a devolução continua autorizada e sem decisão. */
  lockCandidate(tx: Tx, scope: InventoryScope, key: PendingSaleReturnKey): Promise<boolean>;
  sale(scope: InventoryScope, saleId: string): Promise<SalesDocument | null>;
  returnFacts(tx: Tx, scope: InventoryScope, key: PendingSaleReturnKey): Promise<ReturnFacts>;
  productFacts(tx: Tx, scope: InventoryScope, returnId: string, parts: readonly SaleReturnPart[]): Promise<ProductFacts>;
  /** Anota no histórico da venda; é o que tira a devolução da lista, mesmo quando nada voltou. */
  markDecided(tx: Tx, scope: InventoryScope, mark: PendingSaleReturnKey & { actorId: string; reason: string }): Promise<void>;
}

export type PendingSaleReturnsContext = { scope: InventoryScope; actorId: string; audit(event: AuditEvent, transaction: DatabaseTransaction | undefined): Promise<void> };

export const PENDING_SALE_RETURNS_BATCH = 50;

const stale = (message = 'A devolução ou o estoque mudou depois da lista. Nada foi gravado: abra a lista de novo e confira.') => new InventoryLedgerError('INVENTORY_PREVIEW_STALE', message);

export class PendingSaleReturnsService<Tx = unknown> {
  constructor(private readonly backend: PendingSaleReturnsBackend<Tx>, private readonly inventory: Pick<SalesInventoryAdapter<Tx>, 'returnOf' | 'completeReturn'>) {}

  async preview(scope: InventoryScope, after: PendingSaleReturnKey | null): Promise<PendingSaleReturnsPreview> {
    const keys = await this.backend.transaction(scope, (tx) => this.backend.candidates(tx, scope, { after, limit: PENDING_SALE_RETURNS_BATCH }));
    const items: PendingSaleReturn[] = [];
    for (const key of keys) {
      const sale = await this.backend.sale(scope, key.saleId);
      if (!sale) continue;
      const item = await this.backend.transaction(scope, async (tx) => {
        const { facts, lines, problem } = await this.read(tx, scope, sale, key);
        return { ...key, number: sale.number, returnedOn: facts.returnedOn, customerName: facts.customerName, lines, problem, previewHash: hashOf(scope, key, lines) };
      });
      // Só voltou serviço, ou produto que nunca saiu: não há o que decidir.
      if (item.lines.length > 0) items.push(item);
    }
    return { items, next: keys.length === PENDING_SALE_RETURNS_BATCH ? keys.at(-1)! : null };
  }

  /** Decide UMA devolução, numa transação. Mudou desde a prévia → 409 e nada é gravado. */
  async complete(context: PendingSaleReturnsContext, key: PendingSaleReturnKey, previewHash: string, choices: readonly PendingSaleReturnChoice[]): Promise<PendingSaleReturnKey & { returned: number; kept: number }> {
    const { scope, actorId } = context;
    const sale = await this.backend.sale(scope, key.saleId);
    if (!sale) throw stale();
    return this.backend.transaction(scope, async (tx) => {
      if (!(await this.backend.lockCandidate(tx, scope, key))) throw stale();
      const { facts, parts, lines, problem } = await this.read(tx, scope, sale, key);
      if (problem) throw stale(problem);
      const chosen = new Map(choices.map((choice) => [choice.productId.toLowerCase(), choice.putBack]));
      if (lines.length === 0 || hashOf(scope, key, lines) !== previewHash || choices.length !== lines.length || lines.some((line) => !chosen.has(line.productId))) throw stale();
      const back = lines.filter((line) => chosen.get(line.productId));
      if (back.length > 0) {
        const [year, month, day] = facts.returnedOn.split('-');
        await this.inventory.completeReturn(tx, sale, { actorId, returnId: key.returnId, parts: parts.filter((part) => chosen.get(part.productId)),
          reason: `Venda nº ${sale.number}: mercadoria devolvida pelo cliente em ${day}/${month}/${year}` });
        // Com o estoque já preso: uma contagem ou um acerto feito enquanto esta decisão esperava também conta.
        const now = await this.backend.productFacts(tx, scope, key.returnId, parts);
        if (hashOf(scope, key, linesOf(parts, now)) !== previewHash || now.counting.size > 0) throw stale();
      }
      const kept = lines.length - back.length;
      await this.backend.markDecided(tx, scope, { ...key, actorId, reason: `Devolução do cliente: ${back.length} produto(s) voltaram ao estoque e ${kept} sem mexer no saldo.` });
      await context.audit({ action: 'inventory.pending_sale_return.complete', resource: 'sales_documents', summary: `Devolução da venda nº ${sale.number} conferida no estoque`,
        after: { ...key, lines: lines.map((line) => ({ ...line, putBack: chosen.get(line.productId) === true })) }, scope: { tenantId: scope.tenantId, companyId: scope.companyId } }, this.backend.auditTransaction(tx));
      return { ...key, returned: back.length, kept };
    });
  }

  private async read(tx: Tx, scope: InventoryScope, sale: SalesDocument, key: PendingSaleReturnKey) {
    const facts = await this.backend.returnFacts(tx, scope, key);
    const parts = await this.inventory.returnOf(tx, sale, facts.lines);
    const products = await this.backend.productFacts(tx, scope, key.returnId, parts);
    const lines = linesOf(parts, products);
    const held = lines.filter((line) => products.counting.has(line.productId)).map((line) => line.productName);
    return { facts, parts, lines, problem: held.length > 0 ? `Há uma contagem de estoque em andamento com: ${held.join(', ')}. Aprove ou cancele a contagem antes de decidir esta devolução.` : null };
  }
}

function linesOf(parts: readonly SaleReturnPart[], facts: ProductFacts): PendingSaleReturnLine[] {
  const quantities = new Map<string, number>();
  for (const part of parts) quantities.set(part.productId, (quantities.get(part.productId) ?? 0) + part.qtyMilli);
  return [...quantities].map(([productId, qtyMilli]) => {
    const correction = facts.corrections.get(productId) ?? null;
    return { productId, productName: facts.names.get(productId) ?? 'Produto removido', qtyMilli, correction, returnsByDefault: correction === null, onHandMilli: facts.onHand.get(productId) ?? 0 };
  });
}

/** O saldo fica de fora: outra venda do mesmo produto não invalida a escolha. */
function hashOf(scope: InventoryScope, key: PendingSaleReturnKey, lines: readonly PendingSaleReturnLine[]): string {
  return createHash('sha256').update(JSON.stringify([scope.tenantId, scope.companyId, key.returnId, key.saleId,
    lines.map((line) => [line.productId, line.qtyMilli, line.correction?.kind ?? null, line.correction?.on ?? null])])).digest('hex');
}

export function postgresPendingSaleReturnsBackend(database: DatabaseService, store: SalesStore<DatabaseTransaction>): PendingSaleReturnsBackend<DatabaseTransaction> {
  /** O evento da decisão tem o id tirado da devolução e da venda: a chave primária garante uma decisão só. */
  const eventId = sql`pg_catalog.md5(r.id::text || ':' || s.id::text)::uuid`;
  /** Nota de devolução autorizada (ou devolução guardada, que ainda não tem nota) de uma nota nossa; os itens dela são as linhas da venda. */
  const authorized = sql`r.kind = 'devolucao' AND r.source = 'emitida' AND (${heldReturnStands} OR EXISTS (SELECT 1 FROM public.fiscal_documents AS f
      WHERE f.tenant_id = r.tenant_id AND f.company_id = r.company_id AND f.model_version = 2 AND f.origin_kind = 'devolucao' AND f.origin_id = r.id::text AND f.canonical_status = 'autorizada'))`;
  const saleLine = sql`CASE WHEN pg_catalog.pg_input_is_valid(line ->> 'itemId', 'uuid') THEN (line ->> 'itemId')::uuid END`;
  const eligible = (scope: InventoryScope) => sql`public.fiscal_return_requests AS r
      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(r.lines) AS line
      JOIN public.sales_document_items AS i ON i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.id = ${saleLine}
      JOIN public.sales_documents AS s ON s.tenant_id = i.tenant_id AND s.company_id = i.company_id AND s.id = i.document_id
     WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND ${authorized}
       AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL AND NOT s.is_demo
       AND EXISTS (SELECT 1 FROM public.inventory_stock_movements AS m WHERE m.tenant_id = s.tenant_id AND m.company_id = s.company_id
                    AND m.origin_kind = ${SALES_INVENTORY_ORIGIN_KIND} AND m.origin_id = s.id::text AND m.movement_type = 'sale_output')
       AND NOT EXISTS (SELECT 1 FROM public.sales_document_events AS e WHERE e.id = ${eventId})`;
  const rowsOf = async <T>(tx: DatabaseTransaction, query: ReturnType<typeof sql>): Promise<T[]> => (await tx.execute(query)).rows as T[];
  return {
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
    async candidates(tx, scope, { after, limit }) {
      const rows = await rowsOf<{ return_id: string; sale_id: string }>(tx, sql`SELECT r.id::text AS return_id, s.id::text AS sale_id FROM ${eligible(scope)}
          AND (${after?.returnId ?? null}::uuid IS NULL OR (r.created_at, r.id, s.id) > (SELECT a.created_at, a.id, ${after?.saleId ?? null}::uuid FROM public.fiscal_return_requests AS a
                WHERE a.tenant_id = r.tenant_id AND a.company_id = r.company_id AND a.id = ${after?.returnId ?? null}::uuid))
        GROUP BY r.created_at, r.id, s.id ORDER BY r.created_at, r.id, s.id LIMIT ${limit}`);
      return rows.map((row) => ({ returnId: row.return_id, saleId: row.sale_id }));
    },
    async lockCandidate(tx, scope, { returnId, saleId }) {
      // A conferência vem num comando à parte: no mesmo, quem esperou a trava decidiria com o que leu antes de esperar.
      await tx.execute(sql`SELECT 1 FROM public.sales_documents WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${saleId}::uuid FOR UPDATE`);
      return (await rowsOf(tx, sql`SELECT 1 FROM ${eligible(scope)} AND r.id = ${returnId}::uuid AND s.id = ${saleId}::uuid LIMIT 1`)).length === 1;
    },
    sale: (scope, saleId) => store.repository.get(scope, saleId),
    async returnFacts(tx, scope, { returnId, saleId }) {
      const [head] = await rowsOf<{ day: string; name: string | null }>(tx, sql`SELECT r.fact_date::text AS day,
          (SELECT p.name FROM public.sales_documents AS s JOIN public.parties AS p ON p.tenant_id = s.tenant_id AND p.company_id = s.company_id AND p.id = s.party_id AND p.deleted_at IS NULL
            WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.id = ${saleId}::uuid) AS name
        FROM public.fiscal_return_requests AS r WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND r.id = ${returnId}::uuid`);
      if (!head) throw stale();
      // `earlier`: o que notas de devolução anteriores já levaram da mesma linha, para a soma das partes fechar com o todo.
      const lines = await rowsOf<{ line_id: string; qty: string; earlier: string }>(tx, sql`
        SELECT line ->> 'itemId' AS line_id, trunc(COALESCE(sum((line ->> 'quantity')::numeric) FILTER (WHERE r.id = own.id), 0), 3)::text AS qty,
               trunc(COALESCE(sum((line ->> 'quantity')::numeric) FILTER (WHERE r.id <> own.id), 0), 3)::text AS earlier
          FROM public.fiscal_return_requests AS own
          JOIN public.fiscal_return_requests AS r ON r.tenant_id = own.tenant_id AND r.company_id = own.company_id AND (r.created_at, r.id) <= (own.created_at, own.id)
          CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(r.lines) AS line
          JOIN public.sales_document_items AS i ON i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.id = ${saleLine}
         WHERE own.tenant_id = ${scope.tenantId}::uuid AND own.company_id = ${scope.companyId}::uuid AND own.id = ${returnId}::uuid AND i.document_id = ${saleId}::uuid AND ${authorized}
         GROUP BY 1`);
      return { returnedOn: head.day, customerName: head.name ?? 'Cliente removido',
        lines: lines.map((row) => ({ lineId: row.line_id, qtyMilli: numericToQtyMilli(row.qty), earlierMilli: numericToQtyMilli(row.earlier) })) };
    },
    async productFacts(tx, scope, returnId, parts) {
      if (parts.length === 0) return { names: new Map(), corrections: new Map(), counting: new Set(), onHand: new Map() };
      const uuids = (values: readonly string[]) => sql`${`{${[...new Set(values)].join(',')}}`}::uuid[]`;
      const [ids, places] = [uuids(parts.map((part) => part.productId)), uuids(parts.map((part) => part.output.locationId))];
      const names = await rowsOf<{ id: string; name: string }>(tx, sql`
        SELECT id::text AS id, name FROM public.catalog_items WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ANY(${ids})
        UNION ALL SELECT v.id::text, c.name FROM public.catalog_item_variants AS v JOIN public.catalog_items AS c ON c.tenant_id = v.tenant_id AND c.company_id = v.company_id AND c.id = v.item_id
         WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId} AND v.id = ANY(${ids})`);
      const corrections = await rowsOf<{ product_id: string; kind: NonNullable<PendingSaleReturnLine['correction']>['kind']; day: string }>(tx, sql`
        WITH acertos AS (
          SELECT i.id, i.product_id, 'contagem' AS kind, i.counted_at AS at FROM public.inventory_count_items AS i
            JOIN public.inventory_counts AS c ON c.tenant_id = i.tenant_id AND c.company_id = i.company_id AND c.id = i.count_id
           WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.product_id = ANY(${ids}) AND i.counted_at IS NOT NULL AND c.status = 'aprovada'
          UNION ALL
          SELECT m.id, m.product_id, CASE m.movement_type WHEN 'opening_balance' THEN 'saldo_inicial' WHEN 'entry' THEN 'entrada' ELSE 'ajuste' END, m.created_at FROM public.inventory_stock_movements AS m
           WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.product_id = ANY(${ids})
             AND m.movement_type IN ('opening_balance', 'adjustment', 'entry') AND m.reverses_movement_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM public.inventory_stock_movements AS x WHERE x.tenant_id = m.tenant_id AND x.company_id = m.company_id AND x.reverses_movement_id = m.id)),
          datados AS (SELECT a.*, (a.at AT TIME ZONE ${companyTimeZoneSql(scope)})::date AS day FROM acertos AS a)
        SELECT DISTINCT ON (a.product_id) a.product_id::text AS product_id, a.kind, a.day::text AS day FROM datados AS a
         WHERE a.day >= (SELECT r.fact_date FROM public.fiscal_return_requests AS r WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND r.id = ${returnId}::uuid)
         ORDER BY a.product_id, a.at DESC, a.id`);
      const counting = await rowsOf<{ product_id: string }>(tx, sql`SELECT DISTINCT p.id::text AS product_id FROM unnest(${ids}) AS p(id)
          JOIN public.inventory_counts AS c ON c.product_ids IS NULL OR p.id = ANY(c.product_ids)
         WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.status IN ('aberta', 'contando', 'em_revisao') AND c.location_id = ANY(${places})`);
      const balances = await rowsOf<{ product_id: string; on_hand: string }>(tx, sql`SELECT product_id::text AS product_id, sum(on_hand)::text AS on_hand FROM public.inventory_location_balances
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND product_id = ANY(${ids}) GROUP BY product_id`);
      return { names: new Map(names.map((row) => [row.id, row.name])), corrections: new Map(corrections.map((row) => [row.product_id, { kind: row.kind, on: row.day }])),
        counting: new Set(counting.map((row) => row.product_id)), onHand: new Map(balances.map((row) => [row.product_id, numericToQtyMilli(row.on_hand)])) };
    },
    async markDecided(tx, scope, { returnId, saleId, actorId, reason }) {
      await tx.execute(sql`INSERT INTO public.sales_document_events (id, tenant_id, company_id, document_id, from_status, to_status, reason, created_by)
        VALUES (pg_catalog.md5(${returnId}::uuid::text || ':' || ${saleId}::uuid::text)::uuid, ${scope.tenantId}, ${scope.companyId}, ${saleId}::uuid, 'confirmada', 'confirmada', ${reason}, ${actorId})`);
    },
  };
}
