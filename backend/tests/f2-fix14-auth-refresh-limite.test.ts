import { describe, expect, it } from 'vitest';

import { refreshRateLimitKey, REFRESH_IP_CAP_PER_WINDOW, REFRESH_SESSION_MAX_PER_WINDOW } from '../api/src/plugins/public-auth.js';
import { buildTestApp } from './helpers/app.js';

import type { FastifyRequest } from 'fastify';

/*
 * F2-FIX14 item 2 (decisão da dona): `POST /api/auth/refresh` tinha 30/min POR IP — um escritório
 * inteiro atrás do mesmo IP (NAT) se derrubava. Agora:
 *   - limite por SESSÃO (chave = hash do cookie de refresh; nunca o token cru), 30 por janela;
 *   - teto por IP bem maior (600 por janela) para conter abuso.
 */
const endpoint = '/api/auth/refresh';

async function refreshWith(app: Awaited<ReturnType<typeof buildTestApp>>['app'], token: string | null, ip = '198.51.100.20') {
  return app.inject({
    method: 'POST',
    url: endpoint,
    remoteAddress: ip,
    headers: token ? { cookie: `dz23_rt=${encodeURIComponent(token)}` } : {},
    payload: {},
  });
}

describe('F2-FIX14: limite do refresh por sessão, com teto por IP', () => {
  it('constantes: 30 por sessão e 600 por IP', () => {
    expect(REFRESH_SESSION_MAX_PER_WINDOW).toBe(30);
    expect(REFRESH_IP_CAP_PER_WINDOW).toBe(600);
  });

  it('duas pessoas no mesmo IP: a que passou de 30 recebe 429; a outra continua sendo atendida', async () => {
    const context = await buildTestApp();
    try {
      for (let index = 0; index < REFRESH_SESSION_MAX_PER_WINDOW; index += 1) {
        expect((await refreshWith(context.app, 'dz23_rt_sessao_a_fix14')).statusCode).not.toBe(429);
      }
      const limited = await refreshWith(context.app, 'dz23_rt_sessao_a_fix14');
      expect(limited.statusCode).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      // Mesmo IP, outra sessão: não herda o limite da primeira.
      expect((await refreshWith(context.app, 'dz23_rt_sessao_b_fix14')).statusCode).not.toBe(429);
      // Sem cookie (sessão desconhecida): limite por IP próprio, também não herda.
      expect((await refreshWith(context.app, null)).statusCode).not.toBe(429);
    } finally {
      await context.close();
    }
  });

  it('teto por IP: 600 pedidos (sessões diferentes) passam; o 601º do mesmo IP recebe 429; outro IP segue', async () => {
    const context = await buildTestApp();
    try {
      for (let index = 0; index < REFRESH_IP_CAP_PER_WINDOW; index += 1) {
        const response = await refreshWith(context.app, `dz23_rt_ip_cap_${index}`, '203.0.113.77');
        expect(response.statusCode).not.toBe(429);
      }
      expect((await refreshWith(context.app, 'dz23_rt_ip_cap_extra', '203.0.113.77')).statusCode).toBe(429);
      expect((await refreshWith(context.app, 'dz23_rt_ip_cap_extra', '203.0.113.78')).statusCode).not.toBe(429);
    } finally {
      await context.close();
    }
  });

  it('a chave do limite nunca leva o token cru (hash com prefixo próprio); sem cookie, a chave é o IP', () => {
    const config = { get: (key: string) => (key === 'NODE_ENV' ? 'test' : undefined) } as never;
    const token = 'dz23_rt_segredo_que_nao_pode_vazar';
    const withCookie = refreshRateLimitKey({ cookies: { dz23_rt: token }, ip: '10.0.0.1' } as unknown as FastifyRequest, config);
    expect(withCookie).toMatch(/^refresh-session:[0-9a-f]{64}$/u);
    expect(withCookie).not.toContain(token);
    expect(refreshRateLimitKey({ cookies: { dz23_rt: token }, ip: '10.0.0.2' } as unknown as FastifyRequest, config)).toBe(withCookie);
    expect(refreshRateLimitKey({ cookies: {}, ip: '10.0.0.1' } as unknown as FastifyRequest, config)).toBe('refresh-ip:10.0.0.1');
  });
});
