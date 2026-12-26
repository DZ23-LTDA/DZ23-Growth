import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { OFFLINE_QUEUE_MAX_AGE_MS, OFFLINE_QUEUE_MAX_SALES } from '../api/src/pos/offline-sync/index.js';
import { SaleV2Service, deriveSaleIdempotencyKey } from '../api/src/pos/sales-v2/index.js';
import { NOW, fakeOfflineSync } from './helpers/pos-offline-sync-fake.js';
import { PRODUTO, shiftId, terminalId } from './helpers/pos-sale-v2-fake.js';

/*
 * F5-D6 (ADR-0008 §2.6, §2.7, §2.10): serviço da sincronização offline com o backend de teste que REGISTRA a ordem das chamadas
 * (o mesmo da venda v2 da D3). Idempotência pela chave derivada pos-v2:<deviceId>:<clientSaleId> (igual online e offline), aparelho
 * registrado, empresa com a venda offline ligada, só dinheiro e Pix, turno da venda = o que ela traz. "Recusada" nunca é descartada:
 * o corpo fica guardado no servidor. As travas reais (T1…T7) e as duas abas ao mesmo tempo estão provadas no Postgres.
 */
async function failure(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number }> {
  return promise.then(() => { throw new Error('esperava erro'); }, (error: { code?: string; statusCode?: number }) => error);
}

describe('F5-D6: idempotência da venda offline', () => {
  it('mesma venda reenviada 3 vezes = 1 venda', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const input = env.sale();
    const first = await env.service.submit(env.ctx(), env.deviceId, input);
    const second = await env.service.submit(env.ctx(), env.deviceId, input);
    const third = await env.service.submit(env.ctx(), env.deviceId, input);
    expect(first).toMatchObject({ state: 'aceita', replayed: false });
    expect(second).toMatchObject({ state: 'aceita', replayed: true, saleId: first.saleId });
    expect(third).toMatchObject({ state: 'aceita', replayed: true, saleId: first.saleId });
    expect(env.sales.size).toBe(1);
    expect(env.offline.size).toBe(1);
    expect(env.log.filter((entry) => entry.startsWith('postStock'))).toHaveLength(1);
    expect(env.log.filter((entry) => entry === 'insertSale')).toHaveLength(1);
  });

  it('venda online que deu timeout e foi para a fila = 1 venda', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const input = env.sale();
    // A venda online (D3) foi gravada, mas a resposta não chegou: o navegador pôs a MESMA venda na fila.
    const { offline: _envelope, ...online } = input;
    const sold = await new SaleV2Service(env.backend.sales).finalize(env.ctx(), { ...online, items: online.items.map(({ name: _name, ...item }) => item) });
    expect(env.claims.has(`|${deriveSaleIdempotencyKey(env.deviceId, input.clientSaleId)}`)).toBe(true);
    const queued = await env.service.submit(env.ctx(), env.deviceId, input);
    expect(queued).toMatchObject({ state: 'aceita', saleId: sold.id, replayed: true });
    expect(env.sales.size).toBe(1);
    expect(env.log.filter((entry) => entry.startsWith('postStock'))).toHaveLength(1);
    // A fila fica coerente: a linha offline aponta a venda que já existia.
    expect([...env.offline.values()][0]).toMatchObject({ state: 'aceita', saleId: sold.id });
  });

  it('mesma clientSaleId com outro conteúdo → recusada (POS_IDEMPOTENCY_CONFLICT) e a primeira vale', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const input = env.sale();
    const first = await env.service.submit(env.ctx(), env.deviceId, input);
    const changed = await env.service.submit(env.ctx(), env.deviceId, { ...input, payments: [{ method: 'pix', amountCents: 5000 }], changeCents: 0 });
    expect(changed).toMatchObject({ state: 'recusada', saleId: null, replayed: false, reason: { code: 'POS_IDEMPOTENCY_CONFLICT' } });
    expect(env.sales.size).toBe(1);
    expect([...env.offline.values()]).toHaveLength(1);
    expect([...env.offline.values()][0]).toMatchObject({ saleId: first.saleId, state: 'aceita' });
  });
});

describe('empresa que perdeu a assinatura: só entra o que já estava na fila do aparelho', () => {
  const LOST = '2026-12-13T12:00:00.000Z'; // a tolerância acaba às 12h do dia 14; o servidor do teste está às 13h
  const antes = { offline: { soldAt: '2026-12-14T11:30:00.000Z' } };
  const recusada = { code: 'BILLING_LICENSE_REQUIRED', statusCode: 402 };

  it('venda dentro da tolerância entra; depois dela é recusada sem gravar nada, e entra quando a empresa regulariza', async () => {
    const env = fakeOfflineSync();
    await env.register();
    expect(await env.service.submit(env.ctx(), env.deviceId, env.sale(antes), { accessLostAt: LOST })).toMatchObject({ state: 'aceita' });
    const nova = env.sale({ offline: { soldAt: '2026-12-14T12:30:00.000Z' } });
    expect(await failure(env.service.submit(env.ctx(), env.deviceId, nova, { accessLostAt: LOST }))).toMatchObject(recusada);
    expect(env.offline.size).toBe(1);
    expect(await env.service.submit(env.ctx(), env.deviceId, nova)).toMatchObject({ state: 'aceita' });
  });

  it('data antiga em venda nova não passa: o aparelho já tinha avisado que a fila estava vazia', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const entregue = env.sale(antes);
    await env.service.submit(env.ctx(), env.deviceId, entregue, { accessLostAt: LOST });
    await env.service.heartbeat(env.ctx(), env.deviceId, { terminalId, pendingCount: 0, oldestSoldAt: null });
    expect(await failure(env.service.submit(env.ctx(), env.deviceId, env.sale(antes), { accessLostAt: LOST }))).toMatchObject(recusada);
    expect(env.sales.size).toBe(1);
    // A repetição do que já entrou continua respondendo a mesma venda (o aparelho pode não ter recebido a resposta).
    expect(await env.service.submit(env.ctx(), env.deviceId, entregue, { accessLostAt: LOST })).toMatchObject({ state: 'aceita', replayed: true });
  });

  it('não entra mais do que cabe na fila do aparelho', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const contar = vi.spyOn(env.backend.repository, 'countReceivedSince').mockResolvedValue(499);
    expect(await env.service.submit(env.ctx(), env.deviceId, env.sale(antes), { accessLostAt: LOST })).toMatchObject({ state: 'aceita' });
    contar.mockResolvedValue(500);
    expect(await failure(env.service.submit(env.ctx(), env.deviceId, env.sale(antes), { accessLostAt: LOST }))).toMatchObject(recusada);
  });

  it('os limites do servidor são os mesmos da fila do navegador', () => {
    const fila = readFileSync(path.resolve(__dirname, '../../src/features/pos/offline/offline-queue.ts'), 'utf8');
    expect(fila).toContain(`maxSales: ${OFFLINE_QUEUE_MAX_SALES},`);
    expect(fila).toContain('maxAgeMs: 24 * 3_600_000,');
    expect(OFFLINE_QUEUE_MAX_AGE_MS).toBe(24 * 3_600_000);
  });
});

describe('F5-D6: recusas guardadas no servidor (ADR-0008 §2.8)', () => {
  it('cartão e fiado offline são recusados', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const card = await env.service.submit(env.ctx(), env.deviceId, env.sale({ payments: [{ method: 'credito', amountCents: 5000 }], changeCents: 0 }));
    const fiado = await env.service.submit(env.ctx(), env.deviceId, env.sale({ payments: [{ method: 'fiado', amountCents: 5000 }], changeCents: 0 }));
    expect(card).toMatchObject({ state: 'recusada', saleId: null, reason: { code: 'POS_OFFLINE_CARD_NOT_ALLOWED' } });
    expect(fiado).toMatchObject({ state: 'recusada', saleId: null, reason: { code: 'POS_OFFLINE_PAYMENT_METHOD_NOT_ALLOWED' } });
    expect(env.log).not.toContain('insertSale');
    expect(env.log.filter((entry) => entry.startsWith('postStock'))).toHaveLength(0);
  });

  it('recusada fica guardada no servidor (o corpo recebido, sem dado de cartão) e repetir devolve a mesma recusa', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const input = env.sale({ payments: [{ method: 'debito', amountCents: 5000 }], changeCents: 0 });
    const refused = await env.service.submit(env.ctx(), env.deviceId, input);
    const stored = [...env.offline.values()];
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ state: 'recusada', reasonCode: 'POS_OFFLINE_CARD_NOT_ALLOWED', saleId: null, clientSaleId: input.clientSaleId });
    expect(stored[0]!.payload).toMatchObject({ clientSaleId: input.clientSaleId, payments: [{ method: 'debito', amountCents: 5000 }] });
    expect(JSON.stringify(stored[0]!.payload)).not.toMatch(/cvv|track|pan|cardNumber/iu);
    const again = await env.service.submit(env.ctx(), env.deviceId, input);
    expect(again).toMatchObject({ state: 'recusada', replayed: true, offlineSaleId: refused.offlineSaleId, reason: { code: 'POS_OFFLINE_CARD_NOT_ALLOWED' } });
    expect(env.offline.size).toBe(1);
    expect(env.audits).toContain('pos.offline_sale.rejected');
  });

  it('empresa com offline desligado recusa a venda offline (guardada, nunca perdida)', async () => {
    const env = fakeOfflineSync();
    await env.register();
    env.settings.offlineSalesEnabled = false;
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale());
    expect(result).toMatchObject({ state: 'recusada', reason: { code: 'POS_OFFLINE_DISABLED' } });
    expect([...env.offline.values()][0]).toMatchObject({ state: 'recusada', reasonCode: 'POS_OFFLINE_DISABLED' });
    expect(env.log).not.toContain('insertSale');
  });

  it('aparelho não registrado → recusada; aparelho desativado → recusada', async () => {
    const env = fakeOfflineSync();
    const unknown = await env.service.submit(env.ctx(), env.deviceId, env.sale());
    expect(unknown).toMatchObject({ state: 'recusada', reason: { code: 'POS_DEVICE_NOT_REGISTERED' } });
    await env.register();
    await env.service.deactivateDevice(env.ctx(), env.deviceId, { reason: 'Tablet perdido na loja SINTETICO' });
    const inactive = await env.service.submit(env.ctx(), env.deviceId, env.sale());
    expect(inactive).toMatchObject({ state: 'recusada', reason: { code: 'POS_DEVICE_NOT_REGISTERED' } });
    expect(env.offline.size).toBe(2);
    expect(env.log).not.toContain('insertSale');
  });

  it('desconto manual offline → recusada (só online)', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale({ discountCents: 100, payments: [{ method: 'dinheiro', amountCents: 6000 }], changeCents: 1100 }));
    expect(result).toMatchObject({ state: 'recusada', reason: { code: 'POS_OFFLINE_DISCOUNT_NOT_ALLOWED' } });
  });

  it('turno desconhecido ou de outro terminal → recusada (POS_OFFLINE_SHIFT_UNKNOWN), guardada para o gerente', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const unknownShift = await env.service.submit(env.ctx(), env.deviceId, env.sale({ shiftId: randomUUID() }));
    const otherTerminal = await env.service.submit(env.ctx(), env.deviceId, env.sale({ terminalId: randomUUID() }));
    expect(unknownShift).toMatchObject({ state: 'recusada', reason: { code: 'POS_OFFLINE_SHIFT_UNKNOWN' } });
    expect(otherTerminal).toMatchObject({ state: 'recusada', reason: { code: 'POS_OFFLINE_SHIFT_UNKNOWN' } });
    expect(env.offline.size).toBe(2);
  });

  it('pagamentos que não fecham com o total → recusada com o código da venda (guardada)', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const result = await env.service.submit(env.ctx(), env.deviceId, env.sale({ payments: [{ method: 'dinheiro', amountCents: 100 }], changeCents: 0 }));
    expect(result).toMatchObject({ state: 'recusada', reason: { code: 'POS_PAYMENTS_MISMATCH' } });
    expect([...env.offline.values()][0]).toMatchObject({ reasonCode: 'POS_PAYMENTS_MISMATCH' });
  });

  it('operador "só os seus" com a venda do turno de outra pessoa → 403 ACCESS_OWN_ONLY (a rodada para; nada guardado)', async () => {
    const env = fakeOfflineSync({ shiftOwner: 'caixa-2' });
    await env.register();
    expect(await failure(env.service.submit(env.ctx({ ownerOnly: true }), env.deviceId, env.sale()))).toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(env.offline.size).toBe(0);
  });

  it('o deviceId do corpo tem de ser o da rota → 422', async () => {
    const env = fakeOfflineSync();
    await env.register();
    expect(await failure(env.service.submit(env.ctx(), env.deviceId, env.sale({ deviceId: randomUUID() })))).toMatchObject({ code: 'POS_OFFLINE_INVALID', statusCode: 422 });
  });
});

describe('F5-D6: turno da venda e data', () => {
  it('venda entra no turno em que foi feita, não no aberto agora; sold_at = soldAt e created_at = recebimento', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const input = env.sale({ offline: { soldAt: '2026-12-14T12:10:00.000Z' } });
    const result = await env.service.submit(env.ctx(), env.deviceId, input);
    const sale = env.sales.get(result.saleId!)!;
    expect(sale.shiftId).toBe(shiftId);
    expect(sale.terminalId).toBe(terminalId);
    expect(env.soldAt.get(result.saleId!)).toBe('2026-12-14T12:10:00.000Z');
    expect([...env.offline.values()][0]).toMatchObject({ soldAt: '2026-12-14T12:10:00.000Z', receivedAt: NOW, lateSync: false });
  });

  it('ordem: reivindicação (T1) → savepoint + razão (T2–T5) → turno FOR SHARE por último (T6) → inserções (T7)', async () => {
    const env = fakeOfflineSync();
    await env.register();
    env.log.length = 0;
    await env.service.submit(env.ctx(), env.deviceId, env.sale());
    const order = ['claim', 'savepoint', 'postStock:pos_sale', 'shift:share', 'insertSale', 'insertCashSale', 'finance:', 'outbox:inventory,finance', 'salesSync:espelhar', 'finishClaim', 'setSoldAt', 'insertOffline:aceita'];
    const positions = order.map((step) => env.log.findIndex((entry) => entry.startsWith(step)));
    expect(positions.every((position) => position >= 0), JSON.stringify(env.log)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(env.audits).toEqual(expect.arrayContaining(['pos.sale.created', 'pos.offline_sale.accepted']));
  });
});

describe('F5-D6: aparelho (registro, heartbeat, desativação)', () => {
  it('registrar só com a venda offline ligada; repetir é idempotente; trocar de terminal só com a fila vazia', async () => {
    const env = fakeOfflineSync({ enabled: false });
    expect(await failure(env.register())).toMatchObject({ code: 'POS_OFFLINE_DISABLED', statusCode: 409 });
    env.settings.offlineSalesEnabled = true;
    const first = await env.register();
    const again = await env.register();
    expect(first).toMatchObject({ replayed: false, device: { deviceId: env.deviceId.toLowerCase(), terminalId: terminalId.toLowerCase(), active: true } });
    expect(again).toMatchObject({ replayed: true });
    await env.service.heartbeat(env.ctx(), env.deviceId, { terminalId, pendingCount: 2, oldestSoldAt: '2026-12-14T12:00:00.000Z' });
    expect(await failure(env.service.registerDevice(env.ctx(), { deviceId: env.deviceId, terminalId: env.otherTerminalId }))).toMatchObject({ code: 'POS_DEVICE_QUEUE_NOT_EMPTY', statusCode: 409 });
    // Terminal inexistente → 404; fila vazia → troca de terminal.
    expect(await failure(env.service.registerDevice(env.ctx(), { deviceId: env.deviceId, terminalId: randomUUID() }))).toMatchObject({ code: 'POS_TERMINAL_NOT_FOUND', statusCode: 404 });
    await env.service.heartbeat(env.ctx(), env.deviceId, { terminalId, pendingCount: 0, oldestSoldAt: null });
    const moved = await env.service.registerDevice(env.ctx(), { deviceId: env.deviceId, terminalId: env.otherTerminalId });
    expect(moved).toMatchObject({ replayed: false, device: { terminalId: env.otherTerminalId } });
  });

  it('heartbeat grava pendências e a venda mais antiga (telemetria, sem trilha); terminal diferente → 409; aparelho desconhecido → 404', async () => {
    const env = fakeOfflineSync();
    await env.register();
    env.audits.length = 0;
    const beat = await env.service.heartbeat(env.ctx(), env.deviceId, { terminalId, pendingCount: 3, oldestSoldAt: '2026-12-14T12:00:00.000Z' });
    expect(beat).toMatchObject({ offlineSalesEnabled: true, device: { pendingCount: 3, oldestSoldAt: '2026-12-14T12:00:00.000Z', lastHeartbeatAt: NOW } });
    expect(env.audits).toEqual([]);
    expect(await failure(env.service.heartbeat(env.ctx(), env.deviceId, { terminalId: randomUUID(), pendingCount: 0, oldestSoldAt: null }))).toMatchObject({ code: 'POS_DEVICE_TERMINAL_MISMATCH', statusCode: 409 });
    expect(await failure(env.service.heartbeat(env.ctx(), randomUUID(), { terminalId, pendingCount: 0, oldestSoldAt: null }))).toMatchObject({ code: 'POS_DEVICE_NOT_REGISTERED', statusCode: 404 });
    expect(await failure(env.service.heartbeat(env.ctx(), env.deviceId, { terminalId, pendingCount: -1, oldestSoldAt: null }))).toMatchObject({ code: 'POS_OFFLINE_INVALID', statusCode: 422 });
  });

  it('desativar exige motivo e grava a trilha; registrar de novo um aparelho desativado → 409', async () => {
    const env = fakeOfflineSync();
    await env.register();
    expect(await failure(env.service.deactivateDevice(env.ctx(), env.deviceId, { reason: 'curto' }))).toMatchObject({ code: 'POS_OFFLINE_REASON_REQUIRED', statusCode: 422 });
    const device = await env.service.deactivateDevice(env.ctx(), env.deviceId, { reason: 'Tablet quebrado na loja SINTETICO' });
    expect(device).toMatchObject({ active: false, deactivatedBy: 'caixa-1' });
    expect(env.audits).toEqual(expect.arrayContaining(['pos.device.registered', 'pos.device.deactivated']));
    expect(await failure(env.register())).toMatchObject({ code: 'POS_DEVICE_DEACTIVATED', statusCode: 409 });
  });

  it('lista de pendências: "só os seus" vê só as vendas dos turnos que abriu; ordem estável', async () => {
    const env = fakeOfflineSync();
    await env.register();
    await env.service.submit(env.ctx(), env.deviceId, env.sale());
    await env.service.submit(env.ctx(), env.deviceId, env.sale({ payments: [{ method: 'credito', amountCents: 5000 }], changeCents: 0 }));
    const all = await env.service.listOfflineSales(env.ctx(), {});
    const refused = await env.service.listOfflineSales(env.ctx(), { state: 'recusada' });
    const foreign = await env.service.listOfflineSales(env.ctx({ actorId: 'caixa-9', ownerOnly: true }), {});
    expect(all.items).toHaveLength(2);
    expect(refused.items.map((item) => item.state)).toEqual(['recusada']);
    expect(foreign.items).toEqual([]);
    expect(all.items.every((item) => item.payload !== undefined && item.productIds !== undefined)).toBe(true);
    expect(all.items.some((item) => item.productIds.includes(PRODUTO.toLowerCase()))).toBe(true);
  });
});
