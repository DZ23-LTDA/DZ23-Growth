/**
 * F7-B4 (REQ-F7-042; decisões 13, 14 e 16; R-F7-40): o pedido da loja lido pela consulta autenticada → comando de venda. Só contas, sem
 * banco.
 *
 * A venda fecha ao centavo com o pedido. O que não fecha vira atenção com os dois números; nada é arredondado para caber. O
 * que a loja não informou também: desconto, frete ou tarifa sem quem pagou espera uma pessoa (R-F7-50), nunca vira valor.
 *
 *   venda = produtos − desconto do VENDEDOR + frete pago pelo comprador
 *
 * O desconto que a loja banca não diminui a venda (ela paga ao vendedor). Tarifa, frete pago pelo vendedor e juros do parcelamento também
 * não entram: ficam no retrato do pedido, para a baixa do repasse (D5).
 *
 * Nome, título e endereço são texto de fora: dado, nunca ordem.
 */
import { createHash } from 'node:crypto';

import { MoneyError, multiplyQuantity } from '../../../../shared/src/money.js';
import { normalizePersonDocument } from '../../../../shared/src/person-document.js';
import { quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { isUf } from '../../../../shared/src/state-registration.js';
import { addDays } from '../../sales/sales-totals.js';

import type { PartyAddressInput, PartyDocument, PartyInput } from '../../parties/parties.types.js';
import type { SalesDocumentCommand } from '../../sales/sales.service.js';
import type { MarketplaceBuyerFiscal, MarketplaceOrder, MarketplaceOrderItem } from '../marketplace.port.js';

/** A resposta da pessoa para o que a loja não informou. */
export interface InformedPayers {
  discount?: { sellerCents: number; storeCents: number };
  shipping?: { buyerCents: number; sellerCents: number; storeCents: number };
  fee?: { paidBy: 'vendedor' | 'comprador' };
}
/** O que a conta usa do pedido; é também o que fica no retrato gravado. */
export type OrderValues = Pick<MarketplaceOrder, 'items' | 'shippingCents' | 'discountCents' | 'totalCents' | 'amounts'>;

export const ATTENTION_MESSAGES = {
  VALOR_NAO_FECHA: 'O total do pedido na loja não bate com a soma dos itens, frete e desconto. Confira o pedido na loja; a venda não foi criada.',
  QUEM_PAGOU_NAO_INFORMADO: 'A loja não disse quem pagou o desconto, o frete ou a tarifa deste pedido. Informe quem pagou; a venda só é criada depois disso.',
  MOEDA_ESTRANGEIRA: 'O pedido não está em reais. Lance a venda à mão, com o valor convertido.',
  PEDIDO_SEM_ITENS: 'A loja devolveu o pedido sem itens. Confira o pedido na loja.',
  ITEM_SEM_LIGACAO: 'Há item do pedido sem produto ligado. Ligue o anúncio ao produto uma vez; os próximos pedidos passam sozinhos.',
  PRODUTO_INATIVO: 'O produto ligado a este anúncio está arquivado. Reative o produto ou ligue o anúncio a outro.',
  PRODUTO_REMOVIDO: 'O produto ligado a este anúncio não existe mais no catálogo. Ligue o anúncio a outro produto.',
  VARIACAO_NAO_ESCOLHIDA: 'O produto ligado passou a ter variações. Ligue o anúncio à variação certa.',
  KIT_SEM_COMPONENTES: 'O kit ligado a este anúncio está sem componentes. Cadastre os componentes e tente de novo.',
  ESTOQUE_INSUFICIENTE: 'Não há estoque bastante no depósito da loja. Lance a entrada ou transfira de outro depósito e tente de novo.',
  LOJA_SEM_DEPOSITO: 'O depósito da loja foi desativado ou removido. Escolha outro depósito para a loja e tente de novo.',
  CLIENTE_NAO_ATIVO: 'Já existe um cadastro com o documento do comprador, mas ele não é um cliente ativo. Marque como cliente ou reative e tente de novo.',
  VENDA_RECUSADA: 'A venda foi recusada pelas regras do sistema. Veja o motivo, corrija e tente de novo.',
  SITUACAO_DESCONHECIDA: 'A loja informou uma situação de pagamento que não permite decidir. Confira na loja; nada foi mudado aqui.',
  PAGAMENTO_CONTESTADO: 'O comprador contestou o pagamento. A venda continua como está; responda à contestação na loja.',
  ESTORNO_PARCIAL: 'A loja devolveu parte do valor ao comprador. Confira se houve devolução e registre-a; a venda não foi mudada.',
  CANCELADO_COM_NOTA: 'O pedido foi cancelado na loja, mas a venda tem nota fiscal. Cancele a nota ou faça a nota de devolução e tente de novo.',
  CANCELADO_COM_RECEBIMENTO: 'O pedido foi cancelado na loja, mas a venda já tem recebimento. Estorne o recebimento no Financeiro e tente de novo.',
  CANCELADO_DEPOIS_DO_ENVIO: 'O pedido foi cancelado depois de enviado. Quando a mercadoria voltar, cancele a venda; o estoque não voltou sozinho.',
  PEDIDO_MUDOU_DEPOIS_DA_VENDA: 'O pedido mudou na loja depois de virar venda. Confira a diferença e acerte a venda.',
  VENDA_CANCELADA_AQUI: 'A venda foi cancelada aqui, mas o pedido continua pago na loja. Cancele na loja ou lance outra venda à mão.',
  PEDIDO_SUMIU: 'A loja não encontra mais este pedido, que já virou venda. Confira na loja.',
  LOJA_SEM_RESPOSTA: 'A loja não respondeu às últimas consultas deste pedido. O sistema continua tentando.',
  ANTERIOR_A_LIGACAO: 'Pedido pago antes de a loja ser ligada ao DZ23: não vira venda, para não baixar o estoque de novo.',
  INEXISTENTE: 'A loja não conhece este pedido.',
  DISPENSADO: 'Dispensado por uma pessoa.',
} as const;
export type AttentionCode = keyof typeof ATTENTION_MESSAGES;
/** `detail` só com ids, códigos e números: nada do comprador nem texto da loja além do SKU e do anúncio. */
export interface Attention { code: AttentionCode; detail: Record<string, unknown> }

export type OrderSituation = 'aguardando' | 'pago' | 'cancelado' | 'contestado' | 'estorno_parcial' | 'desconhecido';

/** Pago é só o que a loja declara aprovado (R-F7-40). Em análise, autorizado e parcialmente pago esperam. */
export function situationOf(order: MarketplaceOrder): OrderSituation {
  if (order.status === 'cancelado') return 'cancelado';
  switch (order.paymentStatus) {
    case 'pago': return 'pago';
    case 'estornado': return 'cancelado';
    case 'contestado': return 'contestado';
    case 'parcialmente_estornado': return 'estorno_parcial';
    case 'desconhecido': return 'desconhecido';
    default: return 'aguardando';
  }
}

export type OrderMoney = { ok: true; itemsCents: number; discountCents: number; freightCents: number; totalCents: number };

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

type Split = { state: 'fecha' | 'falta' | 'sobra'; totalCents: number | null; knownCents: number };

/** As partes explicam o valor inteiro? Só o que fecha sem a parte não informada dispensa a pergunta. */
function splitOf(totalCents: number | null, parts: ReadonlyArray<number | null>): Split {
  const knownCents = sum(parts.map((part) => part ?? 0));
  const complete = !parts.includes(null);
  if (totalCents === null) return complete ? { state: 'fecha', totalCents: knownCents, knownCents } : { state: 'falta', totalCents, knownCents };
  if (knownCents === totalCents) return { state: 'fecha', totalCents, knownCents };
  return { state: complete || knownCents > totalCents ? 'sobra' : 'falta', totalCents, knownCents };
}

/**
 * Primeiro o que não fecha com pagador nenhum; depois, o que a loja não informou (R-F7-50). Tarifa não informada não muda o valor da venda: passa,
 * com aviso no pedido (`feeNoticeOf`).
 */
export function checkOrderMoney(order: OrderValues & Pick<MarketplaceOrder, 'currency'>): OrderMoney | { ok: false; attention: Attention } {
  const refuse = (code: AttentionCode, detail: Record<string, unknown> = {}) => ({ ok: false as const, attention: { code, detail } });
  const mismatch = (what: string, calculadoCents: number | null, informadoCents: number | null) => refuse('VALOR_NAO_FECHA', { onde: what, calculadoCents, informadoCents });
  if (order.currency !== 'BRL') return refuse('MOEDA_ESTRANGEIRA', { moeda: order.currency });
  if (order.items.length === 0) return refuse('PEDIDO_SEM_ITENS');
  for (const [index, item] of order.items.entries()) {
    const calculated = lineCents(item);
    if (calculated !== item.totalCents) return mismatch(`item ${index + 1}`, calculated, item.totalCents);
  }
  const { feePaidBy, ...cents } = order.amounts;
  const invalid = [order.shippingCents, order.discountCents, order.totalCents, ...Object.values(cents)].find((value) => value !== null && (!Number.isSafeInteger(value) || value < 0));
  if (invalid !== undefined) return mismatch('valor negativo ou quebrado', null, invalid);

  const itemsCents = sum(order.items.map((item) => item.totalCents));
  const discount = splitOf(order.discountCents, [cents.sellerDiscountCents, cents.storeDiscountCents]);
  const shipping = splitOf(order.shippingCents, [cents.buyerShippingCents, cents.sellerShippingCents, cents.storeShippingCents]);
  if (discount.state === 'sobra') return mismatch('desconto', discount.knownCents, discount.totalCents);
  if (shipping.state === 'sobra') return mismatch('frete', shipping.knownCents, shipping.totalCents);
  const buyerShippingCents = cents.buyerShippingCents ?? 0;
  if (discount.totalCents !== null && shipping.totalCents !== null) {
    // Sem saber quem pagou o frete, o total ainda tem de caber entre "nada" e "tudo" pago pelo comprador.
    const least = itemsCents - discount.totalCents + buyerShippingCents;
    const most = shipping.state === 'fecha' ? least : least + shipping.totalCents - shipping.knownCents;
    if (order.totalCents < least || order.totalCents > most) return mismatch('total', most, order.totalCents);
  }
  const faltam = [
    ...(discount.state === 'falta' ? ['desconto'] : []), ...(shipping.state === 'falta' ? ['frete'] : []), ...((cents.feeCents ?? 0) > 0 && feePaidBy === null ? ['tarifa'] : []),
  ];
  if (faltam.length > 0) return refuse('QUEM_PAGOU_NAO_INFORMADO', { faltam, descontoCents: order.discountCents, freteCents: order.shippingCents, tarifaCents: cents.feeCents });

  const paidCents = order.totalCents + (cents.buyerInterestCents ?? 0) + (feePaidBy === 'comprador' ? cents.feeCents ?? 0 : 0);
  if (cents.buyerPaidCents !== null && cents.buyerPaidCents !== paidCents) return mismatch('pago', paidCents, cents.buyerPaidCents);
  const discountCents = cents.sellerDiscountCents ?? 0;
  if (discountCents > itemsCents) return mismatch('desconto maior que os itens', itemsCents, discountCents);
  return { ok: true, itemsCents, discountCents, freightCents: buyerShippingCents, totalCents: itemsCents - discountCents + buyerShippingCents };
}

/** Completa SÓ o que a loja não informou; o que ela informou prevalece. */
export function withInformed<T extends OrderValues>(order: T, informed: InformedPayers | null): T {
  const { amounts } = order;
  const { discount, shipping, fee } = informed ?? {};
  const filled = {
    ...amounts,
    sellerDiscountCents: amounts.sellerDiscountCents ?? discount?.sellerCents ?? null, storeDiscountCents: amounts.storeDiscountCents ?? discount?.storeCents ?? null,
    buyerShippingCents: amounts.buyerShippingCents ?? shipping?.buyerCents ?? null, sellerShippingCents: amounts.sellerShippingCents ?? shipping?.sellerCents ?? null,
    storeShippingCents: amounts.storeShippingCents ?? shipping?.storeCents ?? null, feePaidBy: amounts.feePaidBy ?? fee?.paidBy ?? null,
  };
  return {
    ...order, amounts: filled,
    discountCents: splitOf(order.discountCents, [filled.sellerDiscountCents, filled.storeDiscountCents]).totalCents,
    shippingCents: splitOf(order.shippingCents, [filled.buyerShippingCents, filled.sellerShippingCents, filled.storeShippingCents]).totalCents,
  };
}

const SECTIONS = { discount: 'desconto', shipping: 'frete', fee: 'tarifa' } as const;

/**
 * A resposta vale? Tem de responder exatamente o que falta, somar o valor do pedido e não contradizer a loja. Devolve a resposta inteira, somada à
 * que já havia para este mesmo pedido; `null` = recusada.
 */
export function acceptPayers(order: Parameters<typeof checkOrderMoney>[0], known: InformedPayers, answer: InformedPayers): InformedPayers | null {
  const before = checkOrderMoney(withInformed(order, known));
  if (before.ok || before.attention.code !== 'QUEM_PAGOU_NAO_INFORMADO') return null;
  const answered = (Object.keys(SECTIONS) as Array<keyof typeof SECTIONS>).filter((name) => answer[name] !== undefined).map((name) => SECTIONS[name]);
  if (JSON.stringify(answered) !== JSON.stringify(before.attention.detail.faltam)) return null;
  const values = { ...known, ...answer };
  const filled = withInformed(order, values);
  const { amounts } = filled;
  const contradicts = (answer.discount && (amounts.sellerDiscountCents !== answer.discount.sellerCents || amounts.storeDiscountCents !== answer.discount.storeCents))
    || (answer.shipping && (amounts.buyerShippingCents !== answer.shipping.buyerCents || amounts.sellerShippingCents !== answer.shipping.sellerCents || amounts.storeShippingCents !== answer.shipping.storeCents));
  return contradicts || !checkOrderMoney(filled).ok ? null : values;
}

/** A loja não disse a tarifa: a venda não muda, mas o pedido mostra, para a conferência do repasse. */
export const feeNoticeOf = (order: OrderValues): OrderNotice[] => (order.amounts.feeCents === null ? ['TARIFA_NAO_INFORMADA'] : []);

/** Quantidade × preço pela mesma conta de Vendas; `null` = quantidade ou valor fora da faixa (preço negativo é desconto disfarçado de item: Vendas recusa). */
function lineCents(item: MarketplaceOrderItem): number | null {
  if (!Number.isSafeInteger(item.qtyMilli) || item.qtyMilli <= 0 || item.unitPriceCents < 0) return null;
  try {
    return multiplyQuantity(item.unitPriceCents, quantityToDecimalString(item.qtyMilli));
  } catch (error) {
    if (error instanceof MoneyError) return null;
    throw error;
  }
}

/** A chave da correspondência: anúncio e variação; sem anúncio, o SKU. `null` = a loja não identificou o item. */
export function itemKeyOf(item: Pick<MarketplaceOrderItem, 'listingId' | 'variationId' | 'sku'>): string | null {
  const listing = item.listingId?.trim();
  if (listing) return `anuncio:${listing}|${item.variationId?.trim() ?? ''}`;
  const sku = item.sku?.trim();
  return sku ? `sku:${sku}` : null;
}

/** Muda quando muda o que a venda usou (itens e valores). Situação, envio, comprador e tarifa (que costuma chegar depois) ficam de fora. */
export function fingerprintOf(order: MarketplaceOrder): string {
  const material = [
    order.currency, order.shippingCents, order.discountCents, order.totalCents, order.amounts.sellerDiscountCents, order.amounts.buyerShippingCents,
    order.items.map((item) => [itemKeyOf(item), item.qtyMilli, item.unitPriceCents, item.totalCents]),
  ];
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

/** O que fica gravado do pedido, com `null` no que a loja não informou. Sem nome, documento nem endereço do comprador: isso só existe no cadastro da pessoa. */
export function snapshotOf(order: MarketplaceOrder): OrderValues & Record<string, unknown> {
  return {
    items: order.items.slice(0, 1_000).map((item) => ({
      key: itemKeyOf(item), listingId: item.listingId, variationId: item.variationId, sku: item.sku, title: item.title.slice(0, 200),
      qtyMilli: item.qtyMilli, unitPriceCents: item.unitPriceCents, totalCents: item.totalCents,
    })),
    shippingCents: order.shippingCents, discountCents: order.discountCents, totalCents: order.totalCents, amounts: order.amounts,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Comprador
 * ---------------------------------------------------------------------------------------------- */

export type OrderNotice = 'COMPRADOR_NOME_MASCARADO' | 'COMPRADOR_SEM_DOCUMENTO' | 'COMPRADOR_ENDERECO_MASCARADO' | 'TARIFA_NAO_INFORMADA';
export interface OrderBuyer {
  /** Documento com dígito conferido: a única coisa que casa com um cadastro que já existe. */
  document: PartyDocument | null;
  /** Quem é o comprador para a loja; dá o id do cadastro novo, para repetir sem duplicar. */
  identity: string;
  input: PartyInput;
  notices: OrderNotice[];
}

const MASK = /[*•#]|x{3,}/iu;
const readable = (value: string | null | undefined): string | null => {
  const text = value?.trim() ?? '';
  return text === '' || MASK.test(text) ? null : text;
};

function addressOf(address: NonNullable<MarketplaceBuyerFiscal['address']>): PartyAddressInput | null {
  const street = readable(address.street);
  const city = readable(address.city);
  const state = address.uf.trim().toUpperCase();
  const postalCode = address.postalCode.replace(/[\s.-]/gu, '');
  const optional = [address.number, address.complement, address.district];
  if (!street || !city || !isUf(state) || !/^\d{8}$/u.test(postalCode) || optional.some((value) => value !== null && MASK.test(value))) return null;
  const [number, complement, district] = optional.map((value, index) => readable(value)?.slice(0, [30, 200, 120][index]));
  return {
    kind: 'principal', street: street.slice(0, 200), city: city.slice(0, 120), state, postalCode,
    ...(number ? { number } : {}), ...(complement ? { complement } : {}), ...(district ? { district } : {}),
  };
}

/** Dado mascarado ou inválido não vira cadastro errado: fica de fora e o pedido mostra o aviso. Sem e-mail, telefone nem consentimento. */
export function buyerOf(order: MarketplaceOrder, storeName: string): OrderBuyer {
  const fiscal = order.buyer?.fiscal ?? null;
  const notices: OrderNotice[] = [];
  const document = fiscal?.document ? normalizePersonDocument(fiscal.document) : null;
  if (!document) notices.push('COMPRADOR_SEM_DOCUMENTO');
  const name = readable(fiscal?.name)?.slice(0, 200) ?? null;
  if (fiscal && !name) notices.push('COMPRADOR_NOME_MASCARADO');
  const address = fiscal?.address ? addressOf(fiscal.address) : null;
  if (fiscal?.address && !address) notices.push('COMPRADOR_ENDERECO_MASCARADO');
  return {
    document, notices,
    identity: order.buyer ? `comprador:${order.buyer.externalId}` : `pedido:${order.externalId}`,
    input: {
      kind: document?.kind === 'cnpj' ? 'pj' : 'pf', roles: ['customer'], name: name ?? `Comprador ${storeName}`.slice(0, 200),
      ...(document ? { document } : {}), ...(address ? { addresses: [address] } : {}),
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Venda
 * ---------------------------------------------------------------------------------------------- */

export interface LinkedItem { itemId: string; variantId: string | null }

/** A mesma chave para qualquer processo e repetição: o id da venda sai dela. */
export const saleKeyOf = (storeId: string, externalId: string): string => `loja:${storeId}:${externalId}`;

export function saleCommandOf(input: {
  order: MarketplaceOrder; money: OrderMoney; links: ReadonlyMap<string, LinkedItem>; partyId: string; issueDate: string; payoutTermDays: number;
  salespersonId: string | null; storeId: string; storeName: string;
}): SalesDocumentCommand & { idempotencyKey: string; origin: 'marketplace' } {
  const { order, money } = input;
  return {
    partyId: input.partyId,
    ...(input.salespersonId ? { salespersonId: input.salespersonId } : {}),
    issueDate: input.issueDate,
    items: order.items.map((item) => {
      const link = input.links.get(itemKeyOf(item) ?? '');
      if (!link) throw new Error('MARKETPLACE_ITEM_NOT_LINKED');
      // Descrição do catálogo, não o título do anúncio.
      return { itemId: link.itemId, ...(link.variantId ? { variantId: link.variantId } : {}), quantity: quantityToDecimalString(item.qtyMilli), unitPriceCents: item.unitPriceCents };
    }),
    ...(money.discountCents > 0 ? { discount: { type: 'valor' as const, value: money.discountCents } } : {}),
    freightCents: money.freightCents,
    // Uma parcela só: quem deve ao vendedor é a loja. O parcelamento é entre ela e o comprador.
    installments: [{ number: 1, dueDate: addDays(input.issueDate, input.payoutTermDays), amountCents: money.totalCents, method: 'outro' }],
    notes: `Pedido ${order.externalId} da ${input.storeName}`.slice(0, 500),
    // O comprador já pagou à loja: não há crédito a dar.
    overrideCreditLimit: true,
    origin: 'marketplace',
    idempotencyKey: saleKeyOf(input.storeId, order.externalId),
  };
}
