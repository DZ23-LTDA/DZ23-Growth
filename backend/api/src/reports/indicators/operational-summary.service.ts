import { CARD_NOTE, OFFLINE_NOTE } from '../../../../shared/src/report-metric-texts.js';
import { instantOfLocalText } from '../../../../shared/src/business-date.js';
import { ratioBp } from '../../../../shared/src/report-compare.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { workspaceAccessTarget } from '../../access-control/require-access.js';
import { titleVisibilityFor } from '../../finance/ledger/title-visibility.js';
import { partyListScope } from '../../routes/parties/party-access.js';
import { salesListScope } from '../../sales/sales-access.js';
import { OPERATIONAL_METRICS } from '../catalog/metrics/operacional.metrics.js';
import { ReportEngineError } from '../engine/report-envelope.js';
import { reportOwnOnly } from '../engine/report-scope.js';
import { restrictedNames } from '../restricted-names.js';

import type { MetricBasis } from '../../../../shared/src/report-metric.types.js';
import type { BusinessDate, Period } from '../../../../shared/src/report-period.js';
import type { AccessTarget } from '../../access-control/access-policy.js';
import type { AccessResource } from '../../access-control/access.types.js';
import type { TitleVisibility } from '../../finance/ledger/ledger.types.js';
import type { ReportRunContext } from '../types.js';
import type { OperationalPeriodSource, OperationalReadScope, OperationalSummaryReader, OperationalTaskRecord } from './operational-summary.reader.js';

/*
 * F6-I1 (REQ-F6-009, REQ-F6-038, REQ-F6-041; ADR-0009 §2.3, §2.6): RESUMO OPERACIONAL calculado no servidor. Substitui os
 * cartões que `src/pages/ReportsPage.tsx` somava no navegador (a remoção do cálculo do navegador é da L1/F1).
 *
 * Cada bloco só com o acesso da SUA fonte e o módulo ligado — a regra que a página aplicava no navegador
 * (`ReportsPage.tsx:240-254`) passa para cá:
 *   - módulo desligado → o bloco NÃO aparece (não é "sem permissão");
 *   - sem o acesso da fonte → o bloco sai `null` e o nome vai em `restricted` (nunca um 0 inventado);
 *   - "só os seus" / escopo / unidade cortam o número → `partial: true` (a tela avisa "parcial pelo seu acesso").
 *
 * Fórmulas (todas no catálogo, `catalog/metrics/operacional.metrics.ts`):
 *   - conversão do CRM = ganhas ÷ (ganhas + perdidas) do período, em pontos-base por `ratioBp` (NBR 5891); sem nenhuma
 *     fechada → `null` ("sem base"). RULING (README da I1): o navegador dividia as ganhas por TODAS as oportunidades,
 *     inclusive as abertas (2 ganhas, 1 perdida, 2 abertas → 40 %); o certo é 66,67 % (6667 bp);
 *   - tarefa atrasada = a regra do Início/T-O18-03 (`isTaskOverdue`): data pura antes do dia da empresa; instante antes
 *     de agora; vazio, inválido ou dia que não existe nunca atrasa;
 *   - financeiro = a regra do Início (recebido do caixa do razão; em aberto e vencido da lista de títulos);
 *   - caixa = vendas concluídas do PDV v2 lidas no servidor (não o `usePosSales` legado do navegador).
 *
 * FIX-L1 (R-F6-33) devolve o que a tela antiga mostrava: Faturas, Total/Concluídas/Alta prioridade das tarefas, Itens/Produtos/Serviços
 * do catálogo e Total/SLA estourado/Resolvidas dos atendimentos. "Todo o período" começa no primeiro registro que a pessoa
 * vê e termina hoje. O que o segura com muito dado: as somas são do banco (a resposta tem tamanho fixo) e `timeBudgetMs`
 * limita o resumo INTEIRO, não cada consulta; estourou → 503 REPORT_TIMEOUT.
 */

export const OPERATIONAL_BLOCKS = ['clientes', 'crm', 'tarefas', 'produtos', 'conversas', 'financeiro', 'caixa'] as const;
export type OperationalBlockKey = typeof OPERATIONAL_BLOCKS[number];

/** Fonte de cada bloco: módulos (basta um ligado) e o recurso de acesso que o revela. */
export const OPERATIONAL_BLOCK_SOURCES: Readonly<Record<OperationalBlockKey, { modules: readonly string[]; resource: AccessResource }>> = Object.freeze({
  clientes: { modules: ['contacts'], resource: 'customers' },
  crm: { modules: ['crm'], resource: 'sales' },
  tarefas: { modules: ['tasks'], resource: 'tasks' },
  produtos: { modules: ['products', 'inventory'], resource: 'products' },
  conversas: { modules: ['whatsapp'], resource: 'inbox' },
  financeiro: { modules: ['finance'], resource: 'finance_receivables' },
  caixa: { modules: ['pos'], resource: 'pos' },
});

/** Quem não vê NENHUMA destas fontes recebe 403 antes de ler a consulta. */
export const OPERATIONAL_SOURCE_TARGETS: readonly AccessTarget[] = Object.freeze(
  OPERATIONAL_BLOCKS.map((block) => ({ resource: OPERATIONAL_BLOCK_SOURCES[block].resource, action: 'view' as const })),
);

export interface OperationalSummaryBlocks {
  clientes?: { totalCount: number; newCount: number } | null;
  crm?: { openCount: number; wonCount: number; lostCount: number; conversionBp: number | null; openValueCents: number } | null;
  tarefas?: { totalCount: number; openCount: number; doneCount: number; overdueCount: number; highPriorityCount: number } | null;
  produtos?: { totalCount: number; activeCount: number; productsCount: number; servicesCount: number } | null;
  conversas?: { totalCount: number; pendingCount: number; overdueCount: number; resolvedCount: number } | null;
  financeiro?: { receivedCents: number; openCents: number; overdueCents: number; periodTitlesCount: number } | null;
  caixa?: { salesCents: number; salesCount: number } | null;
}

export interface OperationalSummary {
  period: Period;
  /** O período é "todo o período" (do primeiro registro até hoje). */
  allTime: boolean;
  timeZone: string;
  /** "Hoje" da empresa (corte de tarefa atrasada e de título vencido). */
  today: BusinessDate;
  /** Bloco ausente = módulo desligado; `null` = sem acesso à fonte (nome em `restricted`). */
  blocks: OperationalSummaryBlocks;
  restricted: OperationalBlockKey[];
  /** O acesso de quem vê cortou parte de algum número ("só os seus", escopo de centro/conta, unidade). */
  partial: boolean;
  /** Chaves do catálogo usadas (só as dos blocos com número). */
  metrics: string[];
  metricBases: Record<string, MetricBasis>;
  limitations: string[];
  generatedAt: string;
  dataAsOf: string;
}

/** Situações de tarefa que contam como fechada (as mesmas do Início, `dashboard.service.ts`). */
const CLOSED_TASK_STATUSES: ReadonlySet<string> = new Set(['done', 'closed', 'completed', 'concluida', 'concluída', 'concluido', 'concluído']);
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** Data pura de um dia que existe (2026-02-30 não existe). */
function existingDateOnly(value: string): boolean {
  const match = DATE_ONLY.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Tarefa atrasada (regra do Início e da T-O18-03): prazo de data pura (AAAA-MM-DD de um dia que existe) atrasa se for
 * ANTES do dia de hoje da empresa; prazo com horário atrasa se o instante já passou (sem fuso escrito, a hora é a da empresa,
 * nunca a do servidor: FIX-F6-W4); vazio ou inválido nunca atrasa. `timeZone` ausente = o padrão da empresa (Brasília).
 */
export function isTaskOverdue(due: unknown, clock: { today: BusinessDate; nowMs: number; timeZone?: string }): boolean {
  if (typeof due !== 'string') return false;
  const raw = due.trim();
  if (raw === '') return false;
  if (DATE_ONLY.test(raw)) return existingDateOnly(raw) && raw < clock.today;
  const instant = instantOfLocalText(raw, clock.timeZone);
  return instant !== undefined && instant < clock.nowMs;
}

/** Prioridade da tarefa como a tela de Tarefas a escreve; a Sofia grava em inglês ("high", "urgent"). Fora da lista = Média. */
export function taskPriorityLabel(priority: unknown): 'Alta' | 'Média' | 'Baixa' {
  const value = typeof priority === 'string' ? priority.trim().toLocaleLowerCase('pt-BR') : '';
  if (['alta', 'high', 'urgent'].includes(value)) return 'Alta';
  return ['baixa', 'low'].includes(value) ? 'Baixa' : 'Média';
}

export function isOpenTask(record: Pick<OperationalTaskRecord, 'status'>): boolean {
  const status = typeof record.status === 'string' ? record.status.trim().toLocaleLowerCase('pt-BR') : '';
  return !CLOSED_TASK_STATUSES.has(status);
}

const restrictedView = (view: TitleVisibility): boolean => view.ownerId !== undefined || view.costCenterIds !== 'all' || view.bankAccountIds !== 'all';

export interface SummarizeOperationalInput {
  ctx: ReportRunContext;
  period: Period | 'todo_o_periodo';
  /** Blocos cujo módulo está ligado na empresa (os demais não aparecem). */
  enabledBlocks: ReadonlySet<OperationalBlockKey>;
  reader: OperationalSummaryReader;
  /** Tempo total do resumo, somando todas as consultas. Sem ele vale só o limite por consulta do motor. */
  timeBudgetMs?: number;
  /** Relógio que só anda para a frente (padrão: `performance.now`). */
  elapsedMs?: () => number;
}

/** Um número do resumo: a métrica do catálogo, o rótulo da tela e o valor no bloco. Fonte única da tela, do arquivo e das métricas. */
export interface OperationalIndicator { metricKey: string; label: string; kind: 'centavos' | 'inteiro' | 'pontos_base'; value: number | null }

type Definitions = { [Block in OperationalBlockKey]: ReadonlyArray<Omit<OperationalIndicator, 'value'> & { read: (block: NonNullable<OperationalSummaryBlocks[Block]>) => number | null }> };

const INDICATORS: Readonly<Definitions> = Object.freeze<Definitions>({
  clientes: [
    { metricKey: 'operacional_clientes_cadastrados', label: 'Clientes cadastrados', kind: 'inteiro', read: (b) => b.totalCount },
    { metricKey: 'operacional_clientes_novos', label: 'Clientes novos no período', kind: 'inteiro', read: (b) => b.newCount },
  ],
  crm: [
    { metricKey: 'operacional_oportunidades_abertas', label: 'Oportunidades abertas', kind: 'inteiro', read: (b) => b.openCount },
    { metricKey: 'operacional_oportunidades_ganhas', label: 'Oportunidades ganhas no período', kind: 'inteiro', read: (b) => b.wonCount },
    { metricKey: 'operacional_oportunidades_perdidas', label: 'Oportunidades perdidas no período', kind: 'inteiro', read: (b) => b.lostCount },
    { metricKey: 'operacional_conversao_crm_bp', label: 'Conversão do funil no período', kind: 'pontos_base', read: (b) => b.conversionBp },
    { metricKey: 'operacional_funil_aberto', label: 'Valor do funil aberto', kind: 'centavos', read: (b) => b.openValueCents },
  ],
  tarefas: [
    { metricKey: 'operacional_tarefas_total', label: 'Total de tarefas', kind: 'inteiro', read: (b) => b.totalCount },
    { metricKey: 'operacional_tarefas_abertas', label: 'Tarefas abertas', kind: 'inteiro', read: (b) => b.openCount },
    { metricKey: 'operacional_tarefas_concluidas', label: 'Tarefas concluídas', kind: 'inteiro', read: (b) => b.doneCount },
    { metricKey: 'operacional_tarefas_atrasadas', label: 'Tarefas atrasadas', kind: 'inteiro', read: (b) => b.overdueCount },
    { metricKey: 'operacional_tarefas_alta_prioridade', label: 'Tarefas de alta prioridade', kind: 'inteiro', read: (b) => b.highPriorityCount },
  ],
  produtos: [
    { metricKey: 'operacional_catalogo_itens', label: 'Itens no catálogo', kind: 'inteiro', read: (b) => b.totalCount },
    { metricKey: 'operacional_produtos_ativos', label: 'Itens ativos (produtos, serviços e kits)', kind: 'inteiro', read: (b) => b.activeCount },
    { metricKey: 'operacional_catalogo_produtos', label: 'Produtos no catálogo', kind: 'inteiro', read: (b) => b.productsCount },
    { metricKey: 'operacional_catalogo_servicos', label: 'Serviços no catálogo', kind: 'inteiro', read: (b) => b.servicesCount },
  ],
  conversas: [
    { metricKey: 'operacional_conversas_total', label: 'Total de atendimentos', kind: 'inteiro', read: (b) => b.totalCount },
    { metricKey: 'operacional_conversas_pendentes', label: 'Atendimentos pendentes', kind: 'inteiro', read: (b) => b.pendingCount },
    { metricKey: 'operacional_conversas_atrasadas', label: 'Atendimentos com SLA estourado', kind: 'inteiro', read: (b) => b.overdueCount },
    { metricKey: 'operacional_conversas_resolvidas', label: 'Atendimentos resolvidos', kind: 'inteiro', read: (b) => b.resolvedCount },
  ],
  financeiro: [
    { metricKey: 'operacional_recebido', label: 'Recebido no período', kind: 'centavos', read: (b) => b.receivedCents },
    { metricKey: 'operacional_contas_a_receber_em_aberto', label: 'Contas a receber em aberto', kind: 'centavos', read: (b) => b.openCents },
    { metricKey: 'operacional_contas_a_receber_vencidas', label: 'Contas a receber vencidas', kind: 'centavos', read: (b) => b.overdueCents },
    { metricKey: 'operacional_faturas_periodo', label: 'Faturas no período', kind: 'inteiro', read: (b) => b.periodTitlesCount },
  ],
  caixa: [
    { metricKey: 'operacional_caixa_vendas', label: 'Vendas do caixa no período', kind: 'centavos', read: (b) => b.salesCents },
    { metricKey: 'operacional_caixa_vendas_quantidade', label: 'Quantidade de vendas do caixa no período', kind: 'inteiro', read: (b) => b.salesCount },
  ],
});

/** Os números de um bloco, na ordem da tela; bloco ausente ou restrito → lista vazia. */
export function operationalIndicators(blocks: OperationalSummaryBlocks, block: OperationalBlockKey): OperationalIndicator[] {
  const list = <Block extends OperationalBlockKey>(key: Block): OperationalIndicator[] => {
    const value = blocks[key];
    if (value === undefined || value === null) return [];
    return INDICATORS[key].map(({ metricKey, label, kind, read }) => ({ metricKey, label, kind, value: read(value as NonNullable<OperationalSummaryBlocks[Block]>) }));
  };
  return list(block);
}

/** Blocos com número que depende do período. */
const PERIOD_SOURCES: readonly OperationalPeriodSource[] = Object.freeze(['clientes', 'crm', 'financeiro', 'caixa'] as const);
const BASIS_BY_KEY: ReadonlyMap<string, MetricBasis> = new Map(OPERATIONAL_METRICS.map((metric) => [metric.key, metric.basis]));

const GENERAL_LIMITATIONS: readonly string[] = Object.freeze([
  'Resumo da empresa ativa, calculado no servidor no momento da consulta, com o acesso de quem vê.',
  'Clientes, oportunidades, tarefas, produtos, conversas e financeiro não têm unidade de negócio: somam a empresa inteira; só o caixa respeita a unidade.',
  'Posições (abertas, ativos, pendentes, em aberto, vencido) são da data da consulta; o período vale para novos, ganhas, perdidas, recebido, faturas e vendas do caixa.',
]);

/** Monta o resumo dentro da transação de leitura do motor (`ctx.tx`), com o acesso de quem vê (`ctx.access`). */
export async function summarizeOperational(input: SummarizeOperationalInput): Promise<OperationalSummary> {
  const { ctx, enabledBlocks, reader } = input;
  const actorId = ctx.actorId;
  const access = ctx.access;
  const blocks: OperationalSummaryBlocks = {};
  const restricted: OperationalBlockKey[] = [];
  let partial = false;
  const can = (block: OperationalBlockKey) => decideAccess(actorId, access, { resource: OPERATIONAL_BLOCK_SOURCES[block].resource, action: 'view' }).allowed;
  const deny = (block: OperationalBlockKey) => {
    restricted.push(block);
    return null;
  };
  const elapsedMs = input.elapsedMs ?? (() => performance.now());
  const startedAt = elapsedMs();
  /** Antes de cada fonte: as consultas dela só podem gastar o que sobrou do tempo total. */
  const keepBudget = async (): Promise<void> => {
    if (input.timeBudgetMs === undefined) return;
    const left = Math.ceil(input.timeBudgetMs - (elapsedMs() - startedAt));
    if (left <= 0) throw new ReportEngineError('REPORT_TIMEOUT', { timeBudgetMs: input.timeBudgetMs });
    await reader.limitTime(ctx.tx, left);
  };

  const place = {
    tenantId: ctx.tenantId, companyId: ctx.companyId, businessUnitIds: ctx.businessUnitIds === null ? null : [...ctx.businessUnitIds],
    timeZone: ctx.timeZone, today: ctx.today,
  };
  const allTime = input.period === 'todo_o_periodo';
  let period: Period;
  if (input.period === 'todo_o_periodo') {
    await keepBudget();
    const customers = partyListScope(actorId, access, 'customer');
    const opportunities = salesListScope(actorId, access);
    // Fonte negada nem é pedida (`can`); nas outras vale o recorte dos números, para a data de quem a pessoa não vê não aparecer.
    const first = await reader.firstActivityDate(ctx.tx, place, PERIOD_SOURCES.filter((block) => enabledBlocks.has(block) && can(block)), {
      customersOwnerId: customers.mode === 'own' ? customers.ownerId : null, opportunitiesOwnerId: opportunities.mode === 'own' ? opportunities.ownerId : null,
      posOwnerId: reportOwnOnly(access, 'pos') ? actorId : null,
      titles: { receber: titleVisibilityFor(actorId, access, 'receber'), pagar: titleVisibilityFor(actorId, access, 'pagar') },
    });
    period = { from: first !== null && first < ctx.today ? first : ctx.today, to: ctx.today };
  } else {
    period = input.period;
  }
  const scope: OperationalReadScope = { ...place, period };

  for (const block of OPERATIONAL_BLOCKS) {
    if (!enabledBlocks.has(block)) continue;
    await keepBudget();
    switch (block) {
      case 'clientes': {
        const reach = partyListScope(actorId, access, 'customer');
        if (reach.mode === 'denied') { blocks.clientes = deny(block); break; }
        const ownerId = reach.mode === 'own' ? reach.ownerId : null;
        partial ||= ownerId !== null;
        blocks.clientes = await reader.customers(ctx.tx, scope, ownerId);
        break;
      }
      case 'crm': {
        const reach = salesListScope(actorId, access);
        if (reach.mode === 'denied') { blocks.crm = deny(block); break; }
        const ownerId = reach.mode === 'own' ? reach.ownerId : null;
        partial ||= ownerId !== null;
        const funnel = await reader.opportunities(ctx.tx, scope, ownerId);
        blocks.crm = {
          openCount: funnel.openCount, wonCount: funnel.wonCount, lostCount: funnel.lostCount,
          conversionBp: ratioBp(funnel.wonCount, funnel.wonCount + funnel.lostCount),
          openValueCents: funnel.openValueCents,
        };
        break;
      }
      case 'tarefas': {
        if (!can(block)) { blocks.tarefas = deny(block); break; }
        const all = await reader.tasks(ctx.tx, scope);
        // O MESMO filtro por registro da lista de tarefas (`filterByAccess`): "só os seus", conta e centro do registro.
        const visible = all.filter((record) => decideAccess(actorId, access, workspaceAccessTarget('tasks', { ...record }, 'view')).allowed);
        partial ||= visible.length < all.length;
        const open = visible.filter(isOpenTask);
        const clock = { today: ctx.today, nowMs: Date.parse(ctx.generatedAt), timeZone: ctx.timeZone };
        blocks.tarefas = {
          totalCount: visible.length, openCount: open.length, doneCount: visible.length - open.length,
          overdueCount: open.filter((record) => isTaskOverdue(record.dueAt, clock)).length,
          highPriorityCount: visible.filter((record) => taskPriorityLabel(record.priority) === 'Alta').length,
        };
        break;
      }
      case 'produtos': {
        if (!can(block)) { blocks.produtos = deny(block); break; }
        const ownerId = reportOwnOnly(access, 'products') ? actorId : null;
        partial ||= ownerId !== null;
        blocks.produtos = await reader.catalogItems(ctx.tx, scope, ownerId);
        break;
      }
      case 'conversas': {
        if (!can(block)) { blocks.conversas = deny(block); break; }
        const assigneeId = reportOwnOnly(access, 'inbox') ? actorId : null;
        partial ||= assigneeId !== null;
        blocks.conversas = await reader.conversations(ctx.tx, scope, assigneeId, ctx.generatedAt);
        break;
      }
      case 'financeiro': {
        const view = titleVisibilityFor(actorId, access, 'receber');
        if (view === null) { blocks.financeiro = deny(block); break; }
        const payables = titleVisibilityFor(actorId, access, 'pagar');
        partial ||= restrictedView(view) || (payables !== null && restrictedView(payables));
        blocks.financeiro = {
          ...await reader.receivables(ctx.tx, scope, view),
          periodTitlesCount: await reader.periodTitlesCount(ctx.tx, scope, { receber: view, pagar: payables }),
        };
        break;
      }
      case 'caixa': {
        if (!can(block)) { blocks.caixa = deny(block); break; }
        const ownerId = reportOwnOnly(access, 'pos') ? actorId : null;
        partial ||= ownerId !== null || scope.businessUnitIds !== null;
        const sales = await reader.posSales(ctx.tx, scope, ownerId);
        blocks.caixa = { salesCents: sales.totalCents, salesCount: sales.count };
        break;
      }
    }
  }

  const metrics = OPERATIONAL_BLOCKS.flatMap((block) => operationalIndicators(blocks, block)).map((indicator) => indicator.metricKey);
  const metricBases: Record<string, MetricBasis> = Object.create(null) as Record<string, MetricBasis>;
  for (const key of metrics) {
    const basis = BASIS_BY_KEY.get(key);
    if (basis === undefined) throw new Error(`OPERATIONAL_SUMMARY_METRIC_MISSING:${key}`);
    metricBases[key] = basis;
  }
  const limitations = [...GENERAL_LIMITATIONS];
  if (blocks.financeiro) limitations.push(CARD_NOTE);
  if (blocks.caixa) limitations.push(OFFLINE_NOTE);
  if (partial) limitations.push('Parcial pelo seu acesso: parte dos registros ficou de fora ("só os seus", centro de custo, conta bancária ou unidade).');
  if (restricted.length > 0) limitations.push(`Sem acesso para ver: ${restrictedNames(restricted)}.`);

  return {
    period: { from: period.from, to: period.to }, allTime, timeZone: ctx.timeZone, today: ctx.today, blocks, restricted, partial,
    metrics, metricBases: { ...metricBases }, limitations, generatedAt: ctx.generatedAt, dataAsOf: ctx.dataAsOf,
  };
}
