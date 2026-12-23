/**
 * F7-A6 (REQ-F7-039, REQ-F7-046, REQ-F7-067): simulador LOCAL das sete lojas. Um processo, um estado separado por loja, em
 * `http://127.0.0.1:<porta>/lojas/<loja>`.
 *
 * Imita o que dá errado de verdade: aviso repetido, fora de ordem, atrasado, perdido, com assinatura inválida ou corpo que
 * mente; token vencido e renovação de uso único; limite atingido com (ou sem) o tempo de espera; resposta lenta; queda antes,
 * no meio e depois de aceitar; pedido que muda durante a leitura, alterado e cancelado depois de pago; loja que não diz quem pagou o
 * desconto, o frete ou a tarifa (`unsaid`).
 *
 * A língua padrão (`neutralDialect`) é NOSSA, não a das lojas. Para testar um adaptador real (C6, E5), passe em `dialects` um
 * tradutor dos caminhos e formatos daquela loja: o estado e as falhas são os mesmos. As diferenças entre lojas (dinheiro,
 * assinatura, renovação, espera) vêm de `simulatedTraits`; o que é suposição está marcado lá.
 *
 * Escuta só em loopback. Dados SINTETICOS. Nenhuma chamada sai daqui, a não ser o aviso para `webhookUrl`, também em loopback.
 *
 * Uso: `npx tsx scripts/simuladores/marketplaces-simulador.ts --port 4700`, depois MARKETPLACE_PROVIDER=simulador e
 * MARKETPLACES_SIMULATOR_URL=http://127.0.0.1:4700 no backend local.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { MARKETPLACES_SIMULATOR_DEFAULT_PORT } from '../../api/src/marketplaces/marketplace-env.js';
import {
  MARKETPLACE_IDS, type MarketplaceAccess, type MarketplaceId, type MarketplaceOrder, type MarketplaceOrderAmounts, type OrderAmountField,
} from '../../api/src/marketplaces/marketplace.port.js';
import { MARKETPLACES_SIMULATOR_CREDENTIALS, simulatedTraits } from '../../api/src/marketplaces/providers/simulador/adapter.js';
import { centsToDecimalString } from '../../shared/src/fiscal-math.js';

/* ------------------------------------------------------------------------------------------------
 * O que existe na loja
 * ---------------------------------------------------------------------------------------------- */

export interface SimulatedOrderItem { listingId: string | null; variationId: string | null; sku: string | null; title: string; quantity: number; unitPriceCents: number }
/** Quem pagou o quê. O que faltar aqui é deduzido: desconto do vendedor, frete do comprador, sem tarifa nem juros. */
export type SimulatedOrderAmounts = { [K in keyof MarketplaceOrderAmounts]?: NonNullable<MarketplaceOrderAmounts[K]> };
export interface SimulatedOrder {
  id: string;
  status: 'aberto' | 'concluido' | 'cancelado';
  paymentStatus: 'pendente' | 'pago' | 'estornado';
  shippingStatus: 'pendente' | 'enviado' | 'entregue';
  currency: string;
  items: SimulatedOrderItem[];
  shippingCents: number;
  discountCents: number;
  totalCents: number;
  amounts: SimulatedOrderAmounts;
  /** O que a loja NÃO informa neste pedido: o campo não sai na resposta. */
  unsaid: readonly OrderAmountField[];
  createdAt: Date;
  updatedAt: Date;
  paidAt: Date | null;
  cancelledAt: Date | null;
  tracking: { code: string; url: string | null } | null;
  /** Ordem das mudanças: desempata a leitura em páginas. */
  revision: number;
  buyer: {
    id: string; name: string; document: string; email: string; phone: string; birthDate: string;
    address: { street: string; number: string; district: string; city: string; uf: string; postalCode: string };
  };
}
export interface SimulatedOrderInput {
  items?: Array<Partial<SimulatedOrderItem> & Pick<SimulatedOrderItem, 'title' | 'quantity' | 'unitPriceCents'>>;
  shippingCents?: number;
  discountCents?: number;
  amounts?: SimulatedOrderAmounts;
  unsaid?: readonly OrderAmountField[];
  currency?: string;
}
export interface SimulatedListing { id: string; variationId?: string | null; sku: string | null; gtin: string | null; title?: string; priceCents: number; quantity: number }
export interface SimulatedPayout { id: string; orderId: string | null; grossCents: number; feeCents: number; shippingCents: number; netCents: number }

export interface SimulatedDelivery { rawBody: Buffer; headers: Record<string, string> }
export interface SimulatedNotificationOptions {
  copies?: number;
  delayMs?: number;
  /** A loja tentou, mas o aviso nunca chega. */
  lost?: boolean;
  signature?: 'valida' | 'invalida' | 'ausente';
  /** Campos falsos no corpo (assinados): provam que ninguém usa o corpo como verdade. */
  lie?: Record<string, unknown>;
}

/* ------------------------------------------------------------------------------------------------
 * Dialeto: a tradução entre os caminhos de uma loja e as operações do simulador
 * ---------------------------------------------------------------------------------------------- */

export type SimulatorOperationKind = 'token' | 'pedidos' | 'pedido' | 'anuncios' | 'estoque' | 'envio' | 'repasses' | 'saude';
export type SimulatorOperation =
  | { kind: 'token'; grant: 'codigo' | 'renovacao' | 'aplicativo'; value: string | null; clientId: string | null; clientSecret: string | null }
  | { kind: 'pedidos'; cursor: string | null; limit: number; updatedSince: Date | null }
  | { kind: 'pedido'; id: string }
  | { kind: 'anuncios' | 'repasses'; cursor: string | null; limit: number }
  | { kind: 'estoque'; listingId: string; variationId: string | null; quantity: number }
  | { kind: 'envio'; orderId: string; tracking: { code: string; url: string | null } | null }
  | { kind: 'saude' };

export type SimulatorFailure = 'token_invalido' | 'autorizacao_recusada' | 'nao_encontrado' | 'invalido' | 'limite' | 'falha';
export type SimulatorResult =
  | { ok: true; kind: 'token'; accessToken: string; refreshToken: string | null; expiresInSeconds: number | null; storeId: string }
  | { ok: true; kind: 'pedidos'; items: SimulatedOrder[]; nextCursor: string | null }
  | { ok: true; kind: 'pedido' | 'envio'; order: SimulatedOrder }
  | { ok: true; kind: 'anuncios'; items: SimulatedListing[]; nextCursor: string | null }
  | { ok: true; kind: 'repasses'; items: SimulatedPayout[]; nextCursor: string | null; paidAt: Date }
  | { ok: true; kind: 'estoque'; listing: SimulatedListing }
  | { ok: true; kind: 'saude' }
  | { ok: false; error: SimulatorFailure; status?: number; waitMs?: number; detail?: string };

export interface SimulatorRequest { method: string; path: string; query: URLSearchParams; headers: Readonly<Record<string, string | undefined>>; rawBody: Buffer }
export interface SimulatorRenderContext {
  store: MarketplaceId;
  /** Centavos no formato que a loja usa. */
  money(cents: number): unknown;
  /** Centavos em texto ("199.90"). */
  decimal(cents: number): string;
  /** Os valores do pedido como esta loja os informa; `null` = não informa (o dialeto deixa o campo de fora, como a loja faria). */
  amounts(order: SimulatedOrder): MarketplaceOrderAmounts & Pick<MarketplaceOrder, 'shippingCents' | 'discountCents'>;
  /** Só para o teste de resposta estragada: troca o total do pedido. */
  total(order: SimulatedOrder): unknown;
}
export interface SimulatorResponse { status: number; headers?: Record<string, string>; body: unknown }
export interface SimulatorDialect {
  /** `null` = caminho desconhecido (404). */
  parse(request: SimulatorRequest): { operation: SimulatorOperation; accessToken: string | null } | null;
  render(result: SimulatorResult, context: SimulatorRenderContext): SimulatorResponse;
}

const bearer = (request: SimulatorRequest): string | null => /^Bearer (\S+)$/u.exec(request.headers.authorization ?? '')?.[1] ?? null;
const FAILURE_STATUS: Readonly<Record<SimulatorFailure, number>> = { token_invalido: 401, autorizacao_recusada: 400, nao_encontrado: 404, invalido: 422, limite: 429, falha: 500 };

function jsonBody(rawBody: Buffer): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawBody.toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

const buyerShippingOf = (order: SimulatedOrder): number => order.amounts.buyerShippingCents ?? order.shippingCents - (order.amounts.sellerShippingCents ?? 0) - (order.amounts.storeShippingCents ?? 0);

function amountsOf(order: SimulatedOrder): MarketplaceOrderAmounts & Pick<MarketplaceOrder, 'shippingCents' | 'discountCents'> {
  const { amounts, discountCents, shippingCents } = order;
  const storeDiscountCents = amounts.storeDiscountCents ?? (amounts.sellerDiscountCents === undefined ? 0 : discountCents - amounts.sellerDiscountCents);
  const { feeCents = 0, feePaidBy = 'vendedor', buyerInterestCents = 0 } = amounts;
  const all = {
    shippingCents, discountCents, sellerDiscountCents: amounts.sellerDiscountCents ?? discountCents - storeDiscountCents, storeDiscountCents,
    buyerShippingCents: buyerShippingOf(order), sellerShippingCents: amounts.sellerShippingCents ?? 0, storeShippingCents: amounts.storeShippingCents ?? 0, feeCents, feePaidBy, buyerInterestCents,
    buyerPaidCents: amounts.buyerPaidCents ?? order.totalCents + buyerInterestCents + (feePaidBy === 'comprador' ? feeCents : 0),
  };
  return { ...all, ...Object.fromEntries(order.unsaid.map((field) => [field, null])) };
}

function renderOrder(order: SimulatedOrder, context: SimulatorRenderContext): unknown {
  const { address } = order.buyer;
  const said = context.amounts(order);
  const money = (cents: number | null) => (cents === null ? undefined : context.money(cents));
  return {
    id: order.id, situacao: order.status, pagamento: order.paymentStatus, envio: order.shippingStatus, moeda: order.currency,
    itens: order.items.map((item) => ({
      anuncio: item.listingId, variacao: item.variationId, sku: item.sku, titulo: item.title, quantidade: `${item.quantity}.00`,
      preco: context.money(item.unitPriceCents), total: context.money(item.unitPriceCents * item.quantity),
    })),
    frete: money(said.shippingCents), desconto: money(said.discountCents), total: context.total(order),
    quem_pagou: {
      desconto_vendedor: money(said.sellerDiscountCents), desconto_loja: money(said.storeDiscountCents), frete_comprador: money(said.buyerShippingCents), frete_vendedor: money(said.sellerShippingCents),
      frete_loja: money(said.storeShippingCents), tarifa: money(said.feeCents), tarifa_paga_por: said.feePaidBy ?? undefined, juros_comprador: money(said.buyerInterestCents), total_pago: money(said.buyerPaidCents),
    },
    criado_em: order.createdAt.toISOString(), alterado_em: order.updatedAt.toISOString(), pago_em: order.paidAt?.toISOString() ?? null, cancelado_em: order.cancelledAt?.toISOString() ?? null,
    comprador: {
      id: order.buyer.id, nome: order.buyer.name, documento: order.buyer.document, email: order.buyer.email, telefone: order.buyer.phone, nascimento: order.buyer.birthDate,
      endereco: { rua: address.street, numero: address.number, complemento: null, bairro: address.district, cidade: address.city, uf: address.uf, cep: address.postalCode },
    },
  };
}

/** A língua neutra do simulador (a de `SimulatorMarketplaceProvider`). Um dialeto novo pode reaproveitar partes dela. */
export const neutralDialect: SimulatorDialect = {
  parse(request) {
    const accessToken = bearer(request);
    const cursor = request.query.get('cursor');
    const limit = Number(request.query.get('limite') ?? '50');
    const body = jsonBody(request.rawBody);
    const route = `${request.method} ${request.path}`;
    if (route === 'POST /token') {
      const grant = body.tipo === 'codigo' || body.tipo === 'renovacao' ? body.tipo : 'aplicativo';
      return { accessToken: null, operation: { kind: 'token', grant, value: textOrNull(grant === 'codigo' ? body.codigo : body.refresh_token), clientId: textOrNull(body.client_id), clientSecret: textOrNull(body.client_secret) } };
    }
    if (route === 'GET /pedidos') {
      const since = request.query.get('desde');
      return { accessToken, operation: { kind: 'pedidos', cursor, limit, updatedSince: since === null ? null : new Date(since) } };
    }
    if (route === 'GET /anuncios') return { accessToken, operation: { kind: 'anuncios', cursor, limit } };
    if (route === 'GET /repasses') return { accessToken, operation: { kind: 'repasses', cursor, limit } };
    if (route === 'GET /saude') return { accessToken, operation: { kind: 'saude' } };
    const order = /^GET \/pedidos\/([^/]+)$/u.exec(route);
    if (order) return { accessToken, operation: { kind: 'pedido', id: decodeURIComponent(order[1]!) } };
    const stock = /^PUT \/anuncios\/([^/]+)\/estoque$/u.exec(route);
    if (stock) return { accessToken, operation: { kind: 'estoque', listingId: decodeURIComponent(stock[1]!), variationId: textOrNull(body.variacao), quantity: Number(body.quantidade) } };
    const shipping = /^POST \/pedidos\/([^/]+)\/envio$/u.exec(route);
    if (shipping) {
      const tracking = body.rastreio as { codigo?: unknown; url?: unknown } | null | undefined;
      const code = textOrNull(tracking?.codigo);
      return { accessToken, operation: { kind: 'envio', orderId: decodeURIComponent(shipping[1]!), tracking: code === null ? null : { code, url: textOrNull(tracking?.url) } } };
    }
    return null;
  },

  render(result, context) {
    if (!result.ok) {
      const headers: Record<string, string> = {};
      const hint = simulatedTraits(context.store).espera_do_limite;
      if (result.waitMs !== undefined && hint.in === 'cabecalho') headers[hint.name] = String(hint.unit === 'ms' ? result.waitMs : Math.ceil(result.waitMs / 1_000));
      // `corpo`: aqui sai no cabeçalho padrão; a conta do corpo é do dialeto e do adaptador daquela loja.
      else if (result.waitMs !== undefined && hint.in !== 'nenhum') headers['retry-after'] = String(Math.ceil(result.waitMs / 1_000));
      return { status: result.status ?? FAILURE_STATUS[result.error], headers, body: { erro: result.error, mensagem: `TEXTO-DA-LOJA ${result.detail ?? ''}` } };
    }
    switch (result.kind) {
      case 'token': return { status: 200, body: { access_token: result.accessToken, refresh_token: result.refreshToken, expires_in: result.expiresInSeconds, loja: result.storeId } };
      case 'pedidos': return { status: 200, body: { itens: result.items.map((order) => renderOrder(order, context)), proximo: result.nextCursor } };
      case 'pedido':
      case 'envio': return { status: 200, body: renderOrder(result.order, context) };
      case 'anuncios': return {
        status: 200,
        body: {
          itens: result.items.map((item) => ({ id: item.id, variacao: item.variationId ?? null, sku: item.sku, gtin: item.gtin, titulo: item.title ?? `Produto ${item.id} SINTETICO`, preco: context.money(item.priceCents), estoque: item.quantity })),
          proximo: result.nextCursor,
        },
      };
      case 'repasses': return {
        status: 200,
        body: {
          itens: result.items.map((item) => ({
            id: item.id, pedido: item.orderId, moeda: 'BRL', bruto: context.money(item.grossCents), tarifa: context.money(item.feeCents), frete: context.money(item.shippingCents),
            liquido: context.money(item.netCents), pago_em: result.paidAt.toISOString(),
          })),
          proximo: result.nextCursor,
        },
      };
      case 'estoque': return { status: 200, body: { id: result.listing.id, estoque: result.listing.quantity } };
      case 'saude': return { status: 200, body: { situacao: 'ok' } };
    }
  },
};

/* ------------------------------------------------------------------------------------------------
 * Uma loja: estado, falhas e avisos
 * ---------------------------------------------------------------------------------------------- */

export type CutMoment = 'antes' | 'no_meio' | 'depois';
type PendingNotification = { orderId: string; dueAt: number; delivery: SimulatedDelivery };
type RefreshToken = { parent: string | null; retired: boolean };

const CODE_TTL_MS = 5 * 60_000;
const OTHER_SECRET = 'simulador-lojas-outro-segredo-0000001';

function encodeCursor(value: number): string {
  return Buffer.from(JSON.stringify({ apos: value })).toString('base64url');
}
function decodeCursor(cursor: string | null): number | null {
  if (cursor === null) return 0;
  const value = jsonBody(Buffer.from(cursor, 'base64url')).apos;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export class SimulatedStore {
  readonly credentials = MARKETPLACES_SIMULATOR_CREDENTIALS;
  readonly storeId: string;
  /** O que esta loja faz (declarado na tabela ou suposto pelo simulador): o teste usa para saber o que esperar. */
  readonly singleUseRefresh: boolean;
  readonly informsWait: boolean;
  readonly authenticates: boolean;
  readonly signsBody: boolean;

  private readonly traits;
  private readonly orders = new Map<string, SimulatedOrder>();
  private readonly listings: SimulatedListing[] = [];
  private readonly payouts: SimulatedPayout[] = [];
  private readonly codes = new Map<string, number>();
  private readonly accessTokens = new Map<string, number>();
  private readonly refreshTokens = new Map<string, RefreshToken>();
  private readonly counts = new Map<SimulatorOperationKind, number>();
  private readonly cuts = new Map<SimulatorOperationKind, CutMoment>();
  private pending: PendingNotification[] = [];
  private lostOrders: string[] = [];
  private revision = 0;
  private sequence = 1_000;
  private expiresInSeconds = 21_600;
  private limitedUntil = 0;
  private failStatus: number | null = null;
  private delayMs = 0;
  private corrupted: { value: unknown } | null = null;
  private pagesServed = 0;
  private pageListener: ((page: number) => void) | null = null;

  constructor(readonly id: MarketplaceId, private readonly clock: () => Date, private readonly webhookUrl: string | null) {
    this.traits = simulatedTraits(id);
    this.storeId = String(100_000 + MARKETPLACE_IDS.indexOf(id));
    this.singleUseRefresh = this.traits.token_de_renovacao === 'uso_unico';
    this.informsWait = this.traits.espera_do_limite.in !== 'nenhum';
    this.authenticates = this.traits.autenticidade_do_aviso.scheme !== 'nenhuma';
    this.signsBody = this.traits.autenticidade_do_aviso.scheme.startsWith('hmac');
  }

  now(): Date {
    return this.clock();
  }

  /* --- autorização --- */

  /** O código que a pessoa traz de volta: vale 5 minutos e uma vez. */
  authorizationCode(): string {
    const code = `codigo-sim-${randomUUID()}`;
    this.codes.set(code, this.now().getTime() + CODE_TTL_MS);
    return code;
  }

  /** Acesso pronto, sem autorização: a chave fixa da loja que não tem o fluxo. */
  staticAccess(): MarketplaceAccess {
    return { accessToken: this.issueAccess(Number.POSITIVE_INFINITY), externalStoreId: this.storeId };
  }

  setExpiresIn(seconds: number): void {
    this.expiresInSeconds = seconds;
  }

  expireAccessTokens(): void {
    this.accessTokens.clear();
  }

  /* --- pedidos, anúncios e repasses --- */

  addOrder(input: SimulatedOrderInput = {}): SimulatedOrder {
    if (input.items?.some((item) => !Number.isSafeInteger(item.quantity) || item.quantity < 1)) throw new Error('o simulador só vende em quantidade inteira');
    this.sequence += 1;
    const id = String(this.sequence);
    const at = this.now();
    const order: SimulatedOrder = {
      id, status: 'aberto', paymentStatus: 'pendente', shippingStatus: 'pendente', currency: input.currency ?? 'BRL',
      items: (input.items ?? [{ sku: 'SKU-SINTETICO', title: 'Produto SINTETICO', quantity: 1, unitPriceCents: 4_990 }]).map((item) => ({ listingId: null, variationId: null, sku: null, ...item })),
      shippingCents: input.shippingCents ?? 1_500, discountCents: input.discountCents ?? 0, totalCents: 0, amounts: input.amounts ?? {}, unsaid: input.unsaid ?? [],
      createdAt: at, updatedAt: at, paidAt: null, cancelledAt: null, tracking: null, revision: 0,
      buyer: {
        id: `comprador-${id}`, name: `Comprador ${id} SINTETICO`, document: '52998224725', email: `comprador${id}@sintetico.test`, phone: '+5511900000000', birthDate: '1990-01-31',
        address: { street: `Rua SINTETICA ${id}`, number: '100', district: 'Centro', city: 'São Paulo', uf: 'SP', postalCode: '01001000' },
      },
    };
    this.orders.set(id, order);
    return this.touch(order);
  }

  order(id: string): SimulatedOrder {
    const order = this.orders.get(id);
    if (!order) throw new Error(`o simulador não tem o pedido ${id}`);
    return order;
  }

  pay(id: string): SimulatedOrder {
    return this.touch(this.order(id), { paymentStatus: 'pago', paidAt: this.now() });
  }

  change(id: string, change: Partial<Pick<SimulatedOrder, 'items' | 'shippingCents' | 'discountCents' | 'amounts' | 'unsaid' | 'currency' | 'shippingStatus'>>): SimulatedOrder {
    return this.touch(this.order(id), change);
  }

  /** Também depois de pago: o pagamento continua registrado, como nas lojas. */
  cancel(id: string): SimulatedOrder {
    return this.touch(this.order(id), { status: 'cancelado', cancelledAt: this.now() });
  }

  refund(id: string): SimulatedOrder {
    return this.touch(this.order(id), { paymentStatus: 'estornado' });
  }

  addListing(listing: SimulatedListing): void {
    this.listings.push({ ...listing });
  }

  stockOf(listingId: string, variationId: string | null = null): number | undefined {
    return this.listing(listingId, variationId)?.quantity;
  }

  addPayout(payout: SimulatedPayout): void {
    this.payouts.push({ ...payout });
  }

  /* --- o que dá errado --- */

  /** Recusa tudo com 429 até o relógio passar de agora + `ms`. */
  limitFor(ms: number): void {
    this.limitedUntil = this.now().getTime() + ms;
  }

  /** A próxima chamada responde com este status, sem fazer nada. */
  failNext(status: number): void {
    this.failStatus = status;
  }

  /** Derruba a próxima chamada desta operação: `antes` de fazer, `no_meio` da resposta ou `depois` de aceitar. */
  cut(kind: SimulatorOperationKind, moment: CutMoment): void {
    this.cuts.set(kind, moment);
  }

  setDelay(ms: number): void {
    this.delayMs = Math.min(Math.max(ms, 0), 30_000);
  }

  /** O total dos pedidos sai com este valor (cru) daqui em diante. */
  corruptTotal(value: unknown): void {
    this.corrupted = { value };
  }

  /** Chamado depois de montar cada página de pedidos (1, 2, …), antes da próxima ser pedida. */
  onPageServed(listener: (page: number) => void): void {
    this.pageListener = listener;
  }

  /** Quantas chamadas chegaram (de uma operação ou de todas). */
  calls(kind?: SimulatorOperationKind): number {
    return kind ? this.counts.get(kind) ?? 0 : [...this.counts.values()].reduce((sum, count) => sum + count, 0);
  }

  /* --- avisos --- */

  /** Assina um corpo qualquer como a loja assinaria. */
  sign(rawBody: Buffer, secret: string = this.credentials.notificationSecret): SimulatedDelivery {
    const rule = this.traits.autenticidade_do_aviso;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (rule.scheme === 'segredo_fixo') headers[rule.header] = `${rule.prefix ?? ''}${secret}`;
    else if (rule.scheme !== 'nenhuma') headers[rule.header] = createHmac('sha256', secret).update(rawBody).digest(rule.scheme === 'hmac_sha256_hex' ? 'hex' : 'base64');
    return { rawBody, headers };
  }

  notify(orderId: string, options: SimulatedNotificationOptions = {}): void {
    if (options.lost) {
      this.lostOrders.push(orderId);
      return;
    }
    const deliveryRule = this.traits.identificador_da_entrega;
    const deliveryId = randomUUID();
    const body = { aviso: 'pedido', loja: this.storeId, pedido: orderId, ...options.lie, ...(deliveryRule.in === 'corpo' ? { [deliveryRule.field]: deliveryId } : {}) };
    const delivery = this.sign(Buffer.from(JSON.stringify(body)), options.signature === 'invalida' ? OTHER_SECRET : undefined);
    const rule = this.traits.autenticidade_do_aviso;
    if (options.signature === 'ausente' && rule.scheme !== 'nenhuma') delete delivery.headers[rule.header];
    if (deliveryRule.in === 'cabecalho') delivery.headers[deliveryRule.name] = deliveryId;
    const dueAt = this.now().getTime() + (options.delayMs ?? 0);
    for (let copy = 0; copy < (options.copies ?? 1); copy += 1) this.pending.push({ orderId, dueAt, delivery });
  }

  /** Retira os avisos que já venceram o atraso, na ordem em que nasceram ou ao contrário. */
  deliveries(options: { order?: 'normal' | 'invertida' } = {}): SimulatedDelivery[] {
    const at = this.now().getTime();
    const due = this.pending.filter((item) => item.dueAt <= at);
    this.pending = this.pending.filter((item) => item.dueAt > at);
    if (options.order === 'invertida') due.reverse();
    return due.map((item) => ({ rawBody: item.delivery.rawBody, headers: { ...item.delivery.headers } }));
  }

  /** Entrega por POST em `webhookUrl`. O que não recebeu 2xx fica para a próxima vez. Devolve quantos foram aceitos. */
  async deliver(options: { order?: 'normal' | 'invertida' } = {}): Promise<number> {
    if (this.webhookUrl === null) throw new Error('o simulador subiu sem webhookUrl');
    let accepted = 0;
    for (const delivery of this.deliveries(options)) {
      const ok = await fetch(this.webhookUrl, { method: 'POST', headers: delivery.headers, body: new Uint8Array(delivery.rawBody), redirect: 'manual' }).then((response) => response.ok, () => false);
      if (ok) accepted += 1;
      else this.pending.push({ orderId: '', dueAt: this.now().getTime(), delivery });
    }
    return accepted;
  }

  /** Pedidos cujo aviso se perdeu. */
  missed(): readonly string[] {
    return this.lostOrders;
  }

  /* --- usado pelo servidor --- */

  /** Conta a chamada e devolve o que a falha programada manda fazer com ela. */
  begin(kind: SimulatorOperationKind): { cut: CutMoment | null; delayMs: number } {
    this.counts.set(kind, this.calls(kind) + 1);
    const cut = this.cuts.get(kind) ?? null;
    this.cuts.delete(kind);
    return { cut, delayMs: this.delayMs };
  }

  run(operation: SimulatorOperation, accessToken: string | null): SimulatorResult {
    const now = this.now().getTime();
    if (this.failStatus !== null) {
      const status = this.failStatus;
      this.failStatus = null;
      // Loja descuidada devolve no erro o que recebeu: o adaptador não pode repassar.
      return { ok: false, error: 'falha', status, detail: `token ${accessToken ?? ''} ${this.credentials.clientSecret}` };
    }
    if (now < this.limitedUntil) return { ok: false, error: 'limite', waitMs: this.limitedUntil - now };
    if (operation.kind === 'token') return this.token(operation);
    if (accessToken === null || (this.accessTokens.get(accessToken) ?? 0) <= now) return { ok: false, error: 'token_invalido', detail: `token ${accessToken ?? ''}` };
    switch (operation.kind) {
      case 'pedidos': return this.orderPage(operation);
      case 'pedido': {
        const order = this.orders.get(operation.id);
        return order ? { ok: true, kind: 'pedido', order } : { ok: false, error: 'nao_encontrado' };
      }
      case 'anuncios': return this.offsetPage(operation, this.listings, (items, nextCursor) => ({ ok: true, kind: 'anuncios', items, nextCursor }));
      case 'repasses': return this.offsetPage(operation, this.payouts, (items, nextCursor) => ({ ok: true, kind: 'repasses', items, nextCursor, paidAt: this.now() }));
      case 'estoque': {
        const listing = this.listing(operation.listingId, operation.variationId);
        if (!listing) return { ok: false, error: 'nao_encontrado' };
        if (!Number.isSafeInteger(operation.quantity) || operation.quantity < 0) return { ok: false, error: 'invalido' };
        listing.quantity = operation.quantity;
        return { ok: true, kind: 'estoque', listing };
      }
      case 'envio': {
        const order = this.orders.get(operation.orderId);
        if (!order) return { ok: false, error: 'nao_encontrado' };
        if (order.status === 'cancelado') return { ok: false, error: 'invalido' };
        return { ok: true, kind: 'envio', order: this.touch(order, { shippingStatus: 'enviado', tracking: operation.tracking }) };
      }
      case 'saude': return { ok: true, kind: 'saude' };
    }
  }

  renderContext(): SimulatorRenderContext {
    const money = (cents: number): unknown => {
      if (this.traits.formato_do_dinheiro === 'centavos_inteiros') return cents;
      const text = centsToDecimalString(cents);
      return this.traits.formato_do_dinheiro === 'texto_decimal' ? text : Number(text);
    };
    return { store: this.id, money, decimal: centsToDecimalString, amounts: amountsOf, total: (order) => (this.corrupted ? this.corrupted.value : money(order.totalCents)) };
  }

  private touch(order: SimulatedOrder, change: Partial<SimulatedOrder> = {}): SimulatedOrder {
    this.revision += 1;
    const next = { ...order, ...change, updatedAt: this.now(), revision: this.revision };
    next.totalCents = next.items.reduce((sum, item) => sum + item.quantity * item.unitPriceCents, 0) + buyerShippingOf(next) - next.discountCents;
    this.orders.set(next.id, next);
    return next;
  }

  private listing(id: string, variationId: string | null): SimulatedListing | undefined {
    return this.listings.find((item) => item.id === id && (item.variationId ?? null) === variationId);
  }

  private issueAccess(expiresAt: number): string {
    const token = `acesso-sim-${randomUUID()}`;
    this.accessTokens.set(token, expiresAt);
    return token;
  }

  private token(operation: Extract<SimulatorOperation, { kind: 'token' }>): SimulatorResult {
    const refused: SimulatorResult = { ok: false, error: 'autorizacao_recusada', detail: `${operation.value ?? ''} ${operation.clientSecret ?? ''}` };
    if (operation.clientId !== this.credentials.clientId || operation.clientSecret !== this.credentials.clientSecret) return refused;
    const mode = this.traits.token_de_renovacao;
    let parent: string | null = null;
    if (operation.grant === 'codigo') {
      const expiresAt = this.codes.get(operation.value ?? '') ?? 0;
      this.codes.delete(operation.value ?? '');
      if (expiresAt <= this.now().getTime()) return refused;
    } else if (operation.grant === 'renovacao') {
      parent = operation.value;
      const known = this.refreshTokens.get(parent ?? '');
      if (!known || known.retired) return refused;
      if (mode === 'uso_unico') known.retired = true;
      // `troca_ao_usar`: usar o novo aposenta o anterior.
      const previous = this.refreshTokens.get(known.parent ?? '');
      if (previous) previous.retired = true;
    } else if (mode !== 'nova_emissao') {
      return refused;
    }
    const expires = this.traits.validade_do_token === 'vence';
    let refreshToken: string | null = null;
    if (expires && mode !== 'nova_emissao') {
      refreshToken = `renovacao-sim-${randomUUID()}`;
      this.refreshTokens.set(refreshToken, { parent, retired: false });
    }
    const accessToken = this.issueAccess(expires ? this.now().getTime() + this.expiresInSeconds * 1_000 : Number.POSITIVE_INFINITY);
    return { ok: true, kind: 'token', accessToken, refreshToken, expiresInSeconds: expires ? this.expiresInSeconds : null, storeId: this.storeId };
  }

  /** Da mudança mais antiga para a mais nova: pedido que muda durante a leitura vai para o fim, e nenhum é pulado. */
  private orderPage(operation: Extract<SimulatorOperation, { kind: 'pedidos' }>): SimulatorResult {
    const after = decodeCursor(operation.cursor);
    const { limit, updatedSince } = operation;
    if (after === null || !Number.isSafeInteger(limit) || limit < 1 || limit > 200 || Number.isNaN(updatedSince?.getTime() ?? 0)) return { ok: false, error: 'invalido' };
    const rest = [...this.orders.values()].filter((order) => order.revision > after && (updatedSince === null || order.updatedAt >= updatedSince)).sort((a, b) => a.revision - b.revision);
    const items = rest.slice(0, limit);
    const result: SimulatorResult = { ok: true, kind: 'pedidos', items, nextCursor: rest.length > limit ? encodeCursor(items.at(-1)!.revision) : null };
    this.pagesServed = operation.cursor === null ? 1 : this.pagesServed + 1;
    this.pageListener?.(this.pagesServed);
    return result;
  }

  private offsetPage<T>(operation: { cursor: string | null; limit: number }, all: readonly T[], build: (items: T[], nextCursor: string | null) => SimulatorResult): SimulatorResult {
    const start = decodeCursor(operation.cursor);
    if (start === null || !Number.isSafeInteger(operation.limit) || operation.limit < 1 || operation.limit > 200) return { ok: false, error: 'invalido' };
    const end = start + operation.limit;
    return build(all.slice(start, end), end < all.length ? encodeCursor(end) : null);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Servidor
 * ---------------------------------------------------------------------------------------------- */

/** De propósito sem cabeçalho, busca ou corpo: ali passam token, código e segredo. */
export interface MarketplacesSimulatorRequest { store: MarketplaceId; operation: SimulatorOperationKind; method: string }

export interface MarketplacesSimulator {
  url: string;
  /** Endereço base de uma loja (o que o adaptador recebe). */
  urlFor(store: MarketplaceId): string;
  store(store: MarketplaceId): SimulatedStore;
  readonly requests: readonly MarketplacesSimulatorRequest[];
  close(): Promise<void>;
}

export interface MarketplacesSimulatorOptions {
  port?: number;
  host?: string;
  now?: () => Date;
  /** Para onde `deliver()` manda os avisos. Só loopback. */
  webhookUrl?: string;
  dialects?: Partial<Record<MarketplaceId, SimulatorDialect>>;
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1', '[::1]'];
const MAX_BODY_BYTES = 256 * 1024;

function isLoopback(value: string): boolean {
  return URL.canParse(value) && new URL(value).protocol === 'http:' && LOOPBACK_HOSTS.includes(new URL(value).hostname);
}

async function readBody(request: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function send(response: ServerResponse, reply: SimulatorResponse, cut: CutMoment | null = null): void {
  const text = JSON.stringify(reply.body);
  response.writeHead(reply.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), connection: 'close', ...reply.headers });
  if (cut === 'no_meio') {
    response.write(text.slice(0, Math.floor(text.length / 2)), () => response.destroy());
    return;
  }
  response.end(text);
}

export async function startMarketplacesSimulator(options: MarketplacesSimulatorOptions = {}): Promise<MarketplacesSimulator> {
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.includes(host)) throw new Error('o simulador de lojas só escuta em loopback');
  if (options.webhookUrl !== undefined && !isLoopback(options.webhookUrl)) throw new Error('webhookUrl do simulador precisa ser em loopback (http://127.0.0.1)');
  const now = options.now ?? (() => new Date());
  const stores = new Map(MARKETPLACE_IDS.map((id) => [id, new SimulatedStore(id, now, options.webhookUrl ?? null)]));
  const requests: MarketplacesSimulatorRequest[] = [];
  const notFound: SimulatorResponse = { status: 404, body: { erro: 'nao_encontrado' } };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://simulador.local');
    const match = /^\/lojas\/([a-z_]+)(\/.*)$/u.exec(url.pathname);
    const store = stores.get((match?.[1] ?? '') as MarketplaceId);
    if (!match || !store) return send(response, notFound);
    const method = request.method ?? 'GET';
    if (method === 'GET' && match[2] === '/autorizar') {
      // A tela de autorização da loja, já aceita: volta com o código. Só para endereço local.
      const back = url.searchParams.get('redirect_uri') ?? '';
      if (!isLoopback(back)) return send(response, { status: 400, body: { erro: 'redirect_uri precisa ser local no simulador' } });
      const target = new URL(back);
      target.searchParams.set('code', store.authorizationCode());
      target.searchParams.set('state', url.searchParams.get('state') ?? '');
      response.writeHead(302, { location: target.toString(), connection: 'close' }).end();
      return undefined;
    }
    const rawBody = await readBody(request);
    if (rawBody === null) return send(response, { status: 413, body: { erro: 'corpo_grande' } });
    const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(',') : value]));
    const dialect = options.dialects?.[store.id] ?? neutralDialect;
    const parsed = dialect.parse({ method, path: match[2]!, query: url.searchParams, headers, rawBody });
    if (!parsed) return send(response, notFound);
    requests.push({ store: store.id, operation: parsed.operation.kind, method });
    const { cut, delayMs } = store.begin(parsed.operation.kind);
    if (delayMs > 0) await new Promise((done) => { setTimeout(done, delayMs); });
    if (cut === 'antes') return void response.destroy();
    const reply = dialect.render(store.run(parsed.operation, parsed.accessToken), store.renderContext());
    if (cut === 'depois') return void response.destroy();
    return send(response, reply, cut);
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else send(response, { status: 500, body: { erro: 'erro_do_simulador' } });
    });
  });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => done());
  });
  const address = server.address() as AddressInfo;
  const url = `http://${address.family === 'IPv6' ? `[${address.address}]` : address.address}:${address.port}`;
  return {
    url,
    urlFor: (store) => `${url}/lojas/${store}`,
    store: (store) => stores.get(store)!,
    requests,
    close: () => new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    }),
  };
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const flag = process.argv.indexOf('--port');
  const port = Number(flag >= 0 ? process.argv[flag + 1] : process.env.MARKETPLACES_SIMULATOR_PORT ?? String(MARKETPLACES_SIMULATOR_DEFAULT_PORT));
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error(`porta do simulador inválida (use --port ${MARKETPLACES_SIMULATOR_DEFAULT_PORT})`);
  startMarketplacesSimulator({ port, ...(process.env.MARKETPLACES_SIMULATOR_WEBHOOK_URL ? { webhookUrl: process.env.MARKETPLACES_SIMULATOR_WEBHOOK_URL } : {}) }).then(
    (simulator) => {
      process.stdout.write(`Simulador de lojas em ${simulator.url} (só loopback; dados sintéticos)\n`);
      process.once('SIGINT', () => void simulator.close().then(() => process.exit(0)));
    },
    (error: unknown) => {
      const busy = (error as { code?: unknown } | null)?.code === 'EADDRINUSE';
      process.stderr.write(busy ? `A porta ${port} já está ocupada. Escolha outra com --port.\n` : `O simulador de lojas não subiu: ${error instanceof Error ? error.message : 'erro desconhecido'}\n`);
      process.exitCode = 1;
    },
  );
}
