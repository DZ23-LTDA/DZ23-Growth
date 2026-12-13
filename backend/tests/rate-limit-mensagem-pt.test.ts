import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

/*
 * FIX-O15 (2a): o limite de pedidos (429) respondia o texto padrão do @fastify/rate-limit em inglês
 * ("Rate limit exceeded, retry in 1 second") e a tela o mostrava como veio. A mensagem agora sai em
 * português, com a próxima ação, SEM mudar o status (429), o código (RATE_LIMIT_EXCEEDED) nem o Retry-After.
 */
describe('429 do limite de pedidos em português (FIX-O15 2a)', () => {
  it('mantém 429, o código e o Retry-After, e fala em português com a próxima ação', async () => {
    const context = await buildTestApp({ RATE_LIMIT_MAX: '1' });
    const first = await context.app.inject({ method: 'GET', url: '/api/health' });
    const second = await context.app.inject({ method: 'GET', url: '/api/health' });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);
    const body = second.json<{ code: string; message: string; error?: { code: string; message: string } }>();
    const code = body.code ?? body.error?.code;
    const message = body.message ?? body.error?.message ?? '';
    expect(code).toBe('RATE_LIMIT_EXCEEDED');
    expect(message).toMatch(/^Muitos pedidos em pouco tempo\. Aguarde \d+ segundos? e tente de novo\.$/u);
    expect(message).not.toMatch(/rate limit|retry in/iu);
    expect(Number(second.headers['retry-after'])).toBeGreaterThan(0);

    await context.close();
  });
});
