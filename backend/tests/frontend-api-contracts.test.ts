import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  frontendApiEnvelopeFields,
  frontendApiModules,
  frontendApiPaginationFields,
  frontendApiPublicEndpoints,
} from '../api/src/contracts/frontend-api.contracts.js';
import { buildTestApp } from './helpers/app.js';

const requiredEnvelopeFields = ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'];

describe('Frontend API integration contracts', () => {
  it('defines official modules, envelope fields, pagination and public endpoints', () => {
    expect(frontendApiModules).toEqual([
      'Auth',
      'Users',
      'Companies',
      'Membership',
      'Tenant',
      'Workspace',
      'Notifications',
      'Contracts',
      'Storage',
      'AI',
      'Sofia',
    ]);
    expect(frontendApiEnvelopeFields).toEqual(requiredEnvelopeFields);
    expect(frontendApiPaginationFields).toEqual([
      'page',
      'pageSize',
      'totalItems',
      'totalPages',
      'hasNextPage',
      'hasPreviousPage',
    ]);
    expect(frontendApiPublicEndpoints).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'POST', path: '/api/auth/login', module: 'Auth' }),
      expect.objectContaining({ method: 'GET', path: '/api/auth/me', module: 'Auth' }),
      expect.objectContaining({ method: 'POST', path: '/api/auth/sessions/revoke-others', module: 'Auth' }),
      expect.objectContaining({ method: 'PATCH', path: '/api/auth/sessions/{sessionId}', module: 'Auth' }),
      expect.objectContaining({ method: 'DELETE', path: '/api/auth/sessions/{sessionId}', module: 'Auth' }),
      expect.objectContaining({ method: 'GET', path: '/api/ready', module: 'System' }),
    ]));
  });

  it('returns canonical success and error envelopes at runtime', async () => {
    const context = await buildTestApp();
    const success = await context.app.inject({ method: 'GET', url: '/api/health' });
    const successBody = success.json();
    const notFound = await context.app.inject({ method: 'GET', url: '/missing-contract-route' });
    const errorBody = notFound.json();

    expect(Object.keys(successBody)).toEqual(requiredEnvelopeFields);
    expect(successBody).toMatchObject({
      success: true,
      data: expect.any(Object),
      error: null,
      meta: {},
      requestId: expect.any(String),
      timestamp: expect.any(String),
    });

    for (const field of requiredEnvelopeFields) {
      expect(errorBody).toHaveProperty(field);
    }
    expect(errorBody).toMatchObject({
      success: false,
      data: null,
      error: {
        code: 'ROUTE_NOT_FOUND',
        message: 'Route not found.',
        details: {},
      },
      meta: {},
      requestId: expect.any(String),
      timestamp: expect.any(String),
    });

    await context.close();
  });

  it('keeps public auth endpoints on the canonical envelope for validation and auth errors', async () => {
    const context = await buildTestApp();
    const responses = await Promise.all([
      context.app.inject({ method: 'POST', url: '/api/auth/login', payload: {} }),
      context.app.inject({ method: 'POST', url: '/api/auth/refresh', payload: {} }),
      context.app.inject({ method: 'POST', url: '/api/auth/logout', payload: { sessionId: 'session-1' } }),
      context.app.inject({ method: 'GET', url: '/api/auth/me' }),
      context.app.inject({ method: 'GET', url: '/api/auth/sessions' }),
      context.app.inject({ method: 'POST', url: '/api/auth/sessions/revoke-others', payload: {} }),
      context.app.inject({ method: 'PATCH', url: '/api/auth/sessions/session-1', payload: { deviceLabel: 'Desk' } }),
      context.app.inject({ method: 'DELETE', url: '/api/auth/sessions/session-1' }),
    ]);

    for (const response of responses) {
      const body = response.json();

      for (const field of requiredEnvelopeFields) {
        expect(body).toHaveProperty(field);
      }
      expect(body.success).toBe(false);
      expect(body.data).toBeNull();
      expect(body.error).toMatchObject({
        code: expect.any(String),
        message: expect.any(String),
        details: expect.any(Object),
      });
      expect(body.meta).toEqual({});
      expect(JSON.stringify(body)).not.toContain('Bearer');
      expect(JSON.stringify(body)).not.toContain('refresh-token-secret');
    }

    await context.close();
  });

  it('documents the REST contract with OpenAPI paths, tags and shared schemas', async () => {
    const raw = await readFile(join(process.cwd(), 'docs/openapi/dz23-frontend-api.openapi.json'), 'utf8');
    const openapi = JSON.parse(raw) as {
      openapi: string;
      tags: Array<{ name: string }>;
      paths: Record<string, unknown>;
      components: { schemas: Record<string, unknown>; securitySchemes: Record<string, unknown> };
    };

    expect(openapi.openapi).toBe('3.1.0');
    expect(openapi.tags.map((tag) => tag.name)).toEqual(expect.arrayContaining([
      ...frontendApiModules,
      'System',
    ]));
    expect(openapi.components.schemas).toHaveProperty('ApiSuccessEnvelope');
    expect(openapi.components.schemas).toHaveProperty('ApiErrorEnvelope');
    expect(openapi.components.schemas).toHaveProperty('PaginationMeta');
    expect(openapi.components.securitySchemes).toHaveProperty('bearerAuth');

    for (const endpoint of frontendApiPublicEndpoints) {
      expect(openapi.paths).toHaveProperty(endpoint.path);
      const pathContract = openapi.paths[endpoint.path] as Record<string, unknown>;
      expect(pathContract).toHaveProperty(endpoint.method.toLowerCase());
    }
  });
});
