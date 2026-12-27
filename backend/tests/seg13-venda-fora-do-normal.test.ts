import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { unusualReasons } from '../api/src/pos/offline-sync/index.js';
import { NOW, OPENED_AT, fakeOfflineSync } from './helpers/pos-offline-sync-fake.js';

import type { OfflineSaleHabits, OfflineSaleInput, OfflineUnusualReason, PosDeviceRow } from '../api/src/pos/offline-sync/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';

/*
 * SEG-13: a venda feita sem internet que foge do costume entra do mesmo jeito, avisa quem responde pelas vendas da empresa e fica na
 * trilha. Dados SINTETICOS.
 */
const at = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();
const DAY = 24 * 60;
const owner = { actorId: 'dono-1', canApproveCompanySales: true } satisfies Partial<SaleV2ActorContext>;
const pay = (amountCents: number): Partial<OfflineSaleInput> => ({
  items: [{ productId: randomUUID(), qtyMilli: 1000, unitPriceCents: amountCents, discountCents: 0, name: 'Item SINTETICO' }], payments: [{ method: 'dinheiro', amountCents }], changeCents: 0,
});

describe('o que é fora do normal', () => {
  const device: PosDeviceRow = {
    id: randomUUID(), deviceId: randomUUID(), terminalId: randomUUID(), businessUnitId: null, active: true, lastHeartbeatAt: at(-60), pendingCount: 0,
    oldestSoldAt: null, createdAt: at(-90 * DAY), createdBy: 'x', deactivatedAt: null, deactivatedBy: null,
  };
  const habits: OfflineSaleHabits = { receivedToday: 3, warnedToday: false, receivedTodayCents: 20_000, warnedTotalToday: false, recentSales: 200, averageCents: 6_000 };
  const reasons = (extra: Partial<Parameters<typeof unusualReasons>[0]> & { total?: number }): OfflineUnusualReason[] => unusualReasons({
    sale: { ...(pay(extra.total ?? 5_000) as OfflineSaleInput) }, soldAt: at(-30), now: new Date(NOW), device, window: { openedAt: OPENED_AT, closedAt: null }, habits, withoutLicense: false, ...extra,
  });

  it.each<[string, Partial<Parameters<typeof unusualReasons>[0]> & { total?: number }, OfflineUnusualReason[]]>([
    ['venda comum', {}, []],
    ['a 99ª venda do dia', { habits: { ...habits, receivedToday: 98 } }, []],
    ['a 100ª venda do dia', { habits: { ...habits, receivedToday: 99 } }, ['muitas_vendas']],
    ['depois do aviso do dia', { habits: { ...habits, receivedToday: 250, warnedToday: true } }, []],
    ['a soma do dia logo abaixo de cem vendas do costume', { habits: { ...habits, receivedTodayCents: 594_999 } }, []],
    ['a soma do dia igual a cem vendas do costume', { habits: { ...habits, receivedTodayCents: 595_000 } }, ['soma_do_dia']],
    ['a soma do dia depois do aviso', { habits: { ...habits, receivedTodayCents: 9_000_000, warnedTotalToday: true } }, []],
    ['loja de valores pequenos: soma abaixo do piso', { habits: { ...habits, averageCents: 500, receivedTodayCents: 494_999 } }, []],
    ['loja de valores pequenos: soma no piso', { habits: { ...habits, averageCents: 500, receivedTodayCents: 495_000 } }, ['soma_do_dia']],
    ['empresa sem costume: soma alta', { habits: { ...habits, recentSales: 0, averageCents: 0, receivedTodayCents: 1_995_000 } }, ['soma_do_dia']],
    ['pouco abaixo de dez vezes a média', { total: 59_999 }, []],
    ['dez vezes a média', { total: 60_000 }, ['valor_alto']],
    ['loja de valores pequenos: abaixo do piso', { total: 49_999, habits: { ...habits, averageCents: 500 } }, []],
    ['loja de valores pequenos: no piso', { total: 50_000, habits: { ...habits, averageCents: 500 } }, ['valor_alto']],
    ['empresa sem costume: valor comum', { total: 499_999, habits: { ...habits, recentSales: 19, averageCents: 100 } }, []],
    ['empresa sem costume: valor alto', { total: 500_000, habits: { ...habits, recentSales: 19, averageCents: 100 } }, ['valor_alto']],
    ['relógio adiantado dentro da tolerância', { soldAt: at(5) }, []],
    ['data no futuro', { soldAt: at(6) }, ['data_no_futuro']],
    ['feita há mais de um dia', { soldAt: at(-DAY - 1), window: { openedAt: at(-2 * DAY), closedAt: null } }, ['venda_antiga']],
    ['antes de o turno abrir', { soldAt: at(-126) }, ['fora_do_turno']],
    ['depois de o turno fechar', { window: { openedAt: OPENED_AT, closedAt: at(-36) } }, ['fora_do_turno']],
    ['aparelho desconhecido', { device: null, window: null }, ['aparelho_nao_liberado']],
    ['aparelho desativado', { device: { ...device, active: false } }, ['aparelho_nao_liberado']],
    ['cinco dias parado, no limite', { device: { ...device, lastHeartbeatAt: at(-5 * DAY) } }, []],
    ['mais de cinco dias parado', { device: { ...device, lastHeartbeatAt: at(-5 * DAY - 1) } }, ['aparelho_parado']],
    ['aparelho novo, ainda sem sinal', { device: { ...device, lastHeartbeatAt: null, createdAt: at(-10) } }, []],
    ['empresa sem assinatura', { withoutLicense: true }, ['sem_assinatura']],
  ])('%s', (_name, extra, expected) => { expect(reasons(extra)).toEqual(expected); });
});

describe('a venda fora do normal', () => {
  it('entra, fica marcada para o dono e na trilha; quem enviou não vê o aviso', async () => {
    const env = fakeOfflineSync();
    await env.register();
    const events: Array<{ action: string; after?: Record<string, unknown> }> = [];
    const audit: SaleV2ActorContext['audit'] = async (event) => { events.push(event as { action: string }); };
    const result = await env.service.submit(env.ctx({ audit }), env.deviceId, env.sale(pay(900_000)));
    expect(result.saleId).not.toBeNull();
    expect(result.conflicts.map((item) => item.kind)).not.toContain('fora_do_normal');
    expect(env.sales.size).toBe(1);
    const notice = events.filter((event) => event.action === 'pos.offline_sale.unusual');
    expect(notice).toMatchObject([{ after: { motivos: ['valor_alto'], saleId: result.saleId, aparelho: env.deviceId } }]);
    expect(JSON.stringify(notice)).not.toContain('Item SINTETICO');
    // A trilha diz o que o sistema fez (marcou a venda), não que alguém já leu.
    expect(notice).toMatchObject([{ summary: 'Venda sem internet marcada como fora do normal, para o dono conferir; a venda não mudou' }]);
    const seen = await env.service.listOfflineSales(env.ctx(owner), { unusual: true });
    expect(seen.items.map((row) => row.conflicts.filter((item) => item.kind === 'fora_do_normal'))).toEqual([[{ kind: 'fora_do_normal', reasons: ['valor_alto'] }]]);
    const own = await env.service.listOfflineSales(env.ctx(), {});
    expect(own.items).toHaveLength(1);
    expect(JSON.stringify(own.items)).not.toContain('fora_do_normal');
    await expect(env.service.listOfflineSales(env.ctx(), { unusual: true })).rejects.toMatchObject({ code: 'ACCESS_ACTION_DENIED' });
  });

  it('muitas vendas de valor médio, que somam muito acima do costume do aparelho, dão um aviso só, e todas entram', async () => {
    const env = fakeOfflineSync();
    Object.assign(env.usual, { recentSales: 200, averageCents: 6_000 });
    await env.register();
    const warnedAt: number[] = [];
    for (let sale = 1; sale <= 79; sale += 1) {
      const before = env.audits.filter((action) => action === 'pos.offline_sale.unusual').length;
      await env.service.submit(env.ctx(), env.deviceId, env.sale(pay(49_999)));
      if (env.audits.filter((action) => action === 'pos.offline_sale.unusual').length > before) warnedAt.push(sale);
    }
    expect(warnedAt).toEqual([13]);
    expect(env.sales.size).toBe(79);
  });

  it('a venda comum não gera aviso nem linha na trilha', async () => {
    const env = fakeOfflineSync();
    await env.register();
    expect((await env.service.submit(env.ctx(), env.deviceId, env.sale())).state).toBe('aceita');
    expect(env.audits).not.toContain('pos.offline_sale.unusual');
    expect((await env.service.listOfflineSales(env.ctx(owner), { unusual: true })).items).toEqual([]);
  });

  it('a recusada continua guardada com o motivo e também avisa', async () => {
    const env = fakeOfflineSync();
    const sale = env.sale();
    const result = await env.service.submit(env.ctx(), env.deviceId, sale);
    expect(result).toMatchObject({ state: 'recusada', reason: { code: 'POS_DEVICE_NOT_REGISTERED' }, conflicts: [] });
    expect(env.audits).toEqual(['pos.offline_sale.rejected', 'pos.offline_sale.unusual']);
    await env.service.submit(env.ctx(), env.deviceId, sale);
    expect(env.audits).toHaveLength(2);
    const [row] = (await env.service.listOfflineSales(env.ctx(owner), { unusual: true })).items;
    expect(row).toMatchObject({ state: 'recusada', conflicts: [{ kind: 'fora_do_normal', reasons: ['aparelho_nao_liberado'] }] });
  });

  it('muitas vendas do mesmo aparelho no dia: todas entram e o aviso é um só', async () => {
    const env = fakeOfflineSync();
    await env.register();
    for (let n = 0; n < 103; n += 1) expect((await env.service.submit(env.ctx(), env.deviceId, env.sale())).state).toBe('aceita');
    expect(env.sales.size).toBe(103);
    expect(env.audits.filter((action) => action === 'pos.offline_sale.unusual')).toHaveLength(1);
  });

  it('sem assinatura, a venda que ainda entra leva o aviso', async () => {
    const env = fakeOfflineSync();
    await env.register();
    await env.service.submit(env.ctx(), env.deviceId, env.sale(), { accessLostAt: '2026-12-14T12:00:00.000Z' });
    const [row] = (await env.service.listOfflineSales(env.ctx(owner), { unusual: true })).items;
    expect(row!.conflicts).toContainEqual({ kind: 'fora_do_normal', reasons: ['sem_assinatura'] });
  });
});
