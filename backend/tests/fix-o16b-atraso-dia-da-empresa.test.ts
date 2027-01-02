import { describe, expect, it } from 'vitest';

import { DashboardService } from '../api/src/dashboard/index.js';

import type { DashboardFinanceSnapshot } from '../api/src/dashboard/dashboard.types.js';
import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';

/*
 * FIX-O16B (T-O15-02 e observação 3 da revisão 5), relógio FIXO às 21h, 0h e 3h de Brasília e em Manaus:
 *   - Os dias de atraso e a severidade da tarefa de PRAZO DE DATA PURA contam dias de CALENDÁRIO da empresa (hoje da empresa
 *     menos o dia do prazo), não horas desde a meia-noite UTC (que dava 1 dia a mais e severidade alta demais).
 *   - Com o fuso da empresa ilegível, o bloco de tarefas fica indisponível e o painel também marca o conjunto de tarefas como
 *     indisponível (antes continuava contando como disponível em `availability` e nos `datasets`).
 * Dados SINTETICOS.
 */
const scope = { tenantId: 'inquilino-o16b', companyId: 'empresa-o16b' };
const query = { ...scope, from: new Date('2026-12-01T00:00:00.000Z'), to: new Date('2026-12-31T23:59:59.999Z'), timezone: 'UTC', page: 1, pageSize: 5 };

function task(id: string, due: Record<string, string>): WorkspaceRecordData {
  return { id, tenantId: scope.tenantId, companyId: scope.companyId, title: `Tarefa ${id} SINTETICA`, status: 'pending', createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z', ...due };
}

function dashboard(at: string, records: WorkspaceRecordData[], timeZone?: string) {
  return new DashboardService(
    { listAll: async (input: { resource: string }) => (input.resource === 'tasks' ? records : []) },
    () => new Date(at), undefined, undefined,
    timeZone === undefined ? undefined : async () => timeZone,
  );
}

async function attention(at: string, records: WorkspaceRecordData[], timeZone?: string) {
  const result = await dashboard(at, records, timeZone).summary(query, new Set(['tasks'] as const));
  return result.attention.items.filter((item) => item.kind === 'overdue_task');
}

/** Instantes de 21h, 0h e 3h de Brasília (UTC−3, sem horário de verão) em que o "hoje" da empresa é 21/12/2026. */
const SAO_PAULO_HOJE_21 = [
  { label: '21h de 21/12 em Brasília', at: '2026-12-22T00:00:00.000Z' },
  { label: '0h de 21/12 em Brasília', at: '2026-12-21T03:00:00.000Z' },
  { label: '3h de 21/12 em Brasília', at: '2026-12-21T06:00:00.000Z' },
] as const;

describe('FIX-O16B (T-O15-02): atraso da tarefa de data pura em dias de calendário da empresa', () => {
  it.each(SAO_PAULO_HOJE_21)('$label: prazo 20/12 e hoje 21/12 é 1 dia e medium (não 2 dias e high)', async ({ at }) => {
    const items = await attention(at, [task('data-20', { dueDate: '2026-12-20' })]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ sourceId: 'data-20', severity: 'medium', description: 'Tarefa atrasada há 1 dia.' });
  });

  it.each(SAO_PAULO_HOJE_21)('$label: limites de severidade por dia de calendário (2 dias = high, 6 = high, 7 = critical)', async ({ at }) => {
    const items = await attention(at, [
      task('atraso-2', { dueDate: '2026-12-19' }),
      task('atraso-6', { dueDate: '2026-12-15' }),
      task('atraso-7', { dueDate: '2026-12-14' }),
    ]);
    const byId = new Map(items.map((item) => [item.sourceId, item]));
    expect(byId.get('atraso-2')).toMatchObject({ severity: 'high', description: 'Tarefa atrasada há 2 dias.' });
    expect(byId.get('atraso-6')).toMatchObject({ severity: 'high', description: 'Tarefa atrasada há 6 dias.' });
    expect(byId.get('atraso-7')).toMatchObject({ severity: 'critical', description: 'Tarefa atrasada há 7 dias.' });
  });

  it('o prazo de hoje (data pura) nunca entra como atrasado, em qualquer hora do dia da empresa', async () => {
    for (const { at } of SAO_PAULO_HOJE_21) {
      expect(await attention(at, [task('data-21', { dueDate: '2026-12-21' })])).toEqual([]);
    }
  });

  it('prazo com horário (instante) segue contado pelo instante: 11 h depois é 1 dia e medium', async () => {
    const items = await attention('2026-12-21T13:00:00.000Z', [task('instante', { dueAt: '2026-12-21T02:00:00.000Z' })]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ sourceId: 'instante', severity: 'medium', description: 'Tarefa atrasada há 1 dia.' });
  });

  it('Manaus (UTC−4): às 23h de 20/12 o prazo de 20/12 ainda não venceu; o de 19/12 é 1 dia e medium', async () => {
    // 2026-12-21T03:00Z = 0h de 21/12 em Brasília = 23h de 20/12 em Manaus.
    const items = await attention('2026-12-21T03:00:00.000Z', [task('data-19', { dueDate: '2026-12-19' }), task('data-20', { dueDate: '2026-12-20' })], 'America/Manaus');
    expect(items.map((item) => item.sourceId)).toEqual(['data-19']);
    expect(items[0]).toMatchObject({ severity: 'medium', description: 'Tarefa atrasada há 1 dia.' });
  });

  it('Manaus (UTC−4): à 0h de 21/12 (04h UTC) o prazo de 20/12 é 1 dia e medium; o de 19/12 é 2 dias e high', async () => {
    const items = await attention('2026-12-21T04:00:00.000Z', [task('data-19', { dueDate: '2026-12-19' }), task('data-20', { dueDate: '2026-12-20' })], 'America/Manaus');
    const byId = new Map(items.map((item) => [item.sourceId, item]));
    expect(byId.get('data-20')).toMatchObject({ severity: 'medium', description: 'Tarefa atrasada há 1 dia.' });
    expect(byId.get('data-19')).toMatchObject({ severity: 'high', description: 'Tarefa atrasada há 2 dias.' });
  });

  it('o fuso lido manda na conta: às 0h de Brasília (23h em Manaus) o prazo de 20/12 é 1 dia em Brasília e ainda não venceu em Manaus', async () => {
    const at = '2026-12-21T03:00:00.000Z';
    const records = [task('data-20', { dueDate: '2026-12-20' })];
    expect((await attention(at, records, 'America/Sao_Paulo')).map((item) => item.description)).toEqual(['Tarefa atrasada há 1 dia.']);
    expect(await attention(at, records, 'America/Manaus')).toEqual([]);
  });

  // FIX-O17B (T-O16-03): substitui a asserção antiga (`dueAt` = meia-noite UTC `2026-12-20T00:00:00.000Z`, que a tela mostrava
  // como "19/12, 21:00"). Agora o item leva o dia puro em `dueDate` e `dueAt` é o início do dia da empresa.
  it('a data do prazo continua sendo a do prazo informado: dia puro em dueDate e início do dia da empresa em dueAt', async () => {
    const [item] = await attention('2026-12-22T00:00:00.000Z', [task('data-20', { dueDate: '2026-12-20' })]);
    expect(item?.dueDate).toBe('2026-12-20');
    expect(item?.dueAt).toBe('2026-12-20T03:00:00.000Z');
  });
});

describe('FIX-O16B (observação 3 da revisão 5): fuso ilegível deixa o conjunto de tarefas indisponível no painel', () => {
  const at = '2026-12-21T01:00:00.000Z';
  const records = [task('data-20', { dueDate: '2026-12-20' })];

  it('com o fuso lido, as tarefas contam como disponíveis (padrão do painel)', async () => {
    const result = await dashboard(at, records, 'America/Sao_Paulo').summary(query, new Set(['tasks'] as const));
    expect(result.datasets).toContainEqual({ resource: 'tasks', status: 'available', recordCount: 1 });
    expect(result.metrics.find((metric) => metric.key === 'tasks_open')).toMatchObject({ status: 'available', value: 1 });
    expect(result.operationOverview.tasks).toMatchObject({ status: 'available' });
    expect(result.availability).toBe('partial');
  });

  it('com o fuso ilegível, o bloco de tarefas, o conjunto e a disponibilidade do painel ficam indisponíveis', async () => {
    const errors: unknown[] = [];
    const service = new DashboardService(
      { listAll: async (input: { resource: string }) => (input.resource === 'tasks' ? records : []) },
      () => new Date(at), (event) => { errors.push(event); }, undefined,
      async () => 'Fuso/Inexistente',
    );
    const result = await service.summary(query, new Set(['tasks'] as const));
    expect(result.operationOverview.tasks).toEqual({ status: 'unavailable', open: null, dueToday: null, overdue: null });
    expect(result.datasets).toContainEqual({ resource: 'tasks', status: 'unavailable', recordCount: 0, reasonCode: 'DASHBOARD_DATASET_UNAVAILABLE' });
    expect(result.metrics.find((metric) => metric.key === 'tasks_open')).toMatchObject({ status: 'unavailable', value: null });
    expect(result.attention.items).toEqual([]);
    // Só as tarefas tinham acesso: sem elas, nada está disponível (antes saía "partial" com o bloco de tarefas vazio).
    expect(result.availability).toBe('unavailable');
    expect(errors).toEqual([expect.objectContaining({ resource: 'tasks', tenantId: scope.tenantId, companyId: scope.companyId })]);
  });

  it('a leitura do fuso falhar (erro lançado) tem o mesmo efeito', async () => {
    const service = new DashboardService(
      { listAll: async (input: { resource: string }) => (input.resource === 'tasks' ? records : []) },
      () => new Date(at), undefined, undefined,
      async () => { throw new Error('banco indisponível'); },
    );
    const result = await service.summary(query, new Set(['tasks'] as const));
    expect(result.datasets).toContainEqual({ resource: 'tasks', status: 'unavailable', recordCount: 0, reasonCode: 'DASHBOARD_DATASET_UNAVAILABLE' });
    expect(result.availability).toBe('unavailable');
  });
});

/*
 * FIX-O17B (T-O16-02 e T-O16-03): a cobrança vencida do Início também conta dias de CALENDÁRIO da empresa (antes: horas desde
 * 03h UTC com `ceil`, 1 dia a mais), lê o "hoje" da empresa mesmo sem tarefas, e o prazo de data pura sai como dia puro
 * (`dueDate`) e início do dia no fuso da empresa (`dueAt`), nunca meia-noite UTC. Dados SINTETICOS.
 */
function snapshot(overdue: DashboardFinanceSnapshot['overdueReceivables']): DashboardFinanceSnapshot {
  return {
    titleCount: overdue.length, receivedCents: 0, previousReceivedCents: 0, receiptsCount: 0, paidCents: 0, monthly: [],
    receivablesOpenCents: overdue.reduce((sum, row) => sum + row.openCents, 0), receivableOverdueCents: 0, receivableForecastCents: 0,
    payablesOpenCents: 0, payableForecastCents: 0, overdueReceivables: overdue, overdueReceivablesTotal: overdue.length,
  };
}

function receivable(id: string, dueDate: string, openCents = 10_000): DashboardFinanceSnapshot['overdueReceivables'][number] {
  return { installmentId: id, title: `Cobrança ${id} SINTETICA`, dueDate, openCents, ownerId: 'dono-sintetico' };
}

function financeDashboard(at: string, rows: DashboardFinanceSnapshot['overdueReceivables'], timeZone?: string, onError?: (event: { resource: string }) => void) {
  return new DashboardService(
    { listAll: async () => [] },
    () => new Date(at), onError, { load: async () => snapshot(rows) },
    timeZone === undefined ? undefined : async () => timeZone,
  );
}

async function receivables(at: string, rows: DashboardFinanceSnapshot['overdueReceivables'], timeZone?: string) {
  // Só o razão tem acesso: nenhuma tarefa é carregada (o "hoje" da empresa tem de ser lido mesmo assim).
  const result = await financeDashboard(at, rows, timeZone).summary(query, new Set(['finance'] as const));
  return result.attention.items.filter((item) => item.kind === 'overdue_receivable');
}

describe('FIX-O17B (T-O16-02): atraso da cobrança vencida em dias de calendário da empresa', () => {
  it.each(SAO_PAULO_HOJE_21)('$label: vencimento 20/12 e hoje 21/12 é "há 1 dia" e medium (não 2 dias)', async ({ at }) => {
    const items = await receivables(at, [receivable('c-20', '2026-12-20')]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ sourceId: 'c-20', severity: 'medium', description: 'Cobrança vencida há 1 dia.' });
  });

  it('10h de Brasília em 21/12 (13h UTC): vencimento 20/12 é 1 dia, não 2 (o cenário da triagem)', async () => {
    const [item] = await receivables('2026-12-21T13:00:00.000Z', [receivable('c-20', '2026-12-20')]);
    expect(item).toMatchObject({ severity: 'medium', description: 'Cobrança vencida há 1 dia.' });
  });

  it.each(SAO_PAULO_HOJE_21)('$label: limites de severidade (6 dias = medium, 7 = high, 29 = high, 30 = critical)', async ({ at }) => {
    // 29 e 30 dias depois de um dia útil: 24/11 e 23/11, vistos dois dias depois (23/12).
    const later = new Date(Date.parse(at) + 2 * 86_400_000).toISOString();
    const items = [...await receivables(at, [receivable('c-6', '2026-12-15'), receivable('c-7', '2026-12-14')]), ...await receivables(later, [receivable('c-29', '2026-11-24'), receivable('c-30', '2026-11-23')])];
    const byId = new Map(items.map((item) => [item.sourceId, item]));
    expect(byId.get('c-6')).toMatchObject({ severity: 'medium', description: 'Cobrança vencida há 6 dias.' });
    expect(byId.get('c-7')).toMatchObject({ severity: 'high', description: 'Cobrança vencida há 7 dias.' });
    expect(byId.get('c-29')).toMatchObject({ severity: 'high', description: 'Cobrança vencida há 29 dias.' });
    expect(byId.get('c-30')).toMatchObject({ severity: 'critical', description: 'Cobrança vencida há 30 dias.' });
  });

  it('o valor continua mandando na severidade (R$ 2.000,00 em 1 dia = high; R$ 10.000,00 = critical)', async () => {
    const items = await receivables('2026-12-21T13:00:00.000Z', [receivable('v-2000', '2026-12-20', 200_000), receivable('v-10000', '2026-12-20', 1_000_000)]);
    const byId = new Map(items.map((item) => [item.sourceId, item]));
    expect(byId.get('v-2000')).toMatchObject({ severity: 'high', description: 'Cobrança vencida há 1 dia.' });
    expect(byId.get('v-10000')).toMatchObject({ severity: 'critical' });
  });

  it('Manaus (UTC−4): à 0h de 21/12 em Manaus (04h UTC) o vencimento de quinta, 17/12, é 4 dias; às 23h de 20/12 (03h UTC) é 3', async () => {
    const rows = [receivable('c-17', '2026-12-17')];
    expect((await receivables('2026-12-21T04:00:00.000Z', rows, 'America/Manaus'))[0]?.description).toBe('Cobrança vencida há 4 dias.');
    expect((await receivables('2026-12-21T03:00:00.000Z', rows, 'America/Manaus'))[0]?.description).toBe('Cobrança vencida há 3 dias.');
  });

  it('vencimento no sábado 19/12: os dias contam da segunda, como na baixa e no boleto', async () => {
    const rows = [receivable('c-19', '2026-12-19')];
    expect((await receivables('2026-12-22T13:00:00.000Z', rows))[0]?.description).toBe('Cobrança vencida há 1 dia.');
    expect((await receivables('2026-12-31T13:00:00.000Z', rows))[0]?.description).toBe('Cobrança vencida há 10 dias.');
  });

  it('o "hoje" da empresa é lido mesmo sem tarefas: o fuso lido (Brasília × Manaus) muda a conta só com o razão', async () => {
    const at = '2026-12-21T03:00:00.000Z'; // 0h de 21/12 em Brasília e 23h de 20/12 em Manaus
    const rows = [receivable('c-17', '2026-12-17')];
    expect((await receivables(at, rows, 'America/Sao_Paulo'))[0]?.description).toBe('Cobrança vencida há 4 dias.');
    expect((await receivables(at, rows, 'America/Manaus'))[0]?.description).toBe('Cobrança vencida há 3 dias.');
  });

  it('com tarefas e razão juntos, o fuso é lido uma vez e vale para os dois', async () => {
    let reads = 0;
    const service = new DashboardService(
      { listAll: async (input: { resource: string }) => (input.resource === 'tasks' ? [task('data-19', { dueDate: '2026-12-19' })] : []) },
      () => new Date('2026-12-21T04:00:00.000Z'), undefined, { load: async () => snapshot([receivable('c-17', '2026-12-17')]) },
      async () => { reads += 1; return 'America/Manaus'; },
    );
    const result = await service.summary(query, new Set(['tasks', 'finance'] as const));
    expect(reads).toBe(1);
    expect(result.attention.items.map((item) => item.description).sort()).toEqual(['Cobrança vencida há 4 dias.', 'Tarefa atrasada há 2 dias.']);
  });

  it('fuso ilegível (só o razão): o razão fica indisponível no painel, igual às tarefas na O16B, e o erro é registrado no conjunto do razão', async () => {
    const errors: Array<{ resource: string }> = [];
    const result = await financeDashboard('2026-12-21T13:00:00.000Z', [receivable('c-20', '2026-12-20')], 'Fuso/Inexistente', (event) => { errors.push(event); })
      .summary(query, new Set(['finance'] as const));
    expect(result.attention.items).toEqual([]);
    expect(result.datasets).toContainEqual({ resource: 'finance', status: 'unavailable', recordCount: 0, reasonCode: 'DASHBOARD_DATASET_UNAVAILABLE' });
    expect(result.metrics.find((metric) => metric.key === 'receivables_open')).toMatchObject({ status: 'unavailable', value: null });
    expect(result.availability).toBe('unavailable');
    expect(errors).toEqual([expect.objectContaining({ resource: 'finance' })]);
  });

  it('a leitura do fuso lançar erro, só com o razão, tem o mesmo efeito (nunca "1 dia a mais" inventado)', async () => {
    const service = new DashboardService(
      { listAll: async () => [] }, () => new Date('2026-12-21T13:00:00.000Z'), undefined, { load: async () => snapshot([receivable('c-20', '2026-12-20')]) },
      async () => { throw new Error('banco indisponível'); },
    );
    const result = await service.summary(query, new Set(['finance'] as const));
    expect(result.attention.items).toEqual([]);
    expect(result.availability).toBe('unavailable');
  });
});

describe('FIX-O17B (T-O16-03): prazo de data pura sai como dia puro e como início do dia da empresa', () => {
  it('tarefa de data pura em Brasília: dueDate 2026-12-20 e dueAt 2026-12-20T03:00:00.000Z (nunca meia-noite UTC)', async () => {
    const [item] = await attention('2026-12-22T00:00:00.000Z', [task('data-20', { dueDate: '2026-12-20' })], 'America/Sao_Paulo');
    expect(item).toMatchObject({ dueDate: '2026-12-20', dueAt: '2026-12-20T03:00:00.000Z' });
  });

  it('tarefa de data pura em Manaus: dueAt é o início do dia em Manaus (04h UTC)', async () => {
    const [item] = await attention('2026-12-22T00:00:00.000Z', [task('data-20', { dueDate: '2026-12-20' })], 'America/Manaus');
    expect(item).toMatchObject({ dueDate: '2026-12-20', dueAt: '2026-12-20T04:00:00.000Z' });
  });

  it('cobrança vencida: dueDate 2026-12-20 e dueAt 2026-12-20T03:00:00.000Z em Brasília; 04:00:00.000Z em Manaus', async () => {
    const rows = [receivable('c-20', '2026-12-20')];
    expect((await receivables('2026-12-22T00:00:00.000Z', rows, 'America/Sao_Paulo'))[0]).toMatchObject({ dueDate: '2026-12-20', dueAt: '2026-12-20T03:00:00.000Z' });
    expect((await receivables('2026-12-22T00:00:00.000Z', rows, 'America/Manaus'))[0]).toMatchObject({ dueDate: '2026-12-20', dueAt: '2026-12-20T04:00:00.000Z' });
  });

  it('prazo com horário (instante) não muda: dueAt é o próprio instante e dueDate é null', async () => {
    const [item] = await attention('2026-12-21T13:00:00.000Z', [task('instante', { dueAt: '2026-12-21T02:00:00.000Z' })]);
    expect(item).toMatchObject({ dueAt: '2026-12-21T02:00:00.000Z', dueDate: null });
  });

  it('a ordem por prazo não muda de sentido (data pura mais antiga primeiro, mesma severidade)', async () => {
    const items = await attention('2026-12-22T00:00:00.000Z', [task('b', { dueDate: '2026-12-19' }), task('a', { dueDate: '2026-12-18' })]);
    expect(items.map((item) => item.sourceId)).toEqual(['a', 'b']);
  });
});
