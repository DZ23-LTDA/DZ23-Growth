import { sql } from 'drizzle-orm';

import { nextBankingDay } from '../../../../shared/src/banking-calendar.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';

import type { SQL } from 'drizzle-orm';
import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { TitleVisibility } from '../../finance/ledger/ledger.types.js';

/*
 * F6-FECHO-REQ (REQ-F6-034): os números do resumo da empresa e das listas de tarefas, catálogo e atendimentos recalculados da FONTE
 * BRUTA, com SQL próprio, no `tx` recebido (o mesmo retrato do relatório). SÓ LÊ.
 *
 * - Nenhuma consulta, leitor ou serviço dos relatórios é chamado aqui: reaproveitar o que se confere esconderia o defeito. Onde há
 *   um segundo registro do mesmo fato, vale ele: o recebido sai das baixas e estornos (o relatório soma o razão) e o aberto, da
 *   parcela menos as baixas (o relatório usa o pago gravado na parcela). A regra das tarefas é refeita no banco (o relatório a faz em
 *   TypeScript).
 * - O recorte é o de quem vê ("só os seus", unidade, centro, conta): a conferência nunca mostra número que a pessoa não pode ver.
 * - Fica fora do `index.ts` da pasta de propósito: quem o usa são os relatórios da biblioteca, que a rotina importa (sem ciclo).
 */

/** As mesmas chaves de `OperationalBlockKey`, escritas aqui para este arquivo não depender do serviço que ele confere. */
export type OperationalRawBlock = 'clientes' | 'crm' | 'tarefas' | 'produtos' | 'conversas' | 'financeiro' | 'caixa';

export interface OperationalRawQuery {
  tenantId: string;
  companyId: string;
  /** Fuso da empresa (IANA). */
  timeZone: string;
  /** "Hoje" da empresa. */
  today: BusinessDate;
  /** Instante da consulta (ISO), o corte de atraso. */
  now: string;
  from: BusinessDate;
  to: BusinessDate;
  /** "Só os seus" da fonte do bloco; `null` = todos. */
  ownerId: string | null;
  /** `null` só para o dono; lista vazia = só o que não tem unidade. */
  businessUnitIds: readonly string[] | null;
  /** O que a pessoa vê dos títulos; `null` = não vê aquela direção. */
  titles: { readonly receber: TitleVisibility | null; readonly pagar: TitleVisibility | null };
}

/** Número por chave do catálogo; `null` = sem base. */
export type OperationalRawTotals = Record<string, number | null>;
export type OperationalRawReader = (tx: DatabaseTransaction, block: OperationalRawBlock, query: OperationalRawQuery) => Promise<OperationalRawTotals>;

type Row = Record<string, unknown>;

async function rows(tx: DatabaseTransaction, query: SQL): Promise<Row[]> {
  return (await tx.execute(query)).rows as Row[];
}
const one = async (tx: DatabaseTransaction, query: SQL): Promise<Row> => (await rows(tx, query))[0] ?? {};

function big(value: unknown): bigint {
  if (!/^-?\d+$/u.test(String(value))) throw new Error('REPORTS_RECONCILIATION_NUMBER_INVALID');
  return BigInt(String(value));
}
function safe(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) throw new Error('REPORTS_RECONCILIATION_NUMBER_INVALID');
  return Number(value);
}
const int = (value: unknown): number => safe(big(value));
/** Soma `amount` das linhas que passam no filtro. */
const sumOf = (list: readonly Row[], amount: string, keep: (row: Row) => boolean = () => true): number =>
  safe(list.reduce((total, row) => (keep(row) ? total + big(row[amount]) : total), 0n));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const uuids = (ids: readonly string[]): SQL => sql`${`{${ids.filter((id) => UUID.test(id)).join(',')}}`}::uuid[]`;
const mine = (alias: string, query: OperationalRawQuery): SQL => {
  const t = sql.raw(alias);
  return sql`${t}.tenant_id = ${query.tenantId} AND ${t}.company_id = ${query.companyId}`;
};
const ownedBy = (column: string, ownerId: string | null | undefined): SQL => (ownerId === null || ownerId === undefined ? sql`TRUE` : sql`COALESCE(${sql.raw(column)} = ${ownerId}, FALSE)`);
/** O dia do relógio da empresa em que o instante caiu, dentro do período. */
const onLocalDay = (column: string, query: OperationalRawQuery): SQL =>
  sql`COALESCE((${sql.raw(column)} AT TIME ZONE ${query.timeZone})::date BETWEEN ${query.from}::date AND ${query.to}::date, FALSE)`;

/* ------------------------------------------------------------------------------------------------
 * Cadastros, funil e atendimento
 * ---------------------------------------------------------------------------------------------- */

async function customers(tx: DatabaseTransaction, query: OperationalRawQuery): Promise<OperationalRawTotals> {
  const groups = await rows(tx, sql`
    SELECT ${onLocalDay('p.created_at', query)} AS novo, COUNT(*)::text AS n
      FROM public.parties AS p
     WHERE ${mine('p', query)} AND p.roles @> ARRAY['customer']::text[] AND p.deleted_at IS NULL AND NOT p.is_demo AND ${ownedBy('p.owner_id', query.ownerId)}
     GROUP BY 1`);
  return { operacional_clientes_cadastrados: sumOf(groups, 'n'), operacional_clientes_novos: sumOf(groups, 'n', (row) => row.novo === true) };
}

async function funnel(tx: DatabaseTransaction, query: OperationalRawQuery): Promise<OperationalRawTotals> {
  const groups = await rows(tx, sql`
    SELECT o.status, CASE o.status WHEN 'ganha' THEN ${onLocalDay('o.won_at', query)} WHEN 'perdida' THEN ${onLocalDay('o.lost_at', query)} ELSE FALSE END AS no_periodo,
           COUNT(*)::text AS n, (COALESCE(SUM(o.value), 0) * 100)::bigint::text AS cents
      FROM public.crm_opportunities AS o
     WHERE ${mine('o', query)} AND o.deleted_at IS NULL AND NOT o.is_demo AND ${ownedBy('o.owner_id', query.ownerId)}
     GROUP BY 1, 2`);
  const won = sumOf(groups, 'n', (row) => row.status === 'ganha' && row.no_periodo === true);
  const lost = sumOf(groups, 'n', (row) => row.status === 'perdida' && row.no_periodo === true);
  const open = (row: Row) => row.status === 'aberta';
  return {
    operacional_oportunidades_abertas: sumOf(groups, 'n', open), operacional_oportunidades_ganhas: won, operacional_oportunidades_perdidas: lost,
    operacional_conversao_crm_bp: won + lost === 0 ? null : safe(divideRoundHalfEven(BigInt(won) * 10_000n, BigInt(won + lost))),
    operacional_funil_aberto: sumOf(groups, 'cents', open),
  };
}

async function catalog(tx: DatabaseTransaction, query: OperationalRawQuery): Promise<OperationalRawTotals> {
  const groups = await rows(tx, sql`
    SELECT c.type, c.active, COUNT(*)::text AS n
      FROM public.catalog_items AS c
     WHERE ${mine('c', query)} AND c.deleted_at IS NULL AND NOT c.is_demo AND ${ownedBy('c.owner_id', query.ownerId)}
     GROUP BY c.type, c.active`);
  return {
    operacional_catalogo_itens: sumOf(groups, 'n'), operacional_produtos_ativos: sumOf(groups, 'n', (row) => row.active === true),
    operacional_catalogo_produtos: sumOf(groups, 'n', (row) => row.type === 'produto'), operacional_catalogo_servicos: sumOf(groups, 'n', (row) => row.type === 'servico'),
  };
}

/** SLA por caso: ainda sem resposta vale o prazo da resposta (ou o da solução, se só ele existir); já respondida, o da solução. */
async function conversations(tx: DatabaseTransaction, query: OperationalRawQuery): Promise<OperationalRawTotals> {
  const groups = await rows(tx, sql`
    SELECT c.status, COALESCE((c.first_responded_at IS NULL AND c.first_response_due_at < ${query.now}::timestamptz)
             OR ((c.first_responded_at IS NOT NULL OR c.first_response_due_at IS NULL) AND c.resolution_due_at < ${query.now}::timestamptz), FALSE) AS estourou,
           COUNT(*)::text AS n
      FROM public.inbox_conversations AS c
     WHERE ${mine('c', query)} AND ${ownedBy('c.assignee_actor_id', query.ownerId)}
     GROUP BY 1, 2`);
  const resolved = (row: Row) => row.status === 'resolved';
  return {
    operacional_conversas_total: sumOf(groups, 'n'), operacional_conversas_pendentes: sumOf(groups, 'n', (row) => !resolved(row)),
    operacional_conversas_atrasadas: sumOf(groups, 'n', (row) => !resolved(row) && row.estourou === true), operacional_conversas_resolvidas: sumOf(groups, 'n', resolved),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Tarefas: o registro é livre (jsonb), então todo texto é testado antes de virar data
 * ---------------------------------------------------------------------------------------------- */

const SPACES = ' \t\n\r\f\v\u00a0\ufeff';
const textOf = (key: string): SQL => sql`CASE WHEN pg_catalog.jsonb_typeof(r.data -> ${key}::text) = 'string' THEN NULLIF(pg_catalog.btrim(r.data ->> ${key}::text, ${SPACES}), '') END`;
const DAY = '^(?!00)[0-9]{4}-[0-9]{2}-[0-9]{2}$';
/** 1 = dia, 2 = hora, 3 = minuto, 4 = segundo, 5 = fração, 6 = Z, 7 = sinal e horas do fuso, 8 = minutos do fuso. */
const MOMENT = '^((?!00)[0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:[.]([0-9]{1,9}))?)?(?:(Z)|([+-][0-9]{2}):?([0-9]{2}))?$';

async function tasks(tx: DatabaseTransaction, query: OperationalRawQuery): Promise<OperationalRawTotals> {
  const row = await one(tx, sql`
    WITH lidas AS (
      SELECT COALESCE(pg_catalog.lower(pg_catalog.translate(${textOf('status')}, 'ÍÁ', 'íá')), '') ~ '^(done|closed|completed|conclu[ií]d[ao])$' AS fechada,
             COALESCE(pg_catalog.lower(${textOf('priority')}), '') IN ('alta', 'high', 'urgent') AS alta,
             COALESCE(${textOf('dueAt')}, ${textOf('dueDate')}, ${textOf('deadline')}) AS prazo
        FROM public.workspace_records AS r
       WHERE ${mine('r', query)} AND r.resource = 'tasks' AND r.deleted_at IS NULL AND NOT (r.data @> '{"__demo": true}'::jsonb)
         AND ${query.ownerId === null ? sql`TRUE` : sql`COALESCE(r.data -> 'ownerId' = pg_catalog.to_jsonb(${query.ownerId}::text), FALSE)`}
    ), partes AS (
      SELECT l.*, pg_catalog.regexp_match(l.prazo, ${MOMENT}, 'i') AS m FROM lidas AS l
    ), relogio AS (
      SELECT p.*, CASE WHEN p.m IS NULL THEN NULL WHEN NOT pg_catalog.pg_input_is_valid(p.m[1], 'date') THEN NULL
                       WHEN p.m[2]::int > 23 OR p.m[3]::int > 59 OR COALESCE(p.m[4], '0')::int > 59 THEN NULL
                       WHEN pg_catalog.abs(p.m[7]::int) > 23 OR p.m[8]::int > 59 THEN NULL
                       ELSE p.m[1]::date::timestamp + pg_catalog.make_interval(hours => p.m[2]::int, mins => p.m[3]::int, secs => COALESCE(p.m[4], '0')::int)
                         + pg_catalog.rpad(COALESCE(p.m[5], '0'), 3, '0')::int * interval '1 millisecond' END AS hora
        FROM partes AS p
    ), prontas AS (
      SELECT q.fechada, q.alta,
             CASE WHEN q.prazo ~ ${DAY} THEN CASE WHEN pg_catalog.pg_input_is_valid(q.prazo, 'date') THEN q.prazo::date < ${query.today}::date ELSE FALSE END
                  WHEN q.hora IS NULL THEN FALSE
                  WHEN q.m[6] IS NULL AND q.m[7] IS NULL THEN q.hora AT TIME ZONE ${query.timeZone} < ${query.now}::timestamptz
                  WHEN q.m[6] IS NOT NULL THEN q.hora AT TIME ZONE 'UTC' < ${query.now}::timestamptz
                  ELSE (q.hora - (CASE WHEN q.m[7] LIKE '-%' THEN -1 ELSE 1 END) * pg_catalog.make_interval(hours => pg_catalog.abs(q.m[7]::int), mins => q.m[8]::int))
                       AT TIME ZONE 'UTC' < ${query.now}::timestamptz END AS venceu
        FROM relogio AS q
    )
    SELECT COUNT(*)::text AS total, COUNT(*) FILTER (WHERE NOT fechada)::text AS abertas, COUNT(*) FILTER (WHERE fechada)::text AS concluidas,
           COUNT(*) FILTER (WHERE NOT fechada AND venceu)::text AS atrasadas, COUNT(*) FILTER (WHERE alta)::text AS alta
      FROM prontas`);
  return {
    operacional_tarefas_total: int(row.total), operacional_tarefas_abertas: int(row.abertas), operacional_tarefas_concluidas: int(row.concluidas),
    operacional_tarefas_atrasadas: int(row.atrasadas), operacional_tarefas_alta_prioridade: int(row.alta),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Financeiro e caixa
 * ---------------------------------------------------------------------------------------------- */

/** Título (`d`) com o rateio inteiro nos centros visíveis; sem rateio nenhum = visível. */
const centersSeen = (view: TitleVisibility): SQL => (view.costCenterIds === 'all' ? sql`TRUE`
  : sql`COALESCE((SELECT pg_catalog.bool_and(COALESCE(a.cost_center_id = ANY (${uuids(view.costCenterIds)}), FALSE)) FROM public.fin_allocations AS a
      WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id AND a.company_id = d.company_id), TRUE)`);
/** Parcela (`i`) sem conta esperada, ou com ela no escopo. */
const accountSeen = (view: TitleVisibility): SQL => (view.bankAccountIds === 'all' ? sql`TRUE`
  : sql`CASE WHEN i.expected_bank_account_id IS NULL THEN TRUE ELSE i.expected_bank_account_id = ANY (${uuids(view.bankAccountIds)}) END`);
const TITLES = sql`public.fin_documents AS d JOIN public.fin_installments AS i ON i.document_id = d.id AND i.tenant_id = d.tenant_id AND i.company_id = d.company_id`;

/** Dinheiro que entrou: baixas menos estornos com conta bancária (baixa sem conta só abate a parcela, não é dinheiro). */
async function received(tx: DatabaseTransaction, query: OperationalRawQuery, view: TitleVisibility): Promise<number> {
  const row = await one(tx, sql`
    SELECT COALESCE(SUM(CASE s.kind WHEN 'estorno' THEN -s.total_cents ELSE s.total_cents END), 0)::text AS cents
      FROM ${TITLES} JOIN public.fin_settlements AS s ON s.installment_id = i.id AND s.tenant_id = i.tenant_id AND s.company_id = i.company_id
     WHERE ${mine('d', query)} AND d.direction = 'receber' AND s.bank_account_id IS NOT NULL AND s.paid_on BETWEEN ${query.from}::date AND ${query.to}::date
       AND ${view.bankAccountIds === 'all' ? sql`TRUE` : sql`s.bank_account_id = ANY (${uuids(view.bankAccountIds)})`} AND ${ownedBy('i.owner_id', view.ownerId)} AND ${centersSeen(view)}`);
  return int(row.cents);
}

/**
 * A receber por vencimento: valor da parcela menos as baixas que valem. O corte de vencida (dia útil bancário) é feito aqui.
 * F6-FIX-PERF: as parcelas em aberto entram com o valor e as baixas DELAS entram descontando, numa soma só; antes, todas as baixas da
 * empresa eram somadas para usar as de poucas parcelas.
 */
async function receivable(tx: DatabaseTransaction, query: OperationalRawQuery, view: TitleVisibility): Promise<{ open: number; overdue: number }> {
  const owed = sql`${mine('d', query)} AND ${mine('i', query)} AND d.direction = 'receber' AND i.status IN ('aberta', 'parcial') AND ${ownedBy('i.owner_id', view.ownerId)}
       AND ${centersSeen(view)} AND ${accountSeen(view)}`;
  const days = await rows(tx, sql`
    SELECT parte.dia::text AS dia, SUM(parte.cents)::text AS cents
      FROM (
        SELECT i.due_date AS dia, i.amount_cents AS cents FROM ${TITLES} WHERE ${owed}
        UNION ALL
        SELECT i.due_date, CASE s.kind WHEN 'estorno' THEN s.principal_cents ELSE -s.principal_cents END
          FROM ${TITLES} JOIN public.fin_settlements AS s ON s.installment_id = i.id WHERE ${mine('s', query)} AND ${owed}
      ) AS parte
     GROUP BY parte.dia`);
  return { open: sumOf(days, 'cents'), overdue: sumOf(days, 'cents', (row) => nextBankingDay(String(row.dia)) < query.today) };
}

/**
 * Parcelas do período: a paga conta no dia da última baixa que vale; a não paga, no dia em que o título nasceu.
 * F6-FIX-PERF: receber e pagar numa leitura só (cada direção com o recorte dela), e só as baixas do começo do período em diante: a
 * parcela cuja última baixa é anterior não conta mesmo. As pagas do período são uma lista montada uma vez: o tempo não depende da
 * estimativa do banco.
 */
async function periodTitles(tx: DatabaseTransaction, query: OperationalRawQuery): Promise<number> {
  const seen = (['receber', 'pagar'] as const).flatMap((direction) => {
    const view = query.titles[direction];
    return view === null ? [] : [sql`(d.direction = ${direction} AND ${ownedBy('i.owner_id', view.ownerId)} AND ${centersSeen(view)} AND ${accountSeen(view)})`];
  });
  if (seen.length === 0) return 0;
  const row = await one(tx, sql`
    WITH pagas AS (
      SELECT s.installment_id FROM public.fin_settlements AS s
       WHERE ${mine('s', query)} AND s.kind = 'baixa' AND s.paid_on >= ${query.from}::date
         AND s.id NOT IN (SELECT desfeita.reversal_of FROM public.fin_settlements AS desfeita WHERE ${mine('desfeita', query)} AND desfeita.reversal_of IS NOT NULL)
       GROUP BY s.installment_id HAVING MAX(s.paid_on) <= ${query.to}::date
    )
    SELECT COUNT(*)::text AS n
      FROM ${TITLES}
     WHERE ${mine('d', query)} AND ${mine('i', query)} AND (${sql.join(seen, sql` OR `)})
       AND (i.status <> 'paga' OR i.id IN (SELECT pagas.installment_id FROM pagas))
       AND (i.status = 'paga' OR ${onLocalDay('d.created_at', query)})`);
  return int(row.n);
}

async function finance(tx: DatabaseTransaction, query: OperationalRawQuery): Promise<OperationalRawTotals> {
  const invoices = await periodTitles(tx, query);
  const view = query.titles.receber;
  if (view === null) return { operacional_recebido: null, operacional_contas_a_receber_em_aberto: null, operacional_contas_a_receber_vencidas: null, operacional_faturas_periodo: invoices };
  const cash = await received(tx, query, view);
  const due = await receivable(tx, query, view);
  return { operacional_recebido: cash, operacional_contas_a_receber_em_aberto: due.open, operacional_contas_a_receber_vencidas: due.overdue, operacional_faturas_periodo: invoices };
}

async function posSales(tx: DatabaseTransaction, query: OperationalRawQuery): Promise<OperationalRawTotals> {
  const units = query.businessUnitIds;
  const days = await rows(tx, sql`
    SELECT s.business_date::text AS dia, COUNT(*)::text AS n, SUM(s.total_cents)::text AS cents
      FROM public.pos_sales AS s
     WHERE ${mine('s', query)} AND s.deleted_at IS NULL AND s.status <> 'cancelada'
       AND ${units === null ? sql`TRUE` : sql`CASE WHEN s.business_unit_id IS NULL THEN TRUE ELSE s.business_unit_id = ANY (${uuids(units)}) END`}
       AND ${query.ownerId === null ? sql`TRUE` : sql`EXISTS (SELECT 1 FROM public.pos_cash_registers AS t
             WHERE t.id = s.register_id AND t.tenant_id = s.tenant_id AND t.company_id = s.company_id AND t.created_by = ${query.ownerId})`}
       AND s.business_date >= ${query.from}::date AND s.business_date < ${query.to}::date + 1
     GROUP BY s.business_date`);
  return { operacional_caixa_vendas: sumOf(days, 'cents'), operacional_caixa_vendas_quantidade: sumOf(days, 'n') };
}

const READERS: Readonly<Record<OperationalRawBlock, (tx: DatabaseTransaction, query: OperationalRawQuery) => Promise<OperationalRawTotals>>> = Object.freeze({
  clientes: customers, crm: funnel, tarefas: tasks, produtos: catalog, conversas: conversations, financeiro: finance, caixa: posSales,
});

export const postgresOperationalRawReader: OperationalRawReader = (tx, block, query) => READERS[block](tx, query);
