/**
 * R27-AVISO (R-27-33): vendas com data de antes da virada da Reforma (`vigoraDesde` da trava) que ainda estão sem nota. Depois
 * da virada, nota de operação anterior fica travada até haver norma (R-27-32, PEND-155); por isso o aviso sai antes.
 *
 * Consulta única, só leitura, usada pelo sino (`limit` 1) e pela lista de notas (páginas). Nada é gravado: o aviso é o retrato
 * de agora e some quando a pendência acaba.
 *
 * O QUE ENTRA: venda confirmada, não apagada e não de demonstração, com a data do FATO na janela. Venda direta, espelho do caixa
 * e ordem de serviço cobrada: a data da venda. Contrato: 1º dia da competência (a mesma data que a emissão usa, `origins/`).
 * QUEM EMITE: empresa com perfil fiscal em estabelecimento ativo. Sem perfil nenhum, nada é contado; venda de antes do primeiro
 * dia do perfil vem à parte (`sem_configuracao`), sem alarme.
 * SITUAÇÃO, por grupo da venda (produtos pedem NF-e/NFC-e; serviços, NFS-e), com as notas achadas pela origem ou pelo vínculo:
 *   coberta           nota autorizada que vale (`financialEffectEnvironments`); a venda some da lista
 *   em_processamento  nota viva que ainda não terminou: contada à parte, sem alarme
 *   nota_de_teste     só há nota de homologação, que não tem valor fiscal
 *   rejeitada         a última tentativa foi recusada ou não saiu
 *   sem_nota          nenhuma nota (ou a última foi cancelada)
 * PEND-226: a venda marcada como nota por outro sistema ou dispensada (`sale-note-marks.ts`) sai da conta e do aviso e vem à parte (filtro
 * `marcada`); a venda do caixa que ainda não chegou em Vendas entra como as outras (`inSales: false`, dono = quem abriu o turno).
 * O valor é o do grupo que falta; faltando tudo, o total da venda. Dinheiro em centavos inteiros.
 *
 * QUEM VÊ: "só os seus" pelo dono da venda (no contrato, também pelo dono do contrato). Unidade (regra da F5): só o dono da empresa
 * vê todas; os demais, venda sem unidade ou das unidades deles (a unidade vem do caixa ou da ordem de serviço).
 */
import { sql } from 'drizzle-orm';

import { businessDateOf } from '../../../../shared/src/business-date.js';
import { DEFAULT_BUSINESS_TIME_ZONE, readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { unitCondition } from '../../reports/indicators/operational-summary.reader.js';
import { financialEffectEnvironments } from '../issuance/financial-effects.js';
import { LIVE_FISCAL_STATUSES, RETRYABLE_FISCAL_STATUSES } from '../issuance/state-machine.js';
import { dayBefore } from '../release-gates/index.js';
import { POS_SALE_JOIN, POS_SALE_STANDS, posSaleLabel, posSalesWaiting, withSaleUnits } from './pos-sale-link.js';

import type { DatabaseService } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { ReleaseGates } from '../release-gates/index.js';
import type { SaleNoteMarkSummary } from './sale-note-marks.js';

export const YEAR_END_SITUATIONS = ['sem_nota', 'rejeitada', 'nota_de_teste', 'em_processamento', 'sem_configuracao'] as const;
export type YearEndSituation = (typeof YEAR_END_SITUATIONS)[number];
/** As que pedem ação e geram o aviso. */
export const YEAR_END_PENDING_SITUATIONS = ['sem_nota', 'rejeitada', 'nota_de_teste'] as const satisfies readonly YearEndSituation[];
export const YEAR_END_FILTERS = ['pendentes', ...YEAR_END_SITUATIONS, 'marcada'] as const;
export type YearEndFilter = (typeof YEAR_END_FILTERS)[number];
export const YEAR_END_LIMIT = { default: 50, max: 100 } as const;

export type YearEndPhase = 'antes_da_virada' | 'travada' | 'liberada';
export type YearEndGroup = 'produto' | 'servico';
export type YearEndSum = { count: number; cents: number };
export type YearEndSummary = Record<YearEndSituation, YearEndSum>;

export type YearEndSale = {
  saleId: string;
  number: string;
  /** Origem da venda em Vendas: manual, pdv, contrato, ordem_servico... */
  origin: string;
  factDate: string;
  totalCents: number;
  /** A parte da venda que está sem nota. */
  missingCents: number;
  /** `null` quando o cliente foi anonimizado. */
  partyName: string | null;
  situation: YearEndSituation;
  missing: YearEndGroup[];
  /** `false`: venda do caixa que ainda não chegou em Vendas; `saleId` é o dela no caixa e `number` diz a hora. */
  inSales?: false;
  /** A marcação que tirou a venda da conta (só no filtro `marcada`). */
  mark?: SaleNoteMarkSummary;
};

export type YearEndWindow = { from: string; startsOn: string; deadline: string; showFrom: string };

export type YearEndQuery = {
  /** Só as vendas desta pessoa; `null` = todas as que o perfil alcança. */
  owner: string | null;
  /** `null` = todas as unidades (só o dono da empresa); lista vazia = só vendas sem unidade. */
  businessUnitIds: readonly string[] | null;
  situation: YearEndFilter;
  limit: number;
  offset: number;
};

export type YearEndPage = { issuesNotes: boolean; summary: YearEndSummary; marked: YearEndSum; items: YearEndSale[] };

export interface YearEndPendingSource {
  timeZone(scope: FiscalScope): Promise<string>;
  list(scope: FiscalScope, window: YearEndWindow, query: YearEndQuery): Promise<YearEndPage>;
}

export type YearEndPendingView = YearEndWindow & {
  today: string;
  phase: YearEndPhase;
  issuesNotes: boolean;
  /** O sino deve mostrar o aviso agora. */
  notify: boolean;
  pending: YearEndSum;
  summary: YearEndSummary;
  /** Marcadas como nota por outro sistema ou dispensadas: fora de `summary` e de `pending`. */
  marked: YearEndSum;
  situation: YearEndFilter;
  /** Vendas da situação pedida (a lista toda; `items` é a página). */
  total: number;
  limit: number;
  offset: number;
  items: YearEndSale[];
};

/**
 * A janela sai da data da trava. O sino começa no 1º dia do mês em que o prazo termina: é o último fechamento de mês antes da
 * virada, com tempo para corrigir cadastro e nota rejeitada; antes disso já existe o aviso geral de venda sem nota.
 */
export function yearEndWindow(startsOn: string): YearEndWindow {
  const deadline = dayBefore(startsOn);
  return { from: `${deadline.slice(0, 4)}-01-01`, startsOn, deadline, showFrom: `${deadline.slice(0, 7)}-01` };
}

/** Os modelos em que uma venda sai (`origins/`: NF-e, NFC-e e NFS-e municipal ou Nacional). */
const SALE_MODELS = ['nfe', 'nfce', 'nfse', 'nfse_nacional'] as const;

/** Depois da virada só é `liberada` se a trava aceitar nota tardia em todos os modelos de venda; no resto, travada. */
export function yearEndPhase(gates: ReleaseGates, today: string): YearEndPhase {
  if (today < gates.startsOn) return 'antes_da_virada';
  const factDate = dayBefore(gates.startsOn);
  return SALE_MODELS.every((model) => gates.screen({ factDate, issuedOn: today, model, purpose: 'normal' }).open) ? 'liberada' : 'travada';
}

const inFilter = (situation: YearEndSituation, filter: YearEndFilter): boolean =>
  (filter === 'pendentes' ? (YEAR_END_PENDING_SITUATIONS as readonly string[]).includes(situation) : situation === filter);

const sumOf = (summary: YearEndSummary, filter: YearEndFilter): YearEndSum => YEAR_END_SITUATIONS.filter((situation) => inFilter(situation, filter))
  .reduce((sum, situation) => ({ count: sum.count + summary[situation].count, cents: sum.cents + summary[situation].cents }), { count: 0, cents: 0 });

export const emptyYearEndSummary = (): YearEndSummary => ({
  sem_nota: { count: 0, cents: 0 }, rejeitada: { count: 0, cents: 0 }, nota_de_teste: { count: 0, cents: 0 },
  em_processamento: { count: 0, cents: 0 }, sem_configuracao: { count: 0, cents: 0 },
});

export async function readYearEndPending(
  deps: { source: YearEndPendingSource; gates: ReleaseGates; clock: { now(): Date } }, scope: FiscalScope, query: YearEndQuery,
): Promise<YearEndPendingView> {
  const today = businessDateOf(deps.clock.now(), await deps.source.timeZone(scope));
  const window = yearEndWindow(deps.gates.startsOn);
  const page = await deps.source.list(scope, window, query);
  const pending = sumOf(page.summary, 'pendentes');
  return {
    ...window, today, phase: yearEndPhase(deps.gates, today), issuesNotes: page.issuesNotes,
    notify: page.issuesNotes && today >= window.showFrom && pending.count > 0,
    pending, summary: page.summary, marked: page.marked, situation: query.situation, total: (query.situation === 'marcada' ? page.marked : sumOf(page.summary, query.situation)).count, limit: query.limit, offset: query.offset, items: page.items,
  };
}

function integer(value: unknown): number {
  const parsed = typeof value === 'string' && /^-?\d+$/u.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) throw new Error('YEAR_END_PENDING_INVALID_NUMBER');
  return parsed;
}

const textArray = (values: readonly string[]) => sql`${`{${values.join(',')}}`}::text[]`;

type SummaryRow = { situation: YearEndSituation | 'marcada'; count: string; cents: string };
type ItemRow = Omit<YearEndSale, 'totalCents' | 'missingCents' | 'inSales' | 'mark'> & { totalCents: string; missingCents: string; inSales: boolean; mark: SaleNoteMarkSummary | null };

export function postgresYearEndPending(database: DatabaseService): YearEndPendingSource {
  return {
    timeZone: (scope) => database.withTenantScope(scope, (tx) => readCompanyTimeZone(tx, scope)),
    async list(scope, window, query) {
      const wanted = query.situation === 'marcada' ? ['marcada'] : YEAR_END_SITUATIONS.filter((situation) => inFilter(situation, query.situation));
      const own = query.owner === null ? sql`` : sql` AND d.owner_id = ${query.owner} AND (c.id IS NULL OR c.owner_id = ${query.owner})`;
      const till = query.owner === null ? sql`` : sql` AND r.created_by = ${query.owner}`;
      // O dono da empresa lê o caixa de todas as unidades; para os demais, venda do caixa escondida pela RLS sai da conta.
      const units = query.businessUnitIds === null ? sql`` : sql` AND (d.origin <> 'pdv' OR ps.id IS NOT NULL)
             AND ${unitCondition(sql`ps.business_unit_id`, query.businessUnitIds)} AND ${unitCondition(sql`so.business_unit_id`, query.businessUnitIds)}`;
      // As ligações nota ↔ venda são as de `sales/sales-fiscal-view.ts`. Cada CTE lê a sua tabela uma vez (MATERIALIZED): com a RLS
      // ligada, a subconsulta por venda relia as notas da empresa a cada linha.
      const result = await withSaleUnits(database, scope, query.businessUnitIds, async (tx) => {
        // As CTEs não têm estatística: com muitas vendas o banco escolhia laço aninhado entre elas e a leitura passava do tempo limite
        // (medido em `evidencias/R27/AVISO-DEZ`). Mesmos ajustes de `reports/library/sales-channel.aggregates.ts`; valem só nesta transação.
        await tx.execute(sql`SELECT pg_catalog.set_config('enable_nestloop', 'off', true), pg_catalog.set_config('jit', 'off', true), pg_catalog.set_config('work_mem', '32MB', true)`);
        return tx.execute(sql`
        WITH profile AS MATERIALIZED (
          -- Sem corte pela virada: perfil que só começa nela (ou depois) deixa as vendas de antes em 'sem_configuracao', à vista.
          SELECT pg_catalog.min(v.valid_from) AS since
            FROM public.fiscal_profile_versions AS v
            JOIN public.company_establishments AS e ON e.tenant_id = v.tenant_id AND e.company_id = v.company_id AND e.id = v.establishment_id AND e.active
           WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId} AND v.superseded_at IS NULL
        ), sale AS MATERIALIZED (
          SELECT d.id, d.number, d.number::text AS label, d.origin, d.party_id::text AS party_key, TRUE AS in_sales, (pg_catalog.round(d.total * 100))::bigint AS total_cents,
                 COALESCE((b.competence || '-01')::date, d.issue_date) AS fact_date, d.id::text AS sale_key,
                 b.contract_id::text || ':' || b.id::text AS cycle_key, mirror.pos_key
            FROM public.sales_documents AS d
            ${POS_SALE_JOIN}
            LEFT JOIN public.sales_contract_billings AS b ON b.tenant_id = d.tenant_id AND b.company_id = d.company_id AND b.sales_document_id = d.id
            LEFT JOIN public.sales_contracts AS c ON c.tenant_id = b.tenant_id AND c.company_id = b.company_id AND c.id = b.contract_id
            LEFT JOIN public.service_orders AS so ON so.tenant_id = d.tenant_id AND so.company_id = d.company_id AND so.id = d.service_order_id
           WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.kind = 'venda' AND d.status = 'confirmada'
             AND d.deleted_at IS NULL AND NOT d.is_demo AND (b.id IS NULL OR b.status = 'gerada')
             AND ${POS_SALE_STANDS}
             AND COALESCE((b.competence || '-01')::date, d.issue_date) >= ${window.from}::date
             AND COALESCE((b.competence || '-01')::date, d.issue_date) < ${window.startsOn}::date${own}${units}
          UNION ALL
          SELECT ps.id, 0, ${await posSaleLabel(tx, scope)}, 'pdv', pg_catalog.lower(ps.client_id), FALSE, ps.total_cents, ps.business_date, NULL, NULL, ps.id::text
            FROM public.pos_sales AS ps
            LEFT JOIN public.pos_cash_registers AS r ON r.tenant_id = ps.tenant_id AND r.company_id = ps.company_id AND r.id = ps.register_id
           WHERE ${posSalesWaiting(scope)} AND ps.business_date >= ${window.from}::date AND ps.business_date < ${window.startsOn}::date${till}
             AND ${unitCondition(sql`ps.business_unit_id`, query.businessUnitIds)}
        ), note AS MATERIALIZED (
          SELECT f.id, f.origin_kind, f.origin_id, f.canonical_status AS status, f.environment, f.attempt, f.created_at,
                 CASE WHEN f.type IN ('nfe', 'nfce') THEN 'produto' WHEN f.type IN ('nfse', 'nfse_nacional') THEN 'servico' ELSE 'todos' END AS grp
            FROM public.fiscal_documents AS f
           WHERE f.tenant_id = ${scope.tenantId}::uuid AND f.company_id = ${scope.companyId}::uuid AND f.model_version = 2 AND f.purpose = 'normal'
             AND f.origin_kind IN ('venda', 'contrato_ciclo', 'pdv')
        ), link AS MATERIALIZED (
          SELECT s.id AS sale_id, f.id AS note_id FROM sale AS s JOIN note AS f ON f.origin_kind = 'venda' AND f.origin_id = s.sale_key
          UNION SELECT s.id, f.id FROM sale AS s JOIN note AS f ON f.origin_kind = 'contrato_ciclo' AND f.origin_id = s.cycle_key
          UNION SELECT s.id, f.id FROM sale AS s JOIN note AS f ON f.origin_kind = 'pdv' AND f.origin_id = s.pos_key
          UNION SELECT s.id, o.fiscal_document_id FROM public.fiscal_document_origins AS o JOIN sale AS s ON s.id = CASE WHEN s.in_sales THEN o.sales_document_id ELSE o.pos_sale_id END
                 WHERE o.tenant_id = ${scope.tenantId}::uuid AND o.company_id = ${scope.companyId}::uuid
        ), need AS MATERIALIZED (
          SELECT i.document_id AS sale_id, CASE WHEN p.type = 'servico' THEN 'servico' ELSE 'produto' END AS grp,
                 (pg_catalog.round(pg_catalog.sum(i.line_total - i.allocated_discount) * 100))::bigint AS cents
            FROM public.sales_document_items AS i
            JOIN sale AS s ON s.id = i.document_id
            LEFT JOIN public.catalog_items AS p ON p.tenant_id = i.tenant_id AND p.company_id = i.company_id AND p.id = i.item_id
           WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
           GROUP BY 1, 2
          UNION ALL
          -- Venda que só está no caixa: a parte de cada grupo no total cobrado (o desconto da venda sai na proporção).
          SELECT g.sale_id, g.grp, CASE WHEN pg_catalog.sum(g.net) OVER (PARTITION BY g.sale_id) = 0 THEN 0
                   ELSE pg_catalog.round(g.total_cents * g.net / pg_catalog.sum(g.net) OVER (PARTITION BY g.sale_id)) END::bigint
            FROM (SELECT i.sale_id, s.total_cents, CASE WHEN p.type = 'servico' THEN 'servico' ELSE 'produto' END AS grp, pg_catalog.sum(pg_catalog.round(i.quantity * i.unit_price_cents) - i.discount_cents) AS net
                    FROM public.pos_sale_items AS i
                    JOIN sale AS s ON s.id = i.sale_id AND NOT s.in_sales
                    LEFT JOIN public.catalog_items AS p ON p.tenant_id = i.tenant_id AND p.company_id = i.company_id AND p.id::text = pg_catalog.lower(i.product_id)
                   WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId}
                   GROUP BY 1, 2, 3) AS g
        ), mark AS MATERIALIZED (
          SELECT s.id AS sale_id, pg_catalog.jsonb_build_object('id', m.id, 'kind', m.kind, 'reason', m.reason, 'documentNumber', m.document_number, 'accessKey', m.access_key,
                 'createdBy', m.created_by, 'createdAt', m.created_at) AS mark
            FROM public.fiscal_sale_note_marks AS m
            JOIN sale AS s ON CASE WHEN m.pos_sale_id IS NULL THEN m.sales_document_id::text ELSE m.pos_sale_id::text END = CASE WHEN m.pos_sale_id IS NULL THEN s.sale_key ELSE s.pos_key END
           WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.undone_at IS NULL
        ), covered AS MATERIALIZED (
          SELECT n.sale_id, n.grp, n.cents,
                 COALESCE(pg_catalog.bool_or(f.status IN ('autorizada', 'cancelamento_pendente') AND f.valid), FALSE) AS done,
                 COALESCE(pg_catalog.bool_or(f.live AND f.valid), FALSE) AS running,
                 COALESCE(pg_catalog.bool_or(f.live AND NOT f.valid), FALSE) AS test_only,
                 (pg_catalog.array_agg(f.status ORDER BY f.created_at DESC, f.attempt DESC) FILTER (WHERE f.status IS NOT NULL))[1] = ANY (${textArray(RETRYABLE_FISCAL_STATUSES)}) AS refused
            FROM need AS n
            LEFT JOIN (SELECT l.sale_id, f.grp, f.status, f.created_at, f.attempt, f.environment = ANY (${textArray(financialEffectEnvironments())}) AS valid,
                              f.status = ANY (${textArray(LIVE_FISCAL_STATUSES)}) AS live
                         FROM link AS l JOIN note AS f ON f.id = l.note_id) AS f ON f.sale_id = n.sale_id AND f.grp IN (n.grp, 'todos')
           GROUP BY n.sale_id, n.grp, n.cents
        ), pending AS MATERIALIZED (
          SELECT g.sale_id, g.grp, g.cents, CASE WHEN g.running THEN 'em_processamento' WHEN g.test_only THEN 'nota_de_teste' WHEN g.refused THEN 'rejeitada' ELSE 'sem_nota' END AS state
            FROM covered AS g WHERE NOT g.done
        ), shown AS (
          -- Venda com um grupo a resolver e outro em processamento aparece só pelo que falta resolver.
          SELECT x.*, pg_catalog.bool_or(x.state <> 'em_processamento') OVER (PARTITION BY x.sale_id) AS actionable FROM pending AS x
        ), open_sale AS MATERIALIZED (
          SELECT x.sale_id, pg_catalog.array_agg(x.grp ORDER BY x.grp) AS missing, pg_catalog.sum(x.cents)::bigint AS cents, pg_catalog.count(*) AS groups,
                 CASE WHEN pg_catalog.bool_or(x.state = 'rejeitada') THEN 'rejeitada' WHEN pg_catalog.bool_or(x.state = 'nota_de_teste') THEN 'nota_de_teste'
                      WHEN pg_catalog.bool_or(x.state = 'sem_nota') THEN 'sem_nota' ELSE 'em_processamento' END AS situation
            FROM shown AS x WHERE x.state <> 'em_processamento' OR NOT x.actionable
           GROUP BY x.sale_id
        ), classified AS MATERIALIZED (
          SELECT s.id, s.number, s.label, s.origin, s.party_key, s.in_sales, s.fact_date, s.total_cents, a.missing, m.mark,
                 CASE WHEN a.groups = t.groups THEN s.total_cents ELSE a.cents END AS missing_cents,
                 CASE WHEN m.mark IS NOT NULL AND a.situation <> 'em_processamento' THEN 'marcada' WHEN s.fact_date < r.since THEN 'sem_configuracao' ELSE a.situation END AS situation
            FROM open_sale AS a
            JOIN sale AS s ON s.id = a.sale_id
            JOIN (SELECT sale_id, pg_catalog.count(*) AS groups FROM need GROUP BY sale_id) AS t ON t.sale_id = a.sale_id
            JOIN profile AS r ON r.since IS NOT NULL
            LEFT JOIN mark AS m ON m.sale_id = s.id
        )
        SELECT (SELECT r.since IS NOT NULL FROM profile AS r) AS issues_notes,
               (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('situation', t.situation, 'count', t.count::text, 'cents', t.cents::text))
                  FROM (SELECT situation, pg_catalog.count(*) AS count, pg_catalog.sum(missing_cents) AS cents FROM classified GROUP BY situation) AS t) AS summary,
               (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('saleId', q.id, 'number', q.label, 'inSales', q.in_sales, 'mark', CASE WHEN q.situation = 'marcada' THEN q.mark END, 'origin', q.origin, 'factDate', q.fact_date,
                         'totalCents', q.total_cents::text, 'missingCents', q.missing_cents::text, 'partyName', q.party_name, 'situation', q.situation, 'missing', q.missing)
                         ORDER BY q.fact_date DESC, q.number DESC, q.id)
                  FROM (SELECT k.*, CASE WHEN p.anonymized_at IS NULL AND p.deleted_at IS NULL THEN p.name END AS party_name
                          FROM (SELECT * FROM classified WHERE situation = ANY (${textArray(wanted)}) ORDER BY fact_date DESC, number DESC, id LIMIT ${query.limit} OFFSET ${query.offset}) AS k
                          LEFT JOIN public.parties AS p ON p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id::text = k.party_key) AS q) AS items`);
      });
      const row = result.rows[0] as { issues_notes: boolean; summary: SummaryRow[] | null; items: ItemRow[] | null };
      const summary = emptyYearEndSummary();
      let marked: YearEndSum = { count: 0, cents: 0 };
      for (const line of row.summary ?? []) {
        const sum = { count: integer(line.count), cents: integer(line.cents) };
        if (line.situation === 'marcada') marked = sum;
        else summary[line.situation] = sum;
      }
      return {
        issuesNotes: row.issues_notes, summary, marked,
        items: (row.items ?? []).map(({ inSales, mark, ...item }) => ({
          ...item, totalCents: integer(item.totalCents), missingCents: integer(item.missingCents), ...(inSales ? {} : { inSales: false as const }),
          ...(mark ? { situation: 'sem_nota' as const, mark: { ...mark, createdAt: new Date(mark.createdAt).toISOString() } } : {}),
        })),
      };
    },
  };
}

export type InMemoryYearEndRow = YearEndSale & FiscalScope & { ownerId: string; businessUnitId: string | null };

/** App de teste e testes de rota: linhas já classificadas, filtradas como no Postgres (empresa, dono, unidade, situação, página). */
export function inMemoryYearEndPending(
  rows: readonly InMemoryYearEndRow[], options: { timeZone?: string; issuesNotes?: boolean } = {},
): YearEndPendingSource & { calls: YearEndQuery[] } {
  const calls: YearEndQuery[] = [];
  return {
    calls,
    timeZone: async () => options.timeZone ?? DEFAULT_BUSINESS_TIME_ZONE,
    async list(scope, window, query) {
      calls.push(query);
      const issuesNotes = options.issuesNotes ?? true;
      const visible = !issuesNotes ? [] : rows.filter((row) => row.tenantId === scope.tenantId && row.companyId === scope.companyId
        && row.factDate >= window.from && row.factDate < window.startsOn && (query.owner === null || row.ownerId === query.owner)
        && (query.businessUnitIds === null || row.businessUnitId === null || query.businessUnitIds.includes(row.businessUnitId)));
      const summary = emptyYearEndSummary();
      const marks = visible.filter((row) => row.mark);
      const marked = { count: marks.length, cents: marks.reduce((sum, row) => sum + row.missingCents, 0) };
      for (const row of visible.filter((item) => !item.mark)) summary[row.situation] = { count: summary[row.situation].count + 1, cents: summary[row.situation].cents + row.missingCents };
      const items = visible.filter((row) => (query.situation === 'marcada' ? row.mark !== undefined : !row.mark && inFilter(row.situation, query.situation)))
        .sort((a, b) => (a.factDate === b.factDate ? Number(b.number) - Number(a.number) : a.factDate < b.factDate ? 1 : -1))
        .slice(query.offset, query.offset + query.limit)
        .map(({ tenantId: _tenant, companyId: _company, ownerId: _owner, businessUnitId: _unit, ...item }) => item);
      return { issuesNotes, summary, marked, items };
    },
  };
}