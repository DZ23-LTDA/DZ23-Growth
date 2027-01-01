import { createHash } from 'node:crypto';

import { guardSofiaOutput } from '../ai/sofia/enterprise/sofia-output-guard.js';
import { zonedDate } from './dashboard-commercial.source.js';

import type {
  DashboardInsight,
  DashboardInsightAction,
  DashboardInsightReasonCode,
} from './dashboard-insight.types.js';
import type {
  DashboardMetricKey,
  DashboardResource,
  DashboardSummary,
} from './dashboard.types.js';
import type { SofiaLlmProvider } from '../ai/sofia/enterprise/sofia-enterprise.types.js';

const CONTRACT_VERSION = '2026-08-22' as const;
const MAX_HEADLINE = 220;
const MAX_ITEM = 200;
const MAX_HIGHLIGHTS = 4;
const MAX_RISKS = 4;
const MAX_ACTIONS = 3;

export type DashboardInsightScope = {
  tenantId: string;
  companyId: string;
};

/** Um número do painel com o rótulo que lhe pertence. */
type Fact = {
  key: string;
  /** Forma plural, usada para 0 e para 2 ou mais — como manda o português. */
  label: string;
  /** Forma singular, usada quando o valor é exatamente 1. */
  labelOne: string;
  value: number;
  unit: 'count' | 'BRL' | 'min';
};

type Facts = {
  payload: Record<string, unknown>;
  factsByKey: Map<string, Fact>;
  metrics: DashboardMetricKey[];
  unavailableDatasets: DashboardResource[];
  allowedHrefs: Set<string>;
};

/**
 * Turns an already authorised dashboard payload into Sofia's executive summary.
 *
 * The service never reads the database: it only rephrases numbers the caller was
 * already allowed to see. Anything the model writes is checked back against those
 * numbers, so an invented metric is rejected instead of being shown.
 */
export class DashboardInsightService {
  /**
   * Successful summaries only, keyed by tenant, company, period and the exact facts the text was written from.
   *
   * Measured in production: a first-attempt success answers in ~5s, but two
   * rejected attempts before it push the request to 16-20s. The card showed an
   * unbounded skeleton for that whole time, which read as a frozen panel. The
   * numbers behind a summary move on the order of minutes, so serving the same
   * period from memory is both honest and the difference between one slow load
   * per set of figures and one slow load per page view.
   */
  private readonly cache = new Map<string, { at: number; value: DashboardInsight }>();

  constructor(
    private readonly llm: SofiaLlmProvider | undefined,
    private readonly now: () => Date = () => new Date(),
    /**
     * Each attempt is a full round trip of about five seconds, so this is a
     * latency budget, not just a retry count: three attempts is the ~20s worst
     * case measured in production.
     */
    private readonly attempts = 3,
    /** Rejections are otherwise invisible in production: the loop used to swallow them. */
    private readonly onAttemptRejected: (info: { attempt: number; reason: DashboardInsightReasonCode }) => void = () => {},
    private readonly cacheTtlMs = 5 * 60_000,
  ) {}

  /**
   * Tenant, company, how long the window is, its first and last day, which TTL bucket we are in, and a digest of the facts themselves.
   *
   * F7-FIX-SEG-3: sem os fatos na chave, o resumo feito com os números da dona era entregue a quem vê menos ("só os seus", conta, área sem
   * acesso). A chave sai do mesmo conteúdo que vai para o modelo, já recortado para quem pede, e não de uma lista de permissões que ficaria
   * para trás: recortes diferentes nunca dividem o texto. Só o resumo SHA-256 fica na chave, sem nome nem valor.
   *
   * Not the exact timestamps. The browser builds the range with `new Date()`, so
   * `to` differs by milliseconds on every request and a key containing it never
   * matches twice — the cache measured as working only because the test reused
   * fixed timestamps from a file, which no real client does. Bucketing by the
   * TTL means every request in the same window shares one answer, which is the
   * whole point.
   *
   * A window that shifts by seconds cannot change a summary about thirty days.
   *
   * F6-FIX-REV3: the first and last day do go in, in the time zone of the request: two months of the same length with
   * the same figures (both empty, say) are still two periods, and the stored text names its own in `basedOn.period`.
   */
  private cacheKey(summary: DashboardSummary, scope: DashboardInsightScope, facts: Facts): string {
    const spanDays = Math.max(1, Math.round(
      (Date.parse(summary.period.to) - Date.parse(summary.period.from)) / 86_400_000,
    ));
    const [firstDay, lastDay] = [summary.period.from, summary.period.to].map((at) => zonedDate(new Date(at), summary.period.timezone));
    const bucket = Math.floor(this.now().getTime() / this.cacheTtlMs);
    // Tenant and company first: a summary must never be served to another tenant.
    const seen = createHash('sha256').update(JSON.stringify([{ ...facts.payload, period: summary.period.timezone }, [...facts.factsByKey.values()]])).digest('hex');
    return [scope.tenantId, scope.companyId, `${spanDays}d`, firstDay, lastDay, bucket, seen].join('|');
  }

  async generate(summary: DashboardSummary, scope: DashboardInsightScope): Promise<DashboardInsight> {
    const facts = collectFacts(summary);

    if (summary.availability === 'unavailable' || facts.metrics.length === 0) {
      return this.unavailable(summary, facts, 'DASHBOARD_DATA_UNAVAILABLE');
    }
    if (!this.llm) {
      return this.unavailable(summary, facts, 'SOFIA_LLM_UNAVAILABLE');
    }

    const key = this.cacheKey(summary, scope, facts);
    const cached = this.cache.get(key);
    if (cached && this.now().getTime() - cached.at < this.cacheTtlMs) {
      return cached.value;
    }

    let lastReason: DashboardInsightReasonCode = 'SOFIA_LLM_UNAVAILABLE';

    for (let attempt = 0; attempt < this.attempts; attempt += 1) {
      let generated;
      try {
        generated = await this.llm.generate({
          tenantId: scope.tenantId,
          companyId: scope.companyId,
          temperature: 0.2,
          maxTokens: 700,
          // O provedor garante JSON. Pedir no prompt e torcer para vir parseável
          // não é a mesma coisa — era a origem das falhas de formato em produção.
          responseFormat: 'json',
          messages: [
            { role: 'system', content: systemPrompt(attempt > 0) },
            { role: 'user', content: JSON.stringify(facts.payload) },
          ],
        });
      } catch {
        lastReason = 'SOFIA_LLM_UNAVAILABLE';
        this.onAttemptRejected({ attempt, reason: lastReason });
        continue;
      }

      if (generated.provider === 'disabled' || !generated.text.trim()) {
        lastReason = 'SOFIA_LLM_UNAVAILABLE';
        this.onAttemptRejected({ attempt, reason: lastReason });
        continue;
      }

      const parsed = parseModelOutput(generated.text);
      if (!parsed) {
        lastReason = 'SOFIA_OUTPUT_INVALID';
        this.onAttemptRejected({ attempt, reason: lastReason });
        continue;
      }
      if (!isGrounded(parsed, facts)) {
        lastReason = 'SOFIA_OUTPUT_UNGROUNDED';
        this.onAttemptRejected({ attempt, reason: lastReason });
        continue;
      }

      const headline = safeText(parsed.headline);
      if (!headline) {
        lastReason = 'SOFIA_OUTPUT_INVALID';
        this.onAttemptRejected({ attempt, reason: lastReason });
        continue;
      }

      const insight: DashboardInsight = {
        contractVersion: CONTRACT_VERSION,
        status: 'available',
        headline,
        // O backend escreve o número e o rótulo; o modelo só escolheu a chave.
        highlights: parsed.highlights.map((pick) => renderHighlight(facts.factsByKey.get(pick.chave)!, pick.comentario && safeText(pick.comentario))),
        risks: parsed.risks.map(safeText).filter(Boolean),
        suggestedActions: parsed.suggestedActions.map((action) => ({ ...action, label: safeText(action.label) })).filter((action) => action.label),
        basedOn: basedOn(summary, facts),
        provider: generated.provider,
        model: generated.model ?? null,
        generatedAt: this.now().toISOString(),
      };
      this.remember(key, insight);
      return insight;
    }

    // Deliberately not cached: an unavailable Sofia must recover on the next
    // page view, not be pinned as unavailable for the whole window.
    return this.unavailable(summary, facts, lastReason);
  }

  /** Bounded on purpose: an unbounded map keyed by tenant is a slow memory leak. */
  private remember(key: string, value: DashboardInsight): void {
    const now = this.now().getTime();
    for (const [existing, entry] of this.cache) {
      if (now - entry.at >= this.cacheTtlMs) this.cache.delete(existing);
    }
    if (this.cache.size >= 500) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    this.cache.set(key, { at: now, value });
  }

  private unavailable(summary: DashboardSummary, facts: Facts, reasonCode: DashboardInsightReasonCode): DashboardInsight {
    return {
      contractVersion: CONTRACT_VERSION,
      status: 'unavailable',
      reasonCode,
      headline: null,
      highlights: [],
      risks: [],
      suggestedActions: [],
      basedOn: basedOn(summary, facts),
      provider: null,
      model: null,
      generatedAt: this.now().toISOString(),
    };
  }
}

/** A mesma guarda de saída do chat. O painel não autoriza endereço nem contato no texto: o link vem de `href`, já conferido. */
function safeText(text: string): string {
  return guardSofiaOutput(text, { platformUrls: [], ownText: '' });
}

function renderHighlight(fact: Fact, comentario?: string): string {
  const valor = fact.unit === 'BRL'
    ? fact.value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
    : fact.value.toLocaleString('pt-BR');
  // Português concorda: 1 é singular, 0 e 2+ são plural.
  const base = `${valor} ${fact.value === 1 ? fact.labelOne : fact.label}`;

  return comentario ? `${base} — ${comentario}` : base;
}

function basedOn(summary: DashboardSummary, facts: Facts): DashboardInsight['basedOn'] {
  return {
    metrics: facts.metrics,
    unavailableDatasets: facts.unavailableDatasets,
    period: summary.period,
    summaryGeneratedAt: summary.generatedAt,
  };
}

function systemPrompt(stricter: boolean): string {
  const base = [
    'Você é a Sofia, assistente executiva do DZ23. Resuma o painel para um dono de empresa que não é técnico.',
    'O headline é UMA FRASE que diz o mais importante do período, com verbo — não um rótulo.',
    'Errado: "Resumo do período". Certo: "As vendas pararam e a fila de atendimento cresceu".',
    'Responda SOMENTE com JSON válido, sem cercas de código, no formato:',
    '{"headline":string,"highlights":[{"chave":string,"comentario":string}],"risks":string[],"suggestedActions":[{"label":string,"href":string}]}',
    'Regras invioláveis:',
    '- NÃO ESCREVA NÚMEROS. Nem em headline, nem em risks, nem em comentario. Nenhum dígito.',
    '- Em highlights, escolha até 4 chaves da lista fatosDisponiveis. O sistema escreve o número e o nome.',
    '- comentario é opcional e curto, sem cifra: por que aquele fato importa.',
    '- Se um dado estiver indisponível, diga em risks que está indisponível. Nunca trate indisponível como zero.',
    '- Em href use exclusivamente um dos valores de allowedHrefs. Se nenhum servir, devolva suggestedActions vazio.',
    '- Não fale de lucro, margem ou saldo bancário: o painel não tem contrato para isso.',
    '- Nunca cite o tamanho do período em números. Escreva "no período".',
    '- Português do Brasil, frases curtas, tom direto, no máximo 4 riscos.',
  ];
  if (stricter) {
    base.push('ATENÇÃO: a resposta anterior foi recusada. Não escreva nenhum dígito e use apenas chaves de fatosDisponiveis.');
  }
  return base.join('\n');
}

type HighlightPick = { chave: string; comentario?: string };

type ParsedOutput = {
  headline: string;
  highlights: HighlightPick[];
  risks: string[];
  suggestedActions: DashboardInsightAction[];
};

function parseModelOutput(raw: string): ParsedOutput | undefined {
  const text = stripCodeFence(raw);
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;

  let value: unknown;
  try {
    value = JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;

  const record = value as Record<string, unknown>;
  const headline = trimmedString(record.headline, MAX_HEADLINE);
  if (!headline) return undefined;

  const highlights = highlightKeys(record.highlights);
  const risks = stringList(record.risks, MAX_RISKS);
  const suggestedActions = actionList(record.suggestedActions);
  if (!highlights || !risks || !suggestedActions) return undefined;

  return { headline, highlights, risks, suggestedActions };
}

function stripCodeFence(raw: string): string {
  return raw.replace(/```[a-zA-Z]*\n?/gu, '').replace(/```/gu, '').trim();
}

function trimmedString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return undefined;
  return trimmed;
}

function highlightKeys(value: unknown): HighlightPick[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_HIGHLIGHTS) return undefined;
  const picks: HighlightPick[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const record = entry as Record<string, unknown>;
    const chave = trimmedString(record.chave, 60);
    if (!chave) return undefined;
    const comentario = record.comentario === undefined || record.comentario === null
      ? undefined
      : trimmedString(record.comentario, MAX_ITEM);
    if (record.comentario !== undefined && record.comentario !== null && !comentario) return undefined;
    picks.push(comentario ? { chave, comentario } : { chave });
  }
  return picks;
}

function stringList(value: unknown, max: number): string[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) return undefined;
  const items: string[] = [];
  for (const entry of value) {
    const text = trimmedString(entry, MAX_ITEM);
    if (!text) return undefined;
    items.push(text);
  }
  return items;
}

function actionList(value: unknown): DashboardInsightAction[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_ACTIONS) return undefined;
  const actions: DashboardInsightAction[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) return undefined;
    const record = entry as Record<string, unknown>;
    const label = trimmedString(record.label, 80);
    const href = trimmedString(record.href, 200);
    if (!label || !href) return undefined;
    actions.push({ label, href });
  }
  return actions;
}

/**
 * Every number the model wrote must exist in the authorised payload, and every
 * link must be one the dashboard itself offers. This is what stops a fluent
 * sentence from smuggling in a metric nobody measured.
 */
function isGrounded(parsed: ParsedOutput, facts: Facts): boolean {
  for (const action of parsed.suggestedActions) {
    if (!facts.allowedHrefs.has(action.href)) return false;
  }
  // Uma chave inventada não vira texto.
  for (const pick of parsed.highlights) {
    if (!facts.factsByKey.has(pick.chave)) return false;
  }
  // O modelo não escreve cifra alguma, então qualquer dígito na prosa é um número
  // que ele produziu — que é exatamente o que não pode acontecer.
  const prosa = [parsed.headline, ...parsed.risks, ...parsed.highlights.map((p) => p.comentario ?? '')].join(' ');

  return !/\d/u.test(prosa);
}





function collectFacts(summary: DashboardSummary): Facts {
  const allowedHrefs = new Set<string>();
  const metrics: DashboardMetricKey[] = [];
  const unavailableDatasets: DashboardResource[] = [];


  for (const dataset of summary.datasets) {
    if (dataset.status === 'unavailable') unavailableDatasets.push(dataset.resource);
  }

  const metricFacts = summary.metrics.map((metric) => {
    if (metric.status === 'available') {
      metrics.push(metric.key);
    }
    return {
      key: metric.key,
      status: metric.status,
      value: metric.status === 'available' ? metric.value : null,
      previousValue: metric.status === 'available' ? metric.previousValue : null,
      changePercent: metric.status === 'available' ? metric.changePercent : null,
      trend: metric.trend,
      unit: metric.unit,
    };
  });

  const attentionFacts = summary.attention.items.slice(0, 8).map((item) => {
    allowedHrefs.add(item.actionHref);
    return {
      kind: item.kind,
      severity: item.severity,
      title: item.title,
      impact: item.impact,
      impactAmount: item.impactAmount,
      dueAt: item.dueAt,
      // FIX-O18C (T-O17-08): prazo de data pura como dia (AAAA-MM-DD). Vale mais que `dueAt` (início do dia no fuso da empresa,
      // que em UTC pode cair no dia anterior ou seguinte) para dizer o dia.
      dueDate: item.dueDate ?? null,
      href: item.actionHref,
    };
  });

  const journeyFacts = summary.commercialJourney.map((stage) => {
    if (stage.status === 'available') {
      allowedHrefs.add(stage.href);
    }
    return {
      stage: stage.key,
      status: stage.status,
      count: stage.status === 'available' ? stage.count : null,
      value: stage.status === 'available' ? stage.value : null,
      conversionFromPrevious: stage.status === 'available' ? stage.conversionFromPrevious : null,
    };
  });

  const finance = summary.financeOverview;
  const service = summary.serviceOverview;
  const tasks = summary.operationOverview.tasks;

  // Catálogo de números com o rótulo que lhes pertence. O modelo escolhe QUAIS
  // importam; quem escreve o número e o nome dele é o backend. Assim é impossível
  // um valor acabar colado no substantivo errado.
  const factsByKey = new Map<string, Fact>();
  const fact = (key: string, labelOne: string, label: string, value: number | null | undefined, unit: Fact['unit'] = 'count'): void => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    factsByKey.set(key, { key, label, labelOne, value, unit });
  };
  const METRIC_LABELS: Record<DashboardMetricKey, [string, string]> = {
    contacts_created: ['novo cliente', 'novos clientes'],
    open_deals: ['oportunidade aberta', 'oportunidades abertas'],
    revenue_received: ['recebidos no período', 'recebidos no período'],
    receivables_open: ['em contas a receber', 'em contas a receber'],
    tasks_open: ['tarefa aberta', 'tarefas abertas'],
    automations_configured: ['automação configurada', 'automações configuradas'],
  };
  for (const metric of summary.metrics) {
    if (metric.status !== 'available') continue;
    const [um, varios] = METRIC_LABELS[metric.key];
    fact(metric.key, um, varios, metric.value, metric.unit === 'BRL' ? 'BRL' : 'count');
  }
  const JOURNEY_LABELS: Record<string, [string, string]> = {
    contacts: ['novo cliente', 'novos clientes'],
    conversations: ['conversa iniciada', 'conversas iniciadas'],
    opportunities: ['oportunidade', 'oportunidades'],
    proposals: ['proposta', 'propostas'],
    sales: ['venda', 'vendas'],
    receipts: ['recebimento', 'recebimentos'],
  };
  for (const stage of summary.commercialJourney) {
    if (stage.status !== 'available') continue;
    const [um, varios] = JOURNEY_LABELS[stage.key] ?? [stage.key, stage.key];
    fact(`journey_${stage.key}`, um, varios, stage.count);
  }
  if (service.status === 'available') {
    fact('service_awaiting', 'conversa aguardando resposta da equipe', 'conversas aguardando resposta da equipe', service.awaitingTeamResponse);
    fact('service_in_progress', 'conversa em atendimento', 'conversas em atendimento', service.inProgress);
    fact('service_unassigned', 'conversa sem responsável', 'conversas sem responsável', service.unassigned);
    fact('service_above_sla', 'atendimento acima do prazo', 'atendimentos acima do prazo', service.aboveSla);
    fact('service_first_response', 'minuto de primeira resposta, em média', 'minutos de primeira resposta, em média', service.firstResponseAverageMinutes, 'min');
  }
  if (tasks.status === 'available') {
    fact('tasks_due_today', 'tarefa com prazo hoje', 'tarefas com prazo hoje', tasks.dueToday);
    fact('tasks_overdue', 'tarefa atrasada', 'tarefas atrasadas', tasks.overdue);
  }
  fact('attention_total', 'item exigindo atenção', 'itens exigindo atenção', summary.attention.total);

  const payload = {
    period: summary.period,
    // O modelo escolhe entre estes; ele nunca escreve o número nem o rótulo.
    fatosDisponiveis: [...factsByKey.values()].map((f) => ({ chave: f.key, sobre: f.label })),
    // Deliberately absent: this used to carry the span as a number so that
    // "nos últimos 30 dias" would be a quotation rather than a calculation. But
    // the grounding rule forbids every digit in prose, so the field only ever
    // handed the model the one phrase that would get its answer thrown away.
    // The period is already in `period`; prose says "no período".
    availability: summary.availability,
    unavailableDatasets,
    definitions: summary.definitions,
    metrics: metricFacts,
    attention: { total: summary.attention.total, items: attentionFacts },
    commercialJourney: journeyFacts,
    financeOverview: finance.status === 'available' ? finance : { status: 'unavailable' },
    // The priorities list is deliberately absent. Sending a slice of it made the
    // model count the array and report "5 atendimentos críticos", where 5 was the
    // slice limit rather than anything true about the business. It also carried
    // customer names and SLA timestamps into the prompt for a summary that is
    // built entirely from the counts above.
    serviceOverview: service.status === 'available'
      ? { ...service, priorities: undefined }
      : { status: 'unavailable' },
    operationOverview: summary.operationOverview,
    allowedHrefs: [...allowedHrefs],
  };


  return { payload, factsByKey, metrics, unavailableDatasets, allowedHrefs };
}
