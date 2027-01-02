/**
 * F4-C3 (ADR-0004 §2.4–§2.7; plano da F4, tarefa C3): tipos do motor do regime atual — ICMS (próprio, redução, ST,
 * DIFAL/FCP), IPI, PIS/COFINS, ISS e retenções federais.
 *
 * - O motor é PURO: recebe o insumo e as dependências (resolvedor das regras da C1 já ligado ao escopo da empresa, e a
 *   consulta dos códigos fiscais pela data do fato, B6). Não lê banco nem relógio; `factDate` e `knownAt` vêm do insumo.
 * - Toda alíquota vem de uma regra (catálogo nacional com ato oficial e SHA-256, ou configuração da empresa validada
 *   pelo contador) ou da regra de operação da C2 (configuração da empresa). Sem regra: o cálculo recusa com a lista de
 *   lacunas (`TaxCalculationError`), nunca com valor inventado.
 * - Dinheiro em centavos inteiros; alíquota em ppm; imposto por item com NBR 5891 (`taxOf`, A6); total = soma dos itens.
 *
 * A C4 (IBS/CBS/IS) acrescenta as suas linhas pelo ponto de extensão `TaxEngineDependencies.extraItemTaxes`
 * (arquivos próprios dela); este módulo não conhece a Reforma.
 */

import { FISCAL_ENGINE_VERSION, FISCAL_ENGINE_VERSION_REFORM, FISCAL_ROUNDING_RULE } from './calculation.repository.js';

import type { FiscalEngineVersion } from './calculation.repository.js';
import type { FiscalCodeType } from '../../../../shared/src/fiscal-codes.js';
import type { FiscalProfileVersion, OperationRule } from '../profile/fiscal-profile.types.js';
import type { ResolveOutcome, TaxDocumentType, TaxKind, TaxRuleQuery } from '../tax-rules/tax-rule.types.js';

export { FISCAL_ENGINE_VERSION, FISCAL_ENGINE_VERSION_REFORM, FISCAL_ROUNDING_RULE };
export type { TaxDocumentType };

/* ------------------------------------------------------------------------------------------------
 * Insumo
 * ---------------------------------------------------------------------------------------------- */

/** Retenções que o TOMADOR faz (a pessoa marca na prévia; o DZ23 não adivinha a natureza do serviço nem o tomador). */
export interface WithholdingInput {
  /**
   * PIS, COFINS e CSLL retidos:
   * - `nenhuma`: o tomador não retém;
   * - `pj_privada`: Lei 10.833/2003, arts. 30 a 32 (dispensa de até R$ 10,00 no total; prestador do Simples não sofre);
   * - `orgao_federal`: IN RFB 1.234/2012 (o IR entra junto, pela regra da empresa do Anexo I; dispensa abaixo de R$ 10,00).
   */
  federal: 'nenhuma' | 'pj_privada' | 'orgao_federal';
  /** IRRF fora do órgão federal (ex.: serviço profissional, Decreto 9.580/2018, art. 714). */
  irrf: boolean;
  /** Retenção previdenciária de cessão de mão de obra (IN RFB 2.110/2022, art. 110). */
  inss: boolean;
}

export interface TaxCalculationItemInput {
  itemId: string;
  description: string;
  ncm: string | null;
  cest: string | null;
  /** Origem da mercadoria (0–8, tabela de origem do MOC 7.0). */
  origin: number | null;
  nbs: string | null;
  lc116: string | null;
  cclasstrib: string | null;
  indOp: string | null;
  /** Quantidade decimal com até 4 casas (ponto). */
  quantity: string;
  unitCents: number;
  /** Desconto incondicional do item. */
  discountCents: number;
  /**
   * R27-JAN: devolução e complementar emitidas a partir da virada (só o servidor preenche). Objeto = a parte da nota original que esta nota
   * leva; `null` = a original não traz base e alíquota (o cálculo recusa em vez de inventar); ausente = conta normal.
   */
  originalIbsCbs?: OriginalIbsCbs | null;
  /**
   * FIX-R27-JAN: devolução, em qualquer data (só o servidor preenche). `null` = a original tem ICMS que não dá para copiar; ausente = conta
   * normal (outras finalidades e pedidos gravados antes desta versão).
   */
  originalTaxes?: OriginalTaxes | null;
  /**
   * R27-B6: preço combinado com CBS e IBS dentro (só o servidor preenche, a partir da composição do preço). As partes da linha já sem esses
   * tributos valem no lugar de preço × quantidade, desconto e rateio do cabeçalho. Ausente = conta normal. Vale para todos os itens ou nenhum.
   */
  composedPrice?: ComposedItemPrice;
  /**
   * R27: devolução (só o servidor preenche). A parte do valor do produto da nota original que esta nota leva, no lugar de preço × quantidade:
   * assim as devoluções em partes somam a original. Ausente = conta normal.
   */
  originalGrossCents?: number;
  /** Só na devolução de linha que teve desconto: o desconto dela na nota original. O desta parte fica gravado no resultado. */
  originalDiscountCents?: number;
  /**
   * R-R27-B6-05, só na devolução: a parte do IPI e do ICMS-ST da nota original que esta nota leva. Vale no lugar do valor recalculado quando a
   * diferença é só de arredondamento: assim as devoluções em partes somam a original.
   */
  originalOnTop?: Partial<Record<'ipi' | 'icms_st', number>>;
}

export interface ComposedItemPrice {
  productCents: number;
  discountCents: number;
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  /** Tributos que recebem 1 centavo para a linha dar o preço combinado (NT 2025.002 aceita 1 centavo em cada um). */
  adjusted: ReadonlyArray<'cbs' | 'ibs_uf' | 'ibs_mun'>;
}

/** ICMS (próprio, diferencial e fundo de pobreza) e, na devolução de venda, PIS e COFINS da nota original. Regras em `original-taxes.ts`. */
export interface OriginalTaxes {
  accessKey: string;
  /** As linhas também dizem PIS e COFINS da original (nota emitida pelo DZ23). Sem isto, eles seguem a regra de hoje. */
  pisCofins: boolean;
  lines: OriginalTaxLine[];
}

export interface OriginalTaxLine {
  taxKind: 'icms' | 'icms_difal' | 'fcp' | 'pis' | 'cofins';
  baseCents: number;
  ratePpm: number;
  amountCents: number;
  informative: boolean;
  detail?: { baseReductionPpm?: number; interstateRatePpm?: number };
}

/** CBS e IBS copiados da nota original (LC 214/2025, arts. 12, § 7º, e 17; NT 2026.005, item 2.4). `lines` vazia: a original não tem. */
export interface OriginalIbsCbs {
  accessKey: string;
  baseCents: number;
  lines: Array<{
    taxKind: 'cbs' | 'ibs_uf' | 'ibs_mun';
    ratePpm: number;
    nominalRatePpm?: number;
    rateReductionPpm?: number;
    amountCents: number;
    informative: boolean;
  }>;
}

/** Id de "regra" das linhas copiadas: `nota-original:<chave>`, versão 1. */
export const ORIGINAL_NOTE_RULE_PREFIX = 'nota-original:';

export interface TaxCalculationInput {
  documentType: TaxDocumentType;
  purpose: OperationRule['purpose'];
  /** Data do fato gerador (AAAA-MM-DD, no fuso do estabelecimento; `fiscalFactDate`, A6). */
  factDate: string;
  /** Instante de conhecimento (relógio injetado de quem chama; vai para o snapshot). */
  knownAt: Date;
  emitter: { establishmentId: string; uf: string; cityIbge: string; profile: FiscalProfileVersion };
  recipient: {
    kind: 'pj' | 'pf' | 'exterior';
    uf: string | 'EX';
    cityIbge: string | null;
    /** indIEDest do MOC: 1 contribuinte; 2 contribuinte isento de inscrição; 9 não contribuinte. */
    icmsTaxpayer: '1' | '2' | '9';
    finalConsumer: boolean;
  };
  operation: OperationRule;
  header: {
    freightCents: number;
    insuranceCents: number;
    otherCents: number;
    /** Desconto incondicional do cabeçalho (rateado nos itens). */
    discountCents: number;
    /** Município de incidência do ISS (LC 116/2003, art. 3º). Ausente: o do estabelecimento (regra do caput). */
    serviceCityIbge?: string | null;
    /** Retenções do tomador (NFS-e). Ausente: nenhuma. */
    withholding?: WithholdingInput;
  };
  items: TaxCalculationItemInput[];
}

/* ------------------------------------------------------------------------------------------------
 * Resultado
 * ---------------------------------------------------------------------------------------------- */

export type ItemTaxLine = {
  taxKind: TaxKind;
  /** CST/CSOSN da linha (ICMS, IPI, PIS/COFINS) ou `null`. */
  cst: string | null;
  baseCents: number;
  /** Alíquota aplicada. Na DIFAL é a DIFERENÇA (interna do destino − interestadual); a interestadual está na linha do ICMS. */
  ratePpm: number;
  amountCents: number;
  ruleId: string;
  ruleVersion: number;
  /** Só destaque/informação (ex.: crédito do Simples, ISS do Simples sem retenção): não é cobrança nesta nota. */
  informative: boolean;
  /** Retido pelo tomador (reduz o líquido esperado do título). */
  withheld: boolean;
  /**
   * Componentes do leiaute que a base e a alíquota sozinhas não mostram (só quando o caso tem; a linha comum não leva o campo):
   * ICMS CST 20/70 → `baseReductionPpm` (pRedBC usado); DIFAL → `interstateRatePpm` (pICMSInter, também no Simples); ICMS-ST →
   * `mvaPpm` e `stBaseReductionPpm` (pMVAST, pRedBCST; modalidade 4 = margem); IBS/CBS com redução → `nominalRatePpm` e
   * `rateReductionPpm` (gRed: alíquota cheia e pRedAliq; `ratePpm` é a efetiva).
   */
  detail?: ItemTaxLineDetail;
};

export interface ItemTaxLineDetail {
  baseReductionPpm?: number;
  interstateRatePpm?: number;
  mvaPpm?: number;
  stBaseReductionPpm?: number;
  nominalRatePpm?: number;
  rateReductionPpm?: number;
  /** ONB-T13: IPI → código de enquadramento legal (cEnq, 3 dígitos) da regra de operação, conferido na tabela `cenq`. */
  legalFrameworkCode?: string;
}

export type TaxCalculationItemResult = {
  itemId: string;
  /** FIX-O13 (item 6): descrição do item do insumo, para a tela de impostos da nota (o snapshot grava o resultado como veio). */
  description?: string;
  /** CFOP da operação (NF-e/NFC-e); `null` na NFS-e. */
  cfop: string | null;
  grossCents: number;
  /** R27: desconto do item. Só na devolução, para a próxima parte saber o que já voltou. */
  discountCents?: number;
  allocated: { freightCents: number; insuranceCents: number; otherCents: number; discountCents: number };
  taxes: ItemTaxLine[];
  warnings: string[];
  /** R27: o que o cliente paga pelo item (NF-e: `vItem`), com CBS e IBS por fora. Só quando a nota tem cobrança. */
  payableCents?: number;
};

export type TaxTotals = Record<TaxKind, { baseCents: number; amountCents: number }> & {
  productsCents: number;
  /** Total da nota sem CBS e IBS (NF-e: `vNF`). */
  documentCents: number;
  withheldCents: number;
  /** O que entra no caixa: o que o cliente paga menos o retido. */
  expectedNetCents: number;
  /** R27: CBS e IBS cobrados por fora do preço. Só existe quando há cobrança: em 2026, no Simples da guia única e no MEI o campo não aparece. */
  taxesOnTopCents?: number;
  /** R27: o que o cliente paga (NF-e: `vNFTot`) = `documentCents` + `taxesOnTopCents`. Aparece junto com ele. */
  payableCents?: number;
};

export interface TaxCalculationResult {
  items: TaxCalculationItemResult[];
  totals: TaxTotals;
  rules: Array<{ id: string; version: number }>;
  warnings: string[];
  engineVersion: FiscalEngineVersion;
  roundingRule: typeof FISCAL_ROUNDING_RULE;
  /** R27: PIS e COFINS extintos na data do fato (LC 214, art. 542). Ausente = existem, ou o regime não os destaca na nota. */
  endedTaxes?: readonly ['pis', 'cofins'];
}

/* ------------------------------------------------------------------------------------------------
 * Dependências (portas)
 * ---------------------------------------------------------------------------------------------- */

/** Situação de um código fiscal na data do fato (tabela oficial carregada, B1–B6). */
export type FiscalCodeStatus =
  | { status: 'valid'; validFrom: string; validTo: string | null; source: string; sourceVersion: string; attributes: Readonly<Record<string, unknown>> }
  | { status: 'not_valid_on'; validFrom: string; validTo: string | null }
  | { status: 'not_found' }
  | { status: 'table_missing' };

export type FiscalCodeLookup = (type: FiscalCodeType, code: string, factDate: string) => Promise<FiscalCodeStatus> | FiscalCodeStatus;

/** Resolvedor já ligado ao escopo (inquilino, empresa, estabelecimento) de quem calcula. */
export type BoundTaxRuleResolve = (query: TaxRuleQuery) => Promise<ResolveOutcome> | ResolveOutcome;

/** Contexto de um item entregue às extensões (C4): bases já rateadas e os critérios do item. */
export interface ItemTaxContext {
  input: TaxCalculationInput;
  item: TaxCalculationItemInput;
  index: number;
  /** Valor do item menos o desconto (próprio + rateado). */
  netCents: number;
  allocated: TaxCalculationItemResult['allocated'];
  cfop: string | null;
  match: TaxRuleQuery['match'];
  /** Linhas do regime atual já calculadas para o item (a extensão não as altera). */
  lines: readonly ItemTaxLine[];
}

export interface ExtraItemTaxesResult {
  lines: ItemTaxLine[];
  rules: Array<{ id: string; version: number }>;
  gaps: TaxGap[];
  warnings: string[];
  /** R27: usou regra com efeito novo da Reforma (o cálculo passa a ser da versão v2 do motor). */
  reformEffect?: boolean;
}

export interface TaxEngineDependencies {
  resolve: BoundTaxRuleResolve;
  codes: FiscalCodeLookup;
  /** Data do fato da nota original (devolução e complementar). */
  originalFactDate?: string | null;
  /** Ponto de extensão (C4: IBS/CBS/IS). Chamado item a item depois do regime atual. */
  extraItemTaxes?: ReadonlyArray<(context: ItemTaxContext, dependencies: Pick<TaxEngineDependencies, 'resolve' | 'codes'>) => Promise<ExtraItemTaxesResult>>;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (lacunas)
 * ---------------------------------------------------------------------------------------------- */

export type TaxGapCode =
  | 'TAX_RULE_NOT_FOUND'
  | 'TAX_RULE_PENDING_OFFICIAL_SOURCE'
  | 'TAX_RULE_AMBIGUOUS'
  | 'TAX_RULE_NOT_APPLICABLE'
  | 'TAX_SETUP_MISSING'
  | 'TAX_CALCULATION_UNSUPPORTED'
  | 'FISCAL_CODE_NOT_VALID_ON'
  | 'FISCAL_CODE_NOT_FOUND'
  | 'FISCAL_CODE_TABLE_MISSING'
  | 'IPI_TIPI_NOT_FOUND'
  | 'IPI_TIPI_EXCEPTION_UNIDENTIFIED';

export interface TaxGap {
  code: TaxGapCode;
  /** Item da lacuna (`null` = a nota inteira). */
  itemId: string | null;
  taxKind: TaxKind | null;
  /** O que falta, em português, com a próxima ação. */
  message: string;
  ruleIds?: string[];
}

export type TaxCalculationErrorCode = 'TAX_CALCULATION_GAPS' | 'TAX_CALCULATION_INPUT_INVALID';

export class TaxCalculationError extends Error {
  readonly expose = true;
  readonly statusCode: 400 | 422;

  constructor(readonly code: TaxCalculationErrorCode, readonly gaps: TaxGap[], detail?: string) {
    super(code === 'TAX_CALCULATION_GAPS'
      ? `Não foi possível calcular os impostos: ${gaps.length} pendência(s). ${gaps.slice(0, 3).map((gap) => gap.message).join(' ')}`.trim()
      : `Dados da nota inválidos para o cálculo: ${detail ?? 'confira os campos.'}`);
    this.name = 'TaxCalculationError';
    this.statusCode = code === 'TAX_CALCULATION_GAPS' ? 422 : 400;
  }
}
