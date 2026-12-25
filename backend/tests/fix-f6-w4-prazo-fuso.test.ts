import { describe, expect, it } from 'vitest';

import { instantOfLocalText } from '../shared/src/business-date.js';
import { DashboardService } from '../api/src/dashboard/index.js';
import { isTaskOverdue } from '../api/src/reports/indicators/operational-summary.service.js';

/*
 * FIX-F6-W4 (leitura própria, ponto 4; ADR-0002): prazo de tarefa com hora e SEM fuso ("2026-12-21T11:30", vindo da API ou de
 * importação) era lido com `Date.parse`, no fuso do SERVIDOR: a mesma tarefa atrasava ou não conforme a máquina. Vale o fuso da
 * empresa. Os casos abaixo dão errado com a leitura antiga em qualquer fuso de servidor entre UTC−3 e UTC.
 */
const NOW = Date.parse('2026-12-21T15:00:00.000Z');
const clock = (timeZone?: string) => ({ today: '2026-12-21', nowMs: NOW, ...(timeZone ? { timeZone } : {}) });

describe('FIX-F6-W4: prazo sem fuso vale no fuso da empresa', () => {
  it('Manaus (UTC−4, agora 11:00): 11:30 ainda não atrasou; 10:30 atrasou', () => {
    expect(isTaskOverdue('2026-12-21T11:30', clock('America/Manaus'))).toBe(false);
    expect(isTaskOverdue('2026-12-21T10:30:00', clock('America/Manaus'))).toBe(true);
  });

  it('Tóquio (UTC+9, agora 00:00 de 22/12): 23:30 de 21/12 já atrasou', () => {
    expect(isTaskOverdue('2026-12-21T23:30', clock('Asia/Tokyo'))).toBe(true);
    expect(isTaskOverdue('2026-12-22 00:30:00.000', clock('Asia/Tokyo'))).toBe(false);
  });

  it('sem fuso informado por quem chama → o padrão da empresa (Brasília), nunca o do servidor', () => {
    expect(isTaskOverdue('2026-12-21T11:59', clock())).toBe(true);
    expect(isTaskOverdue('2026-12-21T12:01', clock())).toBe(false);
  });

  it('com fuso escrito → o instante; texto que não é ISO, hora ou dia que não existe → nunca atrasa', () => {
    expect(isTaskOverdue('2026-12-21T11:59:00-03:00', clock('America/Manaus'))).toBe(true);
    expect(isTaskOverdue('2026-12-21T16:00:00.000Z', clock('America/Manaus'))).toBe(false);
    for (const value of ['12/20/2026', '20 Dec 2026', '2026-02-30T10:00', '2026-02-30T10:00:00Z', '2026-12-20T25:00', '2026-12-20T10:61']) {
      expect(isTaskOverdue(value, clock('America/Manaus')), value).toBe(false);
    }
  });

  it('o Início conta a mesma tarefa do mesmo jeito (prazo hoje, vencida e atenção)', async () => {
    const task = (id: string, dueAt: string) => ({ id, tenantId: 't-SINTETICO', companyId: 'c-SINTETICO', title: `Tarefa ${id} SINTETICA`, status: 'pending', dueAt,
      createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z' });
    const tasks = [task('m-1130', '2026-12-21T11:30'), task('m-1030', '2026-12-21T10:30'), task('m-amanha', '2026-12-22T00:30')];
    const service = new DashboardService({ listAll: async (input: { resource: string }) => (input.resource === 'tasks' ? tasks : []) },
      () => new Date(NOW), undefined, undefined, async () => 'America/Manaus');
    const result = await service.summary({ tenantId: 't-SINTETICO', companyId: 'c-SINTETICO', from: new Date('2026-12-01T00:00:00.000Z'), to: new Date('2026-12-31T23:59:59.999Z'),
      timezone: 'UTC', page: 1, pageSize: 5 }, new Set(['tasks'] as const));
    expect(result.operationOverview.tasks).toMatchObject({ open: 3, dueToday: 2, overdue: 1 });
    expect(result.attention.items.map((item) => [item.sourceId, item.dueAt])).toEqual([['m-1030', '2026-12-21T14:30:00.000Z']]);
  });

  it('instantOfLocalText devolve o instante exato, com segundos', () => {
    expect(instantOfLocalText('2026-12-21T11:30:15', 'America/Manaus')).toBe(Date.parse('2026-12-21T15:30:15.000Z'));
    expect(instantOfLocalText('2026-12-21T11:30:15.250Z', 'America/Manaus')).toBe(Date.parse('2026-12-21T11:30:15.250Z'));
    expect(instantOfLocalText('2026-12-21', 'America/Manaus')).toBeUndefined();
  });
});
