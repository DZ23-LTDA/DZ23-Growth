/**
 * F7-A6: adaptador do simulador local de lojas (`scripts/simuladores/marketplaces-simulador.ts`). Só loopback, nunca em produção.
 *
 * Fala uma língua neutra, NÃO a das lojas, mas com as diferenças que cada uma declara em `capabilities.ts`: formato do dinheiro,
 * assinatura do aviso, renovação do token e aviso de espera. Passar aqui não prova nada sobre a API real de nenhuma loja.
 */
import { z } from 'zod';

import { parseQuantityMachine } from '../../../../../shared/src/quantity.js';
import { requestMarketplaceJson } from '../../backoff.js';
import {
  assertCapability, checkNotificationAuthenticity, marketplaceProfile, notificationDeliveryId, type MarketplaceFunction, type MarketplaceProfile, type MarketplaceTraitValues,
} from '../../capabilities.js';
import { moneyToCents } from '../../decimal-money.js';
import { isMarketplacesSimulatorUrl } from '../../marketplace-env.js';
import {
  assertExternalId, assertStockQuantity, MarketplaceError, type MarketplaceAccess, type MarketplaceAuthorizationInput, type MarketplaceGrant, type MarketplaceId,
  type MarketplaceListing, type MarketplaceNotificationInput, type MarketplaceNotificationSignal, type MarketplaceOrder, type MarketplacePage,
  type MarketplacePageRequest, type MarketplacePayout, type MarketplaceProvider,
} from '../../marketplace.port.js';

import type { ProviderHealth } from '../../../integrations/provider-health.types.js';

/** Credenciais FALSAS do simulador (não são segredo: só valem em loopback e produção o recusa). */
export const MARKETPLACES_SIMULATOR_CREDENTIALS = Object.freeze({
  clientId: 'simulador-lojas-app-0001',
  clientSecret: 'simulador-lojas-app-secret-00000001',
  notificationSecret: 'simulador-lojas-aviso-secret-000001',
});

type SimulatedTraits = Pick<MarketplaceTraitValues, 'validade_do_token' | 'token_de_renovacao' | 'autenticidade_do_aviso' | 'identificador_da_entrega' | 'formato_do_dinheiro' | 'espera_do_limite'>;

/**
 * SUPOSIÇÕES do simulador para o que ainda é `a_confirmar`. Não são fato sobre a loja: servem para exercitar o caso mais difícil
 * (renovação de uso único, aviso sem assinatura, valor em centavos). O valor confirmado na tabela sempre vence.
 */
const ASSUMED: SimulatedTraits = {
  validade_do_token: 'vence',
  token_de_renovacao: 'uso_unico',
  autenticidade_do_aviso: { scheme: 'nenhuma' },
  identificador_da_entrega: { in: 'nenhum' },
  formato_do_dinheiro: 'numero_decimal',
  espera_do_limite: { in: 'retry_after' },
};
const ASSUMED_BY_STORE: Partial<Record<MarketplaceId, Partial<SimulatedTraits>>> = {
  shopee: {
    autenticidade_do_aviso: { scheme: 'hmac_sha256_hex', header: 'x-simulador-assinatura' },
    identificador_da_entrega: { in: 'cabecalho', name: 'x-simulador-entrega' },
    formato_do_dinheiro: 'centavos_inteiros',
  },
};

/** O que o simulador e este adaptador combinam para a loja. */
export function simulatedTraits(store: MarketplaceId): SimulatedTraits {
  const { traits } = marketplaceProfile(store);
  const confirmed = Object.fromEntries(Object.keys(ASSUMED).flatMap((name) => {
    const { value } = traits[name as keyof SimulatedTraits];
    return value === undefined ? [] : [[name, value]];
  })) as Partial<SimulatedTraits>;
  return { ...ASSUMED, ...ASSUMED_BY_STORE[store], ...confirmed };
}

const id = z.union([z.string().min(1).max(200), z.number().int().nonnegative()]).transform(String);
const text = z.string().max(500);
const instant = z.string().datetime({ offset: true }).transform((value) => new Date(value));
const page = <T extends z.ZodType>(item: T) => z.object({ itens: z.array(item), proximo: z.string().min(1).max(1_000).nullable() });

const tokenSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1).nullish(), expires_in: z.number().int().positive().nullish(), loja: id.nullish() });

// O zod descarta o que não está listado: e-mail, telefone e nascimento do comprador param aqui.
const orderSchema = z.object({
  id,
  situacao: z.enum(['aberto', 'concluido', 'cancelado']),
  pagamento: z.string(),
  envio: z.string(),
  moeda: z.string().regex(/^[A-Z]{3}$/u),
  itens: z.array(z.object({ anuncio: id.nullable(), variacao: id.nullable(), sku: text.nullable(), titulo: text, quantidade: z.union([z.string(), z.number()]), preco: z.unknown(), total: z.unknown() })).max(1_000),
  // Campo que a loja não mandou fica `undefined` e vira `null`, nunca zero.
  frete: z.unknown().optional(),
  desconto: z.unknown().optional(),
  quem_pagou: z.object({
    desconto_vendedor: z.unknown().optional(), desconto_loja: z.unknown().optional(), frete_comprador: z.unknown().optional(), frete_vendedor: z.unknown().optional(), frete_loja: z.unknown().optional(),
    tarifa: z.unknown().optional(), tarifa_paga_por: z.enum(['vendedor', 'comprador']).nullish(), juros_comprador: z.unknown().optional(), total_pago: z.unknown().optional(),
  }),
  total: z.unknown(),
  criado_em: instant,
  alterado_em: instant,
  pago_em: instant.nullable(),
  cancelado_em: instant.nullable(),
  comprador: z.object({
    id,
    nome: text,
    documento: text.nullable(),
    endereco: z.object({ rua: text, numero: text.nullable(), complemento: text.nullable(), bairro: text.nullable(), cidade: text, uf: z.string().length(2), cep: text }).nullable(),
  }).nullable(),
});
const listingSchema = z.object({ id, variacao: id.nullable(), sku: text.nullable(), gtin: text.nullable(), titulo: text, preco: z.unknown(), estoque: z.number().int().nullable() });
const payoutSchema = z.object({ id, pedido: id.nullable(), moeda: z.string().regex(/^[A-Z]{3}$/u), bruto: z.unknown(), tarifa: z.unknown(), frete: z.unknown(), liquido: z.unknown(), pago_em: instant });
const noticeSchema = z.object({ pedido: id, loja: id.nullish() });

const PAYMENT_STATUS: ReadonlySet<string> = new Set(['pendente', 'pago', 'parcialmente_pago', 'estornado', 'parcialmente_estornado', 'contestado']);
const SHIPPING_STATUS: ReadonlySet<string> = new Set(['pendente', 'enviado', 'entregue', 'nao_se_aplica']);

export interface SimulatorMarketplaceProviderOptions {
  store: MarketplaceId;
  baseUrl: string;
  timeoutMs?: number;
  /** Exercita também o que é `a_confirmar`. Padrão `false`: o simulador recusa o mesmo que o adaptador real recusaria. */
  allowUnconfirmed?: boolean;
  now?: () => Date;
}

export class SimulatorMarketplaceProvider implements MarketplaceProvider {
  readonly simulated = true;
  readonly store: MarketplaceId;
  readonly profile: MarketplaceProfile;
  private readonly root: string;
  private readonly timeoutMs: number;
  private readonly allowUnconfirmed: boolean;
  private readonly now: () => Date;
  private readonly traits: SimulatedTraits;

  constructor(options: SimulatorMarketplaceProviderOptions) {
    if (!isMarketplacesSimulatorUrl(options.baseUrl)) throw new Error('o simulador de lojas só funciona em loopback (http://127.0.0.1)');
    this.store = options.store;
    this.profile = marketplaceProfile(options.store);
    this.root = `${options.baseUrl.replace(/\/$/u, '')}/lojas/${options.store}`;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.allowUnconfirmed = options.allowUnconfirmed === true;
    this.now = options.now ?? (() => new Date());
    this.traits = simulatedTraits(options.store);
  }

  authorizeUrl(input: { redirectUri: string; state: string }): string {
    this.require('montar_autorizacao');
    const url = new URL(`${this.root}/autorizar`);
    url.searchParams.set('client_id', MARKETPLACES_SIMULATOR_CREDENTIALS.clientId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('state', input.state);
    return url.toString();
  }

  async exchangeAuthorization(input: MarketplaceAuthorizationInput): Promise<MarketplaceGrant> {
    this.require('obter_token');
    const byCode = this.profile.functions.montar_autorizacao.state !== 'nao_se_aplica';
    if (byCode !== (input.kind === 'codigo')) throw new MarketplaceError('not_attempted', 'MARKETPLACE_CAPABILITY_NOT_APPLICABLE');
    return this.token(input.kind === 'codigo' ? { tipo: 'codigo', codigo: input.code, redirect_uri: input.redirectUri } : { tipo: 'aplicativo' });
  }

  async refreshAuthorization(input: { refreshToken: string | null }): Promise<MarketplaceGrant> {
    this.require('renovar_token');
    if (this.traits.token_de_renovacao === 'nova_emissao') return this.token({ tipo: 'aplicativo' });
    if (!input.refreshToken) throw new MarketplaceError('not_attempted', 'MARKETPLACE_CONNECTION_REQUIRED');
    return this.token({ tipo: 'renovacao', refresh_token: input.refreshToken });
  }

  verifyNotification(input: MarketplaceNotificationInput): MarketplaceNotificationSignal {
    this.require('conferir_aviso');
    const authenticity = checkNotificationAuthenticity(this.traits.autenticidade_do_aviso, input);
    let body: unknown;
    try {
      body = JSON.parse(input.rawBody.toString('utf8'));
    } catch {
      body = null;
    }
    const parsed = noticeSchema.safeParse(body);
    // O identificador vai para o caminho da consulta: um aviso com "../x" é aviso inválido, não erro nosso.
    if (!parsed.success || !this.safeId(parsed.data.pedido)) throw new MarketplaceError('rejected', 'MARKETPLACE_NOTIFICATION_INVALID');
    return {
      resource: 'pedido',
      externalId: parsed.data.pedido,
      externalStoreId: parsed.data.loja ?? null,
      deliveryId: notificationDeliveryId(this.traits.identificador_da_entrega, input, body as Record<string, unknown>),
      authenticity,
    };
  }

  async listOrders(access: MarketplaceAccess, request: MarketplacePageRequest & { updatedSince?: Date }): Promise<MarketplacePage<MarketplaceOrder>> {
    this.require('listar_pedidos');
    const query = { ...this.pageQuery(request), ...(request.updatedSince ? { desde: request.updatedSince.toISOString() } : {}) };
    const body = this.parse(page(orderSchema), await this.call(access, 'GET', '/pedidos', { query }));
    return { items: body.itens.map((item) => this.order(item, false)), nextCursor: body.proximo };
  }

  async getOrder(access: MarketplaceAccess, externalId: string, options: { buyer?: 'identificador' | 'fiscal' } = {}): Promise<MarketplaceOrder | null> {
    this.require('obter_pedido');
    const path = `/pedidos/${assertExternalId(externalId)}`;
    let body: unknown;
    try {
      body = await this.call(access, 'GET', path);
    } catch (error) {
      if (error instanceof MarketplaceError && error.code === 'MARKETPLACE_NOT_FOUND') return null;
      throw error;
    }
    return this.order(this.parse(orderSchema, body), options.buyer === 'fiscal');
  }

  async listListings(access: MarketplaceAccess, request: MarketplacePageRequest): Promise<MarketplacePage<MarketplaceListing>> {
    this.require('listar_anuncios');
    const body = this.parse(page(listingSchema), await this.call(access, 'GET', '/anuncios', { query: this.pageQuery(request) }));
    return {
      items: body.itens.map((item) => ({ externalId: item.id, variationId: item.variacao, sku: item.sku, gtin: item.gtin, title: item.titulo, priceCents: this.money(item.preco), quantity: item.estoque })),
      nextCursor: body.proximo,
    };
  }

  async updateStock(access: MarketplaceAccess, input: { listingId: string; variationId: string | null; quantity: number }): Promise<void> {
    this.require('atualizar_estoque');
    const quantidade = assertStockQuantity(input.quantity);
    const variacao = input.variationId === null ? null : assertExternalId(input.variationId);
    await this.call(access, 'PUT', `/anuncios/${assertExternalId(input.listingId)}/estoque`, { body: { variacao, quantidade } });
  }

  async updateOrderStatus(access: MarketplaceAccess, input: { orderId: string; status: 'enviado'; tracking: { code: string; url: string | null } | null }): Promise<void> {
    this.require('informar_envio');
    const rastreio = input.tracking === null ? null : { codigo: input.tracking.code, url: input.tracking.url };
    await this.call(access, 'POST', `/pedidos/${assertExternalId(input.orderId)}/envio`, { body: { situacao: input.status, rastreio } });
  }

  async listPayouts(access: MarketplaceAccess, request: MarketplacePageRequest): Promise<MarketplacePage<MarketplacePayout>> {
    this.require('listar_repasses');
    const body = this.parse(page(payoutSchema), await this.call(access, 'GET', '/repasses', { query: this.pageQuery(request) }));
    return {
      items: body.itens.map((item) => ({
        externalId: item.id, orderExternalId: item.pedido, currency: item.moeda, paidAt: item.pago_em,
        grossCents: this.money(item.bruto, true), feeCents: this.money(item.tarifa, true), shippingCents: this.money(item.frete, true), netCents: this.money(item.liquido, true),
      })),
      nextCursor: body.proximo,
    };
  }

  async healthCheck(access: MarketplaceAccess | null): Promise<ProviderHealth> {
    const startedAt = performance.now();
    const answer = (status: ProviderHealth['status'], message: string, called: boolean): ProviderHealth =>
      ({ status, checkedAt: this.now().toISOString(), latencyMs: called ? Math.round(performance.now() - startedAt) : null, message });
    if (!access) return answer('nao_configurado', 'Pronto, aguardando credencial.', false);
    try {
      this.require('verificar_saude');
      await this.call(access, 'GET', '/saude');
      return answer('ok', 'Loja simulada respondendo.', true);
    } catch (error) {
      if (!(error instanceof MarketplaceError)) return answer('falha', 'Não foi possível verificar a loja.', true);
      if (error.kind === 'not_attempted' && !error.retryable) return answer('nao_configurado', error.message, false);
      return answer(error.kind === 'rate_limited' ? 'degradado' : 'falha', error.message, true);
    }
  }

  private require(name: MarketplaceFunction): void {
    assertCapability(this.profile, name, { allowUnconfirmed: this.allowUnconfirmed });
  }

  private safeId(value: string): boolean {
    try {
      assertExternalId(value);
      return true;
    } catch {
      return false;
    }
  }

  private pageQuery(request: MarketplacePageRequest): Record<string, string> {
    return { ...(request.cursor === null ? {} : { cursor: request.cursor }), limite: String(request.limit ?? 50) };
  }

  private async token(input: Record<string, string>): Promise<MarketplaceGrant> {
    let body: unknown;
    try {
      const { clientId, clientSecret } = MARKETPLACES_SIMULATOR_CREDENTIALS;
      body = await this.call(null, 'POST', '/token', { body: { ...input, client_id: clientId, client_secret: clientSecret } });
    } catch (error) {
      // Código ou renovação recusados (vencido, já usado): repetir não resolve, a pessoa conecta de novo.
      if (error instanceof MarketplaceError && error.kind === 'rejected') throw new MarketplaceError('rejected', 'MARKETPLACE_AUTHORIZATION_REJECTED');
      throw error;
    }
    const token = this.parse(tokenSchema, body);
    return {
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? null,
      expiresAt: token.expires_in == null ? null : new Date(this.now().getTime() + token.expires_in * 1_000),
      refreshExpiresAt: null,
      externalStoreId: token.loja ?? null,
    };
  }

  private async call(access: MarketplaceAccess | null, method: 'GET' | 'POST' | 'PUT', path: string, options: { query?: Record<string, string>; body?: unknown } = {}): Promise<unknown> {
    const url = new URL(`${this.root}${path}`);
    for (const [name, value] of Object.entries(options.query ?? {})) url.searchParams.set(name, value);
    const headers: Record<string, string> = { accept: 'application/json' };
    if (access) headers.authorization = `Bearer ${access.accessToken}`;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const response = await requestMarketplaceJson(url, { method, headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) }, {
      fetch: (target, init) => fetch(target, init), timeoutMs: this.timeoutMs, waitHint: this.traits.espera_do_limite, now: this.now,
    });
    return response.body;
  }

  private parse<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new MarketplaceError('uncertain', 'MARKETPLACE_RESPONSE_INVALID');
    return parsed.data;
  }

  private money(value: unknown, signed = false): number {
    try {
      return moneyToCents(value, this.traits.formato_do_dinheiro, { signed });
    } catch {
      throw new MarketplaceError('uncertain', 'MARKETPLACE_RESPONSE_INVALID');
    }
  }

  /** O que a loja não informou é `null`; valor informado e ilegível é erro, não ausência. */
  private said(value: unknown): number | null {
    return value === undefined || value === null ? null : this.money(value);
  }

  private quantity(value: string | number): number {
    try {
      return parseQuantityMachine(String(value));
    } catch {
      throw new MarketplaceError('uncertain', 'MARKETPLACE_RESPONSE_INVALID');
    }
  }

  private order(raw: z.output<typeof orderSchema>, fiscal: boolean): MarketplaceOrder {
    const { comprador: buyer, quem_pagou: paid } = raw;
    return {
      externalId: raw.id,
      status: raw.situacao,
      paymentStatus: (PAYMENT_STATUS.has(raw.pagamento) ? raw.pagamento : 'desconhecido') as MarketplaceOrder['paymentStatus'],
      shippingStatus: (SHIPPING_STATUS.has(raw.envio) ? raw.envio : 'desconhecido') as MarketplaceOrder['shippingStatus'],
      currency: raw.moeda,
      items: raw.itens.map((item) => ({
        listingId: item.anuncio, variationId: item.variacao, sku: item.sku, title: item.titulo,
        qtyMilli: this.quantity(item.quantidade), unitPriceCents: this.money(item.preco), totalCents: this.money(item.total),
      })),
      shippingCents: this.said(raw.frete),
      discountCents: this.said(raw.desconto),
      totalCents: this.money(raw.total),
      amounts: {
        sellerDiscountCents: this.said(paid.desconto_vendedor), storeDiscountCents: this.said(paid.desconto_loja), buyerShippingCents: this.said(paid.frete_comprador),
        sellerShippingCents: this.said(paid.frete_vendedor), storeShippingCents: this.said(paid.frete_loja), feeCents: this.said(paid.tarifa), feePaidBy: paid.tarifa_paga_por ?? null,
        buyerInterestCents: this.said(paid.juros_comprador), buyerPaidCents: this.said(paid.total_pago),
      },
      createdAt: raw.criado_em,
      updatedAt: raw.alterado_em,
      paidAt: raw.pago_em,
      cancelledAt: raw.cancelado_em,
      buyer: buyer && {
        externalId: buyer.id,
        fiscal: fiscal ? {
          name: buyer.nome,
          document: buyer.documento === null ? null : buyer.documento.replace(/[^0-9A-Za-z]/gu, '').toUpperCase(),
          address: buyer.endereco && {
            street: buyer.endereco.rua, number: buyer.endereco.numero, complement: buyer.endereco.complemento, district: buyer.endereco.bairro,
            city: buyer.endereco.cidade, uf: buyer.endereco.uf, postalCode: buyer.endereco.cep,
          },
        } : null,
      },
    };
  }
}
