import { afterEach, describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

/*
 * FIX-F6-W4 (auditoria Qwen F parte 1): as três listas do construtor não recebem id, período nem definição, e documentavam os
 * erros das rotas que recebem (400 da definição, 404 de item, 422 de período, 503 de relatório demorado). O contrato mostra só o
 * que elas devolvem: 200, 401 e 403. As rotas de um item continuam com os códigos delas.
 */
type Operation = { responses: Record<string, unknown> };
const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  while (fixtures.length) await fixtures.pop()!.close();
});

describe('FIX-F6-W4: contrato das listas do construtor', () => {
  it('conjuntos, relatórios personalizados e visões documentam 200, 401 e 403; abrir um item mantém 404', async () => {
    const context = await buildTestApp();
    fixtures.push(context);
    await context.app.ready();
    const paths = (context.app.swagger() as unknown as { paths: Record<string, { get: Operation }> }).paths;
    for (const url of ['/api/reports/datasets', '/api/reports/definitions', '/api/reports/views']) {
      const codes = Object.keys(paths[url]!.get.responses).filter((code) => ['200', '400', '401', '403', '404', '422', '503'].includes(code));
      expect(codes, url).toEqual(['200', '401', '403']);
    }
    expect(Object.keys(paths['/api/reports/definitions/{id}']!.get.responses)).toContain('404');
  });
});
