import { describe, expect, it } from 'vitest';

import { fakeOfflineSync } from './helpers/pos-offline-sync-fake.js';
import { CLIENTE } from './helpers/pos-sale-v2-fake.js';

/*
 * FIX-O15C (R4-B-03, LGPD): a FIX-O14C limpou o texto digitado no campo cliente só na venda ACEITA. Em QUALQUER desfecho (aceita,
 * recusada por outro motivo, já gravada online, repetição) o corpo guardado em pos_offline_sales e as respostas/listas nunca guardam
 * nem devolvem o que não é id de pessoa válido da empresa; o id válido continua. Dados SINTETICOS.
 */
const NOME = 'Consumidora SINTETICO Iracema';
const CPF = '529.982.247-25';
const DESCONHECIDO = '3f2b8c1e-9a4d-4e7b-8c55-0b6f5d1a7e90';
const RASTRO = /Iracema|529\.982|52998224725|3f2b8c1e/iu;

describe('FIX-O15C: o texto digitado no cliente não fica em venda offline recusada', () => {
  it.each([
    ['cartão de débito', { payments: [{ method: 'debito' as const, amountCents: 6000 }], changeCents: 1000 }, 'POS_OFFLINE_CARD_NOT_ALLOWED'],
    ['forma de pagamento fora do offline', { payments: [{ method: 'crediario' as const, amountCents: 6000 }], changeCents: 1000 }, 'POS_OFFLINE_PAYMENT_METHOD_NOT_ALLOWED'],
    ['desconto', { discountCents: 100 }, 'POS_OFFLINE_DISCOUNT_NOT_ALLOWED'],
  ])('recusa por %s: o corpo guardado e a lista não trazem o texto', async (_label, extra, code) => {
    for (const clientId of [NOME, CPF, DESCONHECIDO]) {
      const env = fakeOfflineSync();
      await env.register();
      const result = await env.service.submit(env.ctx(), env.deviceId, env.sale({ clientId, ...extra }));
      expect(result, clientId).toMatchObject({ state: 'recusada', saleId: null });
      const [stored] = [...env.offline.values()];
      expect(stored!.reasonCode).toBe(code);
      expect(stored!.payload.clientId, clientId).toBeNull();
      const listed = await env.service.listOfflineSales(env.ctx(), {});
      expect(JSON.stringify([stored, listed, result, env.audits]), clientId).not.toMatch(RASTRO);
    }
  });

  it('recusa por offline desligado e por aparelho não registrado: sem o texto', async () => {
    const off = fakeOfflineSync();
    await off.register();
    off.settings.offlineSalesEnabled = false;
    expect(await off.service.submit(off.ctx(), off.deviceId, off.sale({ clientId: NOME }))).toMatchObject({ state: 'recusada' });
    const unregistered = fakeOfflineSync();
    expect(await unregistered.service.submit(unregistered.ctx(), unregistered.deviceId, unregistered.sale({ clientId: CPF }))).toMatchObject({ state: 'recusada' });
    for (const env of [off, unregistered]) {
      expect(JSON.stringify([...env.offline.values()])).not.toMatch(RASTRO);
      expect([...env.offline.values()][0]!.payload.clientId).toBeNull();
    }
  });

  it('o id de pessoa da empresa continua no corpo da venda recusada (em minúsculas); sem cliente fica nulo', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const known = await env.service.submit(env.ctx(), env.deviceId, env.sale({ clientId: ` ${CLIENTE.toUpperCase()} `, payments: [{ method: 'credito', amountCents: 6000 }], changeCents: 1000 }));
    expect(known).toMatchObject({ state: 'recusada' });
    const none = await env.service.submit(env.ctx(), env.deviceId, env.sale({ payments: [{ method: 'debito', amountCents: 6000 }], changeCents: 1000 }));
    expect(none).toMatchObject({ state: 'recusada' });
    const [first, second] = [...env.offline.values()];
    expect(first!.payload.clientId).toBe(CLIENTE.toLowerCase());
    expect(second!.payload.clientId).toBeNull();
  });

  it('a repetição da venda recusada devolve a mesma resposta, sem gravar o texto; a segunda versão diferente também', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const input = env.sale({ clientId: NOME, payments: [{ method: 'debito', amountCents: 6000 }], changeCents: 1000 });
    const first = await env.service.submit(env.ctx(), env.deviceId, input);
    const again = await env.service.submit(env.ctx(), env.deviceId, input);
    expect(again).toMatchObject({ state: 'recusada', replayed: true, offlineSaleId: first.offlineSaleId });
    const changed = await env.service.submit(env.ctx(), env.deviceId, { ...input, clientId: CPF });
    expect(changed).toMatchObject({ state: 'recusada' });
    expect(env.offline.size).toBe(1);
    expect(JSON.stringify([...env.offline.values(), first, again, changed])).not.toMatch(RASTRO);
  });

  it('venda já gravada online com a mesma chave (vínculo): o corpo da linha offline não guarda o texto', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const input = env.sale({ clientId: NOME });
    const accepted = await env.service.submit(env.ctx(), env.deviceId, input);
    expect(accepted).toMatchObject({ state: 'aceita' });
    expect(JSON.stringify([...env.offline.values()])).not.toMatch(RASTRO);
  });

  it('linhas LEGADAS já gravadas com o texto: a lista e a prévia da pendência não devolvem o texto (id válido continua)', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale({ clientId: CLIENTE, payments: [{ method: 'debito', amountCents: 6000 }], changeCents: 1000 }));
    const row = env.offline.get(result.offlineSaleId)!;
    // Como antes da FIX-O15C: o texto cru dentro do corpo guardado.
    env.offline.set(row.id, { ...row, payload: { ...row.payload, clientId: NOME } });
    const listed = await env.service.listOfflineSales(env.ctx(), {});
    expect(JSON.stringify(listed)).not.toMatch(RASTRO);
    expect(listed.items[0]!.payload.clientId).toBeNull();
    env.offline.set(row.id, { ...row, payload: { ...row.payload, clientId: CLIENTE.toUpperCase() } });
    const kept = await env.service.listOfflineSales(env.ctx(), {});
    expect(kept.items[0]!.payload.clientId).toBe(CLIENTE.toLowerCase());
  });
});
