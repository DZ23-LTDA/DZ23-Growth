import { inspect } from 'node:util';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { backoffDecision } from '../api/src/marketplaces/backoff.js';
import { MarketplaceError, ORDER_AMOUNT_FIELDS } from '../api/src/marketplaces/marketplace.port.js';

import type { MarketplaceFunction } from '../api/src/marketplaces/capabilities.js';
import type { MarketplaceAccess, MarketplaceId, MarketplaceOrder, MarketplaceProvider, OrderAmountField } from '../api/src/marketplaces/marketplace.port.js';
import type { SimulatedStore } from '../scripts/simuladores/marketplaces-simulador.js';

/*
 * F7-A6: a bateria que TODO adaptador de loja passa (o do simulador aqui; C6 e E5 com os reais, contra o mesmo simulador, por
 * um dialeto que traduz os caminhos da loja). O que a loja não tem é conferido como recusa, não pulado. Dados SINTETICOS.
 */
export interface MarketplaceContractHarness {
  provider: MarketplaceProvider;
  /** O estado e as falhas do lado da loja. */
  store: SimulatedStore;
  /** Adianta o relógio do adaptador e do simulador. */
  advance(ms: number): void;
  close(): Promise<void>;
}

export interface MarketplaceContractOptions {
  store: MarketplaceId;
  /** Tempo limite do adaptador criado em `start` (o teste de lentidão espera mais que isso). */
  timeoutMs: number;
  /** O adaptador deste teste pode exercitar função `a_confirmar`? Só o do simulador. */
  allowUnconfirmed: boolean;
  /**
   * R-F7-50: valores que esta loja NUNCA informa, conferidos na documentação dela. O adaptador tem de devolver `null` neles, nunca zero; e o que
   * não está aqui tem de vir preenchido. Pedido com desconto, frete ou tarifa sem quem pagou vai para "precisa de atenção".
   */
  neverInforms: readonly OrderAmountField[];
  start(): Promise<MarketplaceContractHarness>;
}

export async function marketplaceErrorOf(run: () => unknown): Promise<MarketplaceError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(MarketplaceError);
    return error as MarketplaceError;
  }
  throw new Error('esperava MarketplaceError');
}

/** Lê todas as páginas como o job fará: guarda o cursor, espera o que a loja pede e retoma do mesmo ponto. */
export async function readAllOrders(
  provider: MarketplaceProvider, access: MarketplaceAccess, wait: (ms: number) => void, limit = 2,
): Promise<{ orders: MarketplaceOrder[]; failures: MarketplaceError[] }> {
  const orders: MarketplaceOrder[] = [];
  const failures: MarketplaceError[] = [];
  let cursor: string | null = null;
  let attempt = 1;
  for (let step = 0; step < 100; step += 1) {
    try {
      const page = await provider.listOrders(access, { cursor, limit });
      orders.push(...page.items);
      attempt = 1;
      if (page.nextCursor === null) return { orders, failures };
      cursor = page.nextCursor;
    } catch (error) {
      failures.push(error as MarketplaceError);
      const decision = backoffDecision({ error, attempt, operation: 'leitura' });
      if (decision.delayMs === null) throw error;
      wait(decision.delayMs);
      attempt += 1;
    }
  }
  throw new Error('a leitura não terminou');
}

const latest = (orders: readonly MarketplaceOrder[]) => new Map(orders.map((order) => [order.externalId, order]));
const RETURN_URL = 'https://app.dz23.test/lojas/retorno';

export function describeMarketplaceProviderContract(name: string, options: MarketplaceContractOptions): void {
  describe(`contrato das lojas: ${name}`, () => {
    let harness: MarketplaceContractHarness;
    let provider: MarketplaceProvider;
    let store: SimulatedStore;

    beforeEach(async () => {
      harness = await options.start();
      ({ provider, store } = harness);
    });
    afterEach(async () => harness.close());

    const usable = (fn: MarketplaceFunction): boolean => {
      const { state } = provider.profile.functions[fn];
      return state === 'sim' || (state === 'a_confirmar' && options.allowUnconfirmed);
    };
    /** Roda o caso se a loja tem a função; senão prova que ela é recusada sem chamar a loja. */
    const when = async (fn: MarketplaceFunction, call: () => unknown, run: () => Promise<void>): Promise<void> => {
      if (usable(fn)) return run();
      const before = store.calls();
      const error = await marketplaceErrorOf(call);
      expect(error).toMatchObject({ kind: 'not_attempted', retryable: false });
      expect(['MARKETPLACE_CAPABILITY_UNCONFIRMED', 'MARKETPLACE_CAPABILITY_NOT_APPLICABLE']).toContain(error.code);
      expect(store.calls()).toBe(before);
      return undefined;
    };
    const usesCode = () => provider.profile.functions.montar_autorizacao.state !== 'nao_se_aplica';
    const authorize = async () => provider.exchangeAuthorization(
      usesCode() ? { kind: 'codigo', code: store.authorizationCode(), redirectUri: RETURN_URL } : { kind: 'credencial_do_app' });
    const access = async (): Promise<MarketplaceAccess> => {
      if (!usable('obter_token')) return store.staticAccess();
      const grant = await authorize();
      return { accessToken: grant.accessToken, externalStoreId: grant.externalStoreId };
    };
    const noAccess: MarketplaceAccess = { accessToken: 'token-SINTETICO-sem-uso', externalStoreId: null };
    const get = async (id: string) => provider.getOrder(await access(), id);
    const orderIds = (count: number) => Array.from({ length: count }, () => store.addOrder().id);

    describe('autorização', () => {
      const url = () => provider.authorizeUrl({ redirectUri: `${RETURN_URL}?a=1&b=2`, state: 'estado&1' });
      const renew = () => provider.refreshAuthorization({ refreshToken: 'x' });

      it('o endereço de autorização leva o state e nunca o segredo do aplicativo', () => when('montar_autorizacao', url, async () => {
        const built = new URL(url());
        expect([...built.searchParams.values()]).toEqual(expect.arrayContaining(['estado&1', `${RETURN_URL}?a=1&b=2`]));
        expect(built.toString()).not.toContain(store.credentials.clientSecret);
      }));

      it('o código vale uma vez', () => when('montar_autorizacao', url, async () => {
        const input = { kind: 'codigo', code: store.authorizationCode(), redirectUri: RETURN_URL } as const;
        expect((await provider.exchangeAuthorization(input)).accessToken.length).toBeGreaterThan(8);
        expect(await marketplaceErrorOf(() => provider.exchangeAuthorization(input))).toMatchObject({ kind: 'rejected', retryable: false });
      }));

      it('a validade é a que veio na resposta (3 h ou 6 h), não um número fixo', () => when('renovar_token', renew, async () => {
        for (const seconds of [10_800, 21_600]) {
          store.setExpiresIn(seconds);
          expect((await authorize()).expiresAt!.getTime()).toBe(store.now().getTime() + seconds * 1_000);
        }
      }));

      it('token vencido é recusado; renovado, volta a funcionar', () => when('renovar_token', renew, async () => {
        const [id] = orderIds(1);
        const grant = await authorize();
        store.expireAccessTokens();
        const old = { accessToken: grant.accessToken, externalStoreId: grant.externalStoreId };
        expect(await marketplaceErrorOf(() => provider.getOrder(old, id!))).toMatchObject({ kind: 'rejected', code: 'MARKETPLACE_TOKEN_REJECTED' });
        const renewed = await provider.refreshAuthorization({ refreshToken: grant.refreshToken });
        expect(renewed.accessToken).not.toBe(grant.accessToken);
        expect((await provider.getOrder({ ...old, accessToken: renewed.accessToken }, id!))?.externalId).toBe(id);
      }));

      it('renovação de uso único: a segunda vez falha, inclusive ao mesmo tempo, e pede nova conexão', () => when('renovar_token', renew, async () => {
        const grant = await authorize();
        const results = await Promise.allSettled(Array.from({ length: 5 }, () => provider.refreshAuthorization({ refreshToken: grant.refreshToken })));
        const refused = results.filter((item) => item.status === 'rejected');
        expect(refused).toHaveLength(store.singleUseRefresh ? 4 : 0);
        for (const item of refused) expect(item.reason).toMatchObject({ kind: 'rejected', code: 'MARKETPLACE_AUTHORIZATION_REJECTED', retryable: false });
      }));

      it('resposta da renovação perdida: fica incerto e a decisão é conferir, nunca repetir', () => when('renovar_token', renew, async () => {
        const grant = await authorize();
        store.cut('token', 'depois');
        const error = await marketplaceErrorOf(() => provider.refreshAuthorization({ refreshToken: grant.refreshToken }));
        expect(error.kind).toBe('uncertain');
        expect(backoffDecision({ error, attempt: 1, operation: 'escrita' }).action).toBe('conferir');
      }));
    });

    describe('aviso recebido', () => {
      const verify = (delivery: { rawBody: Buffer; headers: Record<string, string> }, secret: string = store.credentials.notificationSecret) =>
        provider.verifyNotification({ ...delivery, secret });
      const any = () => verify({ rawBody: Buffer.from('{}'), headers: {} });

      it('o aviso só diz qual pedido olhar: valor e situação do corpo não saem dele', () => when('conferir_aviso', any, async () => {
        const [id] = orderIds(1);
        store.notify(id!, { lie: { situacao: 'pago', total: '0.01' } });
        const signal = verify(store.deliveries()[0]!);
        expect(Object.keys(signal).sort()).toEqual(['authenticity', 'deliveryId', 'externalId', 'externalStoreId', 'resource']);
        expect(signal).toMatchObject({ resource: 'pedido', externalId: id });
        const order = (await get(id!))!;
        expect(order.paymentStatus).toBe('pendente');
        expect(order.totalCents).toBe(store.order(id!).totalCents);
      }));

      it('assinatura inválida, ausente, de outro segredo ou corpo alterado são recusados', () => when('conferir_aviso', any, async () => {
        const [id] = orderIds(1);
        store.notify(id!, { signature: 'invalida' });
        store.notify(id!, { signature: 'ausente' });
        store.notify(id!);
        const [invalid, missing, good] = store.deliveries();
        expect(verify(good!).externalId).toBe(id);
        if (!store.authenticates) {
          // Loja que não assina: o aviso passa, declarado como não autenticado. Quem recebe só consulta.
          expect(verify(good!).authenticity).toBe('nenhuma');
          return;
        }
        const invalidError = { kind: 'rejected', code: 'MARKETPLACE_NOTIFICATION_INVALID' };
        expect(await marketplaceErrorOf(() => verify(invalid!))).toMatchObject(invalidError);
        expect(await marketplaceErrorOf(() => verify(missing!))).toMatchObject(invalidError);
        expect(await marketplaceErrorOf(() => verify(good!, 'outro-segredo-SINTETICO-000001'))).toMatchObject(invalidError);
        expect(await marketplaceErrorOf(() => verify(good!, ''))).toMatchObject({ kind: 'not_attempted', code: 'MARKETPLACE_CONNECTION_REQUIRED' });
        if (store.signsBody) {
          expect(await marketplaceErrorOf(() => verify({ ...good!, rawBody: Buffer.concat([good!.rawBody, Buffer.from(' ')]) }))).toMatchObject(invalidError);
        }
      }));

      it('corpo que não é o esperado é recusado sem derrubar', () => when('conferir_aviso', any, async () => {
        for (const text of ['', 'nada', '[]', 'null', '{"pedido":{"a":1}}', '{"pedido":"../saude"}']) {
          expect((await marketplaceErrorOf(() => verify(store.sign(Buffer.from(text))))).code, text).toBe('MARKETPLACE_NOTIFICATION_INVALID');
        }
      }));

      it('repetido e fora de ordem: quem busca o pedido chega sempre ao mesmo resultado', () => when('conferir_aviso', any, async () => {
        const [id] = orderIds(1);
        store.notify(id!, { copies: 2 });
        store.pay(id!);
        store.notify(id!, { copies: 2 });
        store.cancel(id!);
        store.notify(id!);
        const deliveries = store.deliveries({ order: 'invertida' });
        expect(deliveries).toHaveLength(5);
        const seen = new Set<string>();
        for (const delivery of deliveries) seen.add(JSON.stringify(await get(verify(delivery).externalId)));
        expect(seen.size).toBe(1);
        expect(JSON.parse([...seen][0]!)).toMatchObject({ status: 'cancelado' });
      }));

      it('dois fatos diferentes nunca têm o mesmo identificador de entrega', () => when('conferir_aviso', any, async () => {
        const [id] = orderIds(1);
        store.notify(id!, { copies: 2 });
        store.pay(id!);
        store.notify(id!);
        const [first, again, second] = store.deliveries().map((delivery) => verify(delivery).deliveryId);
        // Loja sem identificador: null. Juntar pelo resumo do corpo perderia a segunda mudança, porque o corpo é igual.
        if (first === null) {
          expect([again, second]).toEqual([null, null]);
        } else {
          expect(again).toBe(first);
          expect(second).not.toBe(first);
        }
      }));

      it('atrasado chega depois; perdido não chega, e a leitura por período acha o pedido', () => when('conferir_aviso', any, async () => {
        const [late, lost] = orderIds(2);
        store.notify(late!, { delayMs: 60_000 });
        store.notify(lost!, { lost: true });
        expect(store.deliveries()).toEqual([]);
        harness.advance(60_000);
        expect(store.deliveries().map((delivery) => verify(delivery).externalId)).toEqual([late]);
        expect(store.missed()).toEqual([lost]);
        const { orders } = await readAllOrders(provider, await access(), (ms) => harness.advance(ms));
        expect(latest(orders).has(lost!)).toBe(true);
      }));
    });

    describe('pedidos', () => {
      const list = () => provider.listOrders(noAccess, { cursor: null });
      const readAll = async () => readAllOrders(provider, await access(), (ms) => harness.advance(ms));
      const one = () => provider.getOrder(noAccess, '1');

      it('dinheiro em centavos, quantidade em milésimos e a soma do pedido', () => when('obter_pedido', one, async () => {
        const { id } = store.addOrder({ items: [{ sku: 'CAM-01', title: 'Camiseta SINTETICO', quantity: 2, unitPriceCents: 4_990 }], shippingCents: 1_500, discountCents: 500 });
        const order = (await get(id))!;
        expect(order).toMatchObject({ externalId: id, currency: 'BRL', shippingCents: 1_500, discountCents: 500, totalCents: 10_980 });
        expect(order.items).toEqual([expect.objectContaining({ sku: 'CAM-01', qtyMilli: 2_000, unitPriceCents: 4_990, totalCents: 9_980 })]);
      }));

      const amountsOf = (order: MarketplaceOrder) => ({ shippingCents: order.shippingCents, discountCents: order.discountCents, ...order.amounts });
      /** O pedido pela consulta e pela lista (se a loja tem): os dois caminhos seguem a mesma regra. */
      const readings = async (id: string) => {
        const read = [amountsOf((await get(id))!)];
        if (usable('listar_pedidos')) read.push(amountsOf(latest((await readAll()).orders).get(id)!));
        return read;
      };
      const expected = (values: Record<OrderAmountField, unknown>) => ({ ...values, ...Object.fromEntries(options.neverInforms.map((field) => [field, null])) });
      const PAID = { sellerDiscountCents: 200, storeDiscountCents: 300, buyerShippingCents: 1_100, sellerShippingCents: 250, storeShippingCents: 150, feeCents: 1_297, feePaidBy: 'comprador', buyerInterestCents: 77 } as const;

      it('R-F7-50: diz quem pagou desconto, frete e tarifa, com o valor de cada um', () => when('obter_pedido', one, async () => {
        const { id } = store.addOrder({ items: [{ sku: 'X', title: 'X', quantity: 1, unitPriceCents: 5_000 }], shippingCents: 1_500, discountCents: 500, amounts: PAID });
        for (const read of await readings(id)) expect(read).toEqual(expected({ shippingCents: 1_500, discountCents: 500, ...PAID, buyerPaidCents: 5_600 + 77 + 1_297 }));
      }));

      it('R-F7-50: quando a loja diz que é zero, chega zero', () => when('obter_pedido', one, async () => {
        const { id } = store.addOrder({ items: [{ sku: 'X', title: 'X', quantity: 1, unitPriceCents: 5_000 }], shippingCents: 0, discountCents: 0 });
        const zero = { shippingCents: 0, discountCents: 0, sellerDiscountCents: 0, storeDiscountCents: 0, buyerShippingCents: 0, sellerShippingCents: 0, storeShippingCents: 0, feeCents: 0, feePaidBy: 'vendedor', buyerInterestCents: 0, buyerPaidCents: 5_000 };
        for (const read of await readings(id)) expect(read).toEqual(expected(zero));
      }));

      it('R-F7-50: quando a loja não informa, chega null, nunca zero', () => when('obter_pedido', one, async () => {
        for (const field of ORDER_AMOUNT_FIELDS) {
          const { id } = store.addOrder({ shippingCents: 1_500, discountCents: 500, amounts: PAID, unsaid: [field] });
          expect(amountsOf((await get(id))!)[field], field).toBeNull();
        }
        const { id } = store.addOrder({ unsaid: ORDER_AMOUNT_FIELDS });
        for (const read of await readings(id)) expect(read).toEqual(Object.fromEntries(ORDER_AMOUNT_FIELDS.map((field) => [field, null])));
      }));

      it('valores que quebram em ponto flutuante chegam exatos', () => when('obter_pedido', one, async () => {
        for (const cents of [7, 29, 110, 115, 435, 820, 1_608, 1_999, 19_990, 23_576, 99_999_999]) {
          const { id } = store.addOrder({ items: [{ sku: 'X', title: 'X', quantity: 1, unitPriceCents: cents }], shippingCents: 0, discountCents: 0 });
          expect((await get(id))!.totalCents).toBe(cents);
        }
      }));

      it('dado pessoal: por padrão só o identificador; o fiscal só quando pedido; contato nunca', () => when('obter_pedido', one, async () => {
        const [id] = orderIds(1);
        const real = store.order(id!).buyer;
        const plain = (await get(id!))!;
        for (const value of [real.name, real.document, real.email, real.phone, real.birthDate, real.address.street]) expect(JSON.stringify(plain)).not.toContain(value);
        expect(plain.buyer).toEqual({ externalId: real.id, fiscal: null });
        const full = (await provider.getOrder(await access(), id!, { buyer: 'fiscal' }))!;
        expect(full.buyer!.fiscal).toMatchObject({ name: real.name, document: real.document, address: { street: real.address.street, uf: 'SP' } });
        for (const value of [real.email, real.phone, real.birthDate]) expect(JSON.stringify(full)).not.toContain(value);
      }));

      it('pago, alterado e cancelado depois de pago aparecem na consulta', () => when('obter_pedido', one, async () => {
        const [id] = orderIds(1);
        expect(await get(id!)).toMatchObject({ status: 'aberto', paymentStatus: 'pendente', paidAt: null, cancelledAt: null });
        store.pay(id!);
        const paid = (await get(id!))!;
        expect(paid).toMatchObject({ status: 'aberto', paymentStatus: 'pago' });
        harness.advance(1_000);
        store.change(id!, { shippingCents: 2_000 });
        const changed = (await get(id!))!;
        expect(changed.shippingCents).toBe(2_000);
        expect(changed.updatedAt.getTime()).toBeGreaterThan(paid.updatedAt.getTime());
        store.cancel(id!);
        const cancelled = (await get(id!))!;
        expect(cancelled.status).toBe('cancelado');
        expect(cancelled.paidAt).toEqual(paid.paidAt);
        expect(cancelled.cancelledAt).not.toBeNull();
      }));

      it('pedido que não existe é null, não erro', () => when('obter_pedido', one, async () => {
        expect(await get('999999999')).toBeNull();
      }));

      it('identificador vindo de fora não muda o caminho da chamada', () => when('obter_pedido', one, async () => {
        const session = await access();
        const before = store.calls();
        for (const id of ['../saude', '1/../../token', '1?x=1', '', '.', '..', 'a'.repeat(300), '1\n2']) {
          expect(await marketplaceErrorOf(() => provider.getOrder(session, id)), id).toMatchObject({ kind: 'not_attempted', code: 'MARKETPLACE_ID_INVALID' });
        }
        expect(store.calls()).toBe(before);
      }));

      it('lista em páginas, sem perder nem repetir', () => when('listar_pedidos', list, async () => {
        const ids = orderIds(5);
        expect((await readAll()).orders.map((order) => order.externalId)).toEqual(ids);
      }));

      it('só o que mudou desde o período pedido', () => when('listar_pedidos', list, async () => {
        const [old] = orderIds(1);
        harness.advance(60_000);
        const since = store.now();
        const [recent] = orderIds(1);
        const page = await provider.listOrders(await access(), { cursor: null, updatedSince: since });
        expect(page.items.map((order) => order.externalId)).toContain(recent);
        expect(page.items.map((order) => order.externalId)).not.toContain(old);
      }));

      it('pedido que muda no meio da leitura aparece de novo com o valor novo; nenhum some', () => when('listar_pedidos', list, async () => {
        const ids = orderIds(5);
        store.onPageServed((page) => {
          if (page === 1) store.cancel(ids[0]!);
          if (page === 2) store.change(ids[4]!, { shippingCents: 9_900 });
        });
        const final = latest((await readAll()).orders);
        expect([...final.keys()].sort()).toEqual([...ids].sort());
        expect(final.get(ids[0]!)!.status).toBe('cancelado');
        expect(final.get(ids[4]!)!.shippingCents).toBe(9_900);
      }));

      it.each(['antes', 'no_meio', 'depois'] as const)('queda na segunda página (%s): retoma do mesmo ponto', (moment) => when('listar_pedidos', list, async () => {
        const ids = orderIds(5);
        let cut = false;
        store.onPageServed(() => {
          if (!cut) store.cut('pedidos', moment);
          cut = true;
        });
        const { orders, failures } = await readAll();
        expect(orders.map((order) => order.externalId)).toEqual(ids);
        expect(failures.map((error) => error.kind)).toEqual(['uncertain']);
      }));

      it('limite atingido: informa a espera da loja, e depois dela continua do mesmo ponto', () => when('listar_pedidos', list, async () => {
        const ids = orderIds(5);
        store.onPageServed((page) => { if (page === 1) store.limitFor(30_000); });
        const { orders, failures } = await readAll();
        expect(orders.map((order) => order.externalId)).toEqual(ids);
        expect(failures.length).toBeGreaterThan(0);
        expect(failures.every((error) => error.kind === 'rate_limited')).toBe(true);
        expect(failures[0]!.retryAfterMs).toBe(store.informsWait ? 30_000 : null);
        if (store.informsWait) expect(failures).toHaveLength(1);
      }));

      it('resposta lenta estoura o prazo e fica incerta', () => when('listar_pedidos', list, async () => {
        const session = await access();
        store.setDelay(options.timeoutMs * 3);
        expect(await marketplaceErrorOf(() => provider.listOrders(session, { cursor: null }))).toMatchObject({ kind: 'uncertain', code: 'MARKETPLACE_TIMEOUT' });
      }));

      it('dinheiro fora do formato na resposta: recusa, nunca zero', () => when('obter_pedido', one, async () => {
        const [id] = orderIds(1);
        for (const bad of [null, '1.005', 'abc', '']) {
          store.corruptTotal(bad);
          expect(await marketplaceErrorOf(() => get(id!))).toMatchObject({ kind: 'uncertain', code: 'MARKETPLACE_RESPONSE_INVALID' });
        }
      }));
    });

    describe('anúncios, estoque, situação e repasse', () => {
      const stock = (session: MarketplaceAccess, quantity: number) => provider.updateStock(session, { listingId: 'AN-1', variationId: null, quantity });
      const addListing = () => store.addListing({ id: 'AN-1', sku: 'S', gtin: null, priceCents: 100, quantity: 1 });

      it('lista os anúncios com SKU, código de barras e preço em centavos', () => when('listar_anuncios', () => provider.listListings(noAccess, { cursor: null }), async () => {
        for (let index = 1; index <= 3; index += 1) store.addListing({ id: `AN-${index}`, sku: `SKU-${index}`, gtin: index === 1 ? '7891234567895' : null, priceCents: 1_990 + index, quantity: index });
        const session = await access();
        const first = await provider.listListings(session, { cursor: null, limit: 2 });
        const second = await provider.listListings(session, { cursor: first.nextCursor, limit: 2 });
        expect([...first.items, ...second.items].map((item) => [item.externalId, item.sku, item.gtin, item.priceCents, item.quantity])).toEqual([
          ['AN-1', 'SKU-1', '7891234567895', 1_991, 1], ['AN-2', 'SKU-2', null, 1_992, 2], ['AN-3', 'SKU-3', null, 1_993, 3],
        ]);
        expect(second.nextCursor).toBeNull();
      }));

      it('publica o estoque absoluto; repetir não soma', () => when('atualizar_estoque', () => stock(noAccess, 5), async () => {
        addListing();
        const session = await access();
        await stock(session, 5);
        await stock(session, 5);
        expect(store.stockOf('AN-1')).toBe(5);
        await stock(session, 0);
        expect(store.stockOf('AN-1')).toBe(0);
      }));

      it('estoque negativo, quebrado ou fora da faixa é recusado antes da chamada', () => when('atualizar_estoque', () => stock(noAccess, 5), async () => {
        const session = await access();
        for (const quantity of [-1, 1.5, Number.NaN, 1_000_000_000_000]) {
          expect(await marketplaceErrorOf(() => stock(session, quantity))).toMatchObject({ kind: 'not_attempted', code: 'MARKETPLACE_QUANTITY_INVALID' });
        }
        expect(store.calls('estoque')).toBe(0);
      }));

      it('queda depois de a loja aceitar o estoque: incerto, e o valor já está lá', () => when('atualizar_estoque', () => stock(noAccess, 5), async () => {
        addListing();
        const session = await access();
        store.cut('estoque', 'depois');
        const error = await marketplaceErrorOf(() => stock(session, 7));
        expect(error.kind).toBe('uncertain');
        expect(backoffDecision({ error, attempt: 1, operation: 'escrita' }).action).toBe('conferir');
        expect(store.stockOf('AN-1')).toBe(7);
      }));

      it('informa o envio com rastreio', () => when('informar_envio', () => provider.updateOrderStatus(noAccess, { orderId: '1', status: 'enviado', tracking: null }), async () => {
        const [id] = orderIds(1);
        store.pay(id!);
        await provider.updateOrderStatus(await access(), { orderId: id!, status: 'enviado', tracking: { code: 'BR123', url: 'https://rastreio.test/BR123' } });
        expect(store.order(id!)).toMatchObject({ shippingStatus: 'enviado', tracking: { code: 'BR123' } });
        expect(await get(id!)).toMatchObject({ shippingStatus: 'enviado' });
      }));

      it('repasse: bruto, tarifa, frete e líquido em centavos, com estorno negativo', () => when('listar_repasses', () => provider.listPayouts(noAccess, { cursor: null }), async () => {
        store.addPayout({ id: 'RP-1', orderId: '1', grossCents: 10_980, feeCents: 1_297, shippingCents: 1_500, netCents: 8_183 });
        store.addPayout({ id: 'RP-2', orderId: '1', grossCents: -10_980, feeCents: -1_297, shippingCents: 0, netCents: -9_683 });
        expect((await provider.listPayouts(await access(), { cursor: null })).items).toEqual([
          expect.objectContaining({ externalId: 'RP-1', orderExternalId: '1', grossCents: 10_980, feeCents: 1_297, shippingCents: 1_500, netCents: 8_183 }),
          expect.objectContaining({ externalId: 'RP-2', grossCents: -10_980, netCents: -9_683 }),
        ]);
      }));
    });

    describe('segredo e saúde', () => {
      it('nenhum erro carrega token, segredo, dado do comprador ou texto da loja', async () => {
        const [id] = orderIds(1);
        const session = await access();
        const errors: MarketplaceError[] = [];
        const collect = async (run: () => unknown) => {
          try {
            await run();
          } catch (error) {
            errors.push(error as MarketplaceError);
          }
        };
        for (const status of [400, 401, 403, 429, 500]) {
          store.failNext(status);
          await collect(() => provider.getOrder(session, id!));
        }
        store.cut('pedido', 'no_meio');
        await collect(() => provider.getOrder(session, id!));
        store.corruptTotal('abc');
        await collect(() => provider.getOrder(session, id!));
        await collect(() => provider.exchangeAuthorization({ kind: 'codigo', code: 'codigo-SINTETICO-errado', redirectUri: RETURN_URL }));
        await collect(() => provider.refreshAuthorization({ refreshToken: 'renovacao-SINTETICA-errada' }));
        await collect(() => provider.verifyNotification({ rawBody: Buffer.from('{}'), headers: { authorization: 'segredo-errado' }, secret: store.credentials.notificationSecret }));
        expect(errors.length).toBeGreaterThan(2);
        const { buyer } = store.order(id!);
        const dump = errors.map((error) => `${inspect(error, { depth: 10, showHidden: true })} ${JSON.stringify(error)} ${error.stack}`).join('\n');
        for (const secret of [
          session.accessToken, store.credentials.clientSecret, store.credentials.notificationSecret, 'codigo-SINTETICO-errado', 'renovacao-SINTETICA-errada',
          'segredo-errado', buyer.name, buyer.document, buyer.email, 'TEXTO-DA-LOJA',
        ]) expect(dump).not.toContain(secret);
      });

      it('saúde: sem credencial não chama a loja; com ela, responde sem dado de cliente', async () => {
        const before = store.calls();
        expect(await provider.healthCheck(null)).toMatchObject({ status: 'nao_configurado', latencyMs: null });
        expect(store.calls()).toBe(before);
        const session = await access();
        if (!usable('verificar_saude')) {
          expect(await provider.healthCheck(session)).toMatchObject({ status: 'nao_configurado', latencyMs: null });
          return;
        }
        expect(await provider.healthCheck(session)).toMatchObject({ status: 'ok', checkedAt: store.now().toISOString() });
        store.failNext(500);
        expect((await provider.healthCheck(session)).status).toBe('falha');
        store.limitFor(1_000);
        expect((await provider.healthCheck(session)).status).toBe('degradado');
      });
    });
  });
}
