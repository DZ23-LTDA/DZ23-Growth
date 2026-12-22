/**
 * F7-A6 (REQ-F7-039; brief F7, "Leia antes" item 5): o que cada loja tem, com a página oficial e a data em que foi conferida.
 *
 *  - `sim`: lido na página oficial ABERTA. Só isto a tela oferece e o código chama;
 *  - `nao_se_aplica`: a loja não tem;
 *  - `a_confirmar`: a página não abriu, só apareceu em trecho de busca ou não diz. O código recusa.
 *
 * Diferença entre lojas é dado desta tabela. Para mudar um item: abra a página, atualize `source` e só então o estado. O
 * limite de chamadas de cada loja não está aqui de propósito: vem da resposta dela (decisão 19).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

import { MarketplaceError, type MarketplaceId, type MarketplaceNotificationInput, type MarketplaceNotificationSignal } from './marketplace.port.js';

import type { RateLimitHint } from './backoff.js';
import type { MarketplaceMoneyFormat } from './decimal-money.js';

export const MARKETPLACE_FUNCTIONS = [
  'montar_autorizacao', 'obter_token', 'renovar_token', 'conferir_aviso', 'listar_pedidos', 'obter_pedido', 'listar_anuncios',
  'atualizar_estoque', 'informar_envio', 'listar_repasses', 'verificar_saude',
] as const;
export type MarketplaceFunction = (typeof MARKETPLACE_FUNCTIONS)[number];

export const MARKETPLACE_TRAITS = [
  'validade_do_token', 'token_de_renovacao', 'autenticidade_do_aviso', 'identificador_da_entrega', 'prazo_de_resposta_ms',
  'formato_do_dinheiro', 'espera_do_limite', 'versao_da_api',
] as const;

export type NotificationAuthenticity =
  /** Resumo HMAC-SHA256 do corpo cru com o segredo. */
  | { scheme: 'hmac_sha256_hex' | 'hmac_sha256_base64'; header: string }
  /** O mesmo segredo em todo aviso: não prova que o corpo está intacto. */
  | { scheme: 'segredo_fixo'; header: string; prefix?: string }
  | { scheme: 'nenhuma' };

export interface MarketplaceTraitValues {
  validade_do_token: 'vence' | 'nao_vence';
  /** `troca_ao_usar`: o anterior vale até o novo ser usado. `nova_emissao`: sem token de renovação, emite outro. */
  token_de_renovacao: 'uso_unico' | 'troca_ao_usar' | 'nova_emissao';
  autenticidade_do_aviso: NotificationAuthenticity;
  identificador_da_entrega: { in: 'cabecalho'; name: string } | { in: 'corpo'; field: string } | { in: 'nenhum' };
  /** Tempo que a loja espera a resposta do aviso. */
  prazo_de_resposta_ms: number;
  formato_do_dinheiro: MarketplaceMoneyFormat;
  espera_do_limite: RateLimitHint;
  versao_da_api: string;
}

export type CapabilityState = 'sim' | 'nao_se_aplica' | 'a_confirmar';

export interface CapabilitySource {
  url: string;
  checkedAt: string;
  /** `lida`: página aberta. `trecho`: só a busca mostrou. `nao_abriu`: nada foi visto. */
  reading: 'lida' | 'trecho' | 'nao_abriu';
}

export interface Capability {
  readonly state: CapabilityState;
  readonly source: Readonly<CapabilitySource>;
  readonly note?: string;
}
export type TraitCapability<T> = Capability & { readonly value?: T };

export interface MarketplaceProfile {
  readonly store: MarketplaceId;
  readonly displayName: string;
  readonly functions: Readonly<Record<MarketplaceFunction, Capability>>;
  readonly traits: { readonly [K in keyof MarketplaceTraitValues]: TraitCapability<MarketplaceTraitValues[K]> };
}

/* ------------------------------------------------------------------------------------------------
 * A tabela
 * ---------------------------------------------------------------------------------------------- */

const CHECKED_AT = '2026-12-22';
const read = (url: string): CapabilitySource => ({ url, checkedAt: CHECKED_AT, reading: 'lida' });
const yes = (source: CapabilitySource, note?: string): Capability => ({ state: 'sim', source, ...(note ? { note } : {}) });
const has = <T>(source: CapabilitySource, value: T, note?: string): TraitCapability<T> => ({ state: 'sim', source, value, ...(note ? { note } : {}) });
const no = (source: CapabilitySource, note: string): Capability => ({ state: 'nao_se_aplica', source, note });
const confirm = (source: CapabilitySource, note: string): Capability => ({ state: 'a_confirmar', source, note });

/** Loja sem documentação lida: tudo `a_confirmar`, com a mesma explicação. */
function unread(store: MarketplaceId, displayName: string, source: CapabilitySource, note: string, notes: Partial<Record<string, Capability>> = {}): MarketplaceProfile {
  const fill = (names: readonly string[]) => Object.fromEntries(names.map((name) => [name, notes[name] ?? confirm(source, note)]));
  return { store, displayName, functions: fill(MARKETPLACE_FUNCTIONS) as MarketplaceProfile['functions'], traits: fill(MARKETPLACE_TRAITS) as MarketplaceProfile['traits'] };
}

const ML = 'https://developers.mercadolivre.com.br';
const excerpt = (path: string): CapabilitySource => ({ url: `${ML}${path}`, checkedAt: CHECKED_AT, reading: 'trecho' });
const mercadoLivre = unread('mercado_livre', 'Mercado Livre', excerpt('/pt_br/autenticacao-e-autorizacao'),
  'O site oficial recusou a abertura (403). Confirmar com a página aberta na conta de desenvolvedor (PEND-103).', {
    validade_do_token: confirm(excerpt('/en_us/authentication-and-authorization'), 'Trecho: o token vence; o prazo aparece com 3 h e 6 h. Usar sempre o prazo da resposta.'),
    token_de_renovacao: confirm(excerpt('/en_us/authentication-and-authorization'), 'Trecho: o token de renovação vale uma vez e só o último emitido é aceito.'),
    conferir_aviso: confirm(excerpt('/pt_br/produto-receba-notificacoes'), 'Trecho: avisos perdidos ficam 2 dias em missed_feeds. Assinatura e prazo de resposta não apareceram.'),
    espera_do_limite: confirm(excerpt('/en_us/authentication-and-authorization'), 'Trecho do portal: respeitar o Retry-After no 429. O limite por função não apareceu.'),
    atualizar_estoque: confirm(excerpt('/en_us/products-sync-listings'), 'Trecho: conta com vários depósitos pode responder 200 sem mudar o estoque. Conferir antes de ligar.'),
    informar_envio: confirm(excerpt('/pt_br/status-de-pedidos-rastreamento'), 'Trecho: seller_notifications do envio. Depende do tipo de envio da venda.'),
  });

const shopee = unread('shopee', 'Shopee', { url: 'https://open.shopee.com/documents', checkedAt: CHECKED_AT, reading: 'nao_abriu' },
  'A documentação oficial exige conta de desenvolvedor (PEND-104). Nada foi copiado de terceiros.', {
    token_de_renovacao: confirm({ url: 'https://seller.shopee.com.br/edu/article/15334/autorizacao-de-loja-ao-app-open-api', checkedAt: CHECKED_AT, reading: 'trecho' },
      'Trecho da central do vendedor (página antiga, abriu sem o texto): o token de renovação vale uma vez.'),
  });

const NS = 'https://tiendanube.github.io/api-documentation';
const nuvemshop: MarketplaceProfile = {
  store: 'nuvemshop',
  displayName: 'Nuvemshop',
  functions: {
    montar_autorizacao: yes(read(`${NS}/authentication`), 'O código vale 5 minutos.'),
    obter_token: yes(read(`${NS}/authentication`)),
    renovar_token: no(read(`${NS}/authentication`), 'O token não vence: para de valer quando outro é emitido ou o aplicativo é desinstalado.'),
    conferir_aviso: yes(read(`${NS}/resources/webhook`), 'Pode repetir e chegar fora de ordem.'),
    listar_pedidos: yes(read(`${NS}/resources/order`), 'updated_at_min; no máximo 10.000 registros por consulta: dividir o período.'),
    obter_pedido: yes(read(`${NS}/resources/order`)),
    listar_anuncios: yes(read(`${NS}/resources/product`), 'A página não cita código de barras.'),
    atualizar_estoque: yes(read(`${NS}/resources/product`), 'Com vários locais, o estoque é por local (inventory_levels).'),
    informar_envio: yes(read(`${NS}/resources/fulfillment-order`), 'É por ordem de envio, não pelo pedido.'),
    listar_repasses: confirm(read(`${NS}/resources/order`), 'A página do pedido não traz repasse; o recurso de transações não foi lido.'),
    verificar_saude: yes(read(`${NS}/resources/product`), 'Leitura de um produto; sem dado de cliente.'),
  },
  traits: {
    validade_do_token: has(read(`${NS}/authentication`), 'nao_vence'),
    token_de_renovacao: no(read(`${NS}/authentication`), 'Não há token de renovação.'),
    autenticidade_do_aviso: has(read(`${NS}/resources/webhook`), { scheme: 'hmac_sha256_hex', header: 'x-linkedstore-hmac-sha256' },
      'O hexadecimal vem do exemplo oficial (hash_hmac do PHP); o texto não diz a codificação.'),
    identificador_da_entrega: has(read(`${NS}/resources/webhook`), { in: 'nenhum' }, 'O corpo traz só loja, evento e id: igual em duas mudanças seguidas.'),
    prazo_de_resposta_ms: has(read(`${NS}/resources/webhook`), 3_000),
    formato_do_dinheiro: has(read(`${NS}/resources/order`), 'texto_decimal'),
    espera_do_limite: has(read(`${NS}/intro`), { in: 'cabecalho', name: 'x-rate-limit-reset', unit: 'ms' }),
    versao_da_api: has(read(`${NS}/intro`), '2025-03'),
  },
};

const TRAY = 'https://developers.tray.com.br/';
const TRAY_PARTNERS = 'https://partners.tray.com.br/loja-de-aplicativos/autorizacao-e-autenticacao/chaves-de-acesso';
const tray: MarketplaceProfile = {
  store: 'tray',
  displayName: 'Tray',
  functions: {
    montar_autorizacao: confirm(read(TRAY_PARTNERS), 'A página se contradiz: a tabela pede consumer_secret no endereço e o exemplo usa consumer_key. Perguntar à área de parcerias (PEND-106).'),
    obter_token: yes(read(TRAY)),
    renovar_token: yes(read(TRAY), 'O token de renovação vai no endereço da chamada: o endereço nunca pode ir para log.'),
    conferir_aviso: yes(read(TRAY), 'A loja não assina o aviso: qualquer um pode mandar. Só serve para consultar o pedido, com limite por conexão.'),
    listar_pedidos: yes(read(TRAY), 'O filtro de alteração é por DIA (aaaa-mm-dd), não por hora: reler o dia inteiro.'),
    obter_pedido: yes(read(TRAY)),
    listar_anuncios: yes(read(TRAY)),
    atualizar_estoque: yes(read(TRAY)),
    informar_envio: yes(read(TRAY), 'sending_code, sending_date e tracking_url no pedido.'),
    listar_repasses: confirm(read(TRAY), 'As partes lidas da referência não citam repasse.'),
    verificar_saude: yes(read(TRAY), 'Leitura de um produto; sem dado de cliente.'),
  },
  traits: {
    validade_do_token: has(read(TRAY), 'vence', 'A data vem em date_expiration_access_token; o fuso não é informado.'),
    token_de_renovacao: confirm(read(TRAY), 'A página não diz se o token de renovação vale uma vez ou várias.'),
    autenticidade_do_aviso: has(read(TRAY), { scheme: 'nenhuma' }, 'A seção de avisos não cita assinatura.'),
    identificador_da_entrega: has(read(TRAY), { in: 'nenhum' }),
    prazo_de_resposta_ms: confirm(read(TRAY), 'A página fala em repetir depois de cerca de meia hora, mas não diz o prazo da resposta.'),
    formato_do_dinheiro: has(read(TRAY), 'texto_decimal'),
    espera_do_limite: confirm(read(TRAY), 'Há limite por minuto e por dia, mas a página não diz como a espera é informada.'),
    versao_da_api: no(read(TRAY), 'O endereço da API não leva versão.'),
  },
};

const SHOPIFY = 'https://shopify.dev/docs';
const SHOPIFY_TOKENS = `${SHOPIFY}/apps/build/authentication-authorization/access-tokens`;
const SHOPIFY_WEBHOOK = read(`${SHOPIFY}/apps/build/webhooks/subscribe/https`);
const shopify: MarketplaceProfile = {
  store: 'shopify',
  displayName: 'Shopify',
  functions: {
    montar_autorizacao: yes(read(`${SHOPIFY_TOKENS}/authorization-code-grant`), 'Conferir também o hmac do retorno e o formato do endereço *.myshopify.com.'),
    obter_token: yes(read(`${SHOPIFY_TOKENS}/authorization-code-grant`), 'Aplicativo criado desde 01/12/2026 tem de pedir token que vence (expiring=1).'),
    renovar_token: yes(read(`${SHOPIFY_TOKENS}/offline-access-tokens`)),
    conferir_aviso: yes(SHOPIFY_WEBHOOK),
    listar_pedidos: yes(read(`${SHOPIFY}/api/admin-graphql/latest/queries/orders`), 'Só os últimos 60 dias sem a permissão read_all_orders.'),
    obter_pedido: yes(read(`${SHOPIFY}/api/admin-graphql/latest/queries/order`), 'Exige acesso a dado protegido de cliente.'),
    listar_anuncios: yes(read(`${SHOPIFY}/api/admin-graphql/latest/queries/products`)),
    atualizar_estoque: yes(read(`${SHOPIFY}/api/admin-graphql/latest/mutations/inventorySetQuantities`), 'Desde 2026-07 exige chave de idempotência e a quantidade anterior (ou null).'),
    informar_envio: yes(read(`${SHOPIFY}/api/admin-graphql/latest/mutations/fulfillmentCreate`), 'É por ordem de envio, não pelo pedido.'),
    listar_repasses: confirm(read(`${SHOPIFY}/api/admin-graphql/latest/objects/ShopifyPaymentsPayout`), 'Só existe com Shopify Payments; a página não diz se vale no Brasil.'),
    verificar_saude: yes(read(`${SHOPIFY}/api/admin-graphql/latest/queries/products`), 'Leitura de um produto; sem dado de cliente.'),
  },
  traits: {
    validade_do_token: has(read(`${SHOPIFY_TOKENS}/offline-access-tokens`), 'vence', 'Usar o expires_in da resposta.'),
    token_de_renovacao: has(read(`${SHOPIFY_TOKENS}/offline-access-tokens`), 'troca_ao_usar'),
    autenticidade_do_aviso: has(SHOPIFY_WEBHOOK, { scheme: 'hmac_sha256_base64', header: 'x-shopify-hmac-sha256' }),
    identificador_da_entrega: has(SHOPIFY_WEBHOOK, { in: 'cabecalho', name: 'x-shopify-webhook-id' }),
    prazo_de_resposta_ms: has(SHOPIFY_WEBHOOK, 5_000),
    formato_do_dinheiro: has(read(`${SHOPIFY}/api/admin-graphql/latest/queries/orders`), 'texto_decimal'),
    espera_do_limite: has(read(`${SHOPIFY}/apps/build/apis/graphql-admin/rate-limits`), { in: 'corpo' }, 'Custo e reposição em extensions.cost.throttleStatus.'),
    versao_da_api: has(read(`${SHOPIFY}/api/usage/versioning`), '2026-10', 'Última estável; aceita até 16/10/2027. A 2027-01 ainda é candidata.'),
  },
};

const LI = read('https://api-docs.lojaintegrada.com.br/');
const LI_KEY = 'O acesso é por chave fixa da loja, sem fluxo de autorização.';
const lojaIntegrada: MarketplaceProfile = {
  store: 'loja_integrada',
  displayName: 'Loja Integrada',
  functions: {
    montar_autorizacao: no(LI, LI_KEY),
    obter_token: no(LI, LI_KEY),
    renovar_token: no(LI, LI_KEY),
    conferir_aviso: yes(LI, 'Avisa muitas vezes o mesmo pedido.'),
    listar_pedidos: yes(LI, 'since_atualizado; até 50 por página, por posição (offset). As datas vêm sem fuso.'),
    obter_pedido: yes(LI),
    listar_anuncios: yes(LI),
    atualizar_estoque: yes(LI),
    informar_envio: yes(LI, 'Duas chamadas: a situação do pedido e o código de rastreio do envio.'),
    listar_repasses: confirm(LI, 'A referência não tem repasse nas funções lidas.'),
    verificar_saude: yes(LI, 'Lista de situações; sem dado de cliente.'),
  },
  traits: {
    validade_do_token: has(LI, 'nao_vence', 'A chave de integrador é presa ao IP cadastrado.'),
    token_de_renovacao: no(LI, 'Não há token de renovação.'),
    autenticidade_do_aviso: has(LI, { scheme: 'segredo_fixo', header: 'authorization', prefix: 'Bearer ' }, 'O token é escolhido por nós no cadastro do aviso.'),
    identificador_da_entrega: has(LI, { in: 'nenhum' }),
    prazo_de_resposta_ms: confirm(LI, 'A referência não diz o prazo da resposta nem quantas vezes repete.'),
    formato_do_dinheiro: has(LI, 'texto_decimal', 'No aviso os valores vêm como número, mas o aviso não é usado.'),
    espera_do_limite: has(LI, { in: 'nenhum' }, 'O 429 traz só o código do limite atingido.'),
    versao_da_api: has(LI, 'v1'),
  },
};

const HOTMART = 'https://developers.hotmart.com/docs/pt-BR';
const HOTMART_AUTH = read(`${HOTMART}/start/app-auth/`);
const HOTMART_SALES = read(`${HOTMART}/v1/sales/sales-history/`);
const HOTMART_WEBHOOK = read(`${HOTMART}/2.0.0/webhook/purchase-webhook/`);
const hotmart: MarketplaceProfile = {
  store: 'hotmart',
  displayName: 'Hotmart',
  functions: {
    montar_autorizacao: no(HOTMART_AUTH, 'A própria empresa gera a credencial no painel da Hotmart.'),
    obter_token: yes(HOTMART_AUTH, 'A credencial de teste e a de produção são diferentes e não se convertem.'),
    renovar_token: yes(HOTMART_AUTH, 'Emite outro token com a mesma credencial.'),
    conferir_aviso: yes(HOTMART_WEBHOOK, 'O HOTTOK é o mesmo em todo aviso: nunca basta (R-F7-11).'),
    listar_pedidos: yes(HOTMART_SALES, 'Sem filtro de situação só devolve APPROVED e COMPLETE: pedir todas, senão reembolso e cancelamento somem.'),
    obter_pedido: yes(HOTMART_SALES, 'Pelo filtro transaction. Traz o preço da oferta; o total pago com juros não está nesta consulta.'),
    listar_anuncios: confirm(HOTMART_SALES, 'O menu cita "Obter Produtos", mas a página não foi lida.'),
    atualizar_estoque: no(HOTMART_SALES, 'Produto digital: não há função de estoque na referência.'),
    informar_envio: confirm(HOTMART_WEBHOOK, 'Existe produto físico na Hotmart, mas nenhuma função de envio foi achada na referência.'),
    listar_repasses: confirm(read(`${HOTMART}/v1/sales/sales-commissions/`), 'A consulta de comissões é por venda, não por repasse. Confirmar se serve para a baixa.'),
    verificar_saude: yes(HOTMART_AUTH, 'Emissão do token; sem dado de cliente.'),
  },
  traits: {
    validade_do_token: has(HOTMART_AUTH, 'vence', 'Usar o expires_in da resposta.'),
    token_de_renovacao: has(HOTMART_AUTH, 'nova_emissao'),
    autenticidade_do_aviso: has(HOTMART_WEBHOOK, { scheme: 'segredo_fixo', header: 'x-hotmart-hottok' }),
    identificador_da_entrega: has(HOTMART_WEBHOOK, { in: 'corpo', field: 'id' }),
    prazo_de_resposta_ms: confirm(HOTMART_WEBHOOK, 'A página que descreve o uso dos avisos não abriu.'),
    formato_do_dinheiro: has(HOTMART_SALES, 'numero_decimal', 'A moeda pode não ser o real.'),
    espera_do_limite: confirm(read(`${HOTMART}/start/rate-limit/`), 'O cabeçalho RateLimit-Reset existe, mas a página não diz a unidade.'),
    versao_da_api: has(HOTMART_SALES, 'v1'),
  },
};

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

const PROFILES: Readonly<Record<MarketplaceId, MarketplaceProfile>> = deepFreeze({
  mercado_livre: mercadoLivre, shopee, nuvemshop, tray, shopify, loja_integrada: lojaIntegrada, hotmart,
});

/* ------------------------------------------------------------------------------------------------
 * Uso
 * ---------------------------------------------------------------------------------------------- */

export function marketplaceProfile(store: MarketplaceId): MarketplaceProfile {
  return PROFILES[store];
}

/** O que a tela pode oferecer. */
export function offeredFunctions(store: MarketplaceId): MarketplaceFunction[] {
  return MARKETPLACE_FUNCTIONS.filter((name) => PROFILES[store].functions[name].state === 'sim');
}

/**
 * Primeira linha de toda função do adaptador: recusa antes de qualquer chamada. `allowUnconfirmed` existe só para o
 * simulador exercitar o que ainda não foi lido na fonte; adaptador real nunca passa.
 */
export function assertCapability(profile: MarketplaceProfile, name: MarketplaceFunction, options: { allowUnconfirmed?: boolean } = {}): void {
  const { state } = profile.functions[name];
  if (state === 'nao_se_aplica') throw new MarketplaceError('not_attempted', 'MARKETPLACE_CAPABILITY_NOT_APPLICABLE');
  if (state === 'a_confirmar' && options.allowUnconfirmed !== true) throw new MarketplaceError('not_attempted', 'MARKETPLACE_CAPABILITY_UNCONFIRMED');
}

function header(headers: MarketplaceNotificationInput['headers'], name: string): string | null {
  const value = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  // Cabeçalho repetido é ambíguo: recusado.
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Tempo constante também quando os tamanhos diferem: compara o resumo dos dois. */
function sameText(a: string, b: string): boolean {
  const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** Confere o aviso pelo que a loja declara, no corpo cru. Quem não confere, ou não tem segredo gravado, não passa. */
export function checkNotificationAuthenticity(rule: NotificationAuthenticity, input: MarketplaceNotificationInput): MarketplaceNotificationSignal['authenticity'] {
  if (rule.scheme === 'nenhuma') return 'nenhuma';
  if (input.secret === '') throw new MarketplaceError('not_attempted', 'MARKETPLACE_CONNECTION_REQUIRED');
  const received = header(input.headers, rule.header);
  const expected = rule.scheme === 'segredo_fixo'
    ? `${rule.prefix ?? ''}${input.secret}`
    : createHmac('sha256', input.secret).update(input.rawBody).digest(rule.scheme === 'hmac_sha256_hex' ? 'hex' : 'base64');
  if (received === null || !sameText(received, expected)) throw new MarketplaceError('rejected', 'MARKETPLACE_NOTIFICATION_INVALID');
  return rule.scheme === 'segredo_fixo' ? 'segredo_fixo' : 'assinatura';
}

/** Identificador da entrega, se a loja manda. Nunca é trocado por resumo do corpo (ver `MarketplaceNotificationSignal`). */
export function notificationDeliveryId(rule: MarketplaceTraitValues['identificador_da_entrega'], input: MarketplaceNotificationInput, body: Readonly<Record<string, unknown>>): string | null {
  if (rule.in === 'nenhum') return null;
  const value = rule.in === 'cabecalho' ? header(input.headers, rule.name) : body[rule.field];
  return typeof value === 'string' && value !== '' && value.length <= 200 ? value : null;
}
