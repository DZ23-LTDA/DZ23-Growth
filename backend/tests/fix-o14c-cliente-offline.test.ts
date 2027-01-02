import { describe, expect, it } from 'vitest';

import { SaleV2Service } from '../api/src/pos/sales-v2/index.js';
import { fakeOfflineSync } from './helpers/pos-offline-sync-fake.js';
import { CLIENTE, PRODUTO } from './helpers/pos-sale-v2-fake.js';

/*
 * FIX-O14C (R3-B-04): a venda OFFLINE já paga no aparelho NÃO é recusada quando o cliente foi excluído (ou não é id válido) no
 * meio-tempo: entra SEM cliente, com o aviso `cliente_removido` (sem o texto digitado: LGPD). A venda ONLINE continua 422.
 * Dados SINTETICOS.
 */
const NOME = 'Consumidora SINTETICO Iracema';
const CPF = '529.982.247-25';

describe('FIX-O14C: cliente desconhecido na venda offline', () => {
  it.each([
    ['uuid de pessoa excluída ou de outra empresa', '3f2b8c1e-9a4d-4e7b-8c55-0b6f5d1a7e90'],
    ['nome digitado', NOME],
    ['CPF digitado', CPF],
  ])('aceita a venda sem cliente e avisa (%s)', async (_label, clientId) => {
    const env = fakeOfflineSync();
    await env.register();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale({ clientId }));
    expect(result).toMatchObject({ state: 'aceita', replayed: false });
    expect(result.saleId).toEqual(expect.any(String));
    expect(result.conflicts).toEqual([{ kind: 'cliente_removido' }]);
    // A venda existe sem cliente; o texto digitado não vai para o cliente, nem para o corpo guardado, nem para o aviso.
    expect(env.sales.get(result.saleId!)!.clientId).toBeNull();
    const stored = [...env.offline.values()][0]!;
    expect(stored.state).toBe('aceita');
    expect(stored.payload.clientId).toBeNull();
    expect(JSON.stringify([stored.conflicts, stored.payload, env.audits])).not.toMatch(/Iracema|529\.982|3f2b8c1e/iu);
    expect(env.audits).toContain('pos.offline_sale.accepted');
  });

  it('cliente conhecido continua ligado, sem aviso; sem cliente (consumidor final) também sem aviso', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const known = await env.service.submit(env.ctx(), env.deviceId, env.sale({ clientId: CLIENTE.toUpperCase() }));
    expect(known.conflicts).toEqual([]);
    expect(env.sales.get(known.saleId!)!.clientId).toBe(CLIENTE.toLowerCase());
    const none = await env.service.submit(env.ctx(), env.deviceId, env.sale());
    expect(none.conflicts).toEqual([]);
    expect(env.sales.get(none.saleId!)!.clientId).toBeNull();
  });

  it('R27: cliente órgão público sem internet: a venda paga entra, com o conflito à vista e o que fazer; a repetição devolve o mesmo', async () => {
    const perguntas: string[] = [];
    const recusa = { code: 'PUBLIC_BUYER_UNSUPPORTED' as const, message: 'O cliente é órgão público.', nextStep: 'Combine com o contador.' };
    const env = fakeOfflineSync({ buyerRefusal: async (_scope, partyId, at) => { perguntas.push(` ${at.toISOString()}`); return recusa; } });
    await env.register();
    const input = env.sale({ clientId: CLIENTE });
    const first = await env.service.submit(env.ctx(), env.deviceId, input);
    expect(first).toMatchObject({ state: 'aceita', conflicts: [{ kind: 'comprador_publico', ...recusa }] });
    expect(env.sales.get(first.saleId!)!.clientId).toBe(CLIENTE.toLowerCase());
    expect((await env.service.submit(env.ctx(), env.deviceId, input)).conflicts).toEqual(first.conflicts);
    // O dia é o da venda; sem cliente não há pergunta.
    expect(perguntas).toEqual([` ${input.offline.soldAt}`]);
    await env.service.submit(env.ctx(), env.deviceId, env.sale());
    expect(perguntas).toHaveLength(1);
  });

  it('R27: a pergunta falhou: a venda paga entra do mesmo jeito', async () => {
    const env = fakeOfflineSync({ buyerRefusal: async () => { throw new Error('fora do ar'); } });
    await env.register();
    expect(await env.service.submit(env.ctx(), env.deviceId, env.sale({ clientId: CLIENTE }))).toMatchObject({ state: 'aceita', conflicts: [] });
  });

  it('o aviso do cliente convive com os outros (preço) e a repetição devolve a mesma resposta', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const input = env.sale({
      clientId: NOME,
      items: [{ productId: PRODUTO, qtyMilli: 1000, unitPriceCents: 3000, discountCents: 0, name: 'Caneta SINTETICO' }],
      payments: [{ method: 'pix', amountCents: 3000 }], changeCents: 0,
    });
    const first = await env.service.submit(env.ctx(), env.deviceId, input);
    expect(first.conflicts.map((conflict) => conflict.kind)).toEqual(['preco', 'cliente_removido']);
    const again = await env.service.submit(env.ctx(), env.deviceId, input);
    expect(again).toMatchObject({ replayed: true, state: 'aceita', saleId: first.saleId });
    expect(again.conflicts.map((conflict) => conflict.kind)).toEqual(['preco', 'cliente_removido']);
  });

  it('a venda ONLINE com cliente desconhecido continua 422 (o caixa limpa o cliente)', async () => {
    const env = fakeOfflineSync();
    const { offline: _offline, ...online } = env.sale({ clientId: NOME });
    const error = await new SaleV2Service(env.backend.sales)
      .finalize(env.ctx(), { ...online, items: online.items.map(({ name: _name, ...item }) => item) })
      .then(() => null, (failure: { code?: string; statusCode?: number }) => failure);
    expect(error).toMatchObject({ code: 'POS_SALE_INVALID', statusCode: 422 });
  });
});
