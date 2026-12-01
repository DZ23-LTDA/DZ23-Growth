import { describe, expect, it } from 'vitest';

import { FIX14_ACCESS_CHECKED_ROUTES } from '../api/src/access-control/route-access-inventory.js';
import { enrichOpenApiRouteSchema } from '../api/src/plugins/openapi-metadata.js';
import { buildTestApp } from './helpers/app.js';

/*
 * F1-FIX14: a documentação OpenAPI declara o 403 ACCESS_ACTION_DENIED em toda rota que esta
 * correção passou a decidir pelo perfil (automações, agentes e ferramentas, chat da Sofia, treino
 * da base, arquivos, inteligência operacional e os achados do inventário). Confere na rota e no
 * documento gerado pelo app inteiro (o mesmo que `npm run openapi:generate` grava).
 */
type Operation = { responses?: Record<string, { description?: string }> };

function openApiPath(url: string): string {
  return url.replace(/:([A-Za-z]+)/gu, '{$1}');
}

describe('F1-FIX14: OpenAPI declara o 403 do perfil nas rotas alteradas', () => {
  it('lista tem as rotas da correção e a rota ganha o 403 sem perder o resto', () => {
    expect(FIX14_ACCESS_CHECKED_ROUTES.length).toBeGreaterThanOrEqual(40);
    const schema = enrichOpenApiRouteSchema({ tags: ['automation'], summary: 'Lista' }, '/api/automation/rules', 'GET');
    expect(schema).toMatchObject({ tags: ['automation'], summary: 'Lista' });
    expect(JSON.stringify((schema.response as Record<string, unknown>)['403'])).toContain('ACCESS_ACTION_DENIED');
  });

  it('o documento do app declara 403 em cada rota alterada', async () => {
    const context = await buildTestApp();
    try {
      await context.app.ready();
      const document = context.app.swagger() as { paths: Record<string, Record<string, Operation>> };
      const missing: string[] = [];
      for (const [method, url] of FIX14_ACCESS_CHECKED_ROUTES) {
        const operation = document.paths[openApiPath(url)]?.[method.toLowerCase()];
        if (!operation) { missing.push(`${method} ${url}: rota não está no documento`); continue; }
        if (!operation.responses?.['403']?.description?.includes('ACCESS_ACTION_DENIED')) missing.push(`${method} ${url}: sem 403`);
      }
      expect(missing).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
