import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { documentedErrorResponses, hasAccessErrorContract } from '../api/src/plugins/openapi-access-responses.js';
import { registerReportsLibraryRoutes } from '../api/src/plugins/reports-library.js';

import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';

/*
 * FIX-F6-W2 (auditoria da onda 2, Codex F): a lista `/api/reports/library` devolve LISTA VAZIA a quem não abre nenhum
 * relatório (inventário `filter`, teste "perfil vazio → lista vazia" da B2), mas o 403 documentado era o mesmo das rotas
 * de execução e dizia "O perfil não abre nenhum relatório". O contrato não pode prometer as duas coisas: o 403 da lista
 * só cobre o que o `preValidation` dela recusa (RBAC de leitura e empresa que não é a da sessão).
 */
type ErrorSchema = { description: string; properties: { error: { properties: { code: { enum: string[] } } } } };
type RouteSchema = { description: string; response: Record<string, ErrorSchema> };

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

const codes = (schema: RouteSchema, status: string): string[] => schema.response[status]!.properties.error.properties.code.enum;

describe('OpenAPI da biblioteca: um só comportamento para o perfil sem relatório (FIX-F6-W2)', () => {
  it('a lista documenta lista vazia e o 403 dela não promete "perfil sem relatório"', async () => {
    const list = (await routeSchemas()).get('/api/reports/library')!;
    expect(list.description).toMatch(/perfil sem nenhum → lista vazia/u);
    expect(list.response['403']!.description).not.toMatch(/nenhum relatório/u);
    // FIX-F6-W3: os dois códigos reais primeiro; os do perfil entram só pelo contrato F2-H5 (a descrição diz que não saem).
    expect(codes(list, '403')).toEqual(['AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED']);
    expect(list.response['403']!.description).toMatch(/A lista não recusa pelo perfil/u);
  });

  it('o 403 da lista cumpre o contrato F2-H5 (o gerador o mantém) e o padrão do inventário para lista filtrada é o de lista vazia, sem contradição', async () => {
    const list = (await routeSchemas()).get('/api/reports/library')!;
    // FIX-F6-W3: antes era `false` e o documento gerado perdia AUTH_PERMISSION_DENIED e WORKSPACE_RECORD_COMPANY_DENIED
    // (ver `fix-f6-w3-openapi-lista.test.ts`).
    expect(hasAccessErrorContract(list.response['403'])).toBe(true);
    const documented = documentedErrorResponses('GET', '/api/reports/library')[403]!;
    expect(documented.description).toMatch(/perfil sem acesso recebe a lista vazia/u);
    expect(documented.description).not.toMatch(/nenhum relatório/u);
  });

  it('FIX-W10: a continuação da lista não promete o que não faz e diz como continuar', async () => {
    const { description } = (await routeSchemas()).get('/api/reports/library/:key')!;
    expect(description).not.toMatch(/nem pular/u);
    expect(description).not.toMatch(/Mude só page e pageSize/u);
    expect(description).toContain('nenhuma linha se repete');
    expect(description).toContain('linha criada ou alterada depois de a lista ser aberta pode não aparecer até voltar à primeira página');
    expect(description).toContain('envie em cursor o page.nextCursor recebido e mantenha o período e os filtros');
  });

  it('executar e catálogo continuam documentando o 403 do perfil (inalterado)', async () => {
    const schemas = await routeSchemas();
    for (const url of ['/api/reports/library/:key', '/api/reports/metrics', '/api/reports/metrics/:key']) {
      expect(codes(schemas.get(url)!, '403')).toContain('ACCESS_ACTION_DENIED');
    }
    expect(schemas.get('/api/reports/library/:key')!.response['403']!.description).toMatch(/não abre nenhum relatório/u);
  });
});
