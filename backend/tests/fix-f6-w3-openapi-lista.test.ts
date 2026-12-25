import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { hasAccessErrorContract } from '../api/src/plugins/openapi-access-responses.js';
import { enrichOpenApiRouteSchema } from '../api/src/plugins/openapi-metadata.js';
import { registerReportsLibraryRoutes } from '../api/src/plugins/reports-library.js';

import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';

/*
 * FIX-F6-W3 (auditoria da onda 3: Codex F [ALTO] e Qwen F [CRÍTICO]): no documento OpenAPI GERADO, o 403 da lista
 * `GET /api/reports/library` saía sem os dois códigos que ela devolve de verdade no `preValidation` —
 * AUTH_PERMISSION_DENIED (RBAC de leitura) e WORKSPACE_RECORD_COMPANY_DENIED (empresa que não é a da sessão) — e sem o
 * `required: ['success', 'error']`. Causa: o 403 escrito na rota (FIX-F6-W2) não tinha ACCESS_ACTION_DENIED, e o gerador
 * (F2-H5) só aceita o 403 da rota pelo perfil com esse código; senão põe por cima o 403 padrão de lista filtrada.
 * Correção na rota (o gerador e a regra F2-H5 não mudam): o 403 da lista leva os códigos reais E os do perfil, e a
 * descrição diz que a lista não usa os ACCESS_* (sem relatório, 200 com a lista vazia).
 */
type ErrorSchema = { description: string; required?: string[]; properties: { error: { required: string[]; properties: { code: { enum: string[] } } } } };
type RouteSchema = { description?: string; response: Record<string, ErrorSchema> };

async function routeSchemas(): Promise<Map<string, RouteSchema>> {
  const app = Fastify();
  const schemas = new Map<string, RouteSchema>();
  app.addHook('onRoute', (route) => {
    if (route.method === 'GET' && route.schema) schemas.set(route.url, route.schema as RouteSchema);
  });
  const executor: ReportReadExecutor = {
    async run(_input, work) {
      return work({ tx: { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction, dataAsOf: new Date('2026-12-21T14:59:59.000Z') });
    },
  };
  await registerReportsLibraryRoutes(app, {
    reports: [], metricCatalog: [], executor, now: () => new Date('2026-12-21T15:00:00.000Z'),
    timeZoneOf: async () => 'America/Sao_Paulo', moduleEnabled: async () => true,
  });
  await app.ready();
  await app.close();
  return schemas;
}

/** O 403 que vai para o documento: a rota passa pelo mesmo `enrichOpenApiRouteSchema` do gerador. */
const generated403 = (schema: RouteSchema | undefined, url: string): ErrorSchema =>
  (enrichOpenApiRouteSchema(schema as Parameters<typeof enrichOpenApiRouteSchema>[0], url, 'GET').response as Record<string, ErrorSchema>)['403']!;

describe('FIX-F6-W3: o 403 documentado da lista de relatórios traz os códigos que a lista devolve', () => {
  it('no documento gerado, a lista leva AUTH_PERMISSION_DENIED e WORKSPACE_RECORD_COMPANY_DENIED e o envelope completo', async () => {
    const list = (await routeSchemas()).get('/api/reports/library')!;
    const documented = generated403(list, '/api/reports/library');
    expect(documented.properties.error.properties.code.enum).toEqual(expect.arrayContaining(['AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED']));
    expect(documented.required).toEqual(['success', 'error']);
    expect(documented.properties.error.required).toEqual(['code', 'message']);
    // A descrição não promete 403 ao perfil sem relatório (é a lista vazia) e diz que os ACCESS_* não saem desta lista.
    expect(documented.description).not.toMatch(/nenhum relatório/u);
    expect(documented.description).toMatch(/200 com a lista vazia/u);
    expect(documented.description).toMatch(/ACCESS_\* .* não saem desta lista/u);
    expect(documented.description).not.toMatch(/^Lista filtrada pelo perfil de acesso/u);
  });

  it('o 403 da lista cumpre o contrato F2-H5 (ACCESS_ACTION_DENIED no enum): o gerador mantém o da rota', async () => {
    const list = (await routeSchemas()).get('/api/reports/library')!;
    expect(hasAccessErrorContract(list.response['403'])).toBe(true);
    expect(generated403(list, '/api/reports/library')).toBe(list.response['403']);
  });

  it('executar e catálogo continuam com o 403 do perfil e o da empresa (sem mudança)', async () => {
    const schemas = await routeSchemas();
    for (const url of ['/api/reports/library/:key', '/api/reports/metrics', '/api/reports/metrics/:key']) {
      const codes = generated403(schemas.get(url), url).properties.error.properties.code.enum;
      expect(codes).toContain('ACCESS_ACTION_DENIED');
      expect(codes).toContain('WORKSPACE_RECORD_COMPANY_DENIED');
    }
  });
});
