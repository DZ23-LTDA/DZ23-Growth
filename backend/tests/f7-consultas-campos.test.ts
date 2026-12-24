import swagger from '@fastify/swagger';
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { READ_ROUTES, buildReadCards } from '../api/src/function-catalog/index.js';
import { enrichOpenApiRouteSchema } from '../api/src/plugins/openapi-metadata.js';
import { documentParams, documentQuery, semFiltros } from '../api/src/plugins/openapi-request-body.js';

import { buildTestApp } from './helpers/app.js';
import { readGetRoutes } from './helpers/consultas-da-rota.js';

import type { GetRoute } from './helpers/consultas-da-rota.js';
import type { FunctionCard } from '../api/src/function-catalog/index.js';

/*
 * F7-K7: as consultas do catálogo publicam no contrato os filtros que a rota aceita, tirados do MESMO
 * esquema que o manipulador usa. Uma consulta com ficha que voltar a perder os campos reprova aqui.
 */

/** Arquivos que esta tarefa não pôde tocar: estavam em edição por outra tarefa ou mudam no merge da F6. */
const UNTOUCHED = /^plugins\/(?:banking-statements|public-developer|customer-health|reports-[a-z-]+)\.ts$/u;

/** Consultas que ainda não publicam os filtros, com o motivo. Só pode diminuir. */
const HAND = 'a rota lê a consulta à mão, sem esquema';
const BUSY = 'arquivo em edição por outra tarefa (público do desenvolvedor)';
const F6 = 'relatórios e saúde do cliente mudam no merge da F6';
const PENDING: Readonly<Record<string, string>> = {
  '/api/audit': HAND,
  '/api/audit/export.csv': HAND,
  '/api/demo-data': HAND,
  '/api/legacy-migration-report': HAND,
  '/api/lookups/fiscal-codes': HAND,
  '/api/onboarding/missions': HAND,
  '/api/search': HAND,
  '/api/inbox/members': 'o `queueId` obrigatório é conferido solto, fora de um esquema da consulta',
  ...Object.fromEntries(['api-keys', 'logs', 'test-company', 'webhooks', 'webhooks/alerts', 'webhooks/deliveries'].map((name) => [`/api/developer/${name}`, BUSY])),
  ...Object.fromEntries([
    'datasets', 'definitions', 'definitions/:id/export', 'definitions/:id/run', 'exports', 'exports/:id/download', 'indicators/customer-health',
    'indicators/operational-summary', 'library', 'library/:key/export', 'metrics', 'schedules', 'schedules/:id/deliveries', 'views', 'views/:id/run',
  ].map((name) => [`/api/reports/${name}`, F6])),
};

type Operation = Record<string, unknown> & { parameters?: Array<{ name: string; in: string; description?: string; schema?: Record<string, unknown> }> };
type Document = { paths: Record<string, Record<string, Operation>> };

const pathOf = (route: string) => route.slice(route.indexOf(' ') + 1);
const openApiPath = (route: string) => pathOf(route).replace(/:(\w+)/gu, '{$1}');
const reads = READ_ROUTES.filter((route) => route.startsWith('GET '));

describe('F7-K7: filtros das consultas no contrato', () => {
  let document: Document;
  let cards: readonly FunctionCard[];
  let routes: GetRoute[];
  let close: () => Promise<unknown>;

  beforeAll(async () => {
    const { app } = await buildTestApp();
    await app.ready();
    document = app.swagger() as unknown as Document;
    close = () => app.close();
    cards = buildReadCards(document as never);
    routes = readGetRoutes();
  }, 180_000);
  afterAll(async () => { await close?.(); });

  const published = (route: string) => {
    const path = openApiPath(route);
    return document.paths[path]?.get ?? document.paths[`${path}/`]?.get;
  };
  const complete = (route: string) => {
    const operation = published(route);
    if (!operation) return false;
    if (operation.parameters?.some((item) => item.in === 'query') || operation['x-sem-filtros'] === true) return true;
    return /:\w+$/u.test(route);
  };

  it('toda consulta com ficha publica os filtros ou diz que não tem nenhum', () => {
    expect(reads.length).toBeGreaterThan(300);
    expect(reads.filter((route) => !complete(route) && !(pathOf(route) in PENDING)).sort()).toEqual([]);
    const gaps = cards.filter((card) => card.route.startsWith('GET ') && card.gaps?.some((gap) => gap.kind.startsWith('filtros')));
    expect(gaps.map((card) => pathOf(card.route)).filter((path) => !(path in PENDING))).toEqual([]);
  });

  it('a lista das pendentes não guarda consulta já resolvida', () => {
    expect(Object.keys(PENDING).filter((path) => complete(`GET ${path}`) || !reads.includes(`GET ${path}` as never))).toEqual([]);
  });

  /** Rotas com ficha e rotas montadas em laço (caminho só em execução). */
  const watched = () => routes.filter((route) => !UNTOUCHED.test(route.file) && (route.path === undefined || reads.includes(`GET ${route.path}` as never)));
  const where = (route: GetRoute) => `${route.file}:${route.line} ${route.path ?? ''}`;

  it('o esquema publicado é o mesmo objeto que o manipulador confere', () => {
    const found = watched();
    expect(found.filter((route) => route.documented.query).length).toBeGreaterThan(150);
    const wrong = found.filter((route) => {
      const { query, params } = route.documented;
      return (query && !route.parsed.query.some((item) => item.id === query.id))
        || (params && !route.parsed.params.some((item) => item.id === params.id));
    });
    expect(wrong.map(where)).toEqual([]);
  });

  it('quem confere a consulta com um esquema publica esse esquema', () => {
    const silent = watched().filter((route) => route.parsed.query.length > 0 && !route.documented.query && !(route.path !== undefined && route.path in PENDING));
    expect(silent.map(where)).toEqual([]);
  });

  it('"sem filtro" só vale em rota que não confere consulta nenhuma', () => {
    const wrong = watched().filter((route) => route.documented.noFilters && route.parsed.query.length > 0);
    expect(wrong.map(where)).toEqual([]);
  });

  it('todo filtro sai com descrição em português', () => {
    const bare = reads.flatMap((route) => (published(route)?.parameters ?? [])
      .filter((item) => item.in === 'query')
      .filter((item) => !item.description && !item.schema?.description)
      .map((item) => `${route} ${item.name}`));
    expect(bare.filter((entry) => !UNTOUCHED_ROUTES.some((path) => entry.startsWith(`GET ${path}`)))).toEqual([]);
  });

  it('documentar não muda a rota: quem confere continua sendo ela, com a mesma resposta', async () => {
    const query = z.object({ companyId: z.string().optional(), page: z.coerce.number().int().min(1).default(1) }).strict();
    const params = z.object({ id: z.string().uuid() }).strict();
    const app = Fastify();
    await app.register(swagger, { openapi: {}, transform: ({ schema, url, route }) => ({ schema: enrichOpenApiRouteSchema(schema as never, url, route.method) as never, url }) });
    const handler = async (request: { query: unknown }) => {
      const result = query.safeParse(request.query);
      return result.success ? result.data : { error: 'recusado' };
    };
    app.get('/a/:id', { schema: { ...documentQuery(query), ...documentParams(params) } as never }, handler);
    app.get('/b/:id', handler);
    app.get('/c', { schema: semFiltros() as never }, async () => ({}));
    app.get('/d', { schema: documentQuery(z.object({}).strict()) as never }, async () => ({}));
    await app.ready();
    for (const url of ['/a/nao-e-uuid?page=2', '/a/x?outro=1', '/a/x?page=0']) {
      const [documented, plain] = await Promise.all([app.inject(url), app.inject(url.replace('/a/', '/b/'))]);
      expect([documented.statusCode, documented.body]).toEqual([plain.statusCode, plain.body]);
    }
    const paths = (app.swagger() as unknown as Document).paths;
    expect(paths['/a/{id}']!.get!.parameters!.map((item) => `${item.in}:${item.name}`).sort()).toEqual(['path:id', 'query:companyId', 'query:page']);
    expect(paths['/c']!.get!['x-sem-filtros']).toBe(true);
    expect(paths['/d']!.get!['x-sem-filtros']).toBe(true);
    expect(paths['/a/{id}']!.get!['x-sem-filtros']).toBeUndefined();
    await app.close();
  });
});

/** Caminhos dos arquivos intocados que já publicavam filtros pelo próprio Fastify, sem descrição. */
const UNTOUCHED_ROUTES: readonly string[] = ['/api/finance/bank-accounts/:id/statements', '/api/finance/bank-transactions'];
