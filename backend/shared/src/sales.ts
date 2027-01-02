/**
 * F2-C2: documentos de venda (orçamento, pedido e venda), compartilhados entre o backend e o front.
 *
 * Dinheiro em centavos inteiros (`Cents`), percentuais em pontos-base (`Bp`; 1000 = 10 %),
 * quantidades em texto decimal com até 4 casas ("0.5"), datas em `AAAA-MM-DD`. Só import de tipo: o
 * front importa este arquivo pelo caminho relativo.
 *
 * Os estados e as transições também estão no banco (migração 20261202000700_f2_documentos_de_venda.sql,
 * `dz23_private.sales_transition_allowed` e o CHECK de status); o teste estático confere que são os
 * mesmos.
 */
import type { CommissionTaxBase, PriceTaxMode } from './price-tax.js';

export const SALES_DOCUMENT_KINDS = ['orcamento', 'pedido', 'venda'] as const;
export type SalesDocumentKind = (typeof SALES_DOCUMENT_KINDS)[number];

export const SALES_STATUSES = {
  orcamento: ['rascunho', 'enviado', 'aprovado', 'recusado', 'expirado', 'convertido'],
  pedido: ['aberto', 'faturado', 'cancelado'],
  venda: ['confirmada', 'cancelada'],
} as const;
export type SalesStatusOf<K extends SalesDocumentKind> = (typeof SALES_STATUSES)[K][number];
export type SalesDocumentStatus = SalesStatusOf<SalesDocumentKind>;

/** Estado com que cada tipo nasce. */
export const SALES_INITIAL_STATUS = { orcamento: 'rascunho', pedido: 'aberto', venda: 'confirmada' } as const satisfies {
  [K in SalesDocumentKind]: SalesStatusOf<K>;
};

/**
 * Transições permitidas (de → para). Fora desta lista, o serviço recusa (`SALES_TRANSITION_INVALID`)
 * e o banco também. Orçamento: enviar, aprovar, recusar, expirar e converter (em pedido ou venda);
 * recusado e expirado podem voltar a rascunho para revisão; convertido é final. Pedido: faturar
 * (vira venda) ou cancelar. Venda: só cancelar.
 */
export const SALES_TRANSITIONS = {
  orcamento: [
    ['rascunho', 'enviado'],
    ['rascunho', 'aprovado'],
    ['rascunho', 'expirado'],
    ['rascunho', 'convertido'],
    ['enviado', 'rascunho'],
    ['enviado', 'aprovado'],
    ['enviado', 'recusado'],
    ['enviado', 'expirado'],
    ['enviado', 'convertido'],
    ['aprovado', 'recusado'],
    ['aprovado', 'expirado'],
    ['aprovado', 'convertido'],
    ['recusado', 'rascunho'],
    ['expirado', 'rascunho'],
  ],
  pedido: [
    ['aberto', 'faturado'],
    ['aberto', 'cancelado'],
  ],
  venda: [
    ['confirmada', 'cancelada'],
  ],
} as const satisfies { [K in SalesDocumentKind]: ReadonlyArray<readonly [SalesStatusOf<K>, SalesStatusOf<K>]> };

/** Estados em que itens, valores, parcelas e cabeçalho ainda podem mudar. */
export const SALES_EDITABLE_STATUSES = {
  orcamento: ['rascunho', 'enviado', 'aprovado'],
  pedido: ['aberto'],
  venda: [],
} as const satisfies { [K in SalesDocumentKind]: ReadonlyArray<SalesStatusOf<K>> };

/**
 * Venda confirmada: só estes campos mudam (o resto é `SALE_LOCKED`). F2-FIX16: o vendedor saiu — a
 * venda já gerou comissão e conta no relatório "por vendedor"; para corrigir, cancele e refaça.
 */
/**
 * A venda nasceu de um orçamento do caixa: guardou a origem dele (PEND-278), mas nunca passou pelo caixa. É venda de Vendas, com documento de
 * origem e sem a marca que o espelho do caixa leva nas observações internas. A mesma regra em SQL é `notPosMirror` (`sales-channel.sql.ts`).
 */
export const bornFromPosQuote = (sale: { origin: string; sourceDocumentId?: string | null | undefined; internalNotes?: string | null | undefined }): boolean =>
  sale.origin === 'pdv' && Boolean(sale.sourceDocumentId) && !(sale.internalNotes ?? '').includes('"pdvSaleId"');

export const SALE_CONFIRMED_EDITABLE_FIELDS = ['notes', 'internalNotes'] as const;
export type SaleConfirmedEditableField = (typeof SALE_CONFIRMED_EDITABLE_FIELDS)[number];

/** Estado "cancelado" de cada tipo (o orçamento não se cancela: é recusado ou expira). */
export const SALES_CANCELLED_STATUSES = ['cancelado', 'cancelada'] as const;

/**
 * F3-E6: 'pix_automatico' (Pix Automático do contrato recorrente) entra no fim da lista; os CHECKs de
 * `sales_contracts.payment_method` e `sales_document_installments.method` foram ampliados na migração
 * 20261203001300 (as migrações da F2, 000700 e 000800, têm a lista sem ele).
 */
export const PAYMENT_METHODS = [
  'boleto', 'pix', 'cartao_credito', 'cartao_debito', 'dinheiro', 'transferencia', 'a_combinar', 'outro', 'pix_automatico',
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/**
 * F5-E4: `ordem_servico` = venda do faturamento da OS (migração 20261213001050; a F2 nasceu com as cinco primeiras). A venda
 * guarda a OS em `serviceOrderId` (uma venda viva por OS) e o estoque da venda IGNORA esta origem (as peças saíram na E3).
 */
export const SALES_ORIGINS = ['manual', 'pdv', 'contrato', 'funil', 'importacao', 'ordem_servico'] as const;
export type SalesOrigin = (typeof SALES_ORIGINS)[number];

export const SALES_DISCOUNT_TYPES = ['valor', 'percentual'] as const;
export type SalesDiscountType = (typeof SALES_DISCOUNT_TYPES)[number];

/** Desconto do cabeçalho: `valor` em centavos; `percentual` em pontos-base (0 a 10 000). */
export interface SalesDiscount { type: SalesDiscountType; value: number }

export interface SalesItemInput {
  itemId: string;
  variantId?: string;
  description?: string;
  /** Texto decimal com ponto e até 4 casas, maior que zero ("3", "0.5"). */
  quantity: string;
  unitPriceCents: number;
  /** Desconto da linha em centavos. */
  discountCents?: number;
}

export interface SalesInstallment { number: number; dueDate: string; amountCents: number; method: PaymentMethod }

export interface SalesDocumentItem extends SalesItemInput {
  id: string;
  description: string;
  /**
   * Custo unitário do item na hora da venda (para margem e comissão sobre lucro). FIX-O10A (M-02): nas respostas da API só vem
   * para quem vê o custo do catálogo (dono, R-F5-08 ou products.edit); para os outros a chave não vem — a tela não depende dela.
   */
  costCents?: number;
  /** Quantidade × preço − desconto da linha. */
  lineTotalCents: number;
  /** Parte do desconto do cabeçalho que cabe a esta linha (rateio proporcional ao total da linha). */
  allocatedDiscountCents: number;
}

export interface SalesTotals {
  itemsCents: number;
  discountCents: number;
  freightCents: number;
  otherCostsCents: number;
  /** R27: total menos o combinado (tributos por fora; na NFS-e pode ser até -3 centavos por item). Ausente quando é 0. */
  taxesOnTopCents?: number;
  totalCents: number;
}

export interface SalesDocument {
  id: string;
  kind: SalesDocumentKind;
  number: number;
  status: SalesDocumentStatus;
  partyId: string;
  salespersonId?: string;
  priceListId?: string;
  issueDate: string;
  validUntil?: string;
  deliveryDate?: string;
  financeCategoryId?: string;
  costCenterId?: string;
  bankAccountId?: string;
  items: SalesDocumentItem[];
  discount: SalesDiscount;
  freightCents: number;
  otherCostsCents: number;
  totals: SalesTotals;
  installments: SalesInstallment[];
  notes?: string;
  internalNotes?: string;
  fiscalNotes?: string;
  fiscalOperationNature?: string;
  /** F4-H1: regra de operação (natureza de operação da C2) escolhida para a nota da venda. */
  fiscalOperationRuleId?: string;
  origin: SalesOrigin;
  sourceDocumentId?: string;
  /** F5-E4: a ordem de serviço faturada por esta venda (só com origem `ordem_servico`; não muda depois). */
  serviceOrderId?: string;
  opportunityId?: string;
  contractId?: string;
  ownerId: string;
  approvedDiscountBy?: string;
  /** R27: o preço combinado já tem CBS e IBS (`inclui`) ou eles somam por cima (`sem`). Ausente = `inclui`. */
  priceTaxMode?: PriceTaxMode;
  isDemo: boolean;
  createdAt: string;
  updatedAt: string;
  /** FIX-REV-E: a versão lida (microssegundos do banco); volta em `version` ao salvar. Não é o `updatedAt`. */
  version: string;
  /** Quem gravou por último (para o 409 dizer quem mudou). */
  updatedBy?: string;
}

export interface SalesDocumentEvent {
  id: string;
  documentId: string;
  /** `undefined` no evento de criação. */
  fromStatus?: SalesDocumentStatus;
  toStatus: SalesDocumentStatus;
  reason?: string;
  actorId: string;
  createdAt: string;
}

export interface SalesSettings {
  /** Desconto máximo sem aprovação (pontos-base; 10 000 = sem limite). */
  maxDiscountBp: number;
  defaultValidityDays: number;
  defaultInstallments: number;
  defaultIntervalDays: number;
  quoteFooter?: string;
  /** R27: o preço cadastrado já tem CBS e IBS? Ausente = `inclui`. */
  priceTaxMode?: PriceTaxMode;
  /** R27: base da comissão. Ausente = `combinado`. */
  commissionTaxBase?: CommissionTaxBase;
}

/** R-F6-73: a parte das configurações que o formulário de venda e o PDF do orçamento usam, aberta a quem vê vendas (sem a numeração). */
export type SalesRules = Pick<SalesSettings, 'maxDiscountBp' | 'defaultValidityDays' | 'quoteFooter'> & {
  /** R27-C6: só vem quando o preço é cadastrado sem CBS e IBS. */
  priceTaxMode?: 'sem';
};

export const DEFAULT_SALES_SETTINGS: Readonly<SalesSettings> = Object.freeze({
  maxDiscountBp: 10000,
  defaultValidityDays: 30,
  defaultInstallments: 1,
  defaultIntervalDays: 30,
});

/** Limites aceitos (iguais aos CHECKs do banco). */
export const SALES_LIMITS = Object.freeze({
  maxItems: 1000,
  maxInstallments: 120,
  maxValidityDays: 3650,
  maxIntervalDays: 365,
  maxNotesLength: 5000,
  maxQuoteFooterLength: 2000,
  maxReferenceLength: 200,
  maxDescriptionLength: 500,
});

export function isSalesDocumentKind(value: unknown): value is SalesDocumentKind {
  return typeof value === 'string' && (SALES_DOCUMENT_KINDS as readonly string[]).includes(value);
}

export function isSalesStatusOf(kind: SalesDocumentKind, status: unknown): status is SalesDocumentStatus {
  return typeof status === 'string' && (SALES_STATUSES[kind] as readonly string[]).includes(status);
}
