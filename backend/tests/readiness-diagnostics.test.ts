import { describe, expect, it } from 'vitest';

import { handleListBillingPlans } from '../api/src/routes/billing/billing.handlers.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';

const INTERNAL = { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' };

/**
 * Diagnóstico de readiness e billing (A05). O 503 dizia "alguma dependência
 * caiu" e mais nada; quem opera precisava de qual e por quê. O detalhe fica só
 * no endpoint interno autenticado; o público continua genérico.
 */
describe('/api/internal/ready lista o que está indisponível', () => {
  it('devolve unavailable com dependency e code', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: INTERNAL });
      expect(response.statusCode).toBe(200);
      const unavailable = response.json().data.unavailable as Array<{ dependency: string; code: string }>;
      expect(Array.isArray(unavailable)).toBe(true);
      expect(unavailable).toEqual(expect.arrayContaining([
        { dependency: 'database', code: 'DEPENDENCY_DISCONNECTED' },
        { dependency: 'redis', code: 'DEPENDENCY_DISCONNECTED' },
      ]));
      for (const item of unavailable) {
        expect(Object.keys(item).sort()).toEqual(['code', 'dependency']);
        expect(item.code).toMatch(/^[A-Z][A-Z0-9_]+$/u);
      }
    } finally {
      await context.close();
    }
  });

  it('em produção, o 503 interno traz a mesma lista', async () => {
    const context = await buildTestApp({ NODE_ENV: 'production' });
    try {
      const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready', headers: INTERNAL });
      expect(response.statusCode).toBe(503);
      const unavailable = response.json().details.unavailable as Array<{ dependency: string; code: string }>;
      expect(unavailable).toEqual(expect.arrayContaining([{ dependency: 'database', code: 'DEPENDENCY_DISCONNECTED' }]));
    } finally {
      await context.close();
    }
  });

  it('sem autenticação interna não entrega o diagnóstico', async () => {
    const context = await buildTestApp();
    try {
      const response = await context.app.inject({ method: 'GET', url: '/api/internal/ready' });
      expect(response.statusCode).toBe(401);
      expect(JSON.stringify(response.json())).not.toContain('unavailable');
    } finally {
      await context.close();
    }
  });

  it('o /api/ready público continua genérico', async () => {
    const context = await buildTestApp({ NODE_ENV: 'production' });
    try {
      const response = await context.app.inject({ method: 'GET', url: '/api/ready' });
      expect(response.statusCode).toBe(503);
      const serialized = JSON.stringify(response.json());
      // A mensagem genérica já existente ("...dependencies are unavailable.")
      // pode ficar; o que não pode sair é a lista nem os nomes e códigos.
      for (const forbidden of ['"unavailable"', '"dependency"', 'database', 'DEPENDENCY_']) {
        expect(serialized).not.toContain(forbidden);
      }
    } finally {
      await context.close();
    }
  });
});

describe('GET /api/billing/plans com o catálogo fora do ar', () => {
  it('responde 503 BILLING_PLANS_UNAVAILABLE, sem preço nem detalhe interno', async () => {
    const app = {
      billing: { listPlans: async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:5432'); } },
      config: { get: () => undefined },
    } as unknown as FastifyInstance;

    const falha = await handleListBillingPlans({ id: 'req' } as FastifyRequest, app).catch((error: unknown) => error);
    expect(falha).toMatchObject({ code: 'BILLING_PLANS_UNAVAILABLE', statusCode: 503 });
    expect(String((falha as Error).message)).not.toContain('ECONNREFUSED');
  });
});
