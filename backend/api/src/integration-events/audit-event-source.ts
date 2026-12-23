import { sql } from 'drizzle-orm';

import { WEBHOOK_AUDIT_ACTIONS, auditChange, factFromAudit, factFromStockMovement } from './event-catalog.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { AuditFactRow, FactLookups, WebhookFact } from './event-catalog.js';

/**
 * F7-B5: lê os fatos da empresa a partir de `from`, em páginas.
 *
 * Por que não há "última linha lida": a trilha não tem número de ordem, e `occurred_at` é o INÍCIO da transação. Uma transação que começou
 * antes pode confirmar depois de outras já lidas. Por isso cada rodada relê a janela inteira (o banco descarta repetido) e o começo da janela
 * só anda até a marca quando TODAS as transações que estavam abertas naquela marca terminaram (`openTransactions`). A técnica da emissão
 * automática da F4 compara o número da transação, que só existe depois da primeira gravação: aqui deixaria passar quem abriu antes e gravou depois.
 */
export interface FactCursor { at: string; id: string }
export interface FactPage { facts: WebhookFact[]; next: FactCursor | null }

export const FACT_PAGE_SIZE = 500;
/** Entre a hora de início da transação e o aparecimento dela em `pg_locks` há um intervalo curto; também cobre o cadastro do destino em andamento. */
export const LOW_WATER_MARGIN_MS = 10_000;

const rowsOf = (result: unknown): Array<Record<string, unknown>> => (result as { rows: Array<Record<string, unknown>> }).rows;

/**
 * Hora do banco e as transações que ainda podem gravar NESTE banco, menos a própria. `pg_locks` mostra o servidor inteiro: a de outro banco
 * nunca grava aqui e prenderia a janela enquanto durasse. Sessão que não dá para situar continua contando.
 */
export async function openTransactions(tx: DatabaseTransaction): Promise<{ at: string; transactions: string[] }> {
  const [row] = rowsOf(await tx.execute(sql`
    SELECT pg_catalog.clock_timestamp()::text AS at,
           ARRAY(SELECT l.virtualxid FROM pg_catalog.pg_locks AS l
                  WHERE l.locktype = 'virtualxid' AND l.granted AND l.mode = 'ExclusiveLock' AND l.pid <> pg_catalog.pg_backend_pid()
                    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity AS s WHERE s.pid = l.pid AND s.datname <> pg_catalog.current_database()) ORDER BY 1) AS transactions
  `));
  return { at: String(row?.at), transactions: Array.isArray(row?.transactions) ? row.transactions.map(String) : [] };
}

const list = (values: readonly string[]) => sql.join(values.map((value) => sql`${value}`), sql`, `);

async function lookupsFor(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }, rows: readonly AuditFactRow[]): Promise<FactLookups> {
  const ids = (resource: string) => [...new Set(rows.filter((row) => row.resource === resource && row.recordId).map((row) => String(row.recordId)))];
  const parties = ids('parties');
  const settlements = ids('fin_settlements');
  const titles = [...new Set([...ids('fin_documents'), ...rows.filter((row) => row.resource === 'fin_renegotiations').map((row) => auditChange(row.changes, 'documentId')[1])
    .filter((id): id is string => typeof id === 'string')])];
  const own = (alias: string) => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;
  const partyRows = parties.length === 0 ? [] : rowsOf(await tx.execute(sql`SELECT p.id::text AS id, p.roles FROM public.parties AS p WHERE ${own('p')} AND p.id::text IN (${list(parties)})`));
  const titleRows = titles.length === 0 ? [] : rowsOf(await tx.execute(sql`SELECT d.id::text AS id, d.direction FROM public.fin_documents AS d WHERE ${own('d')} AND d.id::text IN (${list(titles)})`));
  const settlementRows = settlements.length === 0 ? [] : rowsOf(await tx.execute(sql`
    SELECT s.id::text AS id, d.id::text AS document_id, d.direction FROM public.fin_settlements AS s
      JOIN public.fin_installments AS i ON i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.id = s.installment_id
      JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
     WHERE ${own('s')} AND s.id::text IN (${list(settlements)})`));
  return {
    partyRoles: new Map(partyRows.map((row) => [String(row.id), Array.isArray(row.roles) ? row.roles.map(String) : []])),
    titles: new Map(titleRows.map((row) => [String(row.id), String(row.direction)])),
    settlements: new Map(settlementRows.map((row) => [String(row.id), { documentId: String(row.document_id), direction: String(row.direction) }])),
  };
}

const after = (column: string, id: string, from: string, cursor: FactCursor | null) => (cursor
  ? sql`(${sql.raw(column)}, ${sql.raw(id)}) > (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
  : sql`${sql.raw(column)} >= ${from}::timestamptz`);
const nextOf = (rows: ReadonlyArray<Record<string, unknown>>): FactCursor | null => {
  const last = rows.at(-1);
  return last && rows.length === FACT_PAGE_SIZE ? { at: String(last.at), id: String(last.id) } : null;
};

export async function readAuditFacts(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }, from: string, cursor: FactCursor | null): Promise<FactPage> {
  const rows = rowsOf(await tx.execute(sql`
    SELECT a.id::text AS id, a.action, a.resource, a.record_id::text AS record_id, a.changes, a.occurred_at::text AS at, pg_catalog.date_part('epoch', a.occurred_at) * 1000 AS ms
      FROM public.audit_trail AS a
     WHERE a.tenant_id = ${scope.tenantId} AND a.company_id = ${scope.companyId} AND ${after('a.occurred_at', 'a.id', from, cursor)} AND a.action IN (${list(WEBHOOK_AUDIT_ACTIONS)})
     ORDER BY a.occurred_at, a.id LIMIT ${FACT_PAGE_SIZE}`));
  const audit = rows.map((row): AuditFactRow => ({
    id: String(row.id), action: String(row.action), resource: String(row.resource), recordId: row.record_id === null ? null : String(row.record_id),
    changes: row.changes !== null && typeof row.changes === 'object' ? Object.fromEntries(Object.entries(row.changes)) : null, occurredAt: new Date(Number(row.ms)),
  }));
  const lookups = await lookupsFor(tx, scope, audit);
  return { facts: audit.map((row) => factFromAudit(row, lookups)).filter((fact) => fact !== null), next: nextOf(rows) };
}

/** ACHADO: "estoque abaixo do mínimo" não é gravado na trilha. A mesma conta de `stock-ledger.service.ts`, lida do razão. */
export async function readStockFacts(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }, from: string, cursor: FactCursor | null): Promise<FactPage> {
  const rows = rowsOf(await tx.execute(sql`
    SELECT m.id::text AS id, m.product_id::text AS product_id, m.previous_stock::float8 AS previous, m.resulting_stock::float8 AS resulting, s.min_stock::float8 AS minimum,
           m.created_at::text AS at, pg_catalog.date_part('epoch', m.created_at) * 1000 AS ms
      FROM public.inventory_stock_movements AS m
      JOIN public.inventory_item_stock AS s ON s.tenant_id = m.tenant_id AND s.company_id = m.company_id AND s.product_id = m.product_id
     WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND ${after('m.created_at', 'm.id', from, cursor)}
       AND m.resulting_stock < m.previous_stock AND m.previous_stock > s.min_stock AND m.resulting_stock <= s.min_stock
     ORDER BY m.created_at, m.id LIMIT ${FACT_PAGE_SIZE}`));
  const facts = rows.map((row) => factFromStockMovement({ id: String(row.id), productId: String(row.product_id), previous: Number(row.previous), resulting: Number(row.resulting),
    minimum: row.minimum === null ? null : Number(row.minimum), occurredAt: new Date(Number(row.ms)) }));
  return { facts: facts.filter((fact) => fact !== null), next: nextOf(rows) };
}
