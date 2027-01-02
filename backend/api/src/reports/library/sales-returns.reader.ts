import { sql } from 'drizzle-orm';

import { NO_CLIENT_KEY, NO_SELLER_KEY, periodKeyLabel, posClientLabels, posSellerLabel, salesLabels } from './sales-channel.aggregates.js';
import { POS_MIRROR_ORIGIN, notPosMirror, rowsOf, safeInt, unitFilter } from './sales-channel.sql.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { SalesScope } from '../../sales/sales.types.js';
import type { ChannelGrouping } from './sales-channel.aggregates.js';

/*
 * FIX-REV-A (achado M3; R-F6-61): devoluções de VENDA confirmadas no período. Só lê, no `tx` do relatório.
 *
 * Onde a devolução fica gravada: a nota de devolução autorizada (`fiscal_documents`, origem `devolucao`) lança no financeiro, no dia do
 * fato (`finance/returns/return.service.ts`): abatimento do título aberto (baixa sem caixa, fonte `devolucao`) e, no que passar do aberto,
 * crédito do cliente (título a pagar de origem `nota_fiscal`). As duas partes entram na DRE por competência, com sinal negativo: é essa
 * linha do razão que se soma aqui, pelo mesmo dia da DRE. Ela não mexe no estoque.
 *
 * De qual venda é: nota de devolução → nota original (`referenced_document_id`) → a venda da nota (`fiscal_document_origins` ou a origem
 * dela). Venda do caixa vai para o canal PDV, mesmo quando a nota saiu do espelho em Vendas. Sem dupla dedução: venda cancelada já está
 * fora do faturamento, então a devolução dela também fica; o estorno do caixa é cancelamento, não devolução.
 *
 * R27 DIN-1: a nota de devolução cancelada é desfeita no financeiro no dia do cancelamento (abatimento estornado, crédito cancelado ou, se já
 * usado em parte, o resto abatido). São linhas do mesmo razão com o sinal contrário: o mês da devolução não muda.
 *
 * R27-B6: a devolução desconta o mesmo que a venda somou. O imposto cobrado volta ao cliente, mas nunca foi faturamento: fica de fora. Só o IPI
 * e o ICMS-ST da nota de uma venda que não os separou continuam no valor.
 *
 * Conferência: a mesma soma pelas notas de devolução, no dia em que o financeiro lançou cada uma (`postedNotes`) (o que o cliente recebe de volta, com o imposto pelo cálculo gravado da nota) e, nas canceladas, pelos eventos contábeis do que foi desfeito,
 * sem passar pelo razão do financeiro.
 */

export interface SalesReturnsQuery {
  scope: SalesScope;
  period: { from: string; to: string };
  grouping: ChannelGrouping;
  /** Canal pedido e visível; "só os seus" e unidades com as mesmas regras do faturamento de cada canal. */
  sales: { ownerId: string | null } | null;
  pos: { ownerId: string | null; businessUnitIds: readonly string[]; complete: boolean } | null;
}

export interface SalesReturnGroup { channel: 'vendas' | 'pdv'; key: string; label: string; cents: number }
export interface SalesReturnsFacts {
  salesCents: number;
  posCents: number;
  /** Por dia, mês, vendedor ou cliente. Por canal e por item não há linha (a devolução não guarda valor por item aqui). */
  groups: SalesReturnGroup[];
  /** Conferência: Σ das notas de devolução do período, com o mesmo recorte. */
  notesCents: number;
}

const ID = sql.raw("'^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'");
const uuidOf = (value: SQL): SQL => sql`(CASE WHEN ${value} ~ ${ID} THEN pg_catalog.lower(${value})::uuid END)`;

/** O tributo da linha do razão ou do evento, pela categoria (`c`). */
const TAX_OF = sql`CASE WHEN c.system_key IN ('cbs_ibs_cobrados', 'cbs_ibs_recolhidos') THEN 'cbs_ibs' WHEN c.system_key IN ('ipi_st_cobrados', 'ipi_st_recolhidos') THEN 'ipi_st' END`;

/** Linhas (nota, dia, tributo, valor) do financeiro: as que a DRE por competência deduz, no período ou de certas notas (`notes`: consulta de uma coluna de texto) em qualquer data. */
export function ledgerLines(scope: SalesScope, which: { from: string; to: string } | { notes: SQL }): SQL {
  const of = (note: SQL): SQL => 'notes' in which ? sql`${note} IN (${which.notes})` : sql`e.entry_date BETWEEN ${which.from}::date AND ${which.to}::date`;
  const entry = sql`e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.basis = 'competencia'`;
  return sql`
    SELECT st.source_ref AS note_ref, e.entry_date AS day, ${TAX_OF} AS tax, -e.amount_cents AS cents
      FROM public.fin_settlements AS st JOIN public.fin_ledger_entries AS e ON e.settlement_id = st.id
      JOIN public.fin_documents AS d ON d.id = e.document_id AND d.tenant_id = e.tenant_id AND d.company_id = e.company_id
      LEFT JOIN public.fin_categories AS c ON c.id = e.category_id AND c.tenant_id = e.tenant_id AND c.company_id = e.company_id
     WHERE st.tenant_id = ${scope.tenantId} AND st.company_id = ${scope.companyId} AND st.source = 'devolucao' AND (d.direction = 'receber' OR d.origin = 'nota_fiscal') AND ${entry} AND ${of(sql`st.source_ref`)}
    UNION ALL
    SELECT d.origin_ref, e.entry_date, ${TAX_OF}, -e.amount_cents
      FROM public.fin_documents AS d JOIN public.fin_ledger_entries AS e ON e.document_id = d.id
      LEFT JOIN public.fin_categories AS c ON c.id = e.category_id AND c.tenant_id = e.tenant_id AND c.company_id = e.company_id
     WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.origin = 'nota_fiscal' AND d.direction = 'pagar' AND e.settlement_id IS NULL AND ${entry} AND ${of(sql`d.origin_ref`)}`;
}

/**
 * Conferência: o dia em que o financeiro lançou cada nota de devolução (`note_ref`, `day`), de `from` em diante, sem passar pelas linhas do razão: o
 * evento contábil do abatimento e a competência do título do crédito. Com o mês fechado, é o dia do lançamento, e não o da nota.
 */
function postedNotes(scope: SalesScope, from: string): SQL {
  return sql`(SELECT p.note_ref, pg_catalog.min(p.day) AS day FROM (
      SELECT pg_catalog.lower(v.payload #>> '{refs,fiscalDocumentId}') AS note_ref, v.occurred_on AS day FROM public.accounting_events AS v
       WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId} AND v.source_domain = 'finance' AND v.event_type = 'finance.settlement.created' AND v.occurred_on >= ${from}::date
         AND v.payload #>> '{refs,origin}' = 'devolucao' AND v.payload ->> 'direction' = 'receber'
      UNION ALL
      SELECT pg_catalog.lower(d.origin_ref), d.competence_date FROM public.fin_documents AS d
       WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.origin = 'nota_fiscal' AND d.direction = 'pagar' AND d.competence_date >= ${from}::date) AS p
    GROUP BY 1)`;
}

/** Linhas (nota, dia, tributo, valor) das próprias notas de devolução, menos o que o cancelamento desfez (evento contábil do financeiro, no dia dele). */
function noteLines(scope: SalesScope, { from, to }: { from: string; to: string }): SQL {
  return sql`SELECT f.id::text AS note_ref, COALESCE(w.day, f.fact_date) AS day, part.tax, part.cents FROM public.fiscal_documents AS f
      LEFT JOIN ${postedNotes(scope, from)} AS w ON w.note_ref = f.id::text
      LEFT JOIN public.fiscal_tax_calculations AS k ON k.id = f.calculation_id AND k.tenant_id = f.tenant_key AND k.company_id = f.company_key
     CROSS JOIN LATERAL (SELECT COALESCE(pg_catalog.sum((t.line ->> 'amountCents')::bigint), 0)::bigint AS cents
        FROM pg_catalog.jsonb_array_elements(COALESCE(k.result -> 'items', '[]'::jsonb)) AS i(item) CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(COALESCE(i.item -> 'taxes', '[]'::jsonb)) AS t(line)
       WHERE t.line ->> 'taxKind' IN ('ipi', 'icms_st') AND (t.line ->> 'informative') IS DISTINCT FROM 'true') AS other
     CROSS JOIN LATERAL (VALUES (NULL::text, f.document_cents - other.cents), ('cbs_ibs', COALESCE(f.payable_cents, f.document_cents) - f.document_cents), ('ipi_st', other.cents)) AS part(tax, cents)
     WHERE f.tenant_key = ${scope.tenantId} AND f.company_key = ${scope.companyId} AND f.origin_kind = 'devolucao' AND f.environment <> 'homologacao'
       AND f.canonical_status IN ('autorizada', 'cancelamento_pendente', 'cancelada') AND COALESCE(w.day, f.fact_date) BETWEEN ${from}::date AND ${to}::date
    UNION ALL
    SELECT note.id::text, undone.day, undone.tax, -undone.cents
      FROM (SELECT COALESCE(v.payload #>> '{refs,fiscalDocumentId}', t.origin_ref) AS note_ref, v.occurred_on AS day, ${TAX_OF} AS tax, (line.item ->> 'amountCents')::bigint AS cents
              FROM public.accounting_events AS v
             CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(v.payload -> 'lines') AS line(item)
              LEFT JOIN public.fin_documents AS t ON v.event_type = 'finance.installment.cancelled' AND t.id = (v.payload #>> '{refs,documentId}')::uuid
               AND t.tenant_id = v.tenant_id AND t.company_id = v.company_id AND t.origin = 'nota_fiscal' AND t.direction = 'pagar'
              LEFT JOIN public.fin_categories AS c ON c.id::text = pg_catalog.lower(line.item ->> 'categoryId') AND c.tenant_id = v.tenant_id AND c.company_id = v.company_id
             WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId} AND v.source_domain = 'finance' AND v.occurred_on BETWEEN ${from}::date AND ${to}::date
               AND line.item ->> 'basis' = 'competencia'
               AND (v.event_type = 'finance.installment.cancelled'
                 OR (v.payload #>> '{refs,origin}' = 'devolucao' AND (v.event_type = 'finance.settlement.reversed' OR (v.event_type = 'finance.settlement.created' AND v.payload ->> 'direction' = 'pagar'))))
           ) AS undone
      JOIN public.fiscal_documents AS note ON note.id::text = undone.note_ref AND note.tenant_key = ${scope.tenantId} AND note.company_key = ${scope.companyId}
     WHERE note.origin_kind = 'devolucao' AND note.environment <> 'homologacao' AND note.canonical_status = 'cancelada'`;
}

/**
 * Cada linha com a venda dela (`s` = Vendas, `p` = caixa, `r` = turno), já no recorte de quem vê.
 * F6-H2: cada chave calculada (texto → uuid) sai de uma subconsulta com `OFFSET 0`, ANTES de ser comparada. Com RLS, o Postgres não leva
 * função de texto para dentro do índice: com a conta escrita na junção, ele varria as vendas de todas as empresas.
 */
export function resolved(lines: SQL, query: SalesReturnsQuery): SQL {
  const { scope, sales, pos } = query;
  const posRules = pos === null ? sql`FALSE` : sql`(p.id IS NOT NULL OR ${pos.complete}) AND (p.id IS NULL OR (p.status = 'concluida' AND p.deleted_at IS NULL AND ${unitFilter(sql`p.business_unit_id`, pos)}))
    ${pos.ownerId === null ? sql`` : sql` AND r.created_by = ${pos.ownerId}`}`;
  const salesRules = sales === null ? sql`FALSE` : sql`s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL${sales.ownerId === null ? sql`` : sql` AND s.owner_id = ${sales.ownerId}`}`;
  return sql`(SELECT ${uuidOf(sql`raw.note_ref`)} AS note_id, raw.day, raw.tax, raw.cents FROM (${lines}) AS raw OFFSET 0) AS line
      JOIN public.fiscal_documents AS n ON n.id = line.note_id AND n.tenant_key = ${scope.tenantId} AND n.company_key = ${scope.companyId} AND n.origin_kind = 'devolucao'
      JOIN public.fiscal_documents AS o ON o.id = n.referenced_document_id AND o.tenant_id = n.tenant_id AND o.company_id = n.company_id
      LEFT JOIN public.fiscal_document_origins AS fo ON fo.fiscal_document_id = o.id AND fo.tenant_id = o.tenant_id AND fo.company_id = o.company_id
     CROSS JOIN LATERAL (SELECT COALESCE(fo.sales_document_id, CASE WHEN o.origin_kind = 'venda' THEN ${uuidOf(sql`o.origin_id`)} END) AS id OFFSET 0) AS sold
      LEFT JOIN public.sales_documents AS s ON s.id = sold.id
       AND s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId}
     CROSS JOIN LATERAL (SELECT COALESCE(fo.pos_sale_id, CASE WHEN o.origin_kind = 'pdv' THEN ${uuidOf(sql`o.origin_id`)} END,
       CASE WHEN s.origin = ${POS_MIRROR_ORIGIN} THEN ${uuidOf(sql`substring(s.internal_notes from '"pdvSaleId"\\s*:\\s*"([0-9a-fA-F-]{36})"')`)} END) AS sale_id OFFSET 0) AS k
     CROSS JOIN LATERAL (SELECT (k.sale_id IS NOT NULL OR NOT ${notPosMirror('s')} OR o.origin_kind = 'pdv') IS TRUE AS yes) AS from_pos
      LEFT JOIN public.pos_sales AS p ON p.id = k.sale_id AND p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId}
      LEFT JOIN public.pos_cash_registers AS r ON r.id = p.register_id AND r.tenant_id = p.tenant_id AND r.company_id = p.company_id
     WHERE (line.tax IS NULL OR (line.tax = 'ipi_st' AND COALESCE(s.taxes_on_top_cents, 0) = 0 AND NOT EXISTS (SELECT 1 FROM public.fin_documents AS extra
           WHERE extra.tenant_id = ${scope.tenantId} AND extra.company_id = ${scope.companyId} AND extra.idempotency_key = 'venda-tributos:' || s.id::text AND extra.status = 'ativo')))
       AND CASE WHEN from_pos.yes THEN ${posRules} ELSE ${salesRules} END`;
}

export async function postgresSalesReturns(tx: DatabaseTransaction, query: SalesReturnsQuery): Promise<SalesReturnsFacts> {
  const { scope, period, grouping } = query;
  const key = grouping === 'dia' ? sql`line.day::text` : grouping === 'mes' ? sql`pg_catalog.left(line.day::text, 7)`
    : grouping === 'vendedor' ? sql`CASE WHEN from_pos.yes THEN r.created_by ELSE s.salesperson_id::text END`
      : grouping === 'cliente' ? sql`CASE WHEN from_pos.yes THEN p.client_id ELSE s.party_id::text END` : sql`''`;
  const rows = rowsOf(await tx.execute(sql`
    SELECT from_pos.yes AS pos, ${key} AS key, pg_catalog.sum(line.cents)::text AS cents,
           (pg_catalog.array_agg(r.operator ORDER BY p.created_at DESC NULLS LAST, p.id DESC))[1] AS operator
      FROM ${resolved(ledgerLines(scope, period), query)} GROUP BY 1, 2`));
  const [notes] = rowsOf(await tx.execute(sql`SELECT COALESCE(pg_catalog.sum(line.cents), 0)::text AS cents FROM ${resolved(noteLines(scope, period), query)}`));

  const found = rows.map((row) => ({ pos: row.pos === true, key: typeof row.key === 'string' ? row.key : null, cents: safeInt(row.cents, 'returns'), operator: typeof row.operator === 'string' ? row.operator : null }));
  const total = (pos: boolean) => found.filter((row) => row.pos === pos).reduce((sum, row) => sum + row.cents, 0);
  const facts = { salesCents: total(false), posCents: total(true), notesCents: safeInt(notes?.cents ?? '0', 'return_notes') };
  if (grouping === 'canal' || grouping === 'item' || found.length === 0) return { ...facts, groups: [] };

  const people = grouping === 'vendedor' || grouping === 'cliente';
  const inSales = people ? await salesLabels(tx, scope, grouping, found.filter((row) => !row.pos).map((row) => row.key ?? NO_SELLER_KEY)) : null;
  const inPos = grouping === 'cliente' ? await posClientLabels(tx, scope, found.filter((row) => row.pos).map((row) => row.key)) : null;
  const groups = found.map((row): SalesReturnGroup => {
    const empty = grouping === 'cliente' ? NO_CLIENT_KEY : NO_SELLER_KEY;
    const id = row.key ?? empty;
    const label = !people ? periodKeyLabel(id) : !row.pos ? inSales!.get(id)! : inPos ? inPos.get(row.key)! : posSellerLabel(row.key, row.operator);
    return { channel: row.pos ? 'pdv' : 'vendas', key: id, label, cents: row.cents };
  });
  return { ...facts, groups };
}
