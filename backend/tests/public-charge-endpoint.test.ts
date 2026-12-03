import { afterEach, describe, expect, it } from 'vitest';

import { chargePublicToken } from '../api/src/payments/charges/public-charge.js';
import { PublicQuoteRateLimiter } from '../api/src/sales/quote-share.service.js';
import { buildChargesApp, CHARGES_NOW, CHARGES_SECRET, PARCELA_DO_VENDEDOR } from './helpers/charges-fixtures.js';

import type { FastifyInstance } from 'fastify';

/*
 * F3-E1: GET /api/public/charges/:token — sem sessão; o token é o acesso. Só o necessário para pagar:
 * nada de CPF, e-mail, telefone ou endereço. Token errado = token inexistente = fora do formato (o mesmo
 * 404). 30 pedidos por minuto por IP.
 */
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function withCharge(limiter?: PublicQuoteRateLimiter) {
  const built = await buildChargesApp(limiter ? { limiter } : {});
  apps.push(built.app);
  const created = await built.app.inject({ method: 'POST', url: `/api/finance/installments/${PARCELA_DO_VENDEDOR}/charges`, headers: { 'x-test-actor': 'financeiro' },
    payload: { kind: 'boleto_pix', idempotencyKey: 'cobranca-0001' } });
  const charge = created.json().data.charge as { id: string; publicUrl: string };
  return { ...built, charge, token: charge.publicUrl.split('/').pop()! };
}

describe('F3-E1: página pública da cobrança', () => {
  it('devolve só o que o cliente precisa para pagar, sem documento nem contato, com cabeçalhos privados', async () => {
    const { app, token } = await withCharge();
    const response = await app.inject({ method: 'GET', url: `/api/public/charges/${token}` });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-robots-tag']).toBe('noindex, nofollow');
    const data = response.json().data;
    expect(Object.keys(data).sort()).toEqual(['amountCents', 'checkoutUrl', 'companyName', 'description', 'dueDate', 'linhaDigitavel', 'payerFirstName', 'pixCopiaECola', 'status']);
    expect(data).toMatchObject({ companyName: 'Empresa A Ltda', payerFirstName: 'Maria', amountCents: 40_000, status: 'ativa', pixCopiaECola: '00020126BRCODE' });
    for (const secret of ['52998224725', 'maria@cliente.test', '11999990000', 'Rua A', '01001000', 'Souza', 'user-']) expect(response.body).not.toContain(secret);
  });

  it('token errado, inexistente ou fora do formato → o MESMO 404', async () => {
    const { app, token } = await withCharge();
    const wrong = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    const other = chargePublicToken(CHARGES_SECRET, '12345678-1234-4234-8234-123456789012');
    const bodies = [];
    for (const candidate of [wrong, other, 'curto', '..%2F..%2Fadmin']) {
      const response = await app.inject({ method: 'GET', url: `/api/public/charges/${candidate}` });
      expect(response.statusCode, candidate).toBe(404);
      const { requestId: _id, timestamp: _ts, ...rest } = response.json();
      bodies.push(JSON.stringify(rest));
    }
    expect(new Set(bodies).size).toBe(1);
  });

  it('31º pedido no mesmo minuto pelo mesmo IP → 429', async () => {
    const { app, token } = await withCharge(new PublicQuoteRateLimiter({ limit: 30, now: () => CHARGES_NOW.getTime() }));
    for (let index = 0; index < 30; index += 1) {
      expect((await app.inject({ method: 'GET', url: `/api/public/charges/${token}` })).statusCode).toBe(200);
    }
    const blocked = await app.inject({ method: 'GET', url: `/api/public/charges/${token}` });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
  });
});
