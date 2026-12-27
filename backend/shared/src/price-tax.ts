/**
 * R27-A3: modo do preço (com ou sem CBS e IBS dentro) e a separação gravada entre receita e tributo, compartilhados entre o
 * backend e o front. Dinheiro em centavos inteiros (`Cents`).
 *
 * As listas também estão no banco (migração 20261228000100_r27_preco_e_tributos.sql); o teste estático confere que são iguais.
 * Quem calcula é `fiscal/price-composition`; todo o resto LÊ `SaleTaxSplit`.
 */

import type { IcmsBaseAnswer } from './icms-base-choice.js';

/** `inclui`: o preço combinado já tem CBS e IBS dentro. `sem`: eles somam por cima do combinado. */
export const PRICE_TAX_MODES = ['inclui', 'sem'] as const;
export type PriceTaxMode = (typeof PRICE_TAX_MODES)[number];
export const DEFAULT_PRICE_TAX_MODE: PriceTaxMode = 'inclui';

/** Base da comissão: o preço combinado ou o valor sem CBS e IBS. */
export const COMMISSION_TAX_BASES = ['combinado', 'sem_cbs_ibs'] as const;
export type CommissionTaxBase = (typeof COMMISSION_TAX_BASES)[number];
export const DEFAULT_COMMISSION_TAX_BASE: CommissionTaxBase = 'combinado';

/** P257: com o que a venda foi confirmada. A nota usa isto, mesmo que a empresa troque a escolha depois. */
export type ConfirmedTaxBase = {
  /** Instante das regras da conta (ISO 8601, UTC). */
  knownAt: string;
  /** Por estado: a CBS e o IBS entraram na base do ICMS? Vazio quando a conta não perguntou. */
  icmsBase: Partial<Record<string, IcmsBaseAnswer>>;
};

/** O instante em que a venda foi confirmada. */
export const confirmedAt = (base: ConfirmedTaxBase): Date => new Date(base.knownAt);

export type SaleTaxSplitLine = {
  itemId: string;
  lineIndex: number;
  netCents: number;
  cbsCents: number;
  ibsCents: number;
  payableCents: number;
  /** IPI e ICMS-ST cobrados na linha (D7). Ausente quando não há. */
  otherOnTopCents?: number;
};

/** Composição gravada de uma venda, ciclo de contrato, OS ou venda do caixa. Cliente paga = líquido + CBS + IBS (+ IPI e ICMS-ST). */
export type SaleTaxSplit = {
  compositionId: string;
  compositionHash: string;
  mode: PriceTaxMode;
  /** O que o cliente paga = total da nota com os tributos. */
  payableCents: number;
  /** Sem CBS e IBS: receita da empresa. */
  netCents: number;
  cbsCents: number;
  ibsCents: number;
  /** IPI e ICMS-ST cobrados (D7). Ausente quando não há. */
  otherOnTopCents?: number;
  confirmed?: ConfirmedTaxBase;
  lines: SaleTaxSplitLine[];
};

/** Quanto do que o cliente pagou (ou recebeu de volta) é tributo a repassar: CBS e IBS; IPI e ICMS-ST. */
export type CollectedTaxes = { cbsIbsCents: number; otherOnTopCents: number };

/** R27-C6: o que o servidor diz antes de a pessoa escolher se o preço cadastrado já tem CBS e IBS. */
export type PriceTaxGuide = {
  /** `false`: a empresa não cobra CBS e IBS fora do preço (Simples na guia única, MEI, imune); não há o que escolher. */
  applies: boolean;
  /** Se dá para escolher "somar na cobrança"; fechado, o motivo para mostrar. */
  onTop: { available: true; reason: null } | { available: false; reason: string };
  /** Uma venda de exemplo, com o ICMS dito em `icmsPercent`. `null`: falta alíquota ou regime, e nenhum número é inventado. */
  example: { priceCents: number; icmsPercent: number; includedTaxesCents: number; includedNetCents: number; onTopPayableCents: number } | null;
  /** Continuam como estão quando a escolha muda (tabela de preço: só a que tem escolha própria). */
  unchanged: { openQuotes: number; contracts: number; priceLists: number };
};

/**
 * O nome da diferença entre o preço combinado e o total. Positiva: impostos que somam. Negativa (R-R27-B6-04): o imposto está dentro do preço do
 * serviço, nenhuma nota fecha no valor combinado, e o cliente paga o total exato mais próximo, até 3 centavos a menos por item.
 */
export function totalDifferenceLabel(cents: number): string {
  return cents < 0 ? 'Ajuste de centavo da nota' : 'Impostos por fora';
}

export function isPriceTaxMode(value: unknown): value is PriceTaxMode {
  return typeof value === 'string' && (PRICE_TAX_MODES as readonly string[]).includes(value);
}

export function isCommissionTaxBase(value: unknown): value is CommissionTaxBase {
  return typeof value === 'string' && (COMMISSION_TAX_BASES as readonly string[]).includes(value);
}
