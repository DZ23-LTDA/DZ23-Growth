/**
 * F5-E4 (REQ-F5-088, 089, 090): faturar a ordem de serviço pela venda (origem `ordem_servico`).
 *
 *   preview(ctx, osId, condição?) → os itens da OS viram as linhas da venda (peça como produto; serviço e mão de obra como
 *       serviço, pelo item do catálogo), total IGUAL ao da OS (conferido pela conta da venda), parcelas calculadas no
 *       servidor e o `previewHash` (cobre a OS — id, versão, itens, total, cliente — e a condição de pagamento que a pessoa
 *       escolheu; as datas das parcelas, derivadas do dia, ficam fora e são recalculadas no faturar). OS já faturada: a prévia
 *       mostra a venda (`billedSale`).
 *   F5-J2-FIX: OS com peça → `productFiscalOperation` (natureza da operação da nota de produto: as regras normais de NF-e
 *       vigentes da empresa, a escolhida ou a única); a escolha entra no `previewHash` e a venda nasce com ela
 *       (`resolveProductFiscalOperation`, `saleFiscalOperation`).
 *   bill(ctx, osId, { previewHash, idempotencyKey, paymentTerms }) (service_orders: aprovar, decidido na rota) → cria a venda
 *       pelo `SalesService` com origem `ordem_servico` e a OS em `serviceOrderId`, CONFIRMADA (a conta a receber nasce pela
 *       porta de recebíveis da F3, como toda venda; o estoque da venda ignora a origem — as peças saíram na E3) e passa a OS
 *       para `faturada`. A nota sai pelo botão "Emitir nota" da venda (F4: o leitor de origem `venda`).
 *
 * Regras: OS alheia, de outra empresa, de unidade fora do alcance ou inexistente → o MESMO 404, antes de chave, hash ou
 * estado. Aceite exigido e não colhido → 409 SERVICE_ORDER_ACCEPTANCE_REQUIRED; fora de `concluida` (cancelada, em
 * execução…) → 409 SERVICE_ORDER_NOT_BILLABLE; prévia que não bate → 409 SERVICE_ORDER_PREVIEW_STALE. Faturar duas vezes →
 * a MESMA venda (`replayed`): mesma chave + mesmo corpo, ou a OS já faturada (outra chave, outra pessoa, corrida); mesma
 * chave com outro corpo → 409 SERVICE_ORDER_IDEMPOTENCY_CONFLICT.
 *
 * Preparar fora, conferir dentro (ADR-0007 §2.9): leitura da OS numa transação curta; as leituras de Vendas (pessoa, itens,
 * tabela) SEM transação aberta (`prepare` da porta); depois UMA transação: a OS `FOR UPDATE` primeiro (T1 do faturamento,
 * reconfere versão e estado), depois o fluxo da venda nova da F2 (pessoa travada no crédito, numeração), a mudança de
 * R27 (C5): a prévia já traz o que o cliente paga na nota — preço, o que soma por fora e o total — pela conta única da venda; a nota que
 * não vai sair (`fiscalBlock`) pede a ciência de quem fatura.
 *
 * estado da OS (versão + 1, evento, trilha) e a chave de repetição. Nenhum estoque é travado (a B8 ignora a origem) e
 * nenhum caminho trava a venda antes da OS.
 */
import { canonicalServiceOrderJson } from '../acceptance/content-hash.js';
import { fingerprintText } from '../orders/order.service.js';
import { itemTotalCents } from '../orders/order-totals.js';
import { ServiceOrderError } from '../service-order.errors.js';
import { businessToday } from '../../../../shared/src/business-date.js';
import { businessTimeZoneOf } from '../../companies/business-time-zone.js';
import { addDays, computeTotals, defaultInstallments, isIsoDate } from '../../sales/sales-totals.js';
import { isPublicBuyerCode } from '../../../../shared/src/public-buyer.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { PAYMENT_METHODS } from '../../../../shared/src/sales.js';

import type { PaymentMethod, SalesInstallment } from '../../../../shared/src/sales.js';
import type { SaleFiscalBlock, SaleTaxesOnTop } from '../../sales/sale-price.port.js';
import type { OrderRow } from '../orders/order.repository.js';
import type { ServiceOrderModule } from '../index.js';
import type { ServiceOrder, ServiceOrderClock, ServiceOrderContent, ServiceOrderContext, ServiceOrderItemKind } from '../service-order.types.js';

/* ------------------------------------------------------------------------------------------------
 * Erros próprios do faturamento (os da OS seguem em ServiceOrderError)
 * ---------------------------------------------------------------------------------------------- */

const BILLING_ERRORS = {
  SERVICE_ORDER_PREVIEW_STALE: { status: 409, message: 'A ordem de serviço ou a condição de pagamento mudou depois da prévia. Abra a prévia de novo, confira e confirme.' },
  SERVICE_ORDER_NOT_BILLABLE: { status: 409, message: 'Só a ordem de serviço concluída é faturada. Conclua a OS (ou, se foi cancelada, abra outra) e tente de novo.' },
  SERVICE_ORDER_BILLING_EMPTY: { status: 422, message: 'A ordem de serviço não tem itens para faturar. Inclua peças, serviços ou mão de obra antes de concluir.' },
  SERVICE_ORDER_BILLING_ITEM_WITHOUT_PRODUCT: { status: 422, message: 'Um serviço da ordem de serviço não está ligado a um serviço do catálogo, e a venda (e a nota) precisam dele. Cadastre a OS com o serviço do catálogo.' },
  SERVICE_ORDER_BILLING_TOTAL_MISMATCH: { status: 409, message: 'O total calculado para a venda não bate com o total da ordem de serviço. Nada foi faturado; acione o suporte.' },
  SERVICE_ORDER_BILLING_TERMS_INVALID: { status: 400, message: 'Condição de pagamento inválida: de 1 a 120 parcelas, intervalo de 0 a 365 dias, forma de pagamento da lista e primeiro vencimento AAAA-MM-DD (não antes de hoje).' },
  SERVICE_ORDER_BILLING_FISCAL_RULE_REQUIRED: { status: 422, message: 'A OS tem peça e a empresa tem mais de uma natureza de operação de NF-e. Escolha a "Natureza da operação da peça" na prévia do faturamento, confira e confirme.' },
  SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID: { status: 422, message: 'A natureza da operação escolhida não é uma regra de NF-e (venda normal) vigente hoje nesta empresa. Abra a prévia de novo e escolha uma natureza da lista.' },
} as const satisfies Record<string, { status: number; message: string }>;

export type ServiceOrderBillingErrorCode = keyof typeof BILLING_ERRORS;
export const SERVICE_ORDER_BILLING_ERROR_CODES = Object.freeze(Object.keys(BILLING_ERRORS) as ServiceOrderBillingErrorCode[]);

export function serviceOrderBillingErrorStatus(code: ServiceOrderBillingErrorCode): number {
  return BILLING_ERRORS[code].status;
}

export class ServiceOrderBillingError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ServiceOrderBillingErrorCode, readonly details?: Record<string, unknown>, message?: string) {
    super(message ?? BILLING_ERRORS[code].message);
    this.name = 'ServiceOrderBillingError';
    this.statusCode = BILLING_ERRORS[code].status;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Tipos
 * ---------------------------------------------------------------------------------------------- */

/** Condição de pagamento escolhida pela pessoa (o servidor calcula as parcelas). */
export interface ServiceOrderPaymentTerms {
  installments?: number | undefined;
  intervalDays?: number | undefined;
  method?: PaymentMethod | undefined;
  /** Primeiro vencimento (AAAA-MM-DD); sem ele, hoje + intervalo. */
  firstDueDate?: string | undefined;
}

type NormalizedTerms = { installments: number; intervalDays: number; method: PaymentMethod; firstDueDate: string | null };

/** Padrão: uma parcela, 30 dias, forma "a combinar" (a mesma forma padrão das vendas). */
export const DEFAULT_BILLING_TERMS: Readonly<NormalizedTerms> = Object.freeze({ installments: 1, intervalDays: 30, method: 'a_combinar', firstDueDate: null });

export interface ServiceOrderBillingLine {
  serviceOrderItemId: string;
  kind: ServiceOrderItemKind;
  /** Como a linha vai para a venda e para a nota: peça = produto; serviço e mão de obra = serviço (F4 decide NF-e/NFS-e). */
  saleItemType: 'produto' | 'servico';
  itemId: string;
  description: string;
  /** Quantidade em texto de máquina (ponto, até 3 casas), como a venda guarda. */
  quantity: string;
  /** FIX-O10C (1B-M-01): quantidade COBRADA = a do item da OS − a devolvida ao estoque depois da conclusão (só peça). */
  qtyMilli: number;
  /** Quanto da peça voltou ao estoque (devolução parcial com a OS concluída); 0 nos demais itens. */
  returnedQtyMilli: number;
  unitPriceCents: number;
  discountCents: number;
  totalCents: number;
}

export interface BilledSale {
  id: string;
  number: number;
  status: string;
  totalCents: number;
}

/** Regra de operação da C2 como o faturamento a lê (só o que decide a natureza da nota de produto). */
export interface BillingOperationRule {
  id: string;
  name: string;
  documentType: string;
  purpose: string;
}

/**
 * Porta de leitura das regras de operação (C2) da empresa, vigentes na data (AAAA-MM-DD). O app liga ao
 * `FiscalProfileService.listOperationRules` (lido fora de transação, antes da transação do faturamento); a F5 não altera o
 * módulo fiscal.
 */
export interface ServiceOrderBillingOperationRulesPort {
  list(scope: { tenantId: string; companyId: string }, date: string): Promise<readonly BillingOperationRule[]>;
}

export type BillingFiscalOperationOption = { id: string; name: string };

/**
 * Natureza da operação da nota de produto (a NF-e da peça). `options`: as regras NORMAIS de NF-e vigentes hoje (a mesma
 * lista que o compositor da nota considera); `required`: há mais de uma (sem escolha, a NF-e da peça não sai); `chosen`: a
 * escolhida (ou a única, pré-escolhida). `null` na prévia = a OS não tem peça.
 */
export interface ProductFiscalOperation {
  required: boolean;
  options: BillingFiscalOperationOption[];
  chosen: BillingFiscalOperationOption | null;
}

export interface ServiceOrderBillingPreview {
  orderId: string;
  number: string;
  version: number;
  status: ServiceOrder['status'];
  customerPartyId: string;
  lines: ServiceOrderBillingLine[];
  /** Total FATURADO (o da venda): o da OS menos as peças devolvidas depois da conclusão (FIX-O10C, 1B-M-01), mais o que soma por fora. */
  totalCents: number;
  /** R27: preço sem o que soma por fora; com `taxesOnTopCents`, só quando a nota tem valor diferente do preço. */
  agreedCents?: number;
  taxesOnTopCents?: number;
  taxes?: SaleTaxesOnTop;
  /** R27: por que a nota não vai sair pelo DZ23 (com `readinessHash` para confirmar ciente). Vem junto de `agreedCents`. */
  fiscalBlock?: SaleFiscalBlock | null;
  /** R27: ainda não deu para fechar o total (falta escolher a natureza da peça, ou a venda vai ser recusada por outro motivo). */
  totalPending?: true;
  /** Total da OS como está (soma dos itens da OS); igual a `totalCents` quando nada foi devolvido. */
  serviceOrderTotalCents: number;
  paymentTerms: NormalizedTerms;
  /** Estimadas: datas derivadas do dia (recalculadas no faturar); valores = total dividido pela venda (sobra na 1ª). */
  installments: SalesInstallment[];
  /** F5-J2-FIX: natureza da operação da peça (decisão da pessoa; entra no previewHash). `null`: OS sem peça. */
  productFiscalOperation: ProductFiscalOperation | null;
  previewHash: string;
  /** OS já faturada: a venda dela (link na tela). */
  billedSale: BilledSale | null;
}

export interface ServiceOrderBillingPreviewOptions {
  /** Regra de operação de NF-e escolhida para a peça (uuid). */
  fiscalOperationRuleId?: string | undefined;
}

export interface ServiceOrderBillInput {
  previewHash: string;
  idempotencyKey: string;
  paymentTerms?: ServiceOrderPaymentTerms | undefined;
  /** F5-J2-FIX: a mesma regra escolhida na prévia (obrigatória com peça e mais de uma regra de NF-e). */
  fiscalOperationRuleId?: string | undefined;
  /** R27: ciente de que a nota não vai sair (o `readinessHash` da prévia). */
  acknowledgeFiscalBlock?: { readinessHash: string } | undefined;
}

export interface ServiceOrderBillResult {
  order: ServiceOrder;
  sale: BilledSale;
  replayed: boolean;
}

/** O que a porta de Vendas recebe para criar a venda da OS. */
export interface BillingSaleRequest {
  serviceOrderId: string;
  serviceOrderNumber: string;
  customerPartyId: string;
  issueDate: string;
  lines: readonly ServiceOrderBillingLine[];
  installments: readonly SalesInstallment[];
  /** Chave da venda derivada da OS (a mesma OS = a mesma chave). */
  idempotencyKey: string;
  /**
   * F5-J2-FIX: natureza da operação da nota de produto. `nature` = nome da regra (a venda guarda em
   * `fiscalOperationNature`, como a tela de Vendas); `ruleId` só quando a venda não tem serviço (ver `saleFiscalOperation`).
   */
  fiscalOperation: { nature: string; ruleId: string | null } | null;
  /** R27: a ciência de quem fatura quando a nota não vai sair. */
  acknowledgeFiscalBlock?: { readinessHash: string };
}

/** R27: a venda preparada, com o valor da nota. */
export interface BillingSalePrice {
  agreedCents: number;
  /** Total menos o combinado (na NFS-e com imposto dentro, até -3 centavos por item). */
  taxesOnTopCents: number;
  taxes?: SaleTaxesOnTop;
  totalCents: number;
  /** As parcelas do pedido, já sobre o total. */
  installments: SalesInstallment[];
  fiscalBlock: SaleFiscalBlock | null;
  /** O que `confirm` recebe. */
  prepared: unknown;
}

/**
 * Porta de Vendas do faturamento (o `SalesService` da F2 atende: `salesServiceBillingPort`). `prepare` roda SEM transação
 * aberta (leituras de Vendas); `confirm` e `findByServiceOrder`, na transação da OS (a mesma conexão).
 */
export interface ServiceOrderBillingSalePort<Tx> {
  prepare(ctx: ServiceOrderContext, request: BillingSaleRequest): Promise<unknown>;
  /** R27: o mesmo que `prepare`, dizendo quanto o cliente paga. Sem ela, o total é o da OS. */
  price?(ctx: ServiceOrderContext, request: BillingSaleRequest): Promise<BillingSalePrice>;
  confirm(tx: Tx, ctx: ServiceOrderContext, prepared: unknown): Promise<BilledSale>;
  findByServiceOrder(tx: Tx, ctx: ServiceOrderContext, serviceOrderId: string): Promise<BilledSale | null>;
}

export interface ServiceOrderBillingDependencies<Tx> {
  module: Pick<ServiceOrderModule<Tx>, 'orders' | 'core'>;
  sales: ServiceOrderBillingSalePort<Tx>;
  /** Padrão: o relógio da OS. A data de emissão e os vencimentos são o dia dele no fuso da empresa. */
  clock?: ServiceOrderClock;
  /**
   * F5-J2-FIX: regras de operação da C2 (natureza da operação da peça). Sem a porta, nenhuma natureza é oferecida nem
   * gravada (o comportamento anterior; a nota resolve a regra sozinha ou aponta a lacuna).
   */
  operationRules?: ServiceOrderBillingOperationRulesPort;
}

/* ------------------------------------------------------------------------------------------------
 * Funções puras
 * ---------------------------------------------------------------------------------------------- */

const methods = new Set<string>(PAYMENT_METHODS);
const HASH = /^[0-9a-f]{64}$/u;

function integerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

/** Condição normalizada (padrões preenchidos) ou 400 SERVICE_ORDER_BILLING_TERMS_INVALID. */
export function normalizeBillingTerms(terms: ServiceOrderPaymentTerms | undefined, today: string): NormalizedTerms {
  if (terms !== undefined && (terms === null || typeof terms !== 'object')) throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_TERMS_INVALID');
  const installments = terms?.installments ?? DEFAULT_BILLING_TERMS.installments;
  const intervalDays = terms?.intervalDays ?? DEFAULT_BILLING_TERMS.intervalDays;
  const method = terms?.method ?? DEFAULT_BILLING_TERMS.method;
  const firstDueDate = terms?.firstDueDate ?? null;
  if (!integerIn(installments, 1, 120) || !integerIn(intervalDays, 0, 365) || !methods.has(method)
    || (firstDueDate !== null && (!isIsoDate(firstDueDate) || firstDueDate < today))) {
    throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_TERMS_INVALID', { field: 'paymentTerms' });
  }
  return { installments, intervalDays, method, firstDueDate };
}

/** Milésimos → texto de máquina da venda ("2", "1.5", "0.125"). */
export function qtyMilliToSaleQuantity(qtyMilli: number): string {
  const whole = Math.trunc(qtyMilli / 1000);
  const fraction = String(qtyMilli % 1000).padStart(3, '0').replace(/0+$/u, '');
  return fraction === '' ? String(whole) : `${whole}.${fraction}`;
}

/**
 * FIX-O10C (1B-M-01, Ruling R-O10C-01): a peça devolvida ao estoque depois da conclusão NÃO é cobrada. A linha da peça vai
 * para a venda (e para a nota, que sai da venda) com a quantidade LÍQUIDA = quantidade do item − devolvida; o desconto do
 * item é proporcional à quantidade líquida (desconto × líquida ÷ quantidade, NBR 5891 meio-par), nunca maior que o bruto
 * líquido. Peça devolvida inteira sai da venda. Sem devolução, a linha é a do item da OS (como antes).
 */
function netLine(item: ServiceOrderContent['items'][number], returnedQtyMilli: number): { qtyMilli: number; discountCents: number; totalCents: number } | null {
  if (item.kind !== 'peca' || returnedQtyMilli <= 0) return { qtyMilli: item.qtyMilli, discountCents: item.discountCents, totalCents: item.totalCents };
  const qtyMilli = item.qtyMilli - Math.min(returnedQtyMilli, item.qtyMilli);
  if (qtyMilli <= 0) return null;
  const grossCents = Number(divideRoundHalfEven(BigInt(qtyMilli) * BigInt(item.unitPriceCents), 1000n));
  const proportional = Number(divideRoundHalfEven(BigInt(item.discountCents) * BigInt(qtyMilli), BigInt(item.qtyMilli)));
  const discountCents = Math.min(proportional, grossCents);
  return { qtyMilli, discountCents, totalCents: itemTotalCents({ qtyMilli, unitPriceCents: item.unitPriceCents, discountCents }) };
}

/**
 * Itens da OS → linhas da venda, na ordem da OS, já com a devolução descontada (`returned`: item → milésimos devolvidos).
 * O total pela conta da venda tem que dar o total faturado (sem devolução: o total da OS).
 */
export function billingLines(content: ServiceOrderContent, returned: ReadonlyMap<string, number> = new Map()): ServiceOrderBillingLine[] {
  if (content.items.length === 0) throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_EMPTY');
  const lines = content.items.flatMap((item): ServiceOrderBillingLine[] => {
    if (item.productId === null) {
      throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_ITEM_WITHOUT_PRODUCT', { itemId: item.id, kind: item.kind },
        `O item "${item.description.slice(0, 80)}" da ordem de serviço não está ligado a um item do catálogo; a venda e a nota precisam dele.`);
    }
    const returnedQtyMilli = item.kind === 'peca' ? Math.min(returned.get(item.id.toLowerCase()) ?? 0, item.qtyMilli) : 0;
    const net = netLine(item, returnedQtyMilli);
    if (net === null) return [];
    return [{
      serviceOrderItemId: item.id, kind: item.kind, saleItemType: item.kind === 'peca' ? 'produto' : 'servico', itemId: item.productId,
      description: item.description, quantity: qtyMilliToSaleQuantity(net.qtyMilli), qtyMilli: net.qtyMilli, returnedQtyMilli, unitPriceCents: item.unitPriceCents,
      discountCents: net.discountCents, totalCents: net.totalCents,
    }];
  });
  if (lines.length === 0) {
    throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_EMPTY', { returned: true },
      'Todas as peças da ordem de serviço voltaram ao estoque e ela não tem serviço nem mão de obra: não há o que faturar.');
  }
  const expectedCents = lines.reduce((sum, line) => sum + line.totalCents, 0);
  const anyReturned = lines.length !== content.items.length || lines.some((line) => line.returnedQtyMilli > 0);
  const computed = computeTotals({
    items: lines.map((line) => ({ itemId: line.itemId, quantity: line.quantity, unitPriceCents: line.unitPriceCents, discountCents: line.discountCents })),
  });
  const mismatch = computed.items.findIndex((line, index) => line.lineTotalCents !== lines[index]!.totalCents);
  if (mismatch >= 0 || computed.totals.totalCents !== expectedCents || (!anyReturned && expectedCents !== content.totalCents)) {
    throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_TOTAL_MISMATCH', { serviceOrderTotalCents: content.totalCents, saleTotalCents: computed.totals.totalCents });
  }
  return lines;
}

/** Total faturado das linhas (a conta da venda já conferiu cada linha em `billingLines`). */
const billedTotalOf = (lines: readonly ServiceOrderBillingLine[]): number => lines.reduce((sum, line) => sum + line.totalCents, 0);

function installmentsFor(totalCents: number, terms: NormalizedTerms, today: string): SalesInstallment[] {
  const firstDue = terms.firstDueDate ?? addDays(today, terms.intervalDays);
  try {
    return defaultInstallments(totalCents, terms.installments, firstDue, terms.intervalDays, terms.method);
  } catch {
    throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_TERMS_INVALID', { field: 'paymentTerms' });
  }
}

/**
 * Hash da prévia: a OS como foi vista (id, versão, cliente, linhas, total), a condição escolhida e a natureza da operação da
 * peça escolhida (id e nome) — tudo o que a pessoa decide (HKDF-SHA256).
 */
function previewHashOf(row: OrderRow, lines: readonly ServiceOrderBillingLine[], totalCents: number, terms: NormalizedTerms,
  fiscal: ProductFiscalOperation | null, price: BillingSalePrice | null): string {
  return fingerprintText(canonicalServiceOrderJson({
    purpose: 'os-faturamento:v1', orderId: row.id, version: row.version, customerPartyId: row.customerPartyId, totalCents,
    lines: lines.map((line) => ({ id: line.serviceOrderItemId, kind: line.kind, itemId: line.itemId, qtyMilli: line.qtyMilli, unitPriceCents: line.unitPriceCents,
      discountCents: line.discountCents, totalCents: line.totalCents,
      // FIX-O10C: a devolução entra no hash só quando existe (a prévia antiga, sem devolução, continua com o mesmo hash).
      ...(line.returnedQtyMilli > 0 ? { returnedQtyMilli: line.returnedQtyMilli } : {}) })),
    terms,
    productFiscalOperation: fiscal?.chosen ? { id: fiscal.chosen.id, name: fiscal.chosen.name } : null,
    // R27: só entra quando a nota tem valor diferente do preço ou não vai sair (sem isso, o hash é o de sempre).
    ...(price ? { price: { taxesOnTopCents: price.taxesOnTopCents, taxes: price.taxes ?? null, block: price.fiscalBlock?.readinessHash ?? null } } : {}),
  }));
}

/** Nome comparável como o compositor da nota compara (sem acento, sem caixa, espaços únicos). */
const comparableName = (text: string) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().toLowerCase().replace(/\s+/gu, ' ');

const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Natureza da operação da peça (F5-J2-FIX). Candidatas = as regras NORMAIS de NF-e vigentes hoje da empresa (a mesma lista
 * em que o compositor da nota procura a regra da NF-e), ordenadas por nome e id. Escolha informada: tem de ser uma delas
 * (regra de outra empresa, de NFS-e, de devolução, fora da vigência ou inexistente → o MESMO 422, sem revelar qual). Sem
 * escolha: a única candidata vem pré-escolhida; com mais de uma, `required` (o faturar recusa sem escolha). OS sem peça:
 * `null` (e a escolha informada é recusada).
 */
export function resolveProductFiscalOperation(lines: readonly ServiceOrderBillingLine[], rules: readonly BillingOperationRule[],
  requestedId: string | undefined): ProductFiscalOperation | null {
  const hasProduct = lines.some((line) => line.saleItemType === 'produto');
  const requested = requestedId === undefined ? undefined : requestedId.toLowerCase();
  if (requested !== undefined && !UUID_TEXT.test(requested)) throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID');
  if (!hasProduct) {
    if (requested !== undefined) {
      throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID', undefined,
        'A ordem de serviço não tem peça: a natureza da operação da nota de produto não se aplica. Fature sem escolher a natureza.');
    }
    return null;
  }
  const candidates = rules.filter((rule) => rule.purpose === 'normal' && rule.documentType === 'nfe')
    .map((rule): BillingFiscalOperationOption => ({ id: rule.id.toLowerCase(), name: rule.name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let chosen: BillingFiscalOperationOption | null = null;
  if (requested !== undefined) {
    chosen = candidates.find((rule) => rule.id === requested) ?? null;
    if (!chosen) throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID');
  } else if (candidates.length === 1) {
    chosen = candidates[0]!;
  }
  // A OS com serviço grava a natureza só pelo nome (ver `saleFiscalOperation`): o nome tem de achar UMA regra de NF-e.
  const hasService = lines.some((line) => line.saleItemType === 'servico');
  if (chosen && hasService && candidates.filter((rule) => comparableName(rule.name) === comparableName(chosen!.name)).length > 1) {
    throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID', undefined,
      `Há mais de uma regra de NF-e com o nome "${chosen.name.slice(0, 120)}". Dê nomes diferentes às regras em Configurações fiscais › Regras de operação e fature de novo.`);
  }
  return { required: candidates.length > 1, options: candidates, chosen };
}

/**
 * O que a venda grava (a mesma coluna da tela de Vendas): o NOME da regra em `fiscalOperationNature` e, só quando a venda
 * não tem serviço, também o id em `fiscalOperationRuleId`. Motivo: o compositor da nota usa a regra gravada por id para
 * TODOS os modelos da venda; uma regra de NF-e gravada por id recusaria a NFS-e dos serviços ("é de NF-e; para NFS-e,
 * escolha…"). Pelo nome, a NF-e acha a regra escolhida e a NFS-e segue na sua (a única de NFS-e, ou a de mesmo nome).
 */
export function saleFiscalOperation(lines: readonly ServiceOrderBillingLine[], fiscal: ProductFiscalOperation | null): BillingSaleRequest['fiscalOperation'] {
  if (!fiscal?.chosen) return null;
  const onlyProducts = lines.every((line) => line.saleItemType === 'produto');
  return { nature: fiscal.chosen.name, ruleId: onlyProducts ? fiscal.chosen.id : null };
}

/** Chave da venda derivada da OS: a mesma OS gera sempre a mesma venda (a chave do pedido é a da OS, não da venda). */
export const serviceOrderSaleKey = (orderId: string): string => `os-faturamento:${orderId.toLowerCase()}`;

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

/** `today`: o dia de negócio da empresa na leitura (emissão da venda e vencimentos). */
type SeenOrder = { row: OrderRow; content: ServiceOrderContent; hasAcceptance: boolean; returned: Map<string, number>; today: string };

/** R27: a venda preparada ou a recusa de Vendas (quem chama decide quando ela importa). */
type PricedSale = { price: BillingSalePrice } | { error: unknown };

/** Recusa que impede a venda desta OS: não há prévia que valha, a pessoa lê o motivo já nela. */
const blocksBilling = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'SALES_TAX_UNKNOWN' || code === 'FISCAL_RULES_OUTDATED' || isPublicBuyerCode(code);
};

const isSalesRefusal = (error: unknown): boolean => {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' && status < 500;
};

/** Comparação estável do devolvido (item → milésimos) entre a leitura curta e a transação do faturar. */
const returnedSignature = (returned: ReadonlyMap<string, number>): string => JSON.stringify([...returned.entries()].filter(([, qty]) => qty > 0).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

export class ServiceOrderBillingService<Tx> {
  private readonly clock: ServiceOrderClock;

  constructor(private readonly deps: ServiceOrderBillingDependencies<Tx>) {
    this.clock = deps.clock ?? deps.module.core.deps.clock;
  }

  private get core() {
    return this.deps.module.core;
  }

  /** O dia de negócio da empresa (FUSO-EMPRESA), na transação da OS e sem trava. */
  private async todayOf(tx: Tx, ctx: ServiceOrderContext): Promise<string> {
    return businessToday(this.clock.now(), await businessTimeZoneOf(this.core.repository, tx, { tenantId: ctx.tenantId, companyId: ctx.companyId }));
  }

  /**
   * A OS pode ser faturada? OS cancelada recusa primeiro (colher o aceite nunca a destravaria: a próxima ação é abrir outra
   * OS, FIX-O6 E-05); para as demais, o aceite exigido vem antes (a próxima ação é colher o aceite), depois o estado.
   */
  private assertBillable(row: OrderRow, hasAcceptance: boolean): void {
    if (row.status !== 'cancelada' && row.acceptanceRequired && !hasAcceptance) throw new ServiceOrderError('SERVICE_ORDER_ACCEPTANCE_REQUIRED', { status: row.status });
    if (row.status !== 'concluida') {
      throw new ServiceOrderBillingError('SERVICE_ORDER_NOT_BILLABLE', { status: row.status },
        row.status === 'cancelada'
          ? 'A ordem de serviço foi cancelada e não pode ser faturada. Abra outra OS, se o serviço ainda for cobrado.'
          : 'Só a ordem de serviço concluída é faturada. Conclua a OS (com o aceite do cliente, se a empresa exigir) e tente de novo.');
    }
  }

  /** FIX-O10C (1B-M-01): peças devolvidas ao estoque depois da conclusão (sem a execução do estoque, nada foi devolvido). */
  private async returned(tx: Tx, ctx: ServiceOrderContext, row: OrderRow): Promise<Map<string, number>> {
    const execution = this.core.deps.backend.execution;
    return execution ? execution.returnedPartQuantities(tx, ctx, row.id) : new Map();
  }

  private async hasAcceptance(tx: Tx, ctx: ServiceOrderContext, row: OrderRow): Promise<boolean> {
    return (await this.core.repository.listAcceptances(tx, ctx, [row.id])).length > 0;
  }

  /**
   * Natureza da operação da peça: as regras vigentes HOJE (a data de emissão da venda = a data do fato da nota), lidas pela
   * porta fora de qualquer transação aberta (preparar fora, conferir dentro).
   */
  private async fiscalOperation(ctx: ServiceOrderContext, lines: readonly ServiceOrderBillingLine[], requestedId: string | undefined,
    today: string): Promise<ProductFiscalOperation | null> {
    const needsRules = lines.some((line) => line.saleItemType === 'produto') && this.deps.operationRules !== undefined;
    const rules = needsRules ? await this.deps.operationRules!.list({ tenantId: ctx.tenantId, companyId: ctx.companyId }, today) : [];
    return resolveProductFiscalOperation(lines, rules, requestedId);
  }

  private build(seen: SeenOrder, lines: ServiceOrderBillingLine[], terms: NormalizedTerms, today: string, fiscal: ProductFiscalOperation | null, sale?: PricedSale)
    : Omit<ServiceOrderBillingPreview, 'billedSale' | 'status'> {
    const agreedCents = billedTotalOf(lines);
    const priced = sale && 'price' in sale ? sale.price : null;
    if (priced && priced.agreedCents !== agreedCents) {
      throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_TOTAL_MISMATCH', { serviceOrderTotalCents: agreedCents, saleTotalCents: priced.agreedCents });
    }
    // Nota no valor do preço e que pode sair: a prévia é a de sempre.
    const price = priced && (priced.taxesOnTopCents !== 0 || priced.fiscalBlock) ? priced : null;
    return {
      orderId: seen.row.id, number: seen.row.number, version: seen.row.version, customerPartyId: seen.row.customerPartyId, lines, totalCents: price?.totalCents ?? agreedCents,
      ...(price ? { agreedCents, taxesOnTopCents: price.taxesOnTopCents, ...(price.taxes ? { taxes: price.taxes } : {}), fiscalBlock: price.fiscalBlock } : {}),
      serviceOrderTotalCents: seen.content.totalCents, paymentTerms: terms, installments: price?.installments ?? installmentsFor(agreedCents, terms, today), productFiscalOperation: fiscal,
      previewHash: previewHashOf(seen.row, lines, agreedCents, terms, fiscal, price),
    };
  }

  /** O pedido da venda da OS, igual na prévia e no faturar. */
  private saleRequest(seen: SeenOrder, lines: ServiceOrderBillingLine[], terms: NormalizedTerms, fiscal: ProductFiscalOperation | null,
    acknowledge?: { readinessHash: string }): BillingSaleRequest {
    return {
      serviceOrderId: seen.row.id, serviceOrderNumber: seen.row.number, customerPartyId: seen.row.customerPartyId, issueDate: seen.today, lines,
      installments: installmentsFor(billedTotalOf(lines), terms, seen.today), idempotencyKey: serviceOrderSaleKey(seen.row.id), fiscalOperation: saleFiscalOperation(lines, fiscal),
      ...(acknowledge ? { acknowledgeFiscalBlock: acknowledge } : {}),
    };
  }

  private async priceSale(ctx: ServiceOrderContext, request: BillingSaleRequest): Promise<PricedSale | undefined> {
    if (!this.deps.sales.price) return undefined;
    try {
      return { price: await this.deps.sales.price(ctx, request) };
    } catch (error) {
      return { error };
    }
  }

  /** Prévia do faturamento (sem gravar nada). OS faturada: a prévia traz a venda em `billedSale`. */
  async preview(ctx: ServiceOrderContext, orderId: string, paymentTerms?: ServiceOrderPaymentTerms,
    options: ServiceOrderBillingPreviewOptions = {}): Promise<ServiceOrderBillingPreview> {
    const read = await this.core.transaction(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, orderId, false);
      const billedSale = row.status === 'faturada' ? await this.deps.sales.findByServiceOrder(tx, ctx, row.id) : null;
      return { row, content: await this.core.content(tx, ctx, row), hasAcceptance: await this.hasAcceptance(tx, ctx, row), returned: await this.returned(tx, ctx, row), billedSale,
        today: await this.todayOf(tx, ctx) };
    });
    const { today } = read;
    const terms = normalizeBillingTerms(paymentTerms, today);
    if (read.row.status !== 'faturada') this.assertBillable(read.row, read.hasAcceptance);
    const lines = billingLines(read.content, read.returned);
    // OS já faturada: a natureza já está na venda (nada a escolher).
    const fiscal = read.row.status === 'faturada' ? null : await this.fiscalOperation(ctx, lines, options.fiscalOperationRuleId, today);
    const undecided = fiscal?.required === true && fiscal.chosen === null;
    const sale = read.row.status === 'faturada' || undecided ? undefined : await this.priceSale(ctx, this.saleRequest(read, lines, terms, fiscal));
    if (sale && 'error' in sale && (blocksBilling(sale.error) || !isSalesRefusal(sale.error))) throw sale.error;
    // Outra recusa de Vendas (cliente, item): quem fatura vê o motivo ao faturar, como sempre; o total fica por confirmar.
    const totalPending = this.deps.sales.price !== undefined && (undecided || (sale !== undefined && 'error' in sale));
    return { ...this.build(read, lines, terms, today, fiscal, sale), ...(totalPending ? { totalPending: true as const } : {}), status: read.row.status, billedSale: read.billedSale };
  }

  /** Fatura a OS (service_orders: aprovar, conferido na rota antes do corpo). */
  async bill(ctx: ServiceOrderContext, orderId: string, input: ServiceOrderBillInput): Promise<ServiceOrderBillResult> {
    // 1. Leitura curta (sem trava): o 404 vem ANTES de chave, hash e estado; repetição e OS já faturada devolvem a venda.
    const seen = await this.core.transaction(ctx, async (tx): Promise<SeenOrder | ServiceOrderBillResult> => {
      const row = await this.core.loadVisible(tx, ctx, orderId, false);
      const replayed = await this.replay(tx, ctx, row, input);
      if (replayed) return replayed;
      return { row, content: await this.core.content(tx, ctx, row), hasAcceptance: await this.hasAcceptance(tx, ctx, row), returned: await this.returned(tx, ctx, row),
        today: await this.todayOf(tx, ctx) };
    });
    if ('replayed' in seen) return seen;
    const keyHash = this.core.keyHash(input.idempotencyKey);
    const { today } = seen;
    const terms = normalizeBillingTerms(input.paymentTerms, today);
    this.assertBillable(seen.row, seen.hasAcceptance);
    const lines = billingLines(seen.content, seen.returned);
    // Natureza da operação da peça: escolha inválida (422) ou ausente com mais de uma regra de NF-e (422) antes do hash.
    const fiscal = await this.fiscalOperation(ctx, lines, input.fiscalOperationRuleId, today);
    if (fiscal?.required && fiscal.chosen === null) throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_FISCAL_RULE_REQUIRED', { options: fiscal.options.length });
    // 2. Leituras de Vendas sem transação aberta (pessoa, itens do catálogo, tabela de preço, configuração) e o valor da nota.
    const request = this.saleRequest(seen, lines, terms, fiscal, input.acknowledgeFiscalBlock);
    const priced = await this.priceSale(ctx, request);
    if (priced && 'error' in priced && blocksBilling(priced.error)) throw priced.error;
    const built = this.build(seen, lines, terms, today, fiscal, priced);
    if (typeof input.previewHash !== 'string' || !HASH.test(input.previewHash) || input.previewHash !== built.previewHash) {
      throw new ServiceOrderBillingError('SERVICE_ORDER_PREVIEW_STALE', { version: seen.row.version });
    }
    const fingerprint = this.fingerprint(input, terms);
    if (priced && 'error' in priced) throw priced.error;
    const prepared = priced ? priced.price.prepared : await this.deps.sales.prepare(ctx, request);

    // 3. Uma transação: OS (T1) → venda nova da F2 (crédito, número, recebíveis, comissão) → OS faturada → chave.
    const attempt = () => this.core.transaction(ctx, async (tx): Promise<ServiceOrderBillResult> => {
      const row = await this.core.loadVisible(tx, ctx, orderId, true);
      const replayed = await this.replay(tx, ctx, row, input);
      if (replayed) return replayed;
      if (row.version !== seen.row.version) throw new ServiceOrderBillingError('SERVICE_ORDER_PREVIEW_STALE', { version: row.version });
      this.assertBillable(row, await this.hasAcceptance(tx, ctx, row));
      // FIX-O10C: devolução gravada entre a leitura e esta transação (a devolução trava a OS antes) = prévia velha.
      if (returnedSignature(await this.returned(tx, ctx, row)) !== returnedSignature(seen.returned)) {
        throw new ServiceOrderBillingError('SERVICE_ORDER_PREVIEW_STALE', { version: row.version, returned: true });
      }
      const sale = await this.deps.sales.confirm(tx, ctx, prepared);
      if (sale.totalCents !== built.totalCents) {
        throw new ServiceOrderBillingError('SERVICE_ORDER_BILLING_TOTAL_MISMATCH', { serviceOrderTotalCents: built.totalCents, saleTotalCents: sale.totalCents });
      }
      const updated = await this.deps.module.orders.transitionInTransaction(tx, ctx, row, 'faturada', {
        allowBilling: true, auditAfter: { saleId: sale.id, saleNumber: sale.number, totalCents: sale.totalCents },
      });
      await this.core.repository.insertRequest(tx, ctx, { keyHash, operation: 'bill', fingerprint, orderId: row.id, actorId: ctx.actorId, createdAt: this.clock.now().toISOString() });
      return { order: await this.core.toOrder(tx, ctx, updated), sale, replayed: false };
    });
    try {
      return await attempt();
    } catch (error) {
      if (this.core.isRequestConflict(error)) return attempt();
      throw error;
    }
  }

  /** A natureza escolhida entra no corpo comparado só quando informada (a chave antiga, sem ela, continua valendo). */
  private fingerprint(input: ServiceOrderBillInput, terms: NormalizedTerms): string {
    const rule = typeof input.fiscalOperationRuleId === 'string' ? { fiscalOperationRuleId: input.fiscalOperationRuleId.toLowerCase() } : {};
    const aware = input.acknowledgeFiscalBlock ? { acknowledgeFiscalBlock: input.acknowledgeFiscalBlock.readinessHash } : {};
    return fingerprintText(canonicalServiceOrderJson({ previewHash: input.previewHash, terms, ...rule, ...aware }));
  }

  /**
   * Repetição: a mesma chave (mesmo pedido, mesma pessoa, mesma OS) devolve a venda; a mesma chave com outro corpo → 409; a
   * OS já faturada (outra chave, outra pessoa ou a corrida perdida) devolve a venda que existe. Chave inválida aqui não
   * recusa: a conferência da chave vem depois (o replay da OS faturada não depende dela).
   */
  private async replay(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, input: ServiceOrderBillInput): Promise<ServiceOrderBillResult | null> {
    let keyHash: string | null;
    try {
      keyHash = this.core.keyHash(input.idempotencyKey);
    } catch {
      keyHash = null;
    }
    const existing = keyHash === null ? null : await this.core.repository.findRequest(tx, ctx, keyHash);
    if (existing) {
      const terms = normalizeBillingTerms(input.paymentTerms, await this.todayOf(tx, ctx));
      this.core.matchesRequest(existing, { operation: 'bill', orderId: row.id, actorId: ctx.actorId, fingerprint: this.fingerprint(input, terms) });
    }
    if (!existing && row.status !== 'faturada') return null;
    const sale = await this.deps.sales.findByServiceOrder(tx, ctx, row.id);
    if (!sale) {
      if (existing) throw new ServiceOrderError('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
      throw new ServiceOrderBillingError('SERVICE_ORDER_NOT_BILLABLE', { status: row.status });
    }
    return { order: await this.core.toOrder(tx, ctx, row), sale, replayed: true };
  }
}

export function createServiceOrderBillingService<Tx>(deps: ServiceOrderBillingDependencies<Tx>): ServiceOrderBillingService<Tx> {
  return new ServiceOrderBillingService(deps);
}
