import { readFileSync } from 'node:fs';

import swagger from '@fastify/swagger';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { enrichOpenApiRouteSchema } from '../api/src/plugins/openapi-metadata.js';
import { documentBody, documentResponse } from '../api/src/plugins/openapi-request-body.js';

/*
 * PONTOS-W2 (achado F23): as rotas de escrita da onda 2 da F7 diziam o corpo só no texto. Agora ele sai do mesmo schema que a rota
 * confere, e uma rota nova destes endereços sem corpo declarado reprova.
 */
type Operation = { requestBody?: { content?: Record<string, { schema?: { type?: string; properties?: Record<string, unknown>; anyOf?: unknown[]; required?: string[] } }> } };
type Document = { paths: Record<string, Record<string, Operation>> };
const artifact = JSON.parse(readFileSync(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url), 'utf8')) as Document;

const AREAS = /^\/(?:oauth|api\/oauth|api\/marketplaces|api\/webhooks\/marketplaces|api\/messaging|api\/inbox\/v2)(?:\/|$)/u;
const OTHERS = ['post /api/finance/dunning/whatsapp-consent/activate', 'post /api/finance/dunning/consents', 'put /api/inbox/queues/{id}/response-time'];
/** Conferido na rota: ela não lê corpo nenhum. */
const WITHOUT_BODY = [
  'post /api/inbox/v2/conversations/{id}/contact/refuse', 'post /api/marketplaces/orders/{id}/retry', 'post /api/marketplaces/stores/{id}/activate',
  'post /api/marketplaces/stores/{id}/pause', 'post /api/messaging/templates/sync',
];
const operations = new Map(Object.entries(artifact.paths).flatMap(([path, item]) => ['post', 'put', 'patch'].filter((method) => item[method]).map((method) => [`${method} ${path}`, item[method]!] as const)));
const bodyOf = (key: string, media = 'application/json') => operations.get(key)?.requestBody?.content?.[media]?.schema;

describe('PONTOS-W2: corpo declarado na documentação da API', () => {
  it('F7-K4: o link de arquivo é documentado como arquivo, e a confirmação declara o corpo exato', () => {
    const file = artifact.paths['/api/public/function-files']!.get as { responses?: Record<string, { content?: object }> };
    expect(Object.keys(file.responses!['200']!.content!)).toEqual(['application/octet-stream']);
    expect(bodyOf('post /api/connection-operations/{id}/confirm')?.required?.sort()).toEqual(['previewHash', 'resumo', 'valorCents']);
    expect(bodyOf('post /api/connection-operations/{id}/resolve')?.required?.sort()).toEqual(['aconteceu', 'motivo']);
    // F7-FIX-K4F: e a resposta, para quem monta a tela não adivinhar.
    type Answer = { responses: Record<string, { content: Record<string, { schema: { properties: Record<string, { properties: Record<string, unknown> }> } }> }> };
    const answerOf = (path: string, method: string, status = '200') => (artifact.paths[path]![method] as unknown as Answer).responses[status]!.content['application/json']!.schema.properties;
    for (const [path, method] of [['/api/connection-operations/{id}', 'get'], ['/api/connection-operations/{id}/resolve', 'post']] as const) expect(Object.keys(answerOf(path, method).data!.properties), path).toEqual(expect.arrayContaining(['pedido', 'situacao', 'mensagem', 'conferir', 'naoAconteceuApos', 'efeitoGravadoEm', 'conferencia']));
    expect(Object.keys((answerOf('/api/connection-operations/{id}/resolve', 'post', '409').error!.properties.details as { properties: object }).properties)).toEqual(['liberaEm']);
    expect(Object.keys(answerOf('/api/connection-operations', 'get').data!.properties)).toEqual(['itens', 'haMais', 'proxima']);
    const limited = Object.values(artifact.paths).flatMap((item) => Object.values(item)).flatMap((operation) => (operation as { responses?: Record<string, { headers?: object }> }).responses?.['429'] ?? []);
    expect(limited.length).toBeGreaterThan(20);
    expect(limited.filter(({ headers }) => !headers || !('Retry-After' in headers))).toEqual([]);
  });

  it('toda rota de escrita da onda 2 declara o corpo; as sem corpo estão na lista', () => {
    const watched = [...operations.keys()].filter((key) => AREAS.test(key.split(' ')[1]!) || OTHERS.includes(key));
    expect(watched.length).toBeGreaterThanOrEqual(27);
    expect(watched.filter((key) => !operations.get(key)!.requestBody).sort()).toEqual(WITHOUT_BODY);
  });

  it.each([
    ['post /api/oauth/consent', ['companyId', 'connection', 'decision', 'formToken', 'params', 'requestHash', 'scopes']],
    ['post /api/oauth/clients', ['confidential', 'name', 'redirectUris']],
    ['post /api/marketplaces/orders/{id}/resolve', ['note']],
    ['post /api/marketplaces/orders/{id}/payers', ['discount', 'fee', 'shipping']],
    ['put /api/inbox/queues/{id}/response-time', ['minutes']],
    ['post /api/finance/dunning/whatsapp-consent/activate', ['withoutConsent']],
    ['post /api/inbox/v2/conversations/{id}/actions/charge', ['installmentId', 'kind', 'maxInstallments']],
  ])('%s: os campos são os que a rota confere', (key, fields) => {
    expect(Object.keys(bodyOf(key)?.properties ?? {}).sort()).toEqual(fields);
  });

  it('o cliente não aparece no corpo da venda pela conversa: quem põe é o servidor', () => {
    const fields = Object.keys(bodyOf('post /api/inbox/v2/conversations/{id}/actions/sale')?.properties ?? {});
    expect(fields.length).toBeGreaterThan(3);
    expect(fields).not.toContain('partyId');
  });

  it('troca e revogação de token são formulário', () => {
    expect(Object.keys(bodyOf('post /oauth/token', 'application/x-www-form-urlencoded')?.properties ?? {})).toEqual(expect.arrayContaining(['grant_type', 'code', 'code_verifier', 'refresh_token']));
    expect(bodyOf('post /oauth/revoke', 'application/x-www-form-urlencoded')?.required).toEqual(['token']);
  });

  it('documentar não muda a rota: quem confere o corpo continua sendo ela, com a mesma resposta', async () => {
    const app = Fastify();
    await app.register(swagger, { openapi: {}, transform: ({ schema, url, route }) => ({ schema: enrichOpenApiRouteSchema(schema as Record<string, unknown>, url, route.method), url }) });
    app.post('/x', { schema: { tags: ['x'], ...documentBody(z.object({ nome: z.string().trim().min(1), prazo: z.number().int().default(30) }).strict()), ...documentResponse({ 200: { description: 'Feito.', schema: z.object({ numero: z.number() }) } }) } }, async (request) => ({ recebido: request.body }));
    await app.ready();
    try {
      const reply = await app.inject({ method: 'POST', url: '/x', payload: { outro: 1 } });
      expect([reply.statusCode, reply.json()]).toEqual([200, { recebido: { outro: 1 } }]);
      const document = app.swagger() as unknown as Document;
      expect(document.paths['/x']!.post!.requestBody!.content!['application/json']!.schema).toMatchObject({ type: 'object', required: ['nome'], properties: { nome: { type: 'string' }, prazo: { default: 30 } } });
      expect(JSON.stringify(document)).toContain('"numero"');
      expect(JSON.stringify(document)).not.toMatch(/documented(?:Body|Response)/u);
    } finally {
      await app.close();
    }
  });
});
