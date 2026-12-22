/**
 * R27-A2 (ADR-0001; plano da R27, seção 4): composição de preço — quanto do que o cliente paga é da empresa e quanto é
 * tributo cobrado por fora (CBS e IBS; IPI e ICMS-ST prontos e desligados, R-27-06).
 *
 * Aqui só há tipos e o erro. A composição NÃO calcula imposto: pergunta ao motor (`tax-engine/calculateTaxes`) e resolve
 * "qual é o valor sem imposto e quanto o cliente paga". Dinheiro em centavos inteiros (`*Cents`).
 */

import type { FiscalPreviewRequest, FiscalPreviewScope } from '../tax-engine/preview.service.js';
import type { TaxCalculationResult } from '../tax-engine/index.js';
import type { PriceTaxMode, SaleTaxSplit } from '../../../../shared/src/price-tax.js';

export type { PriceTaxMode, SaleTaxSplit };

/* ------------------------------------------------------------------------------------------------
 * O que o motor responde sobre uma linha
 * ---------------------------------------------------------------------------------------------- */

/** Tributos por fora que podem receber o centavo que falta (a NT 2025.002 aceita 1 centavo de diferença em cada um). */
export const ADJUSTABLE_TAXES = ['cbs', 'ibs_uf', 'ibs_mun'] as const;
export type AdjustableTax = (typeof ADJUSTABLE_TAXES)[number];

/** Outros tributos que somam no total da nota (MOC 7.0, vNF). Nunca recebem ajuste de centavo. */
export const OTHER_ON_TOP_TAXES = ['ipi', 'icms_st'] as const;
export type OtherOnTopTax = (typeof OTHER_ON_TOP_TAXES)[number];

export interface TaxPiece {
  baseCents: number;
  /** Alíquota efetiva (depois da redução), como veio da regra. */
  ratePpm: number;
  amountCents: number;
}

export interface OtherOnTopPiece {
  taxKind: OtherOnTopTax;
  amountCents: number;
}

export interface LineTaxes {
  cbs: TaxPiece;
  ibs_uf: TaxPiece;
  ibs_mun: TaxPiece;
  /** Ausente quando a linha não tem (ou quando a conta não foi ligada para isso). */
  otherOnTop?: readonly OtherOnTopPiece[];
}

/** Tributos por fora da linha se o valor sem imposto dela for `netCents`. O motor entra por aqui. */
export type EvaluateLine = (netCents: number) => LineTaxes;

/** A mesma pergunta para várias linhas de uma vez (o motor é assíncrono e calcula a nota inteira). */
export type EvaluateLines = (requests: ReadonlyArray<{ index: number; netCents: number }>) => Promise<readonly LineTaxes[]>;

/**
 * O que fazer com o centavo que não fecha: `tributo` = vai para CBS/IBS, no máximo 1 em cada (NF-e e NFC-e);
 * `desconta` = o cliente paga até 3 centavos a menos (NFS-e, em que a SEFIN calcula os tributos).
 */
export type ResiduePolicy = 'tributo' | 'desconta';

/* ------------------------------------------------------------------------------------------------
 * Resultado
 * ---------------------------------------------------------------------------------------------- */

export interface SolvedLine {
  agreedCents: number;
  netCents: number;
  /** Tributos finais, já com o ajuste de centavo. */
  taxes: LineTaxes;
  /** Tributos que receberam 1 centavo para o total fechar. */
  adjusted: readonly AdjustableTax[];
  payableCents: number;
  /** `desconta`: centavos do combinado que ficaram de fora. */
  unadjustedCents: number;
}

/** Partes da linha na nota, sem o imposto: produto − desconto + frete + seguro + outras = total. */
export interface NetParts {
  productCents: number;
  discountCents: number;
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  totalCents: number;
}

export interface ComposedLine {
  lineIndex: number;
  /** Valor combinado da linha, já com desconto e frete rateados. */
  agreedCents: number;
  net: NetParts;
  taxes: { cbsCents: number; ibsUfCents: number; ibsMunCents: number };
  adjusted: readonly AdjustableTax[];
  payableCents: number;
  unadjustedCents: number;
  /** Só quando há IPI ou ICMS-ST e a conta foi ligada para somá-los. */
  otherOnTop?: readonly OtherOnTopPiece[];
}

export interface ComposedAmounts {
  mode: PriceTaxMode;
  residue: ResiduePolicy;
  lines: ComposedLine[];
  payableCents: number;
  netCents: number;
  cbsCents: number;
  ibsCents: number;
  unadjustedCents: number;
  /** Só quando há IPI ou ICMS-ST somado. Cliente paga = sem imposto + CBS + IBS + este valor. */
  otherOnTopCents?: number;
  /** Regras e versão do motor que decidiram os números. */
  rules: TaxCalculationResult['rules'];
  engineVersion: TaxCalculationResult['engineVersion'];
}

export type NoEffectReason = 'regra_so_informativa' | 'guia_unica' | 'mei';

/** Resposta da conta pura. `sem_efeito`: quem chama segue o caminho de hoje, sem linha nova e sem mudar centavo. */
export type PriceComposition =
  | { kind: 'sem_efeito'; reason: NoEffectReason }
  | { kind: 'composta'; value: ComposedAmounts };

/* ------------------------------------------------------------------------------------------------
 * Porta do serviço (quem implementa é a C1; quem grava é o repositório da A3)
 * ---------------------------------------------------------------------------------------------- */

export type CompositionInput = FiscalPreviewRequest & { mode: PriceTaxMode };

/** A conta pura com o hash do insumo e das regras (o serviço da C1 calcula o hash). */
export interface ComposedPrice extends ComposedAmounts {
  compositionHash: string;
}

export type CompositionResult =
  | { kind: 'sem_efeito'; reason: NoEffectReason }
  | { kind: 'bloqueada'; gateId: string; message: string; nextStep: string }
  | { kind: 'composta'; value: ComposedPrice };

export interface PriceCompositionPort<Tx> {
  /** Fora da transação: lê perfil, regra e cliente, calcula e devolve o resultado com hash. Não grava. */
  prepare(scope: FiscalPreviewScope, input: CompositionInput): Promise<CompositionResult>;
  /** Dentro da transação da venda: confere o hash com o que está gravado agora e grava. Mudou → 409 PRICE_COMPOSITION_STALE. */
  commit(tx: Tx, scope: FiscalPreviewScope, prepared: ComposedPrice, origin: { kind: string; id: string }): Promise<SaleTaxSplit>;
  /** Composição gravada da origem; `null` = a regra vigente não cobra tributo por fora naquele fato. */
  find(tx: Tx, scope: FiscalPreviewScope, origin: { kind: string; id: string }): Promise<SaleTaxSplit | null>;
}

/* ------------------------------------------------------------------------------------------------
 * Erros
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  PRICE_COMPOSITION_AMOUNT_INVALID: [400, 'Valor inválido na conta do preço: use centavos inteiros, sem sinal e dentro do limite do sistema.'],
  PRICE_COMPOSITION_PARTS_MISMATCH: [400, 'Produto, desconto, frete e outras despesas não somam o valor combinado da linha. Confira os valores da venda.'],
  PRICE_COMPOSITION_ENGINE_INVALID: [422, 'O cálculo dos impostos devolveu um valor que não fecha com a base e a alíquota. Não confirme a venda e avise o suporte.'],
  PRICE_COMPOSITION_EFFECT_UNKNOWN: [422, 'Não dá para saber se a CBS e o IBS são cobrados nesta venda. Confira o regime da empresa e as regras com o contador.'],
  PRICE_COMPOSITION_NOT_CLOSABLE: [422, 'Este preço não fecha em centavos com os impostos dentro. Mude o preço em alguns centavos ou use o preço sem imposto.'],
  PRICE_COMPOSITION_OTHER_ON_TOP_NOT_ENABLED: [422, 'A venda tem IPI ou ICMS-ST por fora, e a cobrança desses impostos ainda não está liberada aqui. Fale com o contador.'],
  PRICE_COMPOSITION_SELECTIVE_TAX_UNSUPPORTED: [422, 'A venda tem Imposto Seletivo, que o DZ23 ainda não soma no preço. Fale com o contador.'],
  PRICE_RETURN_QUANTITY_INVALID: [400, 'Quantidade da devolução inválida: informe uma quantidade maior que zero.'],
  PRICE_RETURN_OVER_SOLD: [409, 'A devolução passa da quantidade vendida. Confira o que já foi devolvido.'],
} as const satisfies Record<string, readonly [number, string]>;

export type PriceCompositionErrorCode = keyof typeof ERRORS;

export class PriceCompositionError extends Error {
  readonly expose = true;
  readonly statusCode: (typeof ERRORS)[PriceCompositionErrorCode][0];

  constructor(readonly code: PriceCompositionErrorCode, readonly detail?: string) {
    super(detail === undefined ? ERRORS[code][1] : `${ERRORS[code][1]} (${detail})`);
    this.name = 'PriceCompositionError';
    this.statusCode = ERRORS[code][0];
  }
}
