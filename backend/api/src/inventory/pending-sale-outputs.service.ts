import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { numericToQtyMilli, parseQuantityMachine } from '../../../shared/src/quantity.js';
import { companyTimeZoneSql } from '../companies/business-time-zone.js';
import { heldReturnStands } from '../fiscal/events/returns/live-return.query.js';
import { LIVE_FISCAL_STATUSES } from '../fiscal/issuance/state-machine.js';
import { ofSale } from '../sales/sales-fiscal-view.js';
import { InventoryLedgerError } from './ledger/index.js';
import { SALES_INVENTORY_ORIGIN_KIND, SalesInventoryError } from './sales-inventory.adapter.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { SalesDocument } from '../../../shared/src/sales.js';
import type { SalesStore } from '../sales/sales.service.js';
import type { InventoryScope } from './ledger/index.js';
import type { SaleOutputLine, SalesInventoryAdapter } from './sales-inventory.adapter.js';

/**
 * PEND-278 e PEND-328: vendas que ficaram sem a baixa de estoque: as nascidas de orçamento do caixa e as geradas por contrato recorrente, antigas
 * (quando o contrato não mexia no estoque) ou sem saldo no dia da cobrança. Nada é automático: a pessoa vê a lista, confere e completa
 * uma venda por vez. A baixa sai hoje, com a data da venda no motivo (o razão não aceita data passada), e por isso mês fechado nunca muda.
 *
 * Por produto, a pessoa escolhe entre tirar do estoque e não mexer. O padrão é tirar, menos quando a mercadoria já deve ter saído do saldo por
 * outro caminho: contagem, saldo inicial ou acerto manual depois da venda, ou venda toda devolvida.
 */
/** `on`: o dia, no fuso da empresa. */
export type StockCorrection = { kind: 'contagem' | 'ajuste' | 'saldo_inicial'; on: string };
export type PendingSaleOutputLine = Omit<SaleOutputLine, 'saleLineIds'> & {
  /** O último acerto do saldo depois da venda. */
  correction: StockCorrection | null;
  /** Devolvido pelo cliente, com nota. A devolução não mexe no estoque: a entrada é lançada à parte. */
  returned: 'tudo' | 'parte' | null;
  takesByDefault: boolean;
  /** Em mãos no depósito padrão de venda. */
  onHandMilli: number;
};
export type PendingSaleOutput = {
  saleId: string; number: number; issueDate: string; customerName: string;
  /** De onde a venda nasceu. */
  source: 'orcamento_do_caixa' | 'contrato';
  lines: PendingSaleOutputLine[];
  /** Por que não dá para completar agora (produto fora do catálogo, kit sem componente, contagem em andamento). */
  problem: string | null;
  previewHash: string;
};
export type PendingSaleOutputsPreview = { items: PendingSaleOutput[]; /** Há mais vendas para ler: peça a página depois desta venda. */ next: string | null };
export type PendingSaleOutputChoice = { productId: string; takeFromStock: boolean };

export type SaleStockFacts = {
  corrections: ReadonlyMap<string, StockCorrection>;
  /** Quantidade devolvida por linha da venda. */
  returnedByLine: ReadonlyMap<string, number>;
  /** Produtos em contagem ainda não aprovada; `all` = o depósito inteiro. */
  counting: ReadonlySet<string> | 'all';
  onHand: ReadonlyMap<string, number>;
};

export interface PendingSaleOutputsBackend<Tx = unknown> {
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Vendas sem a baixa, da mais antiga para a mais nova; `after` = a última já lida. */
  candidates(tx: Tx, scope: InventoryScope, page: { after: string | null; limit: number }): Promise<string[]>;
  /** Trava a venda e diz se ela continua confirmada e sem a baixa. */
  lockCandidate(tx: Tx, scope: InventoryScope, saleId: string): Promise<boolean>;
  sale(scope: InventoryScope, saleId: string): Promise<SalesDocument | null>;
  customerName(tx: Tx, scope: InventoryScope, partyId: string): Promise<string | null>;
  /** O que aconteceu com os produtos no depósito padrão de venda depois da venda, e o saldo de agora. */
  stockFacts(tx: Tx, scope: InventoryScope, saleId: string, productIds: readonly string[]): Promise<SaleStockFacts>;
  /** Anota no histórico da venda; é o que a tira da lista, mesmo quando nada saiu do estoque. `kept`: `<linha da venda>:<produto>` do que não foi mexido. */
  markCompleted(tx: Tx, scope: InventoryScope, mark: { saleId: string; actorId: string; reason: string; kept: readonly string[] }): Promise<void>;
}

export type PendingSaleOutputsContext = { scope: InventoryScope; actorId: string; audit(event: AuditEvent, transaction: DatabaseTransaction | undefined): Promise<void> };

/** Vendas lidas por vez. */
export const PENDING_SALE_OUTPUTS_BATCH = 50;

const stale = (message = 'A venda ou o estoque mudou depois da lista. Nada foi baixado: abra a lista de novo e confira.') => new InventoryLedgerError('INVENTORY_PREVIEW_STALE', message);
const isExplained = (error: unknown): error is InventoryLedgerError | SalesInventoryError => error instanceof InventoryLedgerError || error instanceof SalesInventoryError;

export class PendingSaleOutputsService<Tx = unknown> {
  constructor(private readonly backend: PendingSaleOutputsBackend<Tx>, private readonly inventory: Pick<SalesInventoryAdapter<Tx>, 'outputOf' | 'completeOutput'>) {}

  async preview(scope: InventoryScope, after: string | null): Promise<PendingSaleOutputsPreview> {
    const ids = await this.backend.transaction(scope, (tx) => this.backend.candidates(tx, scope, { after, limit: PENDING_SALE_OUTPUTS_BATCH }));
    const items: PendingSaleOutput[] = [];
    for (const saleId of ids) {
      const sale = await this.backend.sale(scope, saleId);
      if (!sale) continue;
      const row = await this.backend.transaction(scope, async (tx) => {
        const customerName = await this.backend.customerName(tx, scope, sale.partyId) ?? 'Cliente removido';
        const base = { saleId, number: sale.number, issueDate: sale.issueDate, customerName, source: sale.origin === 'contrato' ? 'contrato' as const : 'orcamento_do_caixa' as const };
        try {
          const lines = await this.linesOf(tx, scope, sale);
          return { ...base, lines, problem: null, previewHash: hashOf(scope, saleId, lines) };
        } catch (error) {
          if (!isExplained(error)) throw error;
          return { ...base, lines: [], problem: error.message, previewHash: hashOf(scope, saleId, []) };
        }
      });
      // Só serviço: não há o que baixar.
      if (row.problem !== null || row.lines.length > 0) items.push(row);
    }
    return { items, next: ids.length === PENDING_SALE_OUTPUTS_BATCH ? ids.at(-1)! : null };
  }

  /** Completa UMA venda, numa transação. Mudou desde a prévia → 409; sem saldo do que ia sair → 409 e nada é gravado. */
  async complete(context: PendingSaleOutputsContext, saleId: string, previewHash: string, choices: readonly PendingSaleOutputChoice[]): Promise<{ saleId: string; taken: number; kept: number }> {
    const { scope, actorId } = context;
    const sale = await this.backend.sale(scope, saleId);
    if (!sale) throw stale();
    return this.backend.transaction(scope, async (tx) => {
      // Outra pessoa pode ter completado ou cancelado a venda depois da leitura.
      if (!(await this.backend.lockCandidate(tx, scope, saleId))) throw stale();
      const lines = await this.linesOf(tx, scope, sale);
      const chosen = new Map(choices.map((choice) => [choice.productId.toLowerCase(), choice.takeFromStock]));
      if (lines.length === 0 || hashOf(scope, saleId, lines) !== previewHash || choices.length !== lines.length || lines.some((line) => !chosen.has(line.productId))) throw stale();
      const skip = new Set(lines.filter((line) => !chosen.get(line.productId)).map((line) => line.productId));
      const [taken, kept] = [lines.length - skip.size, skip.size];
      if (taken > 0) {
        const [year, month, day] = sale.issueDate.split('-');
        await this.inventory.completeOutput(tx, sale, { actorId, skip, reason: `Venda nº ${sale.number} de ${day}/${month}/${year}: baixa de estoque completada depois` });
        // Com o estoque já preso por esta baixa: uma contagem aberta ou aprovada enquanto ela esperava também conta.
        if (hashOf(scope, saleId, await this.linesOf(tx, scope, sale)) !== previewHash) throw stale();
      }
      // A margem precisa saber o que o kit pedia e ninguém baixou, mesmo que a composição dele mude depois.
      const untouched = (await this.inventory.outputOf(tx, sale)).filter((line) => skip.has(line.productId)).flatMap((line) => line.saleLineIds.map((lineId) => `${lineId}:${line.productId}`));
      await this.backend.markCompleted(tx, scope, { saleId, actorId, kept: [...new Set(untouched)], reason: `Estoque completado depois da venda: ${taken} produto(s) com baixa e ${kept} sem mexer no saldo.` });
      await context.audit({ action: 'inventory.pending_sale_output.complete', resource: 'sales_documents', summary: `Estoque completado na venda nº ${sale.number}`,
        after: { saleId, lines: lines.map((line) => ({ ...line, takeFromStock: !skip.has(line.productId) })) }, scope: { tenantId: scope.tenantId, companyId: scope.companyId } }, this.backend.auditTransaction(tx));
      return { saleId, taken, kept };
    });
  }

  private async linesOf(tx: Tx, scope: InventoryScope, sale: SalesDocument): Promise<PendingSaleOutputLine[]> {
    const lines = await this.inventory.outputOf(tx, sale);
    if (lines.length === 0) return [];
    const facts = await this.backend.stockFacts(tx, scope, sale.id, lines.map((line) => line.productId));
    // A contagem compara o contado com o saldo daquele instante: uma baixa no meio dela seria descontada de novo na aprovação.
    const { counting } = facts;
    const held = lines.filter((line) => counting === 'all' || counting.has(line.productId));
    if (held.length > 0) {
      throw stale(`Há uma contagem de estoque em andamento com: ${held.map((line) => line.productName).join(', ')}. Aprove ou cancele a contagem antes de completar esta venda.`);
    }
    const quantities = new Map(sale.items.map((item) => [item.id, item.quantity]));
    return lines.map(({ saleLineIds, ...line }) => {
      const back = saleLineIds.map((id) => facts.returnedByLine.get(id) ?? 0);
      const returned = back.every((qty, index) => qty >= parseQuantityMachine(quantities.get(saleLineIds[index]!)!)) ? 'tudo' as const : back.some((qty) => qty > 0) ? 'parte' as const : null;
      const correction = facts.corrections.get(line.productId) ?? null;
      return { ...line, correction, returned, takesByDefault: correction === null && returned !== 'tudo', onHandMilli: facts.onHand.get(line.productId) ?? 0 };
    });
  }
}

/** O saldo fica de fora: outra venda do mesmo produto não invalida a escolha, e o razão já recusa o que não couber. */
function hashOf(scope: InventoryScope, saleId: string, lines: readonly PendingSaleOutputLine[]): string {
  return createHash('sha256').update(JSON.stringify([scope.tenantId, scope.companyId, saleId,
    lines.map((line) => [line.productId, line.qtyMilli, line.correction?.kind ?? null, line.correction?.on ?? null, line.returned])])).digest('hex');
}

const live = sql.raw(`ARRAY[${LIVE_FISCAL_STATUSES.map((status) => `'${status}'`).join(', ')}]::text[]`);

export function postgresPendingSaleOutputsBackend(database: DatabaseService, store: SalesStore<DatabaseTransaction>): PendingSaleOutputsBackend<DatabaseTransaction> {
  /**
   * Origem "caixa" com documento de origem: nasceu de orçamento em Vendas. A venda que o caixa finaliza não tem documento de origem e já baixou lá
   * (a marca nas observações internas é a segunda conferência). Origem "contrato": gerada pela cobrança recorrente. Venda só de serviço não entra.
   * Completada = evento da venda que não muda o estado.
   */
  const eligible = (scope: InventoryScope) => sql`s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL
    AND NOT s.is_demo AND (s.origin = 'contrato' OR (s.origin = 'pdv' AND s.source_document_id IS NOT NULL AND COALESCE(s.internal_notes, '') NOT LIKE '%"pdvSaleId"%'))
    AND EXISTS (SELECT 1 FROM public.sales_document_items AS i LEFT JOIN public.catalog_items AS c ON c.tenant_id = i.tenant_id AND c.company_id = i.company_id AND c.id = i.item_id
                 WHERE i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.document_id = s.id AND c.type IS DISTINCT FROM 'servico')
    AND NOT EXISTS (SELECT 1 FROM public.inventory_stock_movements AS m WHERE m.tenant_id = s.tenant_id AND m.company_id = s.company_id
                     AND m.origin_kind = ${SALES_INVENTORY_ORIGIN_KIND} AND m.origin_id = s.id::text AND m.movement_type = 'sale_output')
    AND NOT EXISTS (SELECT 1 FROM public.sales_document_events AS e WHERE e.tenant_id = s.tenant_id AND e.company_id = s.company_id AND e.document_id = s.id
                     AND e.from_status = 'confirmada' AND e.to_status = 'confirmada')`;
  const rowsOf = async <T>(tx: DatabaseTransaction, query: ReturnType<typeof sql>): Promise<T[]> => (await tx.execute(query)).rows as T[];
  return {
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
    async candidates(tx, scope, page) {
      const rows = await rowsOf<{ id: string }>(tx, sql`SELECT s.id::text AS id FROM public.sales_documents AS s
        WHERE ${eligible(scope)}
          AND (${page.after}::uuid IS NULL OR (s.issue_date, s.id) > (SELECT a.issue_date, a.id FROM public.sales_documents AS a
                WHERE a.tenant_id = s.tenant_id AND a.company_id = s.company_id AND a.id = ${page.after}::uuid))
        ORDER BY s.issue_date, s.id LIMIT ${page.limit}`);
      return rows.map((row) => row.id);
    },
    async lockCandidate(tx, scope, saleId) {
      // A conferência vem num comando à parte: no mesmo, quem esperou a trava decidiria com o que leu antes de esperar.
      await tx.execute(sql`SELECT 1 FROM public.sales_documents
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${saleId}::uuid FOR UPDATE`);
      return (await rowsOf(tx, sql`SELECT 1 FROM public.sales_documents AS s WHERE ${eligible(scope)} AND s.id = ${saleId}::uuid`)).length === 1;
    },
    sale: (scope, saleId) => store.repository.get(scope, saleId),
    async customerName(tx, scope, partyId) {
      const [row] = await rowsOf<{ name: string }>(tx, sql`SELECT name FROM public.parties
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${partyId}::uuid AND deleted_at IS NULL`);
      return row?.name ?? null;
    },
    async stockFacts(tx, scope, saleId, productIds) {
      const ids = sql`${`{${productIds.join(',')}}`}::uuid[]`;
      const zone = companyTimeZoneSql(scope);
      const depot = sql`(SELECT id FROM public.inventory_locations WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND is_default_for_sales AND business_unit_id IS NULL)`;
      /*
       * Vale o acerto de um dia depois da venda. No próprio dia, só não vale o que a empresa fez antes de lançar a venda. Movimento desfeito e o que
       * o desfez não contam; movimento antigo não tem depósito e vale para a empresa.
       */
      const corrections = await rowsOf<{ product_id: string; kind: StockCorrection['kind']; day: string }>(tx, sql`
        WITH venda AS (SELECT issue_date, created_at, (created_at AT TIME ZONE ${zone})::date AS created_day FROM public.sales_documents
                        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${saleId}::uuid),
             acertos AS (
               SELECT i.id, i.product_id, 'contagem' AS kind, i.counted_at AS at FROM public.inventory_count_items AS i
                 JOIN public.inventory_counts AS c ON c.tenant_id = i.tenant_id AND c.company_id = i.company_id AND c.id = i.count_id
                WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.product_id = ANY(${ids}) AND i.counted_at IS NOT NULL
                  AND c.status = 'aprovada' AND c.location_id IN ${depot}
               UNION ALL
               SELECT m.id, m.product_id, CASE m.movement_type WHEN 'opening_balance' THEN 'saldo_inicial' ELSE 'ajuste' END, m.created_at FROM public.inventory_stock_movements AS m
                WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.product_id = ANY(${ids})
                  AND m.movement_type IN ('opening_balance', 'adjustment', 'output') AND (m.location_id IS NULL OR m.location_id IN ${depot}) AND m.reverses_movement_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM public.inventory_stock_movements AS r WHERE r.tenant_id = m.tenant_id AND r.company_id = m.company_id AND r.reverses_movement_id = m.id))
        SELECT DISTINCT ON (a.product_id) a.product_id::text AS product_id, a.kind, a.day::text AS day
          FROM (SELECT id, product_id, kind, at, (at AT TIME ZONE ${zone})::date AS day FROM acertos) AS a CROSS JOIN venda AS v
         WHERE a.day > v.issue_date OR (a.day = v.issue_date AND (a.at > v.created_at OR v.created_day > v.issue_date))
         ORDER BY a.product_id, a.at DESC, a.id`);
      const returned = await rowsOf<{ line_id: string; qty: string }>(tx, sql`
        SELECT line ->> 'itemId' AS line_id, trunc(sum((line ->> 'quantity')::numeric), 3)::text AS qty
          FROM public.fiscal_documents AS d
          JOIN public.fiscal_return_requests AS r ON r.tenant_id = d.tenant_id AND r.company_id = d.company_id AND r.original_document_id = d.id AND r.kind = 'devolucao'
          CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(r.lines) AS line
         WHERE ${ofSale(scope, saleId)}
           AND (${heldReturnStands} OR EXISTS (SELECT 1 FROM public.fiscal_documents AS f WHERE f.tenant_id = r.tenant_id AND f.company_id = r.company_id AND f.model_version = 2
                        AND f.origin_kind = 'devolucao' AND f.origin_id = r.id::text AND f.canonical_status = ANY (${live})))
         GROUP BY 1`);
      const counts = await rowsOf<{ product_ids: string[] | null }>(tx, sql`SELECT product_ids::text[] AS product_ids FROM public.inventory_counts
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND status IN ('aberta', 'contando', 'em_revisao') AND location_id IN ${depot}`);
      const balances = await rowsOf<{ product_id: string; on_hand: string }>(tx, sql`SELECT product_id::text AS product_id, sum(on_hand)::text AS on_hand FROM public.inventory_location_balances
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND product_id = ANY(${ids}) AND location_id IN ${depot} GROUP BY product_id`);
      return {
        corrections: new Map(corrections.map((row) => [row.product_id, { kind: row.kind, on: row.day }])),
        returnedByLine: new Map(returned.map((row) => [row.line_id, numericToQtyMilli(row.qty)])),
        counting: counts.some((count) => count.product_ids === null) ? 'all' : new Set(counts.flatMap((count) => count.product_ids ?? [])),
        onHand: new Map(balances.map((row) => [row.product_id, numericToQtyMilli(row.on_hand)])),
      };
    },
    async markCompleted(tx, scope, { saleId, actorId, reason, kept }) {
      await tx.execute(sql`INSERT INTO public.sales_document_events (tenant_id, company_id, document_id, from_status, to_status, reason, created_by, kept_lines)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${saleId}::uuid, 'confirmada', 'confirmada', ${reason}, ${actorId}, ${kept.length === 0 ? null : sql.param([...kept])}::text[])`);
    },
  };
}
