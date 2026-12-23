/**
 * F7-A6 (REQ-F7-039; decisões 13 a 16 e 19; ADR-0011 §4.4): o contrato das lojas (Mercado Livre, Shopee, Nuvemshop, Tray,
 * Shopify, Loja Integrada e Hotmart).
 *
 * Aqui fica só o que TODAS têm. O que uma loja tem e outra não é dado declarado em `capabilities.ts`, com a página oficial e a
 * data; quem usa pergunta ao perfil (`provider.profile`), nunca compara o nome da loja.
 *
 * Regras que todo adaptador cumpre (bateria em `tests/marketplace-provider.contract.ts`):
 *  - dinheiro em centavos inteiros e quantidade em milésimos, já convertidos na fronteira pelo formato que a loja declara;
 *  - aviso é só sinal: `verifyNotification` devolve QUAL registro olhar; valor e situação vêm da consulta autenticada;
 *  - o que a loja NÃO informou é `null`; zero é só o que ela disse que é zero (R-F7-50);
 *  - toda falha é um `MarketplaceError`, que diz se a loja pode ter recebido o pedido;
 *  - nenhum erro leva token, segredo, dado do comprador ou texto da loja;
 *  - dado pessoal: por padrão só o identificador do comprador. Nome, documento e endereço (o que a nota pede) só com
 *    `{ buyer: 'fiscal' }`. E-mail, telefone e nascimento nunca saem do adaptador.
 *
 * Nome de comprador, título de produto e rastreio são texto de fora: dado, nunca ordem (fronteira da A4 antes de ir à IA).
 */
import type { ProviderHealth } from '../integrations/provider-health.types.js';
import type { MarketplaceProfile } from './capabilities.js';

export const MARKETPLACE_IDS = ['mercado_livre', 'shopee', 'nuvemshop', 'tray', 'shopify', 'loja_integrada', 'hotmart'] as const;
export type MarketplaceId = (typeof MARKETPLACE_IDS)[number];

/* ------------------------------------------------------------------------------------------------
 * Falhas
 * ---------------------------------------------------------------------------------------------- */

/**
 *  - `not_attempted`: nada chegou à loja (configuração, função não confirmada, conexão recusada);
 *  - `rejected`: a loja respondeu que não (nada mudou lá);
 *  - `rate_limited`: limite atingido (nada mudou lá); `retryAfterMs` é a espera que ELA pediu, ou `null` se não informou;
 *  - `uncertain`: sem resposta, resposta cortada ou 5xx. Pode ter valido: numa escrita, confira antes de repetir.
 */
export type MarketplaceFailureKind = 'not_attempted' | 'rejected' | 'rate_limited' | 'uncertain';

const MESSAGES = {
  MARKETPLACE_CAPABILITY_UNCONFIRMED: 'Esta função ainda não foi confirmada na documentação oficial da loja.',
  MARKETPLACE_CAPABILITY_NOT_APPLICABLE: 'Esta loja não tem esta função.',
  MARKETPLACE_CONNECTION_REQUIRED: 'Conecte a loja em Integrações para continuar.',
  MARKETPLACE_AUTHORIZATION_REJECTED: 'A loja recusou a autorização. Conecte a loja de novo em Integrações.',
  MARKETPLACE_TOKEN_REJECTED: 'A autorização da loja venceu ou foi revogada.',
  MARKETPLACE_PERMISSION_DENIED: 'A autorização da loja não permite esta operação. Conecte de novo com as permissões pedidas.',
  MARKETPLACE_NOT_FOUND: 'A loja não encontrou o registro.',
  MARKETPLACE_REJECTED: 'A loja recusou o pedido.',
  MARKETPLACE_RATE_LIMITED: 'A loja pediu para esperar antes de continuar.',
  MARKETPLACE_UNREACHABLE: 'Não foi possível conectar à loja.',
  MARKETPLACE_TIMEOUT: 'A loja demorou demais para responder.',
  MARKETPLACE_UNAVAILABLE: 'A loja não respondeu como esperado. O resultado não é conhecido.',
  MARKETPLACE_RESPONSE_INVALID: 'A loja respondeu num formato inesperado.',
  MARKETPLACE_NOTIFICATION_INVALID: 'Aviso da loja recusado: a assinatura ou o formato não confere.',
  MARKETPLACE_ID_INVALID: 'Identificador da loja fora do formato.',
  MARKETPLACE_QUANTITY_INVALID: 'Estoque fora do formato: use um número inteiro de unidades, zero ou maior.',
} as const;
export type MarketplaceErrorCode = keyof typeof MESSAGES;

export interface MarketplaceErrorOptions {
  /** Só em `rate_limited`: espera pedida pela loja, em ms. */
  retryAfterMs?: number | null;
  /** Só muda `not_attempted`: `true` quando a loja estava fora do ar; `false` (padrão) quando falta configuração. */
  retryable?: boolean;
}

/** O texto é sempre o desta lista; a resposta da loja nunca entra no erro. */
export class MarketplaceError extends Error {
  readonly retryAfterMs: number | null;
  readonly retryable: boolean;

  constructor(readonly kind: MarketplaceFailureKind, readonly code: MarketplaceErrorCode, options: MarketplaceErrorOptions = {}) {
    super(MESSAGES[code]);
    this.name = 'MarketplaceError';
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.retryable = kind === 'rate_limited' || kind === 'uncertain' || (kind === 'not_attempted' && options.retryable === true);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Autorização
 * ---------------------------------------------------------------------------------------------- */

/** Guardado só pelo cofre cifrado da empresa (`grantToCredentialSet` + `IntegrationCredentialCrypto`). */
export interface MarketplaceGrant {
  accessToken: string;
  /** `null`: a loja não dá token de renovação. */
  refreshToken: string | null;
  /** Calculado do prazo que veio NA RESPOSTA; `null` = não vence. */
  expiresAt: Date | null;
  refreshExpiresAt: Date | null;
  externalStoreId: string | null;
}

export type MarketplaceAuthorizationInput =
  | { kind: 'codigo'; code: string; redirectUri: string }
  /** Loja que autoriza pela credencial do próprio aplicativo, sem a pessoa voltar com um código. */
  | { kind: 'credencial_do_app' };

export interface MarketplaceAccess {
  accessToken: string;
  externalStoreId: string | null;
}

/* ------------------------------------------------------------------------------------------------
 * Aviso
 * ---------------------------------------------------------------------------------------------- */

export interface MarketplaceNotificationInput {
  /** Os bytes recebidos, antes de qualquer leitura de JSON: é sobre eles que a loja assina. */
  rawBody: Buffer;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  secret: string;
}

/** De propósito sem valor nem situação: quem recebe só pode consultar o registro (decisão 13). */
export interface MarketplaceNotificationSignal {
  resource: 'pedido' | 'outro';
  externalId: string;
  externalStoreId: string | null;
  /**
   * Igual nas repetições da MESMA entrega. `null` quando a loja não manda identificador: não troque por resumo do corpo,
   * porque duas mudanças seguidas do mesmo pedido têm corpo igual e a segunda se perderia. Junte por pedido, na fila.
   */
  deliveryId: string | null;
  /** `segredo_fixo` prova só que quem mandou conhece o segredo; `nenhuma`, nada. Os três exigem a consulta. */
  authenticity: 'assinatura' | 'segredo_fixo' | 'nenhuma';
}

/* ------------------------------------------------------------------------------------------------
 * Pedido, anúncio e repasse
 * ---------------------------------------------------------------------------------------------- */

export interface MarketplaceBuyerFiscal {
  name: string;
  /** CPF ou CNPJ só com dígitos (e letras do CNPJ novo); `null` quando a loja não informa. */
  document: string | null;
  address: {
    street: string; number: string | null; complement: string | null; district: string | null; city: string; uf: string; postalCode: string;
  } | null;
}

export interface MarketplaceOrderItem {
  /** Anúncio e variação na loja: a chave da correspondência com o produto do DZ23. */
  listingId: string | null;
  variationId: string | null;
  sku: string | null;
  title: string;
  qtyMilli: number;
  unitPriceCents: number;
  totalCents: number;
}

/**
 * F7-B4 (R-F7-50): quem pagou o quê, em centavos. `null` = a loja NÃO informou; `0` = a loja disse que é zero. Nunca troque um pelo outro: com
 * desconto, frete ou tarifa sem quem pagou, o pedido espera uma pessoa em vez de virar venda com valor errado.
 */
export interface MarketplaceOrderAmounts {
  /** As duas partes do desconto somam `discountCents`. */
  sellerDiscountCents: number | null;
  storeDiscountCents: number | null;
  /** As três partes do frete somam `shippingCents`. */
  buyerShippingCents: number | null;
  sellerShippingCents: number | null;
  storeShippingCents: number | null;
  /** Tarifa da loja sobre a venda. Muitas lojas só a informam depois. */
  feeCents: number | null;
  feePaidBy: 'vendedor' | 'comprador' | null;
  /** Juros que o comprador pagou por parcelar. Fora do `totalCents`. */
  buyerInterestCents: number | null;
  /** O que o comprador pagou: total, juros e a tarifa, se foi dele. */
  buyerPaidCents: number | null;
}
/** Os valores do pedido que a loja pode não informar. A bateria do contrato confere um por um. */
export const ORDER_AMOUNT_FIELDS = [
  'shippingCents', 'discountCents', 'sellerDiscountCents', 'storeDiscountCents', 'buyerShippingCents', 'sellerShippingCents', 'storeShippingCents', 'feeCents', 'feePaidBy', 'buyerInterestCents', 'buyerPaidCents',
] as const satisfies ReadonlyArray<keyof MarketplaceOrderAmounts | 'shippingCents' | 'discountCents'>;
export type OrderAmountField = (typeof ORDER_AMOUNT_FIELDS)[number];

export interface MarketplaceOrder {
  externalId: string;
  status: 'aberto' | 'concluido' | 'cancelado';
  /** `desconhecido`: situação que o adaptador não conhece. Nunca trate como pago. */
  paymentStatus: 'pendente' | 'pago' | 'parcialmente_pago' | 'estornado' | 'parcialmente_estornado' | 'contestado' | 'desconhecido';
  shippingStatus: 'pendente' | 'enviado' | 'entregue' | 'nao_se_aplica' | 'desconhecido';
  /** ISO 4217. Fora de BRL, quem importa manda para atenção: não há conversão aqui. */
  currency: string;
  items: MarketplaceOrderItem[];
  /** Frete e desconto inteiros, sem importar quem pagou; `null` = a loja não informou. */
  shippingCents: number | null;
  discountCents: number | null;
  /** O total informado PELA LOJA: itens − desconto + frete pago pelo comprador. Quem importa confere contra a soma. */
  totalCents: number;
  amounts: MarketplaceOrderAmounts;
  createdAt: Date;
  updatedAt: Date;
  paidAt: Date | null;
  cancelledAt: Date | null;
  buyer: { externalId: string; fiscal: MarketplaceBuyerFiscal | null } | null;
}

export interface MarketplaceListing {
  externalId: string;
  variationId: string | null;
  sku: string | null;
  gtin: string | null;
  title: string;
  priceCents: number;
  quantity: number | null;
}

/** Valores com sinal: estorno e contestação vêm negativos. */
export interface MarketplacePayout {
  externalId: string;
  orderExternalId: string | null;
  currency: string;
  grossCents: number;
  feeCents: number;
  shippingCents: number;
  netCents: number;
  paidAt: Date;
}

export interface MarketplacePageRequest {
  /** O `nextCursor` da última página lida. Depois de uma queda, repita o mesmo cursor. */
  cursor: string | null;
  limit?: number;
}

/** Um registro que muda durante a leitura pode vir de novo; nenhum pode faltar. Quem lê fica com o último. */
export interface MarketplacePage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface MarketplaceProvider {
  readonly store: MarketplaceId;
  readonly simulated: boolean;
  readonly profile: MarketplaceProfile;
  authorizeUrl(input: { redirectUri: string; state: string }): string;
  exchangeAuthorization(input: MarketplaceAuthorizationInput): Promise<MarketplaceGrant>;
  /**
   * Trate como ESCRITA: em várias lojas o token de renovação vale uma vez. Uma renovação por loja de cada vez, gravando o
   * resultado antes de usar (C6). `refreshToken: null` = loja que emite outro token pela credencial do aplicativo.
   */
  refreshAuthorization(input: { refreshToken: string | null }): Promise<MarketplaceGrant>;
  verifyNotification(input: MarketplaceNotificationInput): MarketplaceNotificationSignal;
  listOrders(access: MarketplaceAccess, request: MarketplacePageRequest & { updatedSince?: Date }): Promise<MarketplacePage<MarketplaceOrder>>;
  /** `null` = a loja não tem esse pedido. */
  getOrder(access: MarketplaceAccess, externalId: string, options?: { buyer?: 'identificador' | 'fiscal' }): Promise<MarketplaceOrder | null>;
  listListings(access: MarketplaceAccess, request: MarketplacePageRequest): Promise<MarketplacePage<MarketplaceListing>>;
  /** Estoque ABSOLUTO em unidades inteiras (decisão 15: já com a reserva descontada e arredondado para baixo). */
  updateStock(access: MarketplaceAccess, input: { listingId: string; variationId: string | null; quantity: number }): Promise<void>;
  updateOrderStatus(access: MarketplaceAccess, input: { orderId: string; status: 'enviado'; tracking: { code: string; url: string | null } | null }): Promise<void>;
  listPayouts(access: MarketplaceAccess, request: MarketplacePageRequest): Promise<MarketplacePage<MarketplacePayout>>;
  /** Nunca lança; sem custo e sem dado de cliente. `null` = sem credencial. */
  healthCheck(access: MarketplaceAccess | null): Promise<ProviderHealth>;
}

const EXTERNAL_ID = /^(?!\.{1,2}$)[A-Za-z0-9._:~-]{1,200}$/u;

/** Identificador que vai para o caminho da chamada. Barra, `?`, espaço e `..` são recusados: vêm de aviso ou de resposta. */
export function assertExternalId(value: unknown): string {
  if (typeof value !== 'string' || !EXTERNAL_ID.test(value)) throw new MarketplaceError('not_attempted', 'MARKETPLACE_ID_INVALID');
  return value;
}

export function assertStockQuantity(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 999_999_999) throw new MarketplaceError('not_attempted', 'MARKETPLACE_QUANTITY_INVALID');
  return value;
}
