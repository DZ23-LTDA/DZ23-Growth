import { describe, expect, it, vi } from 'vitest';

import { AutomationScheduler, scheduledCandidate } from '../api/src/automations/automation.scheduler.js';
import { DashboardService } from '../api/src/dashboard/index.js';

import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';

/*
 * JUNÇÃO O15, pontos deixados pela FIX-O15D (dia UTC no lugar do dia da empresa), com o relógio FIXO de 21h a 3h de Brasília:
 *   - Início (`dashboard.service.ts`): "tarefas com prazo hoje" e "vencidas" usam o dia da EMPRESA (fuso dela; padrão
 *     America/Sao_Paulo). Antes, das 21h às 24h o prazo de amanhã contava como "hoje" e a tarefa de prazo "hoje" (data pura) já
 *     contava como vencida.
 *   - Agendador de automações (`automation.scheduler.ts`): a janela de repetição (`scheduler:<evento>:<id>:<dia>`) e o corte de
 *     vencida usam o dia da empresa. Antes, às 21h de Brasília a janela virava (dia UTC) e a mesma regra rodava de novo no mesmo
 *     dia da empresa.
 * Dados SINTETICOS.
 */
const scope = { tenantId: 'inquilino-j15', companyId: 'empresa-j15' };
const query = { ...scope, from: new Date('2026-12-01T00:00:00.000Z'), to: new Date('2026-12-31T23:59:59.999Z'), timezone: 'UTC', page: 1, pageSize: 5 };

function task(id: string, due: Record<string, string>): WorkspaceRecordData {
  return { id, tenantId: scope.tenantId, companyId: scope.companyId, title: `Tarefa ${id} SINTETICA`, status: 'pending', createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z', ...due };
}

/** Instantes de 21h a 3h (Brasília = UTC−3, sem horário de verão). Em todos, o dia UTC já é 21/12 e o de Brasília vai de 20 a 21. */
const CLOCK = [
  { label: '21h00 de 20/12', at: '2026-12-21T00:00:00.000Z', saoPaulo: '2026-12-20' },
  { label: '22h21 de 20/12', at: '2026-12-21T01:21:00.000Z', saoPaulo: '2026-12-20' },
  { label: '23h59 de 20/12', at: '2026-12-21T02:59:59.000Z', saoPaulo: '2026-12-20' },
  { label: '00h00 de 21/12', at: '2026-12-21T03:00:00.000Z', saoPaulo: '2026-12-21' },
  { label: '00h19 de 21/12', at: '2026-12-21T03:19:00.000Z', saoPaulo: '2026-12-21' },
  { label: '02h59 de 21/12', at: '2026-12-21T05:59:00.000Z', saoPaulo: '2026-12-21' },
  { label: '03h00 de 21/12', at: '2026-12-21T06:00:00.000Z', saoPaulo: '2026-12-21' },
] as const;

const tasks = [
  task('data-20', { dueDate: '2026-12-20' }),
  task('data-21', { dueDate: '2026-12-21' }),
  // 20/12 às 23h de Brasília (21/12 02h UTC): o dia UTC dizia 21.
  task('instante-20-23h', { dueAt: '2026-12-21T02:00:00.000Z' }),
  // 21/12 às 12h de Brasília.
  task('instante-21-12h', { dueAt: '2026-12-21T15:00:00.000Z' }),
];

function dashboard(at: string, timeZone?: string) {
  return new DashboardService(
    { listAll: async (input: { resource: string }) => (input.resource === 'tasks' ? tasks : []) },
    () => new Date(at), undefined, undefined,
    timeZone === undefined ? undefined : async () => timeZone,
  );
}

describe('JUNÇÃO O15 (O15D): o "hoje" das tarefas do Início é o dia da empresa', () => {
  it.each(CLOCK)('$label: prazo hoje e vencidas no dia de Brasília (padrão da empresa, sem fuso lido)', async ({ at, saoPaulo }) => {
    const result = await dashboard(at).summary(query, new Set(['tasks'] as const));
    const nowMs = Date.parse(at);
    const instante2023 = Date.parse('2026-12-21T02:00:00.000Z');
    if (saoPaulo === '2026-12-20') {
      // Hoje = 20: prazo hoje = data-20 + instante-20-23h; vencida = só o instante, se já passou (23h59 sim; 21h e 22h21 não).
      expect(result.operationOverview.tasks).toMatchObject({ status: 'available', open: 4, dueToday: 2, overdue: nowMs > instante2023 ? 1 : 0 });
      // A tarefa de data pura de hoje NÃO entra na atenção como atrasada (antes: vencida à meia-noite UTC = 21h de Brasília).
      expect(result.attention.items.map((item) => item.sourceId)).not.toContain('data-20');
    } else {
      // Hoje = 21: prazo hoje = data-21 + instante-21-12h; vencidas = data-20 (dia anterior) + instante-20-23h.
      expect(result.operationOverview.tasks).toMatchObject({ status: 'available', open: 4, dueToday: 2, overdue: 2 });
      expect(result.attention.items.map((item) => item.sourceId).sort()).toEqual(['data-20', 'instante-20-23h']);
    }
  });

  it('o fuso lido da empresa manda: às 00h19 de Brasília ainda é 20/12 em Manaus (UTC−4)', async () => {
    const at = '2026-12-21T03:19:00.000Z';
    expect((await dashboard(at, 'America/Sao_Paulo').summary(query, new Set(['tasks'] as const))).operationOverview.tasks)
      .toMatchObject({ dueToday: 2, overdue: 2 });
    // Manaus: hoje = 20 → prazo hoje = data-20 + instante-20-23h (23h de Brasília = 22h de Manaus, dia 20); vencida = o instante.
    expect((await dashboard(at, 'America/Manaus').summary(query, new Set(['tasks'] as const))).operationOverview.tasks)
      .toMatchObject({ dueToday: 2, overdue: 1 });
  });

  it('fuso ilegível: as contas de prazo ficam indisponíveis (nunca no dia errado) e o erro é registrado', async () => {
    const errors: unknown[] = [];
    const service = new DashboardService(
      { listAll: async (input: { resource: string }) => (input.resource === 'tasks' ? tasks : []) },
      () => new Date('2026-12-21T01:00:00.000Z'), (event) => { errors.push(event); }, undefined,
      async () => 'Fuso/Inexistente',
    );
    const result = await service.summary(query, new Set(['tasks'] as const));
    expect(result.operationOverview.tasks).toEqual({ status: 'unavailable', open: null, dueToday: null, overdue: null });
    expect(errors).toEqual([expect.objectContaining({ resource: 'tasks', tenantId: scope.tenantId, companyId: scope.companyId })]);
  });
});

describe('JUNÇÃO O15 (O15D): a janela do agendador de automações é o dia da empresa', () => {
  function scheduler(timeZone?: string) {
    const executeEvent = vi.fn(async (_scope: unknown, input: { event: string; idempotencyKey: string }) => ({ event: input.event, idempotencyKey: input.idempotencyKey, duplicate: false, matchedRules: 1, successfulRuns: 1, failedRuns: 0 }));
    const automation = {
      listRules: async () => [{ status: 'active', trigger: { type: 'schedule', event: 'lead.follow_up_due' }, executor: { kind: 'native_backend' } }],
      executeEvent,
    };
    const records = { listAutomationScopes: async () => [scope], list: async () => ({ items: [], total: 0 }) };
    const commercial = {
      openOpportunities: async () => [{ id: 'oportunidade-1', status: 'aberta', updatedAt: '2026-12-01T12:00:00.000Z' }],
      activeContracts: async () => [],
      ...(timeZone === undefined ? {} : { businessTimeZone: async () => timeZone }),
    };
    const logger = { error: vi.fn() };
    // @ts-expect-error dublês mínimos do serviço de automação e dos registros (só o que o agendador usa).
    return { run: new AutomationScheduler(records, automation, logger, undefined, undefined, commercial), executeEvent, logger };
  }

  it.each(CLOCK)('$label: a chave de repetição leva o dia de Brasília', async ({ at, saoPaulo }) => {
    const { run, executeEvent } = scheduler();
    await run.runOnce(new Date(at));
    expect(executeEvent).toHaveBeenCalledWith(scope, expect.objectContaining({ idempotencyKey: `scheduler:lead.follow_up_due:oportunidade-1:${saoPaulo}` }));
  });

  it('às 20h59 e às 21h00 de Brasília (dia UTC já virou) a chave é a MESMA: a regra não roda duas vezes no mesmo dia', async () => {
    const { run, executeEvent } = scheduler();
    await run.runOnce(new Date('2026-12-20T23:59:00.000Z'));
    await run.runOnce(new Date('2026-12-21T00:00:00.000Z'));
    const keys = executeEvent.mock.calls.map((call) => call[1].idempotencyKey);
    expect(keys).toEqual(['scheduler:lead.follow_up_due:oportunidade-1:2026-12-20', 'scheduler:lead.follow_up_due:oportunidade-1:2026-12-20']);
  });

  it('o fuso da empresa manda (Manaus às 00h19 de Brasília ainda é 20/12); fuso ilegível tira a empresa da passada', async () => {
    const manaus = scheduler('America/Manaus');
    await manaus.run.runOnce(new Date('2026-12-21T03:19:00.000Z'));
    expect(manaus.executeEvent).toHaveBeenCalledWith(scope, expect.objectContaining({ idempotencyKey: 'scheduler:lead.follow_up_due:oportunidade-1:2026-12-20' }));
    const broken = scheduler('Fuso/Inexistente');
    const summary = await broken.run.runOnce(new Date('2026-12-21T03:19:00.000Z'));
    expect(broken.executeEvent).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ scopes: 1, candidates: 0 });
    expect(broken.logger.error).toHaveBeenCalledTimes(1);
  });

  it('corte de vencida: às 22h de 17/12 (quinta) em Brasília a parcela de 17/12 ainda NÃO venceu; no dia 18 da empresa, venceu', () => {
    const parcela = { direction: 'receber', status: 'aberta', dueDate: '2026-12-17', dunningPaused: false };
    const now = new Date('2026-12-18T01:00:00.000Z'); // 22h de 17/12 em Brasília; o dia UTC já é 18.
    expect(scheduledCandidate('receivable.overdue', parcela, now)).toBe(false); // padrão: o dia de Brasília (17)
    expect(scheduledCandidate('receivable.overdue', parcela, now, '2026-12-17')).toBe(false);
    expect(scheduledCandidate('receivable.overdue', parcela, now, '2026-12-18')).toBe(true);
  });
});
