/**
 * F7-FIX-SEG-3: o resumo do painel guardado em memória não passa de um recorte de acesso para outro. A chave é tirada dos próprios fatos que
 * vão para o modelo; o vigia muda cada valor do painel, um por um, e reprova se um valor que muda o pedido ao modelo não mudar a chave.
 */
import { describe, expect, it, vi } from 'vitest';

import { DashboardInsightService } from '../api/src/dashboard/dashboard-insight.service.js';

import type { SofiaLlmProvider } from '../api/src/ai/sofia/enterprise/sofia-enterprise.types.js';
import type { DashboardSummary } from '../api/src/dashboard/dashboard.types.js';

const scope = { tenantId: 'tenant-1', companyId: 'company-1' };
const now = () => new Date('2026-08-23T12:00:00.000Z');
const metric = (key: string, value: number, unit = 'count') => ({ key, value, previousValue: 1, changePercent: 2, trend: 'up', unit, status: 'available', source: 'finance', sourceUpdatedAt: null });

/** Painel com todas as seções preenchidas. */
const full = () => ({
  contractVersion: '2026-08-15', availability: 'partial', definitions: { revenue_received: 'Recebido no caixa' },
  datasets: [{ resource: 'finance', status: 'available', recordCount: 3 }, { resource: 'whatsapp', status: 'unavailable', recordCount: 0, reasonCode: 'PERMISSION_DENIED' }],
  period: { from: '2026-07-24T12:00:00.000Z', to: '2026-08-23T12:00:00.000Z', timezone: 'America/Sao_Paulo' },
  metrics: [metric('revenue_received', 800, 'BRL'), metric('tasks_open', 4)], revenue: [{ period: '2026-08', revenue: 800, expenses: 10 }],
  attention: { total: 1, items: [{ id: 'a-1', kind: 'overdue_receivable', severity: 'high', title: 'Conta da Padaria', description: 'x', dueAt: '2026-08-01T03:00:00.000Z', dueDate: '2026-08-01', responsible: null, impact: 'Dinheiro parado', impactAmount: 90, actionLabel: 'Abrir', actionHref: '/dashboard/financeiro', source: 'finance', sourceId: 's-1' }] },
  commercialJourney: [{ key: 'sales', count: 5, value: 700, conversionFromPrevious: 12, basis: 'period', status: 'available', source: 'sales', href: '/dashboard/vendas' }],
  financeOverview: { status: 'available', received: 800, receivableForecast: 1, receivableOverdue: 2, payablesOpen: 3, expensesPaid: 4, netCashFlow: 5, projectedNetFlow: 6 },
  serviceOverview: { status: 'available', awaitingTeamResponse: 1, inProgress: 2, unassigned: 3, aboveSla: 4, firstResponseAverageMinutes: 5, volumeByChannel: [{ channel: 'whatsapp', count: 6 }], priorities: [] },
  operationOverview: { tasks: { status: 'available', dueToday: 1, overdue: 2, open: 4 }, enabledOptionalModules: ['calendar'] },
  recentActivity: { items: [], total: 0, page: 1, pageSize: 25, hasNextPage: false }, generatedAt: '2026-08-23T12:00:00.000Z',
}) as unknown as DashboardSummary;

/** Modelo de mentira: destaca o recebido e guarda o que recebeu. */
function fakeModel() {
  const asked: string[] = [];
  const generate = vi.fn(async ({ messages }: { messages: Array<{ content: string }> }) => {
    asked.push(messages[1]!.content);
    const received = (JSON.parse(messages[1]!.content) as { fatosDisponiveis: Array<{ chave: string }> }).fatosDisponiveis.some(({ chave }) => chave === 'revenue_received');
    return { text: JSON.stringify({ headline: 'Resumo do período.', highlights: received ? [{ chave: 'revenue_received' }] : [], risks: [], suggestedActions: [] }), provider: 'ollama', model: 'teste' };
  });
  return { asked, service: new DashboardInsightService({ generate } as unknown as SofiaLlmProvider, now) };
}

/** Caminho de cada valor solto (texto, número, nulo) dentro do painel. */
function leaves(value: unknown, path: Array<string | number> = []): Array<Array<string | number>> {
  if (value === null || typeof value !== 'object') return [path];
  return Object.entries(value).flatMap(([name, inner]) => leaves(inner, [...path, Array.isArray(value) ? Number(name) : name]));
}
function changed(path: Array<string | number>): DashboardSummary {
  const copy = full() as unknown as Record<string | number, unknown>;
  const parent = path.slice(0, -1).reduce<Record<string | number, unknown>>((node, name) => node[name] as Record<string | number, unknown>, copy);
  const last = path.at(-1)!;
  const before = parent[last];
  if (path[0] === 'metrics' && last === 'key') parent[last] = 'open_deals'; // só existem rótulos para as chaves do contrato
  else parent[last] = last === 'status' ? (before === 'available' ? 'unavailable' : 'available') : typeof before === 'number' ? before + 1 : `${String(before)}x`;
  return copy as unknown as DashboardSummary;
}

describe('resumo guardado do painel: cada recorte de acesso tem o seu', () => {
  it('quem vê outros números não recebe o texto feito com os números da dona', async () => {
    const { service, asked } = fakeModel();
    const restricted = { ...full(), metrics: [metric('revenue_received', 100, 'BRL')] } as unknown as DashboardSummary;
    const none = { ...full(), metrics: [metric('tasks_open', 4)] } as unknown as DashboardSummary;

    expect((await service.generate(full(), scope)).highlights).toEqual([expect.stringContaining('800,00')]);
    expect((await service.generate(restricted, scope)).highlights).toEqual([expect.stringContaining('100,00')]);
    expect((await service.generate(none, scope)).highlights).toEqual([]);
    expect(asked).toHaveLength(3);
    // Cada um continua reaproveitando o seu.
    expect((await service.generate(full(), scope)).highlights).toEqual([expect.stringContaining('800,00')]);
    expect(asked).toHaveLength(3);
  });

  it('vigia: todo valor que muda o pedido ao modelo muda também a chave', async () => {
    const paths = leaves(full()).filter(([section]) => section !== 'period');
    const shared: string[] = [];
    let compared = 0;
    for (const path of paths) {
      const alone = fakeModel();
      await alone.service.generate(changed(path), scope);
      const { service, asked } = fakeModel();
      await service.generate(full(), scope);
      if (alone.asked[0] === asked[0]) continue; // o modelo nunca vê este valor
      compared += 1;
      await service.generate(changed(path), scope);
      if (asked.length !== 2) shared.push(path.join('.'));
    }
    expect(compared).toBeGreaterThan(40);
    expect(shared).toEqual([]);
  });

  it('mesmo recorte: segundos de diferença no período reaproveitam; outro fuso ou outra duração, não', async () => {
    const { service, asked } = fakeModel();
    const at = (from: string, to: string, timezone = 'America/Sao_Paulo') => ({ ...full(), period: { from, to, timezone }, generatedAt: to });
    await service.generate(at('2026-07-24T12:00:00.000Z', '2026-08-23T12:00:00.000Z'), scope);
    await service.generate(at('2026-07-24T12:00:07.137Z', '2026-08-23T12:00:07.137Z'), scope);
    expect(asked).toHaveLength(1);
    await service.generate(at('2026-07-24T12:00:00.000Z', '2026-08-23T12:00:00.000Z', 'America/Manaus'), scope);
    await service.generate(at('2026-08-16T12:00:00.000Z', '2026-08-23T12:00:00.000Z'), scope);
    expect(asked).toHaveLength(3);
  });

  it('mesmos fatos e mesma duração em outras datas: o texto é outro e diz o período pedido', async () => {
    const { service, asked } = fakeModel();
    const at = (from: string, to: string) => ({ ...full(), period: { from, to, timezone: 'America/Sao_Paulo' } });
    const january = at('2026-01-01T03:00:00.000Z', '2026-02-01T02:59:59.999Z');
    const march = at('2026-03-01T03:00:00.000Z', '2026-04-01T02:59:59.999Z');

    expect((await service.generate(january, scope)).basedOn.period).toEqual(january.period);
    expect((await service.generate(march, scope)).basedOn.period).toEqual(march.period);
    expect(asked).toHaveLength(2);
    // O dia é o do fuso pedido: uma hora antes, em São Paulo, ainda é o dia anterior.
    const dayBefore = at('2026-03-01T02:00:00.000Z', '2026-04-01T01:59:59.999Z');
    expect((await service.generate(dayBefore, scope)).basedOn.period).toEqual(dayBefore.period);
    expect(asked).toHaveLength(3);
  });

  it('controle: o mesmo período pedido duas vezes na janela chama o modelo uma vez só', async () => {
    const { service, asked } = fakeModel();
    const first = await service.generate(full(), scope);
    expect(await service.generate(full(), scope)).toEqual(first);
    expect(first.basedOn.period).toEqual(full().period);
    expect(asked).toHaveLength(1);
  });
});
