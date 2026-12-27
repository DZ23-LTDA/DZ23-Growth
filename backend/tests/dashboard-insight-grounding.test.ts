import { describe, expect, it, vi } from 'vitest';

import { DashboardInsightService } from '../api/src/dashboard/dashboard-insight.service.js';

import type { DashboardSummary } from '../api/src/dashboard/dashboard.types.js';
import type { SofiaLlmProvider } from '../api/src/ai/sofia/enterprise/sofia-enterprise.types.js';

/**
 * The whole point of this service is that the model never writes a number: it
 * picks fact keys and the backend renders the value. These tests exercise that
 * contract directly, which until now was only ever checked by calling
 * production and reading the answer.
 */

const scope = { tenantId: 'tenant-1', companyId: 'company-1' };

function summary(overrides: Partial<DashboardSummary> = {}): DashboardSummary {
  return {
    contractVersion: '2026-08-15',
    availability: 'available',
    period: { from: '2026-07-24T00:00:00.000Z', to: '2026-08-23T00:00:00.000Z', timezone: 'America/Sao_Paulo' },
    definitions: {} as DashboardSummary['definitions'],
    datasets: [],
    metrics: [
      metric('contacts_created', 7),
      metric('tasks_open', 1),
    ],
    revenue: [],
    attention: { items: [], total: 2 },
    commercialJourney: [],
    financeOverview: { status: 'unavailable', received: null, receivableForecast: null, receivableOverdue: null, payablesOpen: null, expensesPaid: null, netCashFlow: null, projectedNetFlow: null },
    serviceOverview: { status: 'unavailable', awaitingTeamResponse: null, inProgress: null, unassigned: null, aboveSla: null, firstResponseAverageMinutes: null, volumeByChannel: [], priorities: [] },
    operationOverview: { tasks: { status: 'available', dueToday: 0, overdue: 0, open: 1 }, enabledOptionalModules: [] },
    recentActivity: { items: [], total: 0, page: 1, pageSize: 10, hasNextPage: false },
    generatedAt: '2026-08-23T00:00:00.000Z',
    ...overrides,
  };
}

function metric(key: string, value: number): DashboardSummary['metrics'][number] {
  return {
    key: key as DashboardSummary['metrics'][number]['key'],
    value, previousValue: null, changePercent: null, trend: 'flat',
    unit: 'count', status: 'available', source: 'contacts' as never, sourceUpdatedAt: null,
  };
}

/** Answers with the given texts in order, so a retry can be given different output. */
function llmReturning(...texts: string[]): SofiaLlmProvider & { calls: number } {
  const provider = {
    calls: 0,
    generate: vi.fn(async () => {
      const text = texts[Math.min(provider.calls, texts.length - 1)];
      provider.calls += 1;
      return { text, provider: 'ollama', model: 'test' };
    }),
  };
  return provider as unknown as SofiaLlmProvider & { calls: number };
}

const validAnswer = JSON.stringify({
  headline: 'Os contatos cresceram e as tarefas seguem sob controle.',
  highlights: [{ chave: 'contacts_created', comentario: 'mais gente para atender' }],
  risks: ['Os dados financeiros estão indisponíveis.'],
  suggestedActions: [],
});

describe('DashboardInsightService grounding', () => {
  it('renders the number itself, so the model only ever chose a key', async () => {
    const service = new DashboardInsightService(llmReturning(validAnswer));

    const insight = await service.generate(summary(), scope);

    expect(insight.status).toBe('available');
    // 7 came from the metric, not from anything the model wrote.
    expect(insight.highlights[0]).toBe('7 novos clientes — mais gente para atender');
  });

  it('todo texto do modelo passa pela guarda de saída; frase que fica vazia não aparece', async () => {
    const attention: DashboardSummary['attention']['items'][number] = {
      id: 't1', kind: 'overdue_task', severity: 'high', title: 'Tarefa atrasada', description: 'Atrasada.', dueAt: null, responsible: null, impact: 'Prazo vencido',
      impactAmount: null, actionLabel: 'Abrir', actionHref: '/dashboard/tarefas', source: 'tasks', sourceId: 't1',
    };
    const answer = (headline: string) => JSON.stringify({
      headline, highlights: [{ chave: 'contacts_created', comentario: 'fale com ana@fora.example' }], risks: ['Confirme em https://fora.example/entrar', '<img src=x>'],
      suggestedActions: [{ label: 'Abrir <b>tarefas</b>', href: '/dashboard/tarefas' }, { label: '<img src=x>', href: '/dashboard/tarefas' }],
    });
    const insight = await new DashboardInsightService(llmReturning(answer('Os contatos <b>cresceram</b>, veja fora.example/x'))).generate(summary({ attention: { items: [attention], total: 1 } }), scope);
    expect(insight.status).toBe('available');
    expect(JSON.stringify(insight)).not.toMatch(/fora\.example|<b>|<img/u);
    expect(insight.headline).toContain('Os contatos cresceram');
    expect(insight.risks).toHaveLength(1);
    expect(insight.suggestedActions).toEqual([{ label: 'Abrir tarefas', href: '/dashboard/tarefas' }]);

    const onlyMarkup = await new DashboardInsightService(llmReturning(answer('<img src=x>')), undefined, 1).generate(summary({ attention: { items: [attention], total: 1 } }), scope);
    expect(onlyMarkup).toMatchObject({ status: 'unavailable', reasonCode: 'SOFIA_OUTPUT_INVALID' });
  });

  it('agrees in number with the value it renders', async () => {
    const one = JSON.stringify({ headline: 'Uma tarefa segue aberta.', highlights: [{ chave: 'tasks_open' }], risks: [], suggestedActions: [] });
    const service = new DashboardInsightService(llmReturning(one));

    const insight = await service.generate(summary(), scope);

    expect(insight.highlights[0]).toBe('1 tarefa aberta');
  });

  it('rejects an answer that writes a digit in prose, then accepts the retry', async () => {
    const withDigit = JSON.stringify({
      headline: 'Foram 7 contatos nos ultimos 30 dias.',
      highlights: [{ chave: 'contacts_created' }], risks: [], suggestedActions: [],
    });
    const rejected: Array<{ attempt: number; reason: string }> = [];
    const service = new DashboardInsightService(llmReturning(withDigit, validAnswer), undefined, 3, (info) => rejected.push(info));

    const insight = await service.generate(summary(), scope);

    expect(insight.status).toBe('available');
    expect(rejected).toEqual([{ attempt: 0, reason: 'SOFIA_OUTPUT_UNGROUNDED' }]);
  });

  it('rejects a fact key that is not in the authorised catalogue', async () => {
    const invented = JSON.stringify({ headline: 'O lucro subiu.', highlights: [{ chave: 'lucro_liquido' }], risks: [], suggestedActions: [] });
    const service = new DashboardInsightService(llmReturning(invented), undefined, 1);

    const insight = await service.generate(summary(), scope);

    expect(insight.status).toBe('unavailable');
    expect(insight.reasonCode).toBe('SOFIA_OUTPUT_UNGROUNDED');
  });

  it('rejects a suggested action pointing outside the allowed addresses', async () => {
    const offsite = JSON.stringify({
      headline: 'Vale revisar a operacao.', highlights: [{ chave: 'contacts_created' }], risks: [],
      suggestedActions: [{ label: 'Ver lucro', href: '/dashboard/inventado' }],
    });
    const service = new DashboardInsightService(llmReturning(offsite), undefined, 1);

    expect((await service.generate(summary(), scope)).reasonCode).toBe('SOFIA_OUTPUT_UNGROUNDED');
  });

  it('reports unparseable output as invalid rather than as the model being down', async () => {
    const service = new DashboardInsightService(llmReturning('desculpe, nao consegui'), undefined, 1);

    expect((await service.generate(summary(), scope)).reasonCode).toBe('SOFIA_OUTPUT_INVALID');
  });

  it('says the data is unavailable instead of asking the model about nothing', async () => {
    const llm = llmReturning(validAnswer);
    const service = new DashboardInsightService(llm);

    const insight = await service.generate(summary({ availability: 'unavailable' }), scope);

    expect(insight.reasonCode).toBe('DASHBOARD_DATA_UNAVAILABLE');
    expect(llm.calls).toBe(0);
  });
});

/** FIX-O18C (T-O17-08): o fato de atenção entregue ao modelo leva o dia puro (`dueDate`), para ele não derivar o dia do `dueAt` em UTC. */
describe('DashboardInsightService: prazo de data pura nos fatos de atenção', () => {
  function attentionItem(overrides: Partial<DashboardSummary['attention']['items'][number]>): DashboardSummary['attention']['items'][number] {
    return {
      id: 't1', kind: 'overdue_task', severity: 'high', title: 'Tarefa atrasada', description: 'Atrasada.', dueAt: null,
      responsible: null, impact: 'Prazo vencido', impactAmount: null, actionLabel: 'Abrir', actionHref: '/dashboard/tarefas', source: 'tasks', sourceId: 't1',
      ...overrides,
    };
  }

  async function sentAttention(items: DashboardSummary['attention']['items']): Promise<Array<Record<string, unknown>>> {
    const llm = llmReturning(validAnswer);
    await new DashboardInsightService(llm).generate(summary({ attention: { items, total: items.length } }), scope);
    const generate = llm.generate as unknown as { mock: { calls: Array<[{ messages: Array<{ content: string }> }]> } };
    const payload = JSON.parse(generate.mock.calls[0]![0].messages[1]!.content) as { attention: { items: Array<Record<string, unknown>> } };
    return payload.attention.items;
  }

  it('item com dueDate e dueAt entrega os dois ao modelo', async () => {
    const [fact] = await sentAttention([attentionItem({ dueDate: '2026-12-20', dueAt: '2026-12-20T03:00:00.000Z' })]);
    expect(fact).toMatchObject({ dueDate: '2026-12-20', dueAt: '2026-12-20T03:00:00.000Z' });
  });

  it('item sem dueDate entrega dueDate: null', async () => {
    const [fact] = await sentAttention([attentionItem({ dueAt: '2026-12-20T15:30:00.000Z' })]);
    expect(fact).toHaveProperty('dueDate', null);
  });
});

describe('DashboardInsightService caching', () => {
  it('serves the same period from memory instead of paying the wait again', async () => {
    const llm = llmReturning(validAnswer);
    const service = new DashboardInsightService(llm);

    const first = await service.generate(summary(), scope);
    const second = await service.generate(summary(), scope);

    expect(llm.calls).toBe(1);
    expect(second).toEqual(first);
  });

  it('serves the same window even when the client sends a different instant each time', async () => {
    // O navegador monta o intervalo com `new Date()`: `to` muda a cada
    // milissegundo. Com a chave contendo os timestamps exatos, nenhuma
    // requisição real jamais reaproveitava a resposta — o cache parecia
    // funcionar apenas nos testes, que reusavam datas fixas.
    const llm = llmReturning(validAnswer);
    const service = new DashboardInsightService(llm);

    for (let i = 0; i < 5; i += 1) {
      const to = new Date(Date.parse('2026-08-23T12:00:00.000Z') + i * 137);
      const from = new Date(to.getTime() - 30 * 86_400_000);
      await service.generate(
        summary({ period: { from: from.toISOString(), to: to.toISOString(), timezone: 'America/Sao_Paulo' } }),
        scope,
      );
    }

    expect(llm.calls).toBe(1);
  });

  it('separates windows of different lengths', async () => {
    const llm = llmReturning(validAnswer);
    const service = new DashboardInsightService(llm);
    const to = '2026-08-23T12:00:00.000Z';
    const janela = (dias: number) => ({
      from: new Date(Date.parse(to) - dias * 86_400_000).toISOString(),
      to,
      timezone: 'America/Sao_Paulo',
    });

    await service.generate(summary({ period: janela(30) }), scope);
    await service.generate(summary({ period: janela(7) }), scope);

    expect(llm.calls).toBe(2);
  });

  it('never serves one tenant the summary generated for another', async () => {
    const llm = llmReturning(validAnswer);
    const service = new DashboardInsightService(llm);

    await service.generate(summary(), scope);
    await service.generate(summary(), { tenantId: 'tenant-2', companyId: 'company-1' });
    await service.generate(summary(), { tenantId: 'tenant-1', companyId: 'company-2' });

    expect(llm.calls).toBe(3);
  });

  it('asks again once the entry is older than its window', async () => {
    const llm = llmReturning(validAnswer);
    let clock = Date.parse('2026-08-23T00:00:00.000Z');
    const service = new DashboardInsightService(llm, () => new Date(clock), 3, () => {}, 60_000);

    await service.generate(summary(), scope);
    clock += 61_000;
    await service.generate(summary(), scope);

    expect(llm.calls).toBe(2);
  });

  it('does not pin an unavailable Sofia for the whole window', async () => {
    const llm = llmReturning('lixo', validAnswer);
    const service = new DashboardInsightService(llm, undefined, 1);

    const first = await service.generate(summary(), scope);
    const second = await service.generate(summary(), scope);

    expect(first.status).toBe('unavailable');
    expect(second.status).toBe('available');
  });
});
