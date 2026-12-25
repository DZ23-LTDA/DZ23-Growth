import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { workspaceAccessTarget } from '../../access-control/require-access.js';
import { titleVisibilityFor } from '../../finance/ledger/title-visibility.js';
import { partyListScope } from '../../routes/parties/party-access.js';
import { salesListScope } from '../../sales/sales-access.js';
import { isTaskOverdue } from './operational-summary.service.js';

import type { BusinessDate } from '../../../../shared/src/report-period.js';
import type { AccessResource } from '../../access-control/access.types.js';
import type { ReportRunContext } from '../types.js';
import type {
  CustomerHealthReader, HealthConversationRecord, HealthCustomer, HealthDeals, HealthReadScope, HealthReceivables, HealthTaskRecord,
} from './customer-health.reader.js';

/*
 * F6-I2 (REQ-F6-039, REQ-F6-038, REQ-F6-041; ADR-0009 §2.11): SAÚDE DO CLIENTE calculada no servidor, sempre ESTIMATIVA.
 * Substitui o `computeSnapshot` que rodava no navegador. Fatores de 0 a 100, em inteiros:
 *   - engajamento: 40 + 25 (conversa nos últimos 30 dias) + 20 (tem negócio no funil) + 15 (tem negócio ganho);
 *   - financeiro: 80 − 25 por parcela a receber vencida + 5 por paga (até 20);
 *   - atendimento: 85 − 30 por conversa aberta com prazo de resposta passado − 5 por conversa aberta além da segunda;
 *   - recência: 100 − 2 por dia desde a última conversa; sem conversa, 90 − 0,5 por dia desde o cadastro; menos 10 por
 *     tarefa atrasada do cliente (dia da empresa). FIX-REV-B M4: se há na caixa conversa que pode ser dele, mas sem ligação certa,
 *     o fator fica sem dado (não se tira ponto por uma falta de contato que não se sabe se existe).
 * Fator sem dado vale 50 (neutro) e a limitação diz isso. Pontuação = Σ (fator × peso) ÷ Σ pesos, com pesos inteiros da
 * empresa, pela NBR 5891. O ajuste manual da empresa vale no lugar da conta, que continua à mostra.
 */

export const HEALTH_BANDS = ['critico', 'em_risco', 'neutro', 'saudavel', 'promotor'] as const;
export type HealthBand = typeof HEALTH_BANDS[number];
export const HEALTH_FACTORS = ['engajamento', 'financeiro', 'atendimento', 'recencia'] as const;
export type HealthFactorKey = typeof HEALTH_FACTORS[number];
export const HEALTH_SOURCES = ['vendas', 'conversas', 'tarefas', 'financeiro'] as const;
export type HealthSource = typeof HEALTH_SOURCES[number];

/** Módulo de cada fonte (o mesmo do resumo operacional). */
export const HEALTH_SOURCE_MODULES: Readonly<Record<HealthSource, string>> = Object.freeze({ vendas: 'crm', conversas: 'whatsapp', tarefas: 'tasks', financeiro: 'finance' });
const SOURCE_RESOURCES: Readonly<Record<'conversas' | 'tarefas', AccessResource>> = Object.freeze({ conversas: 'inbox', tarefas: 'tasks' });
/** Fontes de que cada fator depende. */
const FACTOR_SOURCES: Readonly<Record<HealthFactorKey, readonly HealthSource[]>> = Object.freeze({
  engajamento: ['vendas', 'conversas'], financeiro: ['financeiro'], atendimento: ['conversas'], recencia: ['conversas', 'tarefas'],
});
const FACTOR_LABELS: Readonly<Record<HealthFactorKey, string>> = Object.freeze({
  engajamento: 'Engajamento', financeiro: 'Financeiro', atendimento: 'Atendimento', recencia: 'Recência',
});

export type HealthWeights = Record<HealthFactorKey, number>;
export interface HealthThresholds { critical: number; atRisk: number; neutral: number; healthy: number }
export interface HealthSettings {
  /** Pesos inteiros (30 = 30 %). */
  weights: HealthWeights;
  thresholds: HealthThresholds;
  overrides: ReadonlyMap<string, number>;
  /** A empresa gravou todos os pesos em zero: valem os pesos padrão. */
  zeroWeights: boolean;
}

export const DEFAULT_HEALTH_SETTINGS: HealthSettings = Object.freeze({
  weights: { engajamento: 30, financeiro: 30, atendimento: 20, recencia: 20 },
  thresholds: { critical: 25, atRisk: 50, neutral: 70, healthy: 85 },
  overrides: new Map<string, number>(),
  zeroWeights: false,
});

const NEUTRAL = 50;
const DAY_MS = 86_400_000;
const clamp = (value: number): number => Math.max(0, Math.min(100, value));
const roundRatio = (numerator: number, denominator: number): number => Number(divideRoundHalfEven(BigInt(numerator), BigInt(denominator)));
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const inRange = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;

/**
 * Configuração gravada → valores da conta. O registro guarda o peso como fração (0 a 1) e o fator atendimento com o nome
 * antigo `suporte`; aqui o peso vira inteiro de 0 a 100. Valor inválido cai no padrão (nunca derruba a tela).
 */
export function healthSettingsOf(data: unknown): HealthSettings {
  if (!isRecord(data) || data.recordType !== 'health_score_settings') return DEFAULT_HEALTH_SETTINGS;
  const defaults = DEFAULT_HEALTH_SETTINGS;
  const stored = isRecord(data.weights) ? data.weights : {};
  const weight = (value: unknown, fallback: number): number => (inRange(value, 1) ? Math.round(value * 100) : fallback);
  const weights: HealthWeights = {
    engajamento: weight(stored.engajamento, defaults.weights.engajamento),
    financeiro: weight(stored.financeiro, defaults.weights.financeiro),
    atendimento: weight(stored.suporte, defaults.weights.atendimento),
    recencia: weight(stored.recencia, defaults.weights.recencia),
  };
  const zeroWeights = HEALTH_FACTORS.every((key) => weights[key] === 0);
  const limits = isRecord(data.thresholds) ? data.thresholds : {};
  const limit = (value: unknown, fallback: number): number => (inRange(value, 100) ? value : fallback);
  const thresholds: HealthThresholds = {
    critical: limit(limits.critical, defaults.thresholds.critical), atRisk: limit(limits.atRisk, defaults.thresholds.atRisk),
    neutral: limit(limits.neutral, defaults.thresholds.neutral), healthy: limit(limits.healthy, defaults.thresholds.healthy),
  };
  const ordered = thresholds.critical < thresholds.atRisk && thresholds.atRisk < thresholds.neutral && thresholds.neutral < thresholds.healthy;
  const overrides = new Map(Object.entries(isRecord(data.overrides) ? data.overrides : {})
    .filter((entry): entry is [string, number] => inRange(entry[1], 100))
    .map(([id, value]) => [id, roundRatio(Math.round(value * 100), 100)] as const));
  return { weights: zeroWeights ? { ...defaults.weights } : weights, thresholds: ordered ? thresholds : { ...defaults.thresholds }, overrides, zeroWeights };
}

/** Σ (fator × peso) ÷ Σ pesos, inteiro pela NBR 5891. Com a soma dos pesos em 100, é a divisão por 100. */
export function weightedScore(values: Readonly<Record<HealthFactorKey, number>>, weights: Readonly<HealthWeights>): number {
  const total = HEALTH_FACTORS.reduce((sum, key) => sum + weights[key], 0);
  if (total <= 0) throw new RangeError('weightedScore: a soma dos pesos precisa ser maior que zero.');
  return roundRatio(HEALTH_FACTORS.reduce((sum, key) => sum + values[key] * weights[key], 0), total);
}

export function bandOf(score: number, thresholds: HealthThresholds): HealthBand {
  if (score < thresholds.critical) return 'critico';
  if (score < thresholds.atRisk) return 'em_risco';
  if (score < thresholds.neutral) return 'neutro';
  if (score < thresholds.healthy) return 'saudavel';
  return 'promotor';
}

export interface CustomerHealthQuery { page: number; pageSize: number; faixa?: HealthBand; busca?: string }

export interface CustomerHealthFactor {
  key: HealthFactorKey;
  label: string;
  value: number;
  weight: number;
  /** Sem dado para medir: vale 50. */
  neutral: boolean;
  /** Quem vê não tem acesso a alguma fonte deste fator. */
  restricted: boolean;
  detail: string;
}

export interface CustomerHealthItem {
  customerId: string;
  customerName: string;
  /** Inteiro de 0 a 100: o ajuste manual, se houver; senão, a conta. */
  score: number;
  faixa: HealthBand;
  calculatedScore: number;
  manualOverride: number | null;
  factors: CustomerHealthFactor[];
  estimate: true;
  limitations: string[];
}

export interface CustomerHealthResult {
  estimate: true;
  items: CustomerHealthItem[];
  /** Clientes no filtro (faixa e busca). */
  total: number;
  page: number;
  pageSize: number;
  /** Quantas páginas o filtro tem (no mínimo 1). */
  pageCount: number;
  /** A carteira inteira que a pessoa vê, sem o filtro. */
  summary: { customerCount: number; averageScore: number | null; faixas: Record<HealthBand, number> };
  config: { weights: HealthWeights; thresholds: HealthThresholds };
  limitations: string[];
  /** Fontes que o perfil de quem vê não alcança. */
  restricted: HealthSource[];
  /** "Só os seus" cortou parte dos clientes ou dos dados. */
  partial: boolean;
  timeZone: string;
  today: BusinessDate;
  generatedAt: string;
  dataAsOf: string;
}

const CLOSED_TASK_STATUSES: ReadonlySet<string> = new Set(['done', 'closed', 'completed', 'concluida', 'concluída', 'concluido', 'concluído']);
const lower = (value: unknown): string => (typeof value === 'string' ? value.trim().toLocaleLowerCase('pt-BR') : '');
const isOpenConversation = (row: HealthConversationRecord): boolean => !/resolv|closed|fechad/u.test(lower(row.status));
const searchable = (value: string): string => value.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('pt-BR').trim();
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

function groupBy<T extends { customerId: string | null }>(rows: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    if (row.customerId === null) continue;
    const group = groups.get(row.customerId);
    if (group) group.push(row);
    else groups.set(row.customerId, [row]);
  }
  return groups;
}

interface CustomerFacts {
  customer: HealthCustomer;
  deals: HealthDeals | undefined;
  receivables: HealthReceivables | undefined;
  conversations: readonly HealthConversationRecord[];
  /** Há conversa na caixa que pode ser deste cliente, sem ligação certa. */
  uncertainConversation: boolean;
  tasks: readonly HealthTaskRecord[];
}
type Measure = { value: number; neutral: boolean; detail: string };
const NO_DATA: Measure = Object.freeze({ value: NEUTRAL, neutral: true, detail: 'Sem dado' });

function measure(facts: CustomerFacts, clock: { today: BusinessDate; nowMs: number; timeZone: string }): Record<HealthFactorKey, Measure> {
  const { customer, deals, receivables, conversations, uncertainConversation, tasks } = facts;
  const { nowMs } = clock;
  const lastConversationMs = conversations.reduce<number | null>((last, row) => (last === null || row.updatedAtMs > last ? row.updatedAtMs : last), null);

  let engajamento = NO_DATA;
  if (deals !== undefined || lastConversationMs !== null) {
    const recent = lastConversationMs !== null && nowMs - lastConversationMs < 30 * DAY_MS;
    engajamento = {
      value: clamp(40 + (recent ? 25 : 0) + (deals ? 20 : 0) + (deals?.won ? 15 : 0)), neutral: false,
      detail: `${plural(deals?.dealCount ?? 0, 'negócio', 'negócios')}, ${plural(conversations.length, 'conversa', 'conversas')}`,
    };
  }

  const financeiro = receivables === undefined ? NO_DATA : {
    value: clamp(80 - receivables.overdueCount * 25 + Math.min(20, receivables.paidCount * 5)), neutral: false,
    detail: `${plural(receivables.overdueCount, 'parcela vencida', 'parcelas vencidas')}, ${plural(receivables.paidCount, 'paga', 'pagas')}`,
  };

  let atendimento = NO_DATA;
  if (conversations.length > 0) {
    const open = conversations.filter(isOpenConversation);
    // Conversa sem prazo gravado não conta como atraso (a regra do Início): não se inventa um prazo.
    // FIX-F6-W5: hora sem fuso escrito é a da empresa e só o dia vence quando ele acaba, como nas tarefas (nunca o fuso do servidor).
    const late = open.filter((row) => isTaskOverdue(row.slaDueAt, clock)).length;
    atendimento = { value: clamp(85 - late * 30 - Math.max(0, open.length - 2) * 5), neutral: false, detail: plural(late, 'conversa fora do prazo', 'conversas fora do prazo') };
  }

  const overdueTasks = tasks.filter((row) => !CLOSED_TASK_STATUSES.has(lower(row.status)) && isTaskOverdue(row.dueAt, clock)).length;
  let recencia = NO_DATA;
  if (lastConversationMs !== null) {
    const age = nowMs - lastConversationMs;
    recencia = { value: clamp(roundRatio(100 * DAY_MS - 2 * age, DAY_MS)), neutral: false, detail: `Última conversa há ${plural(Math.max(0, Math.floor(age / DAY_MS)), 'dia', 'dias')}` };
  } else if (uncertainConversation) {
    recencia = { ...NO_DATA, detail: 'Há conversa na caixa de entrada que pode ser deste cliente, sem ligação certa' };
  } else if (customer.createdAtMs !== null) {
    const age = nowMs - customer.createdAtMs;
    recencia = { value: clamp(roundRatio(180 * DAY_MS - age, 2 * DAY_MS)), neutral: false, detail: 'Sem conversa registrada: conta desde a data de cadastro' };
  }
  if (overdueTasks > 0) {
    const late = plural(overdueTasks, 'tarefa atrasada', 'tarefas atrasadas');
    recencia = { value: clamp(recencia.value - overdueTasks * 10), neutral: false, detail: recencia.neutral ? late : `${recencia.detail}; ${late}` };
  }
  return { engajamento, financeiro, atendimento, recencia };
}

export interface CustomerHealthInput {
  ctx: ReportRunContext;
  query: CustomerHealthQuery;
  /** Fontes cujo módulo está ligado na empresa. */
  enabledSources: ReadonlySet<HealthSource>;
  reader: CustomerHealthReader;
}

/** Roda na transação de leitura do motor (`ctx.tx`), com o acesso de quem vê (`ctx.access`). */
export async function customerHealth(input: CustomerHealthInput): Promise<CustomerHealthResult> {
  const { ctx, query, enabledSources, reader } = input;
  const { tx, actorId, access } = ctx;
  const scope: HealthReadScope = { tenantId: ctx.tenantId, companyId: ctx.companyId, today: ctx.today };
  const clock = { today: ctx.today, nowMs: Date.parse(ctx.generatedAt), timeZone: ctx.timeZone };
  const restricted: HealthSource[] = [];
  let partial = false;

  const customersReach = partyListScope(actorId, access, 'customer');
  // A rota já recusou quem não vê clientes; aqui é só falha fechada.
  if (customersReach.mode === 'denied') throw new Error('CUSTOMER_HEALTH_WITHOUT_CUSTOMERS_ACCESS');
  partial ||= customersReach.mode === 'own';
  const customers = await reader.customers(tx, scope, customersReach.mode === 'own' ? customersReach.ownerId : null);
  const settings = healthSettingsOf(await reader.settings(tx, scope));

  let deals: HealthDeals[] = [];
  if (enabledSources.has('vendas')) {
    const reach = salesListScope(actorId, access);
    if (reach.mode === 'denied') restricted.push('vendas');
    else {
      partial ||= reach.mode === 'own';
      deals = await reader.deals(tx, scope, reach.mode === 'own' ? reach.ownerId : null);
    }
  }

  /** O MESMO filtro por registro das listas ("só os seus", conta e centro de custo do registro). */
  const visibleRecords = async <T extends HealthConversationRecord | HealthTaskRecord>(source: 'conversas' | 'tarefas', resource: 'whatsapp' | 'tasks', read: () => Promise<T[]>): Promise<T[]> => {
    if (!enabledSources.has(source)) return [];
    if (!decideAccess(actorId, access, { resource: SOURCE_RESOURCES[source], action: 'view' }).allowed) {
      restricted.push(source);
      return [];
    }
    const all = await read();
    const visible = all.filter((row) => decideAccess(actorId, access, workspaceAccessTarget(resource, { ...row }, 'view')).allowed);
    partial ||= visible.length < all.length;
    return visible;
  };
  const conversations = await visibleRecords('conversas', 'whatsapp', () => reader.conversations(tx, scope));
  const tasks = await visibleRecords('tarefas', 'tasks', () => reader.tasks(tx, scope));

  let receivables: HealthReceivables[] = [];
  if (enabledSources.has('financeiro')) {
    // Só com visão LIVRE de contas a receber: um recorte daria uma saúde financeira falsa ("nenhuma vencida").
    const view = titleVisibilityFor(actorId, access, 'receber');
    if (view === null || view.ownerId !== undefined || view.costCenterIds !== 'all' || view.bankAccountIds !== 'all') restricted.push('financeiro');
    else receivables = await reader.receivables(tx, scope);
  }

  const dealsBy = new Map(deals.map((row) => [row.customerId, row]));
  const receivablesBy = new Map(receivables.map((row) => [row.customerId, row]));
  const conversationsBy = groupBy(conversations);
  const doubts = conversations.filter((row) => row.customerId === null);
  const doubtfulCustomers = new Set(doubts.flatMap((row) => row.candidateIds ?? []));
  const strangers = doubts.some((row) => (row.candidateIds ?? []).length === 0);
  const tasksBy = groupBy(tasks);
  const factorRestricted = (key: HealthFactorKey): boolean => FACTOR_SOURCES[key].some((source) => restricted.includes(source));

  const all = customers.map((customer): CustomerHealthItem => {
    const measured = measure({
      customer, deals: dealsBy.get(customer.id), receivables: receivablesBy.get(customer.id),
      conversations: conversationsBy.get(customer.id) ?? [],
      uncertainConversation: doubtfulCustomers.has(customer.id) || (strangers && customer.hasPhone === false), tasks: tasksBy.get(customer.id) ?? [],
    }, clock);
    const factors = HEALTH_FACTORS.map((key): CustomerHealthFactor => {
      const outOfReach = factorRestricted(key);
      return { key, label: FACTOR_LABELS[key], weight: settings.weights[key], restricted: outOfReach, ...measured[key], ...(outOfReach && measured[key].neutral ? { detail: 'Fora do seu acesso' } : {}) };
    });
    const calculatedScore = weightedScore({
      engajamento: measured.engajamento.value, financeiro: measured.financeiro.value, atendimento: measured.atendimento.value, recencia: measured.recencia.value,
    }, settings.weights);
    const manualOverride = settings.overrides.get(customer.id) ?? null;
    const score = manualOverride ?? calculatedScore;
    const limitations = factors.filter((factor) => factor.neutral)
      .map((factor) => `${factor.label} ${factor.restricted ? 'fora do seu acesso' : 'sem dado'}: vale 50 (neutro).`);
    if (manualOverride !== null) limitations.push(`Pontuação ajustada à mão pela empresa (a conta dá ${calculatedScore}).`);
    return {
      customerId: customer.id, customerName: customer.name, score, faixa: bandOf(score, settings.thresholds), calculatedScore, manualOverride,
      factors, estimate: true, limitations,
    };
  }).sort((left, right) => left.score - right.score || left.customerName.localeCompare(right.customerName, 'pt-BR') || (left.customerId < right.customerId ? -1 : 1));

  const faixas: Record<HealthBand, number> = { critico: 0, em_risco: 0, neutro: 0, saudavel: 0, promotor: 0 };
  for (const item of all) faixas[item.faixa] += 1;
  const needle = searchable(query.busca ?? '');
  const filtered = all.filter((item) => (query.faixa === undefined || item.faixa === query.faixa) && (needle === '' || searchable(item.customerName).includes(needle)));
  const offset = (query.page - 1) * query.pageSize;

  const limitations = [
    'Estimativa. Atendimento medido pelo prazo de resposta das conversas; o DZ23 não tem NPS.',
    'Fator sem dado vale 50 (neutro).',
    'Só contam conversas e tarefas ligadas ao cadastro do cliente. A conversa da caixa de entrada é do cliente quando o telefone é idêntico e está em um cadastro só; na dúvida, ela não conta nem tira ponto. Conversa sem prazo de resposta gravado não conta como atrasada.',
    'Registros de demonstração não entram.',
  ];
  if (settings.zeroWeights) limitations.push('Todos os pesos da empresa estão em zero: a conta usa os pesos padrão.');
  if (restricted.includes('financeiro')) limitations.push('Financeiro fora do seu acesso: vale 50 (neutro) para todos os clientes. Só entra para quem vê todas as contas a receber.');
  const others = restricted.filter((source) => source !== 'financeiro');
  if (others.length > 0) limitations.push(`Sem acesso para ver: ${others.join(', ')}. Os fatores que dependem disso usam só o resto dos dados.`);
  const off = HEALTH_SOURCES.filter((source) => !enabledSources.has(source));
  if (off.length > 0) limitations.push(`Módulo desligado: ${off.join(', ')}. Esses dados não entram na conta.`);
  if (partial) limitations.push('Parcial pelo seu acesso: só entram os registros que você pode ver ("só os seus").');

  return {
    estimate: true, items: filtered.slice(offset, offset + query.pageSize), total: filtered.length, page: query.page, pageSize: query.pageSize,
    pageCount: Math.max(1, Math.ceil(filtered.length / query.pageSize)),
    summary: { customerCount: all.length, averageScore: all.length === 0 ? null : roundRatio(all.reduce((sum, item) => sum + item.score, 0), all.length), faixas },
    config: { weights: settings.weights, thresholds: settings.thresholds },
    limitations, restricted, partial, timeZone: ctx.timeZone, today: ctx.today, generatedAt: ctx.generatedAt, dataAsOf: ctx.dataAsOf,
  };
}
