import { describe, expect, it } from 'vitest';

import { workspaceRecords } from '../api/src/workspace-records/workspace-records.schema.js';
import { OperationalIntelligenceService, operationalVisibilityFor } from '../api/src/operational-intelligence/operational-intelligence.service.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseService } from '../api/src/database/index.js';

/**
 * FIX-O17C (T-O16-04 / R6-B-04): "tarefas atrasadas" das próximas ações usa o DIA DA EMPRESA, não o dia UTC.
 * Tarefa com prazo só de data (AAAA-MM-DD) vence quando a data é anterior ao "hoje" da empresa; antes, a data pura valia a
 * meia-noite UTC e a tarefa de 21/12 já contava como atrasada desde as 21h de 20/12 em Brasília. Prazo com horário segue por instante.
 * Fuso ilegível: a tarefa de data pura não entra (nunca no dia errado) e o erro é registrado. Relógio injetado, como no Início (O15D).
 */
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const owner = operationalVisibilityFor('dono-1', { profileId: 'p', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as EffectiveAccess);
const NO_RECEIVABLES = async () => 0;

type FakeRow = Record<string, unknown>;

function fakeDatabase(tasks: FakeRow[], timezoneRows?: unknown[]): DatabaseService {
  const transaction = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({ orderBy: () => ({ limit: () => ({ execute: async () => (table === workspaceRecords ? tasks : []) }) }) }),
      }),
    }),
    ...(timezoneRows ? { execute: async () => ({ rows: timezoneRows }) } : {}),
  };
  return { withTenantScope: async (_scope: unknown, callback: (tx: unknown) => unknown) => callback(transaction) } as unknown as DatabaseService;
}

const task = (data: Record<string, unknown>): FakeRow => ({ resource: 'tasks', data: { status: 'open', ...data }, updatedAt: new Date('2026-12-01T00:00:00Z') });

async function overdueTasksAt(instant: string, timeZone: string | (() => Promise<string>), rows: FakeRow[]): Promise<number> {
  const service = new OperationalIntelligenceService(fakeDatabase(rows), NO_RECEIVABLES, {
    now: () => new Date(instant),
    businessTimeZone: typeof timeZone === 'string' ? async () => timeZone : timeZone,
  });
  const actions = await service.recommendations(scope, owner);
  return actions.find((item) => item.kind === 'task')?.count ?? 0;
}

describe('FIX-O17C: tarefas atrasadas das próximas ações no dia da empresa (Brasília, UTC-3)', () => {
  const dueTheTwentyFirst = [task({ dueDate: '2026-12-21' })];

  it.each([
    ['21h30 de 20/12 (00h30Z de 21/12)', '2026-12-21T00:30:00Z'],
    ['22h de 20/12 (01h00Z de 21/12)', '2026-12-21T01:00:00Z'],
    ['0h de 21/12 (03h00Z)', '2026-12-21T03:00:00Z'],
    ['3h de 21/12 (06h00Z)', '2026-12-21T06:00:00Z'],
    ['23h59 de 21/12 (02h59Z de 22/12)', '2026-12-22T02:59:00Z'],
  ])('prazo de data pura 21/12 NÃO está atrasado às %s', async (_label, instant) => {
    expect(await overdueTasksAt(instant, 'America/Sao_Paulo', dueTheTwentyFirst)).toBe(0);
  });

  it('prazo de data pura 21/12 está atrasado a partir de 0h de 22/12 (03h00Z)', async () => {
    expect(await overdueTasksAt('2026-12-22T03:00:00Z', 'America/Sao_Paulo', dueTheTwentyFirst)).toBe(1);
  });

  it('o mesmo vale para a chave `deadline` de data pura', async () => {
    const rows = [task({ deadline: '2026-12-21' })];
    expect(await overdueTasksAt('2026-12-21T01:00:00Z', 'America/Sao_Paulo', rows)).toBe(0);
    expect(await overdueTasksAt('2026-12-22T03:00:00Z', 'America/Sao_Paulo', rows)).toBe(1);
  });

  it('prazo de data pura de ontem (20/12) já está atrasado às 0h de 21/12', async () => {
    expect(await overdueTasksAt('2026-12-21T03:00:00Z', 'America/Sao_Paulo', [task({ dueDate: '2026-12-20' })])).toBe(1);
  });

  it('prazo com horário (instante) segue por instante, sem mudança', async () => {
    const rows = [task({ deadline: '2026-12-21T02:00:00Z' })];
    expect(await overdueTasksAt('2026-12-21T01:59:00Z', 'America/Sao_Paulo', rows)).toBe(0);
    expect(await overdueTasksAt('2026-12-21T02:01:00Z', 'America/Sao_Paulo', rows)).toBe(1);
  });

  it('tarefa concluída ou sem prazo nunca conta; as demais contam juntas', async () => {
    const rows = [
      task({ dueDate: '2026-12-20' }), task({ dueDate: '2026-12-20', status: 'done' }), task({ title: 'sem prazo' }),
      task({ deadline: '2026-12-21T02:00:00Z' }), task({ dueDate: '2026-12-21' }),
    ];
    expect(await overdueTasksAt('2026-12-21T03:00:00Z', 'America/Sao_Paulo', rows)).toBe(2);
  });
});

/**
 * FIX-O18C (T-O17-01): a tela de tarefa, o agente e a demonstração gravam o prazo na chave `dueAt`; o Início lê `dueAt`,
 * `dueDate`, `deadline` (nessa ordem). As próximas ações liam só `dueDate` e `deadline` e ignoravam a tarefa criada pela tela.
 */
describe('FIX-O18C: chave `dueAt` nas próximas ações (mesma ordem do Início: dueAt, dueDate, deadline)', () => {
  it('prazo com horário em `dueAt` no passado gera "1 tarefas estão atrasadas"', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase([task({ dueAt: '2026-12-18T13:00:00.000Z', status: 'Pendente' })]), NO_RECEIVABLES, {
      now: () => new Date('2026-12-21T13:00:00Z'), businessTimeZone: async () => 'America/Sao_Paulo',
    });
    const actions = await service.recommendations(scope, owner);
    expect(actions.find((item) => item.kind === 'task')?.title).toBe('1 tarefas estão atrasadas');
  });

  it('`dueAt` de data pura vale pelo dia da empresa: 21/12 não entra às 22h de 20/12 e entra em 22/12 03h00Z', async () => {
    const rows = [task({ dueAt: '2026-12-21' })];
    expect(await overdueTasksAt('2026-12-21T01:00:00Z', 'America/Sao_Paulo', rows)).toBe(0);
    expect(await overdueTasksAt('2026-12-22T03:00:00Z', 'America/Sao_Paulo', rows)).toBe(1);
  });

  it('`dueAt` de tarefa concluída não entra', async () => {
    expect(await overdueTasksAt('2026-12-21T13:00:00Z', 'America/Sao_Paulo', [task({ dueAt: '2026-12-18T13:00:00.000Z', status: 'Concluída' })])).toBe(0);
  });

  it('com `dueAt` e `dueDate` na mesma tarefa vale o `dueAt` (e `dueDate` vale antes de `deadline`)', async () => {
    // `dueAt` futuro e `dueDate` vencido: vale o `dueAt`, não está atrasada.
    expect(await overdueTasksAt('2026-12-21T13:00:00Z', 'America/Sao_Paulo', [task({ dueAt: '2026-12-25T12:00:00.000Z', dueDate: '2026-12-01' })])).toBe(0);
    // `dueAt` vencido e `dueDate` futuro: vale o `dueAt`, está atrasada.
    expect(await overdueTasksAt('2026-12-21T13:00:00Z', 'America/Sao_Paulo', [task({ dueAt: '2026-12-18T12:00:00.000Z', dueDate: '2027-01-01' })])).toBe(1);
    // sem `dueAt`: `dueDate` vale antes de `deadline`.
    expect(await overdueTasksAt('2026-12-21T13:00:00Z', 'America/Sao_Paulo', [task({ dueDate: '2027-01-01', deadline: '2026-12-01' })])).toBe(0);
  });

  it('fuso ilegível com `dueAt` de data pura: a tarefa não entra', async () => {
    const reader = async (): Promise<string> => { throw new Error('banco indisponível'); };
    expect(await overdueTasksAt('2026-12-30T13:00:00Z', reader, [task({ dueAt: '2026-12-01' })])).toBe(0);
  });
});

/**
 * FIX-O18C (T-O17-10): data impossível (`2026-13-45`) tem a forma AAAA-MM-DD mas não é dia de calendário; não pode ser comparada
 * como texto (e "vencer" por isso). Cai no `Date.parse`, que dá NaN: a tarefa não entra, nunca é atrasada por texto.
 */
describe('FIX-O18C: data impossível não é data pura', () => {
  it.each(['2026-13-45', '2026-02-30', '2027-02-29', '2026-00-10', '2026-12-00'])('prazo %s com relógio de 2027 não conta como atrasado', async (impossible) => {
    expect(await overdueTasksAt('2027-06-01T12:00:00Z', 'America/Sao_Paulo', [task({ dueDate: impossible })])).toBe(0);
    expect(await overdueTasksAt('2027-06-01T12:00:00Z', 'America/Sao_Paulo', [task({ dueAt: impossible })])).toBe(0);
  });

  it('29/02 de ano bissexto continua data pura: 2028-02-29 vence em 2028-03-01 e não antes', async () => {
    const rows = [task({ dueDate: '2028-02-29' })];
    expect(await overdueTasksAt('2028-02-29T15:00:00Z', 'America/Sao_Paulo', rows)).toBe(0);
    expect(await overdueTasksAt('2028-03-01T03:00:00Z', 'America/Sao_Paulo', rows)).toBe(1);
  });

  it('data impossível não dispara a leitura do fuso', async () => {
    let reads = 0;
    const service = new OperationalIntelligenceService(fakeDatabase([task({ dueDate: '2026-13-45' })]), NO_RECEIVABLES, {
      now: () => new Date('2027-06-01T12:00:00Z'),
      businessTimeZone: async () => { reads += 1; return 'America/Sao_Paulo'; },
    });
    await service.recommendations(scope, owner);
    expect(reads).toBe(0);
  });
});

describe('FIX-O17C: Manaus (UTC-4)', () => {
  const dueTheTwentyFirst = [task({ dueDate: '2026-12-21' })];

  it.each([
    ['23h30 de 20/12 (03h30Z de 21/12)', '2026-12-21T03:30:00Z'],
    ['0h de 21/12 (04h00Z)', '2026-12-21T04:00:00Z'],
    ['23h59 de 21/12 (03h59Z de 22/12)', '2026-12-22T03:59:00Z'],
  ])('prazo de data pura 21/12 NÃO está atrasado às %s', async (_label, instant) => {
    expect(await overdueTasksAt(instant, 'America/Manaus', dueTheTwentyFirst)).toBe(0);
  });

  it('prazo de data pura 21/12 está atrasado a partir de 0h de 22/12 (04h00Z)', async () => {
    expect(await overdueTasksAt('2026-12-22T04:00:00Z', 'America/Manaus', dueTheTwentyFirst)).toBe(1);
  });

  it('o fuso é o da empresa: 03h30Z de 22/12 já é 22/12 em Brasília, mas ainda 21/12 em Manaus', async () => {
    expect(await overdueTasksAt('2026-12-22T03:30:00Z', 'America/Sao_Paulo', dueTheTwentyFirst)).toBe(1);
    expect(await overdueTasksAt('2026-12-22T03:30:00Z', 'America/Manaus', dueTheTwentyFirst)).toBe(0);
  });
});

describe('FIX-O17C: de onde vem o fuso e o que acontece quando não dá para ler', () => {
  const dueTheTwentieth = [task({ dueDate: '2026-12-20' }), task({ deadline: '2026-12-21T02:00:00Z' })];

  it('padrão: lê `companies.timezone` na própria transação da consulta (RLS da empresa)', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase([task({ dueDate: '2026-12-21' })], [{ timezone: 'America/Manaus' }]), NO_RECEIVABLES, { now: () => new Date('2026-12-22T03:30:00Z') });
    expect((await service.recommendations(scope, owner)).find((item) => item.kind === 'task')).toBeUndefined();
    const brasilia = new OperationalIntelligenceService(fakeDatabase([task({ dueDate: '2026-12-21' })], [{ timezone: 'America/Sao_Paulo' }]), NO_RECEIVABLES, { now: () => new Date('2026-12-22T03:30:00Z') });
    expect((await brasilia.recommendations(scope, owner)).find((item) => item.kind === 'task')?.count).toBe(1);
  });

  it('empresa sem fuso gravado: vale America/Sao_Paulo', async () => {
    const service = new OperationalIntelligenceService(fakeDatabase([task({ dueDate: '2026-12-21' })], [{ timezone: null }]), NO_RECEIVABLES, { now: () => new Date('2026-12-21T01:00:00Z') });
    expect((await service.recommendations(scope, owner)).find((item) => item.kind === 'task')).toBeUndefined();
  });

  it.each([
    ['a leitura falha', async () => { throw new Error('banco indisponível'); }],
    ['o fuso lido não é um nome IANA', async () => 'BRT'],
  ])('fuso ilegível (%s): a tarefa de data pura NÃO entra, o instante segue valendo e o erro é registrado', async (_label, reader) => {
    const registered: Array<{ tenantId: string; companyId: string; errorName: string }> = [];
    const service = new OperationalIntelligenceService(fakeDatabase(dueTheTwentieth), NO_RECEIVABLES, {
      now: () => new Date('2026-12-21T03:00:00Z'),
      businessTimeZone: reader,
      onBusinessTimeZoneError: (event) => registered.push(event),
    });
    const actions = await service.recommendations(scope, owner);
    expect(actions.find((item) => item.kind === 'task')?.count).toBe(1);
    expect(registered).toEqual([{ tenantId: 'tenant_1', companyId: 'company-1', errorName: expect.any(String) }]);
  });

  it('sem tarefa de data pura aberta, o fuso nem é lido', async () => {
    let reads = 0;
    const service = new OperationalIntelligenceService(fakeDatabase([task({ deadline: '2026-12-21T02:00:00Z' })]), NO_RECEIVABLES, {
      now: () => new Date('2026-12-21T03:00:00Z'),
      businessTimeZone: async () => { reads += 1; return 'America/Sao_Paulo'; },
    });
    expect((await service.recommendations(scope, owner)).find((item) => item.kind === 'task')?.count).toBe(1);
    expect(reads).toBe(0);
  });
});

/**
 * FIX-O19B (T-O18-07): `Date.UTC` trata os anos 0 a 99 como 1900 a 1999, e a volta (`getUTCFullYear() === year`) recusava todo dia
 * de calendário de 0000 a 0099. O dia agora é montado com `setUTCFullYear`, que usa o ano como veio.
 */
describe('FIX-O19B: anos de 0000 a 0099 são dias de calendário', () => {
  it.each(['0099-12-31', '0000-01-01', '0004-02-29', '0050-06-15'])('prazo %s com relógio de 2026 conta como atrasado', async (day) => {
    expect(await overdueTasksAt('2026-12-21T13:00:00Z', 'America/Sao_Paulo', [task({ dueDate: day })])).toBe(1);
  });

  it.each(['0100-02-29', '0099-02-29', '0099-13-01', '0001-02-29'])('prazo impossível %s continua sem contar', async (impossible) => {
    expect(await overdueTasksAt('2026-12-21T13:00:00Z', 'America/Sao_Paulo', [task({ dueDate: impossible })])).toBe(0);
  });

  it('2028-02-29 e 2026-13-45 seguem como estão', async () => {
    expect(await overdueTasksAt('2028-03-01T03:00:00Z', 'America/Sao_Paulo', [task({ dueDate: '2028-02-29' })])).toBe(1);
    expect(await overdueTasksAt('2027-06-01T12:00:00Z', 'America/Sao_Paulo', [task({ dueDate: '2026-13-45' })])).toBe(0);
  });
});
