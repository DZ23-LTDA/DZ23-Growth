import { z } from 'zod';

import { CARD_NOTE } from '../../../../shared/src/report-metric-texts.js';
import { instantOfLocalText } from '../../../../shared/src/business-date.js';
import { assertSafeCents } from '../../../../shared/src/money.js';
import { businessDateIn } from '../../../../shared/src/report-period.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { isRestrictedVisibility, titleVisibilityFor } from '../../finance/ledger/title-visibility.js';
import { METRIC_CATALOG } from '../catalog/index.js';
import { buildReportResult, keysetKinds, metricLookupOf, nextCursorOf, pageWindow, reportFiltersSchema, reportOwnOnly } from '../engine/index.js';
import { postgresOperationalSummaryReader } from '../indicators/operational-summary.reader.js';
import { isOpenTask, isTaskOverdue, operationalIndicators, summarizeOperational, taskPriorityLabel } from '../indicators/operational-summary.service.js';
import { postgresOperationalRawReader } from '../reconciliation/operational-raw.reader.js';
import { operationalConference } from './operational-conference.js';
import { LIST_KEYS, postgresOperationalListsReader } from './operational-lists.reader.js';

import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { AccessDecision } from '../../access-control/access-policy.js';
import type { AccessResource, EffectiveAccess } from '../../access-control/access.types.js';
import type { KeysetKey, KeysetRow, MetricLookup, ReportBaseFilters } from '../engine/index.js';
import type { OperationalSummaryReader } from '../indicators/operational-summary.reader.js';
import type { OperationalBlockKey, OperationalSummary } from '../indicators/operational-summary.service.js';
import type { OperationalRawReader } from '../reconciliation/operational-raw.reader.js';
import type { LibraryReport, ReconciliationLine, ReportColumn, ReportResult, ReportRunContext } from '../types.js';
import type { OperationalListsReader, TaskFact, TitleFact } from './operational-lists.reader.js';

/*
 * FIX-L1 (R-F6-33): as listas da antiga página de Relatórios (Financeiro, CRM, Tarefas, Produtos, Atendimentos e PDV) como relatórios
 * da biblioteca. Exportar e imprimir usam o caminho que já existe (D2/E2): acesso conferido, trilha, proteção contra fórmula e CSV,
 * XLSX ou PDF. Cada lista tem ao menos as colunas da tela antiga, com os mesmos nomes.
 *
 * - Os totais NÃO são recalculados aqui: são os do resumo operacional (`summarizeOperational`), na mesma transação, para o arquivo e o
 *   cartão mostrarem o mesmo número.
 * - Período: vale para as contas e para o caixa. Oportunidades, tarefas, catálogo e atendimentos listam a posição de agora, inteira,
 *   como a tela antiga; o período só muda as ganhas, as perdidas e a conversão.
 * - Acesso: o da fonte de cada lista. "Só os seus" e unidade cortam no banco e o resultado sai `partial`.
 */

/** Lista paginada no banco: aceita período maior que 366 dias ("todo o período"). O motor lê isto (junção no README da FIX-L1). */
export type LongPeriodReport<F, R> = LibraryReport<F, R> & { longPeriod: true };

export interface OperationalListsOptions {
  reader?: OperationalListsReader;
  summaryReader?: OperationalSummaryReader;
  /** Fonte bruta do bloco de conferência (outra consulta, nunca a do relatório). */
  rawReader?: OperationalRawReader;
  metricLookup?: MetricLookup;
}

type ListRow = Record<string, string | number | null>;
type BaseFilters = ReportBaseFilters;
type SimpleList = LongPeriodReport<BaseFilters, ListRow>;

const yesNo = (value: boolean): string => (value ? 'Sim' : 'Não');
const column = (key: string, label: string, kind: ReportColumn['kind'] = 'texto'): ReportColumn => ({ key, label, kind });
const COMPANY = 'Relatório da empresa ativa; outras empresas do grupo ficam de fora.';
const NO_DEMO = 'Registros de demonstração e apagados não entram.';
const SNAPSHOT = 'A lista é a posição na hora da consulta, inteira: o período não tira nenhuma linha.';
const PARTIAL = 'Parcial pelo seu acesso: só aparecem os registros que o seu perfil pode ver.';

const canView = (resource: AccessResource) => (actorId: string, access: EffectiveAccess): AccessDecision => decideAccess(actorId, access, { resource, action: 'view' });
const ownerOf = (ctx: ReportRunContext, resource: AccessResource): string | null => (reportOwnOnly(ctx.access, resource) ? ctx.actorId : null);

const TITLE_STATUS: Readonly<Record<TitleFact['status'], string>> = { aberta: 'Aberta', parcial: 'Parcial', paga: 'Paga', cancelada: 'Cancelada', renegociada: 'Renegociada' };
const OPPORTUNITY_STATUS = { aberta: 'Aberta', ganha: 'Ganha', perdida: 'Perdida' } as const;
const ITEM_TYPE: Readonly<Record<string, string>> = { produto: 'Produto', servico: 'Serviço', kit: 'Kit' };
const CONVERSATION_STATUS: Readonly<Record<string, string>> = { open: 'Aberta', pending: 'Aguardando', assigned: 'Em atendimento', resolved: 'Resolvida' };
const CONVERSATION_PRIORITY: Readonly<Record<string, string>> = { urgent: 'Alta', high: 'Alta', normal: 'Média', low: 'Baixa' };

function taskStatusLabel(task: TaskFact): string {
  if (!isOpenTask(task)) return 'Concluída';
  const status = typeof task.status === 'string' ? task.status.trim().toLocaleLowerCase('pt-BR') : '';
  return ['em andamento', 'in_progress', 'progress'].includes(status) ? 'Em andamento' : 'Pendente';
}

/** Dia do prazo: data pura como está; instante no dia da empresa (nunca o dia UTC); inválido ou de dia que não existe → vazio. */
function taskDueDay(due: unknown, timeZone: string): BusinessDate | null {
  if (typeof due !== 'string') return null;
  const raw = due.trim();
  const instant = instantOfLocalText(/^\d{4}-\d{2}-\d{2}$/u.test(raw) ? `${raw}T12:00` : raw, timeZone);
  return instant === undefined ? null : businessDateIn(new Date(instant), timeZone);
}

const simpleFilters = reportFiltersSchema({});
const posFilters = reportFiltersSchema({
  turnoId: z.uuid({ error: 'Filtro turno: use um identificador válido.' }).optional(),
  terminalId: z.uuid({ error: 'Filtro terminal: use um identificador válido.' }).optional(),
  vendedorId: z.string().trim().min(1).max(200).optional(),
});
type PosFilters = z.output<typeof posFilters>;

const TITLE_METRICS = ['operacional_recebido', 'operacional_contas_a_receber_em_aberto', 'operacional_contas_a_receber_vencidas'] as const;
const INVOICES_METRIC = 'operacional_faturas_periodo';

interface ListOutput {
  columns: ReportColumn[];
  rows: ListRow[];
  /** A última linha lida: traz a chave da continuação quando existe outra página. */
  last: KeysetRow | undefined;
  total: number;
  summary: OperationalSummary;
  block: OperationalBlockKey;
  /** Padrão: os números do bloco do resumo. */
  totals?: Record<string, number | null>;
  metrics?: string[];
  reconciliation?: ReconciliationLine[];
  /** Padrão: o do resumo. */
  partial?: boolean;
  restricted?: string[];
  limitations: string[];
}

/** As seis listas, na ordem dos cartões da tela. */
export function createOperationalLists(options: OperationalListsOptions = {}): readonly [SimpleList, SimpleList, SimpleList, SimpleList, SimpleList, LongPeriodReport<PosFilters, ListRow>] {
  const reader = options.reader ?? postgresOperationalListsReader;
  const summaryReader = options.summaryReader ?? postgresOperationalSummaryReader;
  const rawReader = options.rawReader ?? postgresOperationalRawReader;
  const lookup = options.metricLookup ?? metricLookupOf(METRIC_CATALOG);

  /** Somas por execução: a exportação lê muitas páginas do MESMO retrato (`ctx`), e elas não mudam entre uma página e outra. */
  const sumsByRun = new WeakMap<ReportRunContext, Map<string, Promise<unknown>>>();
  const once = <T>(ctx: ReportRunContext, key: string, read: () => Promise<T>): Promise<T> => {
    const byKey = sumsByRun.get(ctx) ?? new Map<string, Promise<unknown>>();
    sumsByRun.set(ctx, byKey);
    const known = byKey.get(key) as Promise<T> | undefined;
    if (known) return known;
    const reading = read();
    byKey.set(key, reading);
    return reading;
  };
  const summaryOf = (ctx: ReportRunContext, period: BaseFilters['period'], block: OperationalBlockKey): Promise<OperationalSummary> =>
    once(ctx, `${block}:${period.from}:${period.to}`, () => summarizeOperational({ ctx, period, enabledBlocks: new Set([block]), reader: summaryReader }));

  function list<F extends BaseFilters>(definition: Pick<LibraryReport<F, ListRow>, 'key' | 'title' | 'module' | 'access' | 'filters'> & { keys: readonly KeysetKey[] },
    read: (ctx: ReportRunContext, filters: F) => Promise<ListOutput>): LongPeriodReport<F, ListRow> {
    const { keys, ...report } = definition;
    const keyset = Object.freeze(keysetKinds(keys));
    return {
      ...report,
      longPeriod: true,
      keyset,
      async run(ctx, filters): Promise<ReportResult<ListRow>> {
        const output = await read(ctx, filters);
        const indicators = operationalIndicators(output.summary.blocks, output.block);
        const partial = output.partial ?? output.summary.partial;
        return buildReportResult(ctx, {
          reportKey: definition.key, title: definition.title, period: filters.period, columns: output.columns, rows: output.rows,
          page: { page: filters.page, pageSize: filters.pageSize, total: output.total, nextCursor: nextCursorOf(ctx, definition.key, keyset, filters, output.last?.nextKey) },
          totals: output.totals ?? Object.fromEntries(indicators.map((indicator) => [indicator.metricKey, indicator.value])),
          metrics: output.metrics ?? indicators.map((indicator) => indicator.metricKey),
          reconciliation: output.reconciliation ?? [], partial, restricted: output.restricted ?? [],
          limitations: [...output.limitations, ...(partial ? [PARTIAL] : []), COMPANY],
        }, lookup);
      },
    };
  }
  /** Conferência de lista: cada número do bloco e a quantidade de linhas, contra a fonte bruta. Uma vez por execução. */
  const conferred = (ctx: ReportRunContext, f: BaseFilters, summary: OperationalSummary, block: OperationalBlockKey, listed: { label: string; total: number; metricKey: string }): Promise<ReconciliationLine[]> =>
    once(ctx, `conferencia:${block}:${f.period.from}:${f.period.to}`, () => operationalConference({ ctx, period: f.period, block, blocks: summary.blocks, reader: rawReader, listed }));
  const match = (label: string, reportCents: number, sourceCents: number, source: string): ReconciliationLine =>
    ({ label, reportCents, sourceCents, differenceCents: assertSafeCents(reportCents - sourceCents), source });

  const titles = list<BaseFilters>({
    key: 'contas_do_periodo', title: 'Contas do período', module: 'finance', filters: simpleFilters, keys: LIST_KEYS.titles,
    access: (actorId, access) => {
      const receivables = canView('finance_receivables')(actorId, access);
      return receivables.allowed ? receivables : canView('finance_payables')(actorId, access);
    },
  }, async (ctx, f) => {
    const views = { receber: titleVisibilityFor(ctx.actorId, ctx.access, 'receber'), pagar: titleVisibilityFor(ctx.actorId, ctx.access, 'pagar') };
    const query = { tenantId: ctx.tenantId, companyId: ctx.companyId, timeZone: ctx.timeZone, period: f.period, today: ctx.today, views };
    const summary = await summaryOf(ctx, f.period, 'financeiro');
    const sums = await once(ctx, `contas:${f.period.from}:${f.period.to}`, () => reader.titlesTotals(ctx.tx, query));
    const facts = await reader.titles(ctx.tx, query, pageWindow(f));
    const shown = new Map(operationalIndicators(summary.blocks, 'financeiro').map((indicator) => [indicator.metricKey, indicator.value]));
    return {
      summary, block: 'financeiro', total: sums.total, last: facts.at(-1),
      columns: [column('cliente', 'Cliente'), column('descricao', 'Descrição'), column('valorCents', 'Valor', 'centavos'), column('situacao', 'Status'),
        column('vencimento', 'Vencimento', 'data'), column('tipo', 'Tipo'), column('emAbertoCents', 'Em aberto', 'centavos'), column('pagoEm', 'Pago em', 'data')],
      rows: facts.map((fact) => ({
        id: fact.id, cliente: fact.partyName, descricao: fact.description, valorCents: fact.amountCents, situacao: fact.overdue ? 'Vencida' : TITLE_STATUS[fact.status],
        vencimento: fact.dueDate, tipo: fact.direction === 'receber' ? 'A receber' : 'A pagar', emAbertoCents: fact.openCents, pagoEm: fact.paidOn,
      })),
      // Quem não vê contas a receber recebe os três primeiros vazios (nunca zero); as faturas são as que ele vê.
      totals: { ...Object.fromEntries(TITLE_METRICS.map((key) => [key, shown.get(key) ?? null])), [INVOICES_METRIC]: sums.total },
      metrics: [...TITLE_METRICS, INVOICES_METRIC],
      restricted: TITLE_METRICS.filter((key) => !shown.has(key)),
      partial: [views.receber, views.pagar].some((view) => view !== null && isRestrictedVisibility(view)),
      reconciliation: [match('Valor das contas da lista × baixas do período + contas criadas no período', sums.amountCents,
        assertSafeCents(sums.paidSourceCents + sums.otherSourceCents), 'Baixas não estornadas do período + contas criadas no período')],
      limitations: [
        'A conta paga entra pelo dia do pagamento; a que ainda não foi paga, pelo dia em que foi criada.',
        ...(views.receber === null ? [] : [CARD_NOTE]),
        '"Cliente" é a pessoa da conta: nas contas a pagar, é o fornecedor. A situação e o valor em aberto de cada conta são de hoje, também em mês já fechado; os totais em aberto e vencido também, e só das contas a receber.',
        ...(views.receber === null ? ['Sem acesso às contas a receber: a lista traz só as contas a pagar.'] : []),
        ...(views.pagar === null ? ['Sem acesso às contas a pagar: a lista traz só as contas a receber.'] : []),
      ],
    };
  });

  const opportunities = list<BaseFilters>({ key: 'oportunidades', title: 'Oportunidades do funil', module: 'crm', filters: simpleFilters, keys: LIST_KEYS.opportunities, access: canView('sales') }, async (ctx, f) => {
    const summary = await summaryOf(ctx, f.period, 'crm');
    const page = await reader.opportunities(ctx.tx, { tenantId: ctx.tenantId, companyId: ctx.companyId, ownerId: ownerOf(ctx, 'sales') }, pageWindow(f));
    return {
      summary, block: 'crm', total: page.total, last: page.items.at(-1),
      columns: [column('titulo', 'Oportunidade'), column('contato', 'Contato'), column('valorCents', 'Valor', 'centavos'), column('etapa', 'Etapa'), column('situacao', 'Situação'), column('funil', 'Funil')],
      rows: page.items.map((item) => ({
        id: item.id, titulo: item.title, contato: item.contactName, valorCents: item.valueCents, etapa: item.stage, situacao: OPPORTUNITY_STATUS[item.status], funil: item.pipeline,
      })),
      reconciliation: [match('Valor das oportunidades abertas da lista × valor do funil aberto do resumo', page.openValueCents, summary.blocks.crm?.openValueCents ?? 0,
        'Resumo operacional (oportunidades com situação aberta), no mesmo retrato')],
      limitations: [SNAPSHOT, 'Ganhas, perdidas e conversão dos totais são só as decididas no período; conversão = ganhas ÷ (ganhas + perdidas).', NO_DEMO],
    };
  });

  const tasks = list<BaseFilters>({ key: 'tarefas', title: 'Tarefas', module: 'tasks', filters: simpleFilters, keys: LIST_KEYS.tasks, access: canView('tasks') }, async (ctx, f) => {
    const summary = await summaryOf(ctx, f.period, 'tarefas');
    const ownerId = ownerOf(ctx, 'tasks');
    const page = await reader.tasks(ctx.tx, { tenantId: ctx.tenantId, companyId: ctx.companyId, ownerId }, pageWindow(f));
    const clock = { today: ctx.today, nowMs: Date.parse(ctx.generatedAt), timeZone: ctx.timeZone };
    return {
      summary, block: 'tarefas', total: page.total, last: page.items.at(-1), partial: ownerId !== null,
      columns: [column('titulo', 'Título'), column('responsavel', 'Responsável'), column('prioridade', 'Prioridade'), column('situacao', 'Status'), column('prazo', 'Prazo', 'data'), column('atrasada', 'Atrasada')],
      rows: page.items.map((item) => ({
        id: item.id, titulo: typeof item.title === 'string' ? item.title : 'Tarefa sem título', responsavel: typeof item.owner === 'string' ? item.owner : 'Sem responsável',
        prioridade: taskPriorityLabel(item.priority), situacao: taskStatusLabel(item), prazo: taskDueDay(item.dueAt, ctx.timeZone),
        atrasada: yesNo(isOpenTask(item) && isTaskOverdue(item.dueAt, clock)),
      })),
      reconciliation: await conferred(ctx, f, summary, 'tarefas', { label: 'Linhas da lista de tarefas', total: page.total, metricKey: 'operacional_tarefas_total' }),
      limitations: [SNAPSHOT, 'Prazo com hora aparece no dia da empresa; prazo que não é uma data sai vazio.', NO_DEMO],
    };
  });

  const catalog = list<BaseFilters>({ key: 'catalogo_itens', title: 'Produtos e serviços', module: 'products', filters: simpleFilters, keys: LIST_KEYS.catalog, access: canView('products') }, async (ctx, f) => {
    const summary = await summaryOf(ctx, f.period, 'produtos');
    const page = await reader.catalog(ctx.tx, { tenantId: ctx.tenantId, companyId: ctx.companyId, ownerId: ownerOf(ctx, 'products') }, pageWindow(f));
    return {
      summary, block: 'produtos', total: page.total, last: page.items.at(-1),
      columns: [column('sku', 'SKU'), column('nome', 'Nome'), column('unidade', 'Unidade'), column('precoCents', 'Preço', 'centavos'), column('ativo', 'Ativo'), column('tipo', 'Tipo')],
      rows: page.items.map((item) => ({
        id: item.id, sku: item.sku, nome: item.name, unidade: item.unit, precoCents: item.salePriceCents, ativo: yesNo(item.active), tipo: ITEM_TYPE[item.type] ?? item.type,
      })),
      reconciliation: await conferred(ctx, f, summary, 'produtos', { label: 'Linhas da lista de produtos e serviços', total: page.total, metricKey: 'operacional_catalogo_itens' }),
      limitations: [SNAPSHOT, 'Preço é o de venda do cadastro, sem tabela de preço nem desconto. Não é estoque: o item pode estar sem saldo.', NO_DEMO],
    };
  });

  const conversations = list<BaseFilters>({ key: 'atendimentos', title: 'Atendimentos', module: 'whatsapp', filters: simpleFilters, keys: LIST_KEYS.conversations, access: canView('inbox') }, async (ctx, f) => {
    const summary = await summaryOf(ctx, f.period, 'conversas');
    const page = await reader.conversations(ctx.tx, { tenantId: ctx.tenantId, companyId: ctx.companyId, ownerId: ownerOf(ctx, 'inbox'), now: ctx.generatedAt }, pageWindow(f));
    return {
      summary, block: 'conversas', total: page.total, last: page.items.at(-1),
      columns: [column('cliente', 'Cliente'), column('canal', 'Canal'), column('prioridade', 'Prioridade'), column('situacao', 'Status'), column('responsavel', 'Responsável'), column('slaEstourado', 'SLA estourado')],
      rows: page.items.map((item) => ({
        id: item.id, cliente: item.customerName, canal: item.channel === 'web_chat' ? 'Chat' : 'WhatsApp', prioridade: CONVERSATION_PRIORITY[item.priority] ?? item.priority,
        situacao: CONVERSATION_STATUS[item.status] ?? item.status, responsavel: item.assignee ?? '—', slaEstourado: yesNo(item.overdue),
      })),
      reconciliation: await conferred(ctx, f, summary, 'conversas', { label: 'Linhas da lista de atendimentos', total: page.total, metricKey: 'operacional_conversas_total' }),
      limitations: [SNAPSHOT, 'Responsável é o identificador do usuário, o mesmo da tela de Atendimento. Conversa sem prazo gravado nunca conta como SLA estourado.'],
    };
  });

  const posSales = list<PosFilters>({ key: 'vendas_do_caixa', title: 'Vendas do caixa, uma a uma', module: 'pos', filters: posFilters, keys: LIST_KEYS.posSales, access: canView('pos') }, async (ctx, f) => {
    const summary = await summaryOf(ctx, f.period, 'caixa');
    const page = await reader.posSales(ctx.tx, {
      tenantId: ctx.tenantId, companyId: ctx.companyId, timeZone: ctx.timeZone, period: f.period, businessUnitIds: ctx.businessUnitIds === null ? null : [...ctx.businessUnitIds],
      ownerId: ownerOf(ctx, 'pos'), shiftId: f.turnoId ?? null, terminalId: f.terminalId ?? null, sellerId: f.vendedorId ?? null,
    }, pageWindow(f));
    const filtered = f.turnoId !== undefined || f.terminalId !== undefined || f.vendedorId !== undefined;
    return {
      summary, block: 'caixa', total: page.total, last: page.items.at(-1),
      columns: [column('data', 'Data', 'data'), column('itens', 'Itens', 'inteiro'), { ...column('totalCents', 'Total', 'centavos'), metricKey: 'operacional_caixa_vendas' }, column('vendedor', 'Vendedor'), column('venda', 'Venda')],
      rows: page.items.map((item) => ({ id: item.id, data: item.businessDate, itens: item.itemsCount, totalCents: item.totalCents, vendedor: item.seller, venda: item.id })),
      totals: { totalCents: page.totalCents, itens: page.itemsCount, operacional_caixa_vendas_quantidade: page.total },
      reconciliation: filtered ? [] : [match('Total das vendas da lista × vendas do caixa do resumo', page.totalCents, summary.blocks.caixa?.salesCents ?? 0,
        'Resumo operacional (vendas do caixa não canceladas), no mesmo retrato')],
      limitations: [
        'Só as vendas concluídas do caixa, da mais recente para a mais antiga; as canceladas ficam no relatório do caixa.',
        '"Itens" é a quantidade de linhas da venda, não a de unidades: 3 pães e 1 café são 2 itens.',
        '"Vendedor" é o nome digitado na venda; sem ele, o operador do turno.',
        ...(filtered ? ['Com filtro de turno, terminal ou vendedor a conferência fica de fora: o resumo soma o caixa inteiro.'] : []),
      ],
    };
  });

  return [titles, opportunities, tasks, catalog, conversations, posSales];
}

/** As listas com os leitores reais (linha da junção em `reports/library/index.ts`). */
export const operationalLists = createOperationalLists();
