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

  it('preserves an explicitly documented default response', () => {
    const explicit = { description: 'Provider-specific failure' };
    const document = { paths: { '/api/provider': { post: { responses: { default: explicit } } } } };
    expect((enrichOpenApiDocument(document).paths?.['/api/provider'] as { post: { responses: { default: unknown } } }).post.responses.default).toBe(explicit);
  });
});
