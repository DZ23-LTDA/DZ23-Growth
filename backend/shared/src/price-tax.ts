/**
 * R27-A3: modo do preço (com ou sem CBS e IBS dentro) e a separação gravada entre receita e tributo, compartilhados entre o
 * backend e o front. Dinheiro em centavos inteiros (`Cents`).
 *
 * As listas também estão no banco (migração 20261228000100_r27_preco_e_tributos.sql); o teste estático confere que são iguais.
 * Quem calcula é `fiscal/price-composition`; todo o resto LÊ `SaleTaxSplit`.
 */

/** `inclui`: o preço combinado já tem CBS e IBS dentro. `sem`: eles somam por cima do combinado. */
export const PRICE_TAX_MODES = ['inclui', 'sem'] as const;
export type PriceTaxMode = (typeof PRICE_TAX_MODES)[number];
export const DEFAULT_PRICE_TAX_MODE: PriceTaxMode = 'inclui';

/** Base da comissão: o preço combinado ou o valor sem CBS e IBS. */
export const COMMISSION_TAX_BASES = ['combinado', 'sem_cbs_ibs'] as const;
export type CommissionTaxBase = (typeof COMMISSION_TAX_BASES)[number];
export const DEFAULT_COMMISSION_TAX_BASE: CommissionTaxBase = 'combinado';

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
  lines: SaleTaxSplitLine[];
};

export function isPriceTaxMode(value: unknown): value is PriceTaxMode {
  return typeof value === 'string' && (PRICE_TAX_MODES as readonly string[]).includes(value);
}

export function isCommissionTaxBase(value: unknown): value is CommissionTaxBase {
  return typeof value === 'string' && (COMMISSION_TAX_BASES as readonly string[]).includes(value);
}
