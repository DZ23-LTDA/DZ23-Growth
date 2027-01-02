/**
 * R27-AVISO (R-27-33): vendas com data de antes da virada da Reforma (`vigoraDesde` da trava) que ainda estão sem nota. Depois
 * da virada, nota de operação anterior só sai enquanto a trava a liberar (PEND-155); por isso o aviso sai antes.
 *
 * Consulta única, só leitura, usada pelo sino (`limit` 1) e pela lista de notas (páginas). Nada é gravado: o aviso é o retrato
 * de agora e some quando a pendência acaba.
 *
 * O QUE ENTRA: venda confirmada, não apagada e não de demonstração, com a data do FATO na janela. Venda direta, espelho do caixa
 * e ordem de serviço cobrada: a data da venda. Contrato: 1º dia da competência (a mesma data que a emissão usa, `origins/`).
 * QUEM EMITE: empresa com perfil fiscal em estabelecimento ativo. Sem perfil nenhum, nada é contado; venda de antes do primeiro
 * dia do perfil vem à parte (`sem_configuracao`), sem alarme; com a nota já em processamento, é essa a situação dela.
 * SITUAÇÃO, por grupo da venda (produtos pedem NF-e/NFC-e; serviços, NFS-e), com as notas achadas pela origem ou pelo vínculo:
 *   coberta           nota autorizada que vale (`financialEffectEnvironments`); a venda some da lista
 *   em_processamento  nota viva que ainda não terminou: contada à parte, sem alarme
 *   nota_de_teste     só há nota de homologação, que não tem valor fiscal
 *   rejeitada         a última tentativa foi recusada ou não saiu
 *   sem_nota          nenhuma nota (ou a última foi cancelada)
 * PEND-226: a venda marcada como nota por outro sistema ou dispensada (`sale-note-marks.ts`) sai da conta e do aviso e vem à parte (filtro
 * `marcada`), de QUALQUER data (com filtro de data), com a situação da nota dela; a venda do caixa que ainda não chegou em Vendas entra como as outras (`inSales: false`, dono = quem abriu o turno).
 * O DIA DA VENDA DO CAIXA é o de `pos/pos-sale-day.ts`, o mesmo do preço, do imposto e da trava: a de 31/12 sem internet, com o turno fechado em
 * 31/12, é de 2026 mesmo chegando em janeiro; sem essa prova, vale o dia em que chegou.
 * GRAVADA DEPOIS (`recordedLate`): venda digitada com data de antes da virada que o servidor só gravou a partir dela. A nota dela não sai: fica aqui, com o dia do registro, para o contador. É a mesma conta da trava (`recordedOn`).
 * O valor é o do grupo que falta; faltando tudo, o total da venda. Dinheiro em centavos inteiros.
 *
 * INVARIANTE (R27-REV2), nos dois lados da virada: toda venda confirmada que pede nota está em exatamente UM lugar: com nota (`coberta`),
 * em processamento, pendente (as outras situações) ou marcada. Vale porque a classificação é uma só (`withClassifiedSales`): esta lista mostra as de
 * antes da virada, e o aviso geral (`sales-without-document.ts`, `from` = a virada) as pendentes de depois, pela mesma data do fato. Não pede nota:
 * demonstração, venda do caixa cancelada e contrato com a cobrança cancelada. Provado em `r27-aviso-vendas-sem-nota.integration.test.ts`.
 *
 * QUEM VÊ: "só os seus" pelo dono da venda (no contrato, também pelo dono do contrato). Unidade (regra da F5): só o dono da empresa
 * vê todas; os demais, venda sem unidade ou das unidades deles (a unidade vem do caixa ou da ordem de serviço).
 */
import { sql } from 'drizzle-orm';

import { businessDateOf } from '../../../../shared/src/business-date.js';
import { DEFAULT_BUSINESS_TIME_ZONE, readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { unitCondition } from '../../reports/indicators/operational-summary.reader.js';
import { notPosMirror } from '../../reports/library/sales-channel.sql.js';
import { posSaleDayJoin } from '../../pos/pos-sale-day.js';
import { financialEffectEnvironments } from '../issuance/financial-effects.js';
import { LATE_RECEIPT_REJECTION } from '../issuance/late-receipt.js';
import { LIVE_FISCAL_STATUSES, RETRYABLE_FISCAL_STATUSES } from '../issuance/state-machine.js';
import { dayBefore } from '../release-gates/index.js';
import { POS_SALE_JOIN, POS_SALE_STANDS, SHOWN_ORIGIN, posSaleLabel, posSalesWaiting, withSaleUnits } from './pos-sale-link.js';

import type { SQL } from 'drizzle-orm';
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
  /** Origem da venda em Vendas: manual, pdv, contrato, ordem_servico...; `orcamento_do_caixa` = nasceu de um orçamento do caixa. */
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
  /** O cupom desta venda recusado por chegar atrasado à SEFAZ (`late-receipt.ts`), se foi a última tentativa: depois da virada, fica para o contador. */
  lateReceiptNoteId?: string;
  /** Dia em que o servidor gravou a venda, só quando é a virada ou depois: a nota não sai pelo DZ23, e o caso é do contador. */
  recordedLate?: string;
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
  /** Filtro de data da lista pedida (`items` e `total`), inclusive nas pontas; não muda as contas. */
  since?: string;
  until?: string;
};

/** `marked`: todas as marcadas, de qualquer data. `total`: as da lista pedida, com o filtro de data. */
export type YearEndPage = { issuesNotes: boolean; summary: YearEndSummary; marked: YearEndSum; total: number; items: YearEndSale[] };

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
  /** Vendas da situação e das datas pedidas (a lista toda; `items` é a página). */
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

/** Os modelos da venda de mercadoria. A NFS-e não decide a situação: o texto da tela diz que ela ainda não sai. */
const SALE_MODELS = ['nfe', 'nfce'] as const;

/** Depois da virada só é `liberada` se a trava aceitar nota tardia na NF-e e na NFC-e; no resto, travada. */
export function yearEndPhase(gates: ReleaseGates, today: string): YearEndPhase {
  if (today < gates.startsOn) return 'antes_da_virada';
  const factDate = dayBefore(gates.startsOn);
  return SALE_MODELS.every((model) => gates.screen({ factDate, issuedOn: today, model, purpose: 'normal', environment: 'producao' }).open) ? 'liberada' : 'travada';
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
    pending, summary: page.summary, marked: page.marked, situation: query.situation, total: page.total, limit: query.limit, offset: query.offset, items: page.items,
  };
}

function integer(value: unknown): number {
  const parsed = typeof value === 'string' && /^-?\d+$/u.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) throw new Error('YEAR_END_PENDING_INVALID_NUMBER');
  return parsed;
}

const textArray = (values: readonly string[]) => sql`${`{${values.join(',')}}`}::text[]`;

type SummaryRow = { place: YearEndSituation | 'marcada'; count: string; cents: string };
type ItemRow = Omit<YearEndSale, 'totalCents' | 'missingCents' | 'inSales' | 'lateReceiptNoteId' | 'mark' | 'recordedLate'> & { totalCents: string; missingCents: string; inSales: boolean; lateReceiptNoteId: string | null; recordedOn: string; mark: SaleNoteMarkSummary | null };

/** `null` = sem limite daquele lado. As datas são as do FATO; `before` fica de fora. */
export type SaleFactWindow = { from: string | null; before: string | null };

/**
 * A classificação única das vendas (cabeçalho do arquivo), para quem mostra pendência, marcada ou aviso. `select` completa a consulta e lê
 * `classified` (`place` = o lugar da venda; `situation` = a situação da nota) e `profile`. `place` tem dois valores que nenhuma lista mostra como
 * situação: `sem_perfil` (a empresa não tem configuração fiscal) e `fora_da_janela` (venda marcada de outra data, com a nota em processamento).
 */
export async function withClassifiedSales<Row>(
  database: DatabaseService, scope: FiscalScope, window: SaleFactWindow, query: Pick<YearEndQuery, 'owner' | 'businessUnitIds'>, select: SQL,
): Promise<Row[]> {
  const inWindow = (day: SQL) => sql`(${window.from === null ? sql`TRUE` : sql`${day} >= ${window.from}::date`} AND ${window.before === null ? sql`TRUE` : sql`${day} < ${window.before}::date`})`;
  const own = query.owner === null ? sql`` : sql` AND d.owner_id = ${query.owner} AND (c.id IS NULL OR c.owner_id = ${query.owner})`;
  const till = query.owner === null ? sql`` : sql` AND r.created_by = ${query.owner}`;
  // O dono da empresa lê o caixa de todas as unidades; para os demais, venda do caixa escondida pela RLS sai da conta. A que nasceu de um
  // orçamento do caixa não tem venda no caixa para esconder.
  const units = query.businessUnitIds === null ? sql`` : sql` AND (${notPosMirror('d')} OR ps.id IS NOT NULL)
             AND ${unitCondition(sql`ps.business_unit_id`, query.businessUnitIds)} AND ${unitCondition(sql`so.business_unit_id`, query.businessUnitIds)}`;
  // As ligações nota ↔ venda são as de `sales/sales-fiscal-view.ts`. Cada CTE lê a sua tabela uma vez (MATERIALIZED): com a RLS
  // ligada, a subconsulta por venda relia as notas da empresa a cada linha.
  const result = await withSaleUnits(database, scope, query.businessUnitIds, async (tx) => {
    // As CTEs não têm estatística: com muitas vendas o banco escolhia laço aninhado entre elas e a leitura passava do tempo limite
    // (medido em `evidencias/R27/AVISO-DEZ`). Mesmos ajustes de `reports/library/sales-channel.aggregates.ts`; valem só nesta transação.
    await tx.execute(sql`SELECT pg_catalog.set_config('enable_nestloop', 'off', true), pg_catalog.set_config('jit', 'off', true), pg_catalog.set_config('work_mem', '32MB', true)`);
    const timeZone = await readCompanyTimeZone(tx, scope);
    const posDay = posSaleDayJoin(scope, timeZone);
    const factDay = sql`COALESCE((b.competence || '-01')::date, pos_day.day, d.issue_date)`;
    return tx.execute(sql`
        WITH profile AS MATERIALIZED (
          -- Sem corte pela virada: perfil que só começa nela (ou depois) deixa as vendas de antes em 'sem_configuracao', à vista.
          SELECT pg_catalog.min(v.valid_from) AS since
            FROM public.fiscal_profile_versions AS v
            JOIN public.company_establishments AS e ON e.tenant_id = v.tenant_id AND e.company_id = v.company_id AND e.id = v.establishment_id AND e.active
           WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId} AND v.superseded_at IS NULL
        ), mark AS MATERIALIZED (
          SELECT m.sales_document_id, m.pos_sale_id::text AS pos_key, pg_catalog.jsonb_build_object('id', m.id, 'kind', m.kind, 'reason', m.reason, 'documentNumber', m.document_number,
                 'accessKey', m.access_key, 'createdBy', m.created_by, 'createdAt', m.created_at) AS mark
            FROM public.fiscal_sale_note_marks AS m
           WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.undone_at IS NULL
        ), sale AS MATERIALIZED (
          -- As da janela e as marcadas de qualquer data: a venda marcada nunca some.
          SELECT d.id, d.number, d.number::text AS label, ${SHOWN_ORIGIN} AS origin, d.party_id::text AS party_key, TRUE AS in_sales, (pg_catalog.round(d.total * 100))::bigint AS total_cents,
                 ${factDay} AS fact_date, d.id::text AS sale_key,
                 b.contract_id::text || ':' || b.id::text AS cycle_key, mirror.pos_key, d.owner_id, COALESCE(pos_day.day, d.issue_date) AS sale_day,
                 COALESCE(pos_day.proven_on, (d.created_at AT TIME ZONE ${timeZone})::date) AS recorded_on, ${inWindow(factDay)} AS in_window
            FROM public.sales_documents AS d
            ${POS_SALE_JOIN}
            ${posDay}
            LEFT JOIN public.sales_contract_billings AS b ON b.tenant_id = d.tenant_id AND b.company_id = d.company_id AND b.sales_document_id = d.id
            LEFT JOIN public.sales_contracts AS c ON c.tenant_id = b.tenant_id AND c.company_id = b.company_id AND c.id = b.contract_id
            LEFT JOIN public.service_orders AS so ON so.tenant_id = d.tenant_id AND so.company_id = d.company_id AND so.id = d.service_order_id
           WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.kind = 'venda' AND d.status = 'confirmada'
             AND d.deleted_at IS NULL AND NOT d.is_demo AND (b.id IS NULL OR b.status = 'gerada')
             AND ${POS_SALE_STANDS}
             AND (${inWindow(factDay)} OR d.id IN (SELECT m.sales_document_id FROM mark AS m WHERE m.sales_document_id IS NOT NULL)
                  OR mirror.pos_key IN (SELECT m.pos_key FROM mark AS m WHERE m.pos_key IS NOT NULL))${own}${units}
          UNION ALL
          SELECT ps.id, 0, ${await posSaleLabel(tx, scope)}, 'pdv', pg_catalog.lower(ps.client_id), FALSE, ps.total_cents, pos_day.day, NULL, NULL, ps.id::text, COALESCE(r.created_by, ''), pos_day.day,
                 pos_day.proven_on, ${inWindow(sql`pos_day.day`)}
            FROM public.pos_sales AS ps
            LEFT JOIN public.pos_cash_registers AS r ON r.tenant_id = ps.tenant_id AND r.company_id = ps.company_id AND r.id = ps.register_id
            ${posDay}
           WHERE ${posSalesWaiting(scope)} AND (${inWindow(sql`pos_day.day`)} OR ps.id::text IN (SELECT m.pos_key FROM mark AS m WHERE m.pos_key IS NOT NULL))${till}
             AND ${unitCondition(sql`ps.business_unit_id`, query.businessUnitIds)}
        ), note AS MATERIALIZED (
          SELECT f.id, f.origin_kind, f.origin_id, f.canonical_status AS status, f.environment, f.attempt, f.created_at,
                 f.type = 'nfce' AND f.canonical_status = 'rejeitada' AND f.rejection_code = ${LATE_RECEIPT_REJECTION} AS late,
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
          UNION ALL
          -- Venda sem item gravado: pede nota pelo total, e qualquer nota dela serve.
          SELECT s.id, 'sem_item', s.total_cents FROM sale AS s
           WHERE NOT EXISTS (SELECT 1 FROM public.sales_document_items AS i WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.document_id = s.id)
             AND NOT EXISTS (SELECT 1 FROM public.pos_sale_items AS i WHERE NOT s.in_sales AND i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.sale_id = s.id)
        ), marked_sale AS MATERIALIZED (
          SELECT s.id AS sale_id, m.mark FROM mark AS m JOIN sale AS s ON s.pos_key = m.pos_key
          UNION ALL SELECT s.id, m.mark FROM mark AS m JOIN sale AS s ON s.id = m.sales_document_id AND s.in_sales
        ), covered AS MATERIALIZED (
          SELECT n.sale_id, n.grp, n.cents,
                 COALESCE(pg_catalog.bool_or(f.status IN ('autorizada', 'cancelamento_pendente') AND f.valid), FALSE) AS done,
                 COALESCE(pg_catalog.bool_or(f.live AND f.valid), FALSE) AS running,
                 COALESCE(pg_catalog.bool_or(f.live AND NOT f.valid), FALSE) AS test_only,
                 (pg_catalog.array_agg(f.status ORDER BY f.created_at DESC, f.attempt DESC) FILTER (WHERE f.status IS NOT NULL))[1] = ANY (${textArray(RETRYABLE_FISCAL_STATUSES)}) AS refused,
                 (pg_catalog.array_agg(CASE WHEN f.late THEN f.id END ORDER BY f.created_at DESC, f.attempt DESC) FILTER (WHERE f.status IS NOT NULL))[1] AS late_id
            FROM need AS n
            LEFT JOIN (SELECT l.sale_id, f.id, f.late, f.grp, f.status, f.created_at, f.attempt, f.environment = ANY (${textArray(financialEffectEnvironments())}) AS valid,
                              f.status = ANY (${textArray(LIVE_FISCAL_STATUSES)}) AS live
                         FROM link AS l JOIN note AS f ON f.id = l.note_id) AS f ON f.sale_id = n.sale_id AND (f.grp IN (n.grp, 'todos') OR n.grp = 'sem_item')
           GROUP BY n.sale_id, n.grp, n.cents
        ), pending AS MATERIALIZED (
          SELECT g.sale_id, g.grp, g.cents, CASE WHEN g.running THEN 'em_processamento' WHEN g.test_only THEN 'nota_de_teste' WHEN g.refused THEN 'rejeitada' ELSE 'sem_nota' END AS state, g.late_id
            FROM covered AS g WHERE NOT g.done
        ), shown AS (
          -- Venda com um grupo a resolver e outro em processamento aparece só pelo que falta resolver.
          SELECT x.*, pg_catalog.bool_or(x.state <> 'em_processamento') OVER (PARTITION BY x.sale_id) AS actionable FROM pending AS x
        ), open_sale AS MATERIALIZED (
          SELECT x.sale_id, pg_catalog.array_agg(CASE x.grp WHEN 'sem_item' THEN 'produto' ELSE x.grp END ORDER BY x.grp) AS missing, pg_catalog.sum(x.cents)::bigint AS cents, pg_catalog.count(*) AS groups,
                 CASE WHEN pg_catalog.bool_or(x.state = 'rejeitada') THEN 'rejeitada' WHEN pg_catalog.bool_or(x.state = 'nota_de_teste') THEN 'nota_de_teste'
                      WHEN pg_catalog.bool_or(x.state = 'sem_nota') THEN 'sem_nota' ELSE 'em_processamento' END AS situation,
                 (pg_catalog.array_agg(x.late_id) FILTER (WHERE x.state = 'rejeitada' AND x.late_id IS NOT NULL))[1] AS late_id
            FROM shown AS x WHERE x.state <> 'em_processamento' OR NOT x.actionable
           GROUP BY x.sale_id
        ), classified AS MATERIALIZED (
          SELECT s.id, s.number, s.label, s.origin, s.party_key, s.in_sales, s.fact_date, s.sale_day, s.recorded_on, s.owner_id, s.total_cents, a.missing, a.situation, a.late_id, m.mark,
                 CASE WHEN a.groups = t.groups THEN s.total_cents ELSE a.cents END AS missing_cents,
                 CASE WHEN m.mark IS NOT NULL AND a.situation <> 'em_processamento' THEN 'marcada' WHEN NOT s.in_window THEN 'fora_da_janela' WHEN r.since IS NULL THEN 'sem_perfil'
                      WHEN s.fact_date < r.since AND a.situation <> 'em_processamento' THEN 'sem_configuracao' ELSE a.situation END AS place
            FROM open_sale AS a
            JOIN sale AS s ON s.id = a.sale_id
            JOIN (SELECT sale_id, pg_catalog.count(*) AS groups FROM need GROUP BY sale_id) AS t ON t.sale_id = a.sale_id
            CROSS JOIN profile AS r
            LEFT JOIN marked_sale AS m ON m.sale_id = s.id
        )
        ${select}`);
  });
  return result.rows as Row[];
}

export function postgresYearEndPending(database: DatabaseService): YearEndPendingSource {
  return {
    timeZone: (scope) => database.withTenantScope(scope, (tx) => readCompanyTimeZone(tx, scope)),
    async list(scope, window, query) {
      const wanted = query.situation === 'marcada' ? ['marcada'] : YEAR_END_SITUATIONS.filter((situation) => inFilter(situation, query.situation));
      const chosen = sql`place = ANY (${textArray(wanted)})${query.since === undefined ? sql`` : sql` AND fact_date >= ${query.since}::date`}${query.until === undefined ? sql`` : sql` AND fact_date <= ${query.until}::date`}`;
      const [row] = await withClassifiedSales<{ issues_notes: boolean; summary: SummaryRow[] | null; total: string; items: ItemRow[] | null }>(database, scope, { from: window.from, before: window.startsOn }, query, sql`
        SELECT (SELECT r.since IS NOT NULL FROM profile AS r) AS issues_notes,
               (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('place', t.place, 'count', t.count::text, 'cents', t.cents::text))
                  FROM (SELECT place, pg_catalog.count(*) AS count, pg_catalog.sum(missing_cents) AS cents FROM classified WHERE place NOT IN ('sem_perfil', 'fora_da_janela') GROUP BY place) AS t) AS summary,
               (SELECT pg_catalog.count(*)::text FROM classified WHERE ${chosen}) AS total,
               (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('saleId', q.id, 'number', q.label, 'inSales', q.in_sales, 'lateReceiptNoteId', q.late_id, 'mark', CASE WHEN q.place = 'marcada' THEN q.mark END, 'origin', q.origin, 'recordedOn', q.recorded_on::text, 'factDate', q.fact_date,
                         'totalCents', q.total_cents::text, 'missingCents', q.missing_cents::text, 'partyName', q.party_name, 'situation', CASE WHEN q.place = 'marcada' THEN q.situation ELSE q.place END, 'missing', q.missing)
                         ORDER BY q.fact_date DESC, q.number DESC, q.id)
                  FROM (SELECT k.*, CASE WHEN p.anonymized_at IS NULL AND p.deleted_at IS NULL THEN p.name END AS party_name
                          FROM (SELECT * FROM classified WHERE ${chosen} ORDER BY fact_date DESC, number DESC, id LIMIT ${query.limit} OFFSET ${query.offset}) AS k
                          LEFT JOIN public.parties AS p ON p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id::text = k.party_key) AS q) AS items`);
      const summary = emptyYearEndSummary();
      let marked: YearEndSum = { count: 0, cents: 0 };
      for (const line of row!.summary ?? []) {
        const sum = { count: integer(line.count), cents: integer(line.cents) };
        if (line.place === 'marcada') marked = sum;
        else summary[line.place] = sum;
      }
      return {
        issuesNotes: row!.issues_notes, summary, marked, total: integer(row!.total),
        items: (row!.items ?? []).map(({ inSales, lateReceiptNoteId, mark, recordedOn, ...item }) => ({
          ...item, totalCents: integer(item.totalCents), missingCents: integer(item.missingCents), ...(inSales ? {} : { inSales: false as const }),
          ...(lateReceiptNoteId ? { lateReceiptNoteId } : {}), ...(recordedOn >= window.startsOn ? { recordedLate: recordedOn } : {}),
          ...(mark ? { mark: { ...mark, createdAt: new Date(mark.createdAt).toISOString() } } : {}),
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
      const visible = rows.filter((row) => row.tenantId === scope.tenantId && row.companyId === scope.companyId
        && (row.mark !== undefined || (issuesNotes && row.factDate >= window.from && row.factDate < window.startsOn)) && (query.owner === null || row.ownerId === query.owner)
        && (query.businessUnitIds === null || row.businessUnitId === null || query.businessUnitIds.includes(row.businessUnitId)));
      const summary = emptyYearEndSummary();
      const marks = visible.filter((row) => row.mark);
      const marked = { count: marks.length, cents: marks.reduce((sum, row) => sum + row.missingCents, 0) };
      for (const row of visible.filter((item) => !item.mark)) summary[row.situation] = { count: summary[row.situation].count + 1, cents: summary[row.situation].cents + row.missingCents };
      const chosen = visible.filter((row) => (query.situation === 'marcada' ? row.mark !== undefined : !row.mark && inFilter(row.situation, query.situation)))
        .filter((row) => (query.since === undefined || row.factDate >= query.since) && (query.until === undefined || row.factDate <= query.until));
      const items = chosen
        .sort((a, b) => (a.factDate === b.factDate ? Number(b.number) - Number(a.number) : a.factDate < b.factDate ? 1 : -1))
        .slice(query.offset, query.offset + query.limit)
        .map(({ tenantId: _tenant, companyId: _company, ownerId: _owner, businessUnitId: _unit, ...item }) => item);
      return { issuesNotes, summary, marked, total: chosen.length, items };
    },
  };
}