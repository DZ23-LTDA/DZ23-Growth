import { describe, expect, it } from 'vitest';

import { resolveLogRoute } from '../api/src/plugins/logger.js';

import type { FastifyRequest } from 'fastify';

describe('request logging security', () => {
  it('logs the route template instead of a capability token in the path', () => {
    const secret = 'claim-token-that-must-never-reach-logs';
    const request = {
      url: `/api/claims/${secret}/preview?redirect=${secret}`,
      routeOptions: { url: '/api/claims/:token/preview' },
    } as Pick<FastifyRequest, 'url' | 'routeOptions'>;

    const route = resolveLogRoute(request);

    expect(route).toBe('/api/claims/:token/preview');
    expect(route).not.toContain(secret);
    expect(route).not.toContain('?');
  });

  it('removes query strings from unmatched routes', () => {
    const secret = 'query-token-that-must-never-reach-logs';
    const request = {
      url: `/missing/path?token=${secret}`,
      routeOptions: { url: undefined },
    } as unknown as Pick<FastifyRequest, 'url' | 'routeOptions'>;

    const route = resolveLogRoute(request);

    expect(route).toBe('/missing/path');
    expect(route).not.toContain(secret);
  });

  it('fails closed when an invalid URL cannot be parsed', () => {
    const request = {
      url: 'http://[invalid',
      routeOptions: { url: undefined },
    } as unknown as Pick<FastifyRequest, 'url' | 'routeOptions'>;

    expect(resolveLogRoute(request)).toBe('[invalid-route]');
  });
});
