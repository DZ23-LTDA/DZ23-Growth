import { describe, expect, it } from 'vitest';

import { enrichOpenApiDocument, enrichOpenApiRouteSchema } from '../api/src/plugins/openapi-metadata.js';

describe('OpenAPI route metadata enrichment', () => {
  it('preserves deliberate route metadata', () => {
    const schema = { tags: ['billing'], summary: 'Create checkout session', body: { type: 'object' } };
    expect(enrichOpenApiRouteSchema(schema, '/api/billing/checkout/session', 'POST')).toEqual(schema);
  });

  it('adds truthful deterministic metadata from the registered method and path', () => {
    expect(enrichOpenApiRouteSchema({}, '/api/contacts/:contactId', 'GET')).toMatchObject({
      tags: ['contacts'],
      summary: 'Read /api/contacts/:contactId',
    });
    expect(enrichOpenApiRouteSchema({}, '/api/integration-connections/:providerId', 'PUT')).toMatchObject({
      tags: ['integrations'],
      summary: 'Replace at /api/integration-connections/:providerId',
    });
  });

  it('does not invent a create/read semantic for multi-method registrations', () => {
    expect(enrichOpenApiRouteSchema({}, '/api/system/probe', ['GET', 'HEAD'])).toMatchObject({
      tags: ['system'],
      summary: 'Handle request for /api/system/probe',
    });
  });

  it('documents Fastify routes that were registered without a schema object', () => {
    expect(enrichOpenApiRouteSchema(undefined, '/api/health', 'GET')).toEqual({
      tags: ['health'],
      summary: 'Read /api/health',
    });
  });
});

describe('OpenAPI document metadata enrichment', () => {
  it('documents the real global error envelope without replacing explicit responses', () => {
    const document = {
      paths: {
        '/api/contacts': {
          get: { responses: { 200: { description: 'Contacts' }, 404: { description: 'Not found' } } },
        },
      },
    };

    expect(enrichOpenApiDocument(document)).toEqual({
      paths: {
        '/api/contacts': {
          get: {
            responses: {
              200: { description: 'Contacts' },
              404: { description: 'Not found' },
              default: {
                description: 'Error response normalized by the global API error handler.',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiErrorEnvelope' } } },
              },
            },
          },
        },
      },
    });
  });

  it('PEND-204: toda resposta 429 declara Retry-After, sem perder o que a rota já dizia', () => {
    const document = { paths: { '/api/x': { get: { responses: { 200: { description: 'ok' }, 429: { description: 'limite', headers: { 'X-Outro': { description: 'x' } } } } } } } };
    const { responses } = (enrichOpenApiDocument(document).paths?.['/api/x'] as { get: { responses: Record<number, { headers?: Record<string, unknown> }> } }).get;
    expect(responses[429]).toMatchObject({ description: 'limite', headers: { 'X-Outro': { description: 'x' }, 'Retry-After': { schema: { type: 'integer' } } } });
    expect(responses[200]!.headers).toBeUndefined();
  });

  it('preserves an explicitly documented default response', () => {
    const explicit = { description: 'Provider-specific failure' };
    const document = { paths: { '/api/provider': { post: { responses: { default: explicit } } } } };
    expect((enrichOpenApiDocument(document).paths?.['/api/provider'] as { post: { responses: { default: unknown } } }).post.responses.default).toBe(explicit);
  });
});
