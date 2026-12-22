import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { reportFiltersSchema, resolveBaseFilters, runReport } from '../api/src/reports/engine/index.js';

import type { ReportReadExecutor, ReportScope } from '../api/src/reports/engine/index.js';
import type { LibraryReport } from '../api/src/reports/types.js';

/*
 * JUNCAO-W3 da F6 (CodeQL js/remote-property-injection em `engine/report-runner.ts`): o nome do campo da consulta vem de
 * quem chama a rota. O motor só copia para os filtros do relatório chaves de uma forma fechada (letra, depois letras,
 * dígitos ou `_`, até 64) e nunca `__proto__`, `constructor` nem `prototype`; o resto volta 400 `REPORT_QUERY_INVALID`
 * antes de abrir transação. A cópia é feita num `Map` e o objeto final não tem protótipo.
 */
const TODAY = '2026-12-21';
const PROIBIDAS = ['__proto__', 'constructor', 'prototype'] as const;

/** Consulta com a chave como propriedade PRÓPRIA (como sai do parser de consulta), não como acesso ao protótipo. */
function queryWith(key: string, value: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify({ preset: 'mes_atual', marcador: 'SINTETICO' }).replace(/\}$/u, `,${JSON.stringify(key)}:${JSON.stringify(value)}}`)) as Record<string, unknown>;
}

function codeOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

describe('JUNCAO-W3: chaves da consulta que não podem virar nome de propriedade', () => {
  for (const key of PROIBIDAS) {
    for (const value of ['x', ['a', 'b'], { poluido: 'SINTETICO' }]) {
      it(`${key} = ${JSON.stringify(value)} → 400 REPORT_QUERY_INVALID com o campo, sem poluir protótipo`, () => {
        const query = queryWith(key, value);
        expect(Object.prototype.hasOwnProperty.call(query, key)).toBe(true);
        const error = codeOf(() => resolveBaseFilters(query, TODAY));
        expect(error).toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400, details: { field: key } });
        expect(({} as Record<string, unknown>).poluido).toBeUndefined();
        expect(Object.prototype).not.toHaveProperty('poluido');
      });
    }
  }

  it('chave fora da forma fechada (espaço, ponto, colchete, longa demais) → 400 REPORT_QUERY_INVALID', () => {
    for (const key of ['a b', 'a.b', 'a[b]', '1abc', '', `a${'b'.repeat(64)}`]) {
      expect(codeOf(() => resolveBaseFilters(queryWith(key, 'x'), TODAY)), key).toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
    }
  });

  it('chaves normais continuam chegando aos filtros do relatório, num objeto sem protótipo', () => {
    const { base, rest } = resolveBaseFilters({ preset: 'mes_atual', clienteIds: 'c1,c2', agrupar_por: 'mes', companyId: 'ignorada' }, TODAY);
    expect(base.period).toEqual({ from: '2026-12-01', to: '2026-12-21' });
    expect(Object.getPrototypeOf(rest)).toBeNull();
    expect({ ...rest }).toEqual({ clienteIds: 'c1,c2', agrupar_por: 'mes' });
  });

  it('pela execução: __proto__ e constructor → 400 antes de abrir a transação', async () => {
    let opened = 0;
    const executor: ReportReadExecutor = {
      run: async () => {
        opened += 1;
        throw new Error('não deveria abrir transação');
      },
    };
    const report = {
      key: 'sintetico_teste', title: 'SINTETICO', module: 'reports',
      filters: reportFiltersSchema({ cliente: z.string().optional() }),
      access: () => ({ allowed: true }),
      run: async () => { throw new Error('não deveria rodar'); },
    } as unknown as LibraryReport<z.infer<ReturnType<typeof reportFiltersSchema>>, unknown>;
    const scope = { tenantId: 't', companyId: 'c', actorId: 'a', today: TODAY } as unknown as ReportScope;
    for (const key of PROIBIDAS) {
      await expect(runReport(report, scope, queryWith(key, { poluido: 'SINTETICO' }), { executor })).rejects.toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
    }
    expect(opened).toBe(0);
    expect(Object.prototype).not.toHaveProperty('poluido');
  });
});
