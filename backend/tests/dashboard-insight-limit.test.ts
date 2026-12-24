/**
 * F7-FIX-SEG-3 (M4): a análise do painel gasta IA paga; tem limite por empresa e por conexão de IA, e não fica sem limite quando o Redis cai.
 */
import { describe, expect, it, vi } from 'vitest';

import { currentAuditOrigin, runWithAuditOrigin } from '../api/src/audit-trail/audit-origin.js';
import { normalizeError } from '../api/src/core/errors.js';
import { createInsightLimit, INSIGHT_LIMITS } from '../api/src/dashboard/dashboard-insight-limit.js';
import { DashboardInsightService } from '../api/src/dashboard/dashboard-insight.service.js';
import { MemoryRateWindowStore } from '../api/src/public-api/v1/rate-limit.js';

import type { SofiaLlmProvider } from '../api/src/ai/sofia/enterprise/sofia-enterprise.types.js';
import type { DashboardSummary } from '../api/src/dashboard/dashboard.types.js';

const scope = { tenantId: 'tenant-1', companyId: 'company-1' };
const ANSWER = JSON.stringify({ headline: 'Os contatos cresceram.', highlights: [], risks: [], suggestedActions: [] });

/** Período de `days` dias: cada tamanho é uma análise nova, fora da resposta guardada. */
const summary = (days: number) => ({
  contractVersion: '2026-08-15', availability: 'available', definitions: {}, datasets: [], revenue: [], attention: { items: [], total: 0 }, commercialJourney: [],
  period: { from: new Date(Date.parse('2026-08-23T00:00:00.000Z') - days * 86_400_000).toISOString(), to: '2026-08-23T00:00:00.000Z', timezone: 'UTC' },
  metrics: [{ key: 'contacts_created', value: 7, previousValue: null, changePercent: null, trend: 'flat', unit: 'count', status: 'available', source: 'contacts', sourceUpdatedAt: null }],
  financeOverview: { status: 'unavailable' }, serviceOverview: { status: 'unavailable', volumeByChannel: [], priorities: [] },
  operationOverview: { tasks: { status: 'available', dueToday: 0, overdue: 0, open: 1 }, enabledOptionalModules: [] },
  recentActivity: { items: [], total: 0, page: 1, pageSize: 10, hasNextPage: false }, generatedAt: '2026-08-23T00:00:00.000Z',
}) as unknown as DashboardSummary;

function setup(options: { store?: ConstructorParameters<typeof MemoryRateWindowStore>[0]; broken?: boolean; text?: string } = {}) {
  let clock = Date.parse('2026-08-23T12:00:00.000Z');
  const generate = vi.fn(async () => ({ text: options.text ?? ANSWER, provider: 'ollama', model: 'teste' }));
  const onDegraded = vi.fn();
  const store = options.broken ? { consume: async () => { throw new Error('Redis fora'); } } : new MemoryRateWindowStore(() => clock);
  const service = new DashboardInsightService({ generate } as unknown as SofiaLlmProvider, () => new Date(clock), 3, () => {}, 5 * 60_000, createInsightLimit(store, { now: () => clock, onDegraded }));
  return { service, generate, onDegraded, pass: (ms: number) => { clock += ms; } };
}
/** O mesmo que o despacho faz em volta da rota quando quem chama é uma IA conectada. */
const via = async <T>(connectionId: string, work: () => Promise<T>) => runWithAuditOrigin(async (mark) => {
  mark({ connectionId, clientName: 'IA', functionKey: 'relatorios.painel_analise', operationId: null });
  expect(currentAuditOrigin()?.connectionId).toBe(connectionId);
  return work();
});
const LIMIT = { code: 'DASHBOARD_INSIGHT_LIMIT', statusCode: 429 };

describe('limite da análise do painel', () => {
  it('por empresa: passa até o limite, recusa a seguinte sem gastar IA, e outra empresa continua', async () => {
    const { service, generate, pass } = setup();
    for (let day = 1; day <= INSIGHT_LIMITS.perCompany; day += 1) await service.generate(summary(day), scope);
    await expect(service.generate(summary(300), scope)).rejects.toMatchObject(LIMIT);
    expect(generate).toHaveBeenCalledTimes(INSIGHT_LIMITS.perCompany);
    await service.generate(summary(300), { ...scope, companyId: 'company-2' });
    pass(3_600_001);
    await service.generate(summary(300), scope);
    expect(generate).toHaveBeenCalledTimes(INSIGHT_LIMITS.perCompany + 2);
  });

  it('por conexão: uma IA não gasta o limite da empresa inteira; a tela e a outra IA seguem', async () => {
    const { service, generate } = setup();
    for (let day = 1; day <= INSIGHT_LIMITS.perConnection; day += 1) await via('conexao-1', () => service.generate(summary(day), scope));
    await expect(via('conexao-1', () => service.generate(summary(300), scope))).rejects.toMatchObject(LIMIT);
    expect(generate).toHaveBeenCalledTimes(INSIGHT_LIMITS.perConnection);
    await via('conexao-2', () => service.generate(summary(300), scope));
    await service.generate(summary(301), scope);
    expect(INSIGHT_LIMITS.perConnection).toBeLessThan(INSIGHT_LIMITS.perCompany);
  });

  it('resposta guardada não gasta o limite, e continua saindo depois de ele acabar', async () => {
    const { service, generate } = setup();
    for (let call = 0; call < INSIGHT_LIMITS.perCompany * 2; call += 1) await service.generate(summary(30), scope);
    expect(generate).toHaveBeenCalledTimes(1);
    for (let day = 100; day < 99 + INSIGHT_LIMITS.perCompany; day += 1) await service.generate(summary(day), scope);
    await expect(service.generate(summary(300), scope)).rejects.toMatchObject(LIMIT);
    await expect(service.generate(summary(30), scope)).resolves.toMatchObject({ status: 'available' });
  });

  it('resposta recusada também gasta: não há caminho livre insistindo no erro', async () => {
    const { service, generate } = setup({ text: 'sem formato' });
    for (let call = 0; call < INSIGHT_LIMITS.perCompany; call += 1) await service.generate(summary(30), scope);
    await expect(service.generate(summary(30), scope)).rejects.toMatchObject(LIMIT);
    expect(generate).toHaveBeenCalledTimes(INSIGHT_LIMITS.perCompany * 3);
  });

  it('Redis fora: limite menor, contado no processo, nunca sem limite', async () => {
    const { service, generate, onDegraded } = setup({ broken: true });
    const reduced = Math.floor(INSIGHT_LIMITS.perCompany / 3);
    for (let day = 1; day <= reduced; day += 1) await service.generate(summary(day), scope);
    await expect(service.generate(summary(300), scope)).rejects.toMatchObject(LIMIT);
    expect(generate).toHaveBeenCalledTimes(reduced);
    expect(onDegraded).toHaveBeenCalled();
  });

  it('a recusa diz em português o que houve e quando tentar', async () => {
    const { service } = setup();
    for (let day = 1; day <= INSIGHT_LIMITS.perCompany; day += 1) await service.generate(summary(day), scope);
    const answer = normalizeError(await service.generate(summary(300), scope).catch((error: unknown) => error));
    expect(answer).toMatchObject({ statusCode: 429, code: 'DASHBOARD_INSIGHT_LIMIT', headers: { 'retry-after': '3600' } });
    expect(answer.message).toBe('A empresa já pediu 60 análises do painel nesta hora, que é o limite. Tente de novo em 60 minutos. Os números do painel continuam disponíveis.');
  });
});