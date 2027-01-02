/**
 * FIX-PEND-78 (decisão da dona delegada ao coordenador em 22/12/2026, registrada em `estado/PENDENCIAS.md`; CPC 16 — Estoques,
 * item 11): o custo de aquisição NÃO inclui os tributos que a empresa recupera. Quais créditos são recuperáveis depende do
 * regime tributário do estabelecimento que recebe a nota (perfil fiscal da F4):
 *
 *   | Regime (perfil fiscal)                          | ICMS | PIS e COFINS | IPI | ICMS-ST |
 *   |-------------------------------------------------|------|--------------|-----|---------|
 *   | Simples Nacional, Simples com excesso, MEI      | não  | não          | não | não     |
 *   | Lucro Presumido                                 | SIM  | não (cumulativos) | não | não |
 *   | Lucro Real com PIS/COFINS não cumulativo        | SIM  | SIM          | não | não     |
 *   | Lucro Real com PIS/COFINS cumulativo            | SIM  | não          | não | não     |
 *   | Imune/isenta, sem perfil fiscal ou desconhecido | não  | não          | não | não     |
 *
 * - IPI: só seria recuperável para o comprador contribuinte do IPI com direito a crédito (indústria ou equiparado). O DZ23 não
 *   guarda essa condição, então o IPI NUNCA é abatido (limitação registrada no README da FIX-PEND-78).
 * - ICMS-ST nunca é recuperável pelo comprador: continua no custo.
 * - Regime que a decisão não cobre (imune/isenta) ou ausente → nada é abatido (o comportamento conservador de antes).
 * - O crédito de ICMS vem do documento (XML da NF-e autorizada): ICMS destacado (`vICMS`) ou, de fornecedor do Simples, o crédito
 *   permitido (`vCredICMSSN`).
 * - O crédito de PIS e COFINS é do comprador e é calculado aqui, não copiado do `vPIS`/`vCOFINS` do fornecedor (que paga pelo regime dele):
 *   1,65 % e 7,6 % sobre a aquisição (com frete, seguro e outras despesas, menos o desconto) sem o ICMS destacado, sem o IPI e sem o ICMS-ST.
 *   Lei 10.637/2002 e Lei 10.833/2003, art. 3º, § 1º e § 2º, III (Lei 14.592/2023); IN RFB 2.121/2022, arts. 169, 171 e 173.
 * - Dá crédito automático o item que o fornecedor vendeu tributado pela alíquota básica (CST 01). Do fornecedor do Simples (CRT 1 ou 2) o
 *   crédito também existe, pelas mesmas alíquotas (ADI RFB 15/2007): ele escreve 49 ou 99 porque recolhe na guia única, e essas situações valem
 *   só para ele. Alíquota diferenciada (monofásico: a revenda não se credita, art. 3º, I, "b") e venda sem a contribuição (art. 3º, § 2º, II)
 *   não dão crédito, nem do Simples. Quem decide o monofásico é o produto (`concentrated-products.ts`), porque o fornecedor do Simples escreve 49
 *   para tudo: código que a lei nomeia fica sem crédito sempre; código duvidoso ou nota sem NCM, só quando a situação também não esclarece. MEI (CRT 4) é isento (LC 123/2006, art. 18-A, § 3º, VI) e "outras operações" do regime normal ficam sem
 *   crédito até o contador confirmar.
 * - Compra para uso da empresa: nenhum crédito automático. Material de uso não dá crédito de ICMS antes de 2033 (LC 87/1996, art. 33, I) nem de
 *   PIS e COFINS (art. 3º, I e II: só revenda e insumo); bem do ativo tem crédito em parcelas, que é do contador.
 *
 * Módulo puro (sem banco): os valores são centavos inteiros (ADR-0001); só o PIS e a COFINS arredondam, pela NBR 5891.
 */

import { concentratedProduct, validNcm } from './concentrated-products.js';
import { taxOf } from './fiscal-math.js';

import type { ConcentratedGroup } from './concentrated-products.js';

/** Alíquotas do crédito no regime não cumulativo (IN RFB 2.121/2022, art. 169), em ppm. */
const PIS_CREDIT_PPM = 16_500;
const COFINS_CREDIT_PPM = 76_000;
/** CST do PIS/COFINS que dá crédito automático: operação tributável pela alíquota básica; do fornecedor do Simples, também "outras saídas" e "outras". */
const CREDIT_CSTS: ReadonlySet<string> = new Set(['01']);
const SIMPLES_SUPPLIER_CREDIT_CSTS: ReadonlySet<string> = new Set(['01', '49', '99']);
const NO_CSTS: ReadonlySet<string> = new Set();
/** A situação que diz, sozinha, que o item foi vendido com a alíquota comum. */
const COMMON_RATE_CST = '01';

/** As situações que dão crédito, pelo regime do fornecedor (CRT da nota; sem CRT = regime normal). */
function creditCstsOf(emitterCrt: string | null | undefined): ReadonlySet<string> {
  if (emitterCrt === '1' || emitterCrt === '2') return SIMPLES_SUPPLIER_CREDIT_CSTS;
  return emitterCrt === '4' ? NO_CSTS : CREDIT_CSTS;
}

/** Os regimes do perfil fiscal (mesma lista de `TaxRegime` da F4-C1; repetida aqui porque `shared` não importa da API). */
export const ACQUISITION_TAX_REGIMES = ['simples_nacional', 'simples_excesso_sublimite', 'mei', 'lucro_presumido', 'lucro_real', 'imune_isenta'] as const;
export type AcquisitionTaxRegime = (typeof ACQUISITION_TAX_REGIMES)[number];

/** O que a regra precisa do perfil fiscal do estabelecimento que recebe a nota (null = sem perfil na data). */
export interface AcquisitionCreditPolicy {
  regime: string | null;
  pisCofinsRegime: string | null;
  /** FIX-CUSTO-2027: `ibs_cbs_regime` do perfil (`simples_hibrido` = o Simples que optou pelo regime regular). Só a nota de 2027 usa. */
  ibsCbsRegime?: string | null;
}

/** Sem perfil fiscal: nada é abatido (custo como antes da FIX-PEND-78). */
export const NO_ACQUISITION_CREDIT: AcquisitionCreditPolicy = Object.freeze({ regime: null, pisCofinsRegime: null });

export type AcquisitionCreditReason =
  | 'simples_sem_credito'
  | 'presumido_abate_icms'
  | 'real_abate_icms_pis_cofins'
  | 'real_cumulativo_abate_icms'
  | 'real_abate_icms_2027'
  | 'presumido_abate_icms_2027'
  | 'regime_sem_credito'
  | 'sem_perfil_fiscal';

export interface AcquisitionCreditRules {
  /** O regime lido do perfil (null = sem perfil fiscal na data). */
  regime: AcquisitionTaxRegime | null;
  abates: { icms: boolean; pisCofins: boolean; ipi: false; icmsSt: false };
  reason: AcquisitionCreditReason;
  /** Frase para a pessoa (prévia da entrada), em português. */
  message: string;
}

const SIMPLES: ReadonlySet<string> = new Set(['simples_nacional', 'simples_excesso_sublimite', 'mei']);

const MESSAGES: Readonly<Record<AcquisitionCreditReason, string>> = {
  simples_sem_credito: 'Empresa do Simples Nacional: o custo de aquisição não abate créditos de ICMS, PIS ou COFINS.',
  presumido_abate_icms: 'Lucro Presumido: o custo de aquisição abate o ICMS recuperável da nota. PIS e COFINS são cumulativos e ficam no custo; IPI e ICMS-ST também.',
  real_abate_icms_pis_cofins: 'Lucro Real: o custo de aquisição abate o ICMS da nota e o crédito de PIS (1,65%) e COFINS (7,6%) que o DZ23 calcula sobre a compra sem o ICMS. IPI e ICMS-ST ficam no custo. '
    + 'Compra de fornecedor do Simples também dá esse crédito. Ficam sem ele o item que já pagou o imposto na fábrica, o que não tem PIS e COFINS, o de MEI e o de uso da empresa: confira com o contador.',
  real_cumulativo_abate_icms: 'Lucro Real com PIS/COFINS cumulativo no perfil fiscal: o custo abate só o ICMS recuperável da nota. IPI e ICMS-ST ficam no custo.',
  real_abate_icms_2027: 'Lucro Real, nota com CBS e IBS cobrados: o custo de aquisição abate só o ICMS recuperável. PIS e COFINS acabaram; IPI e ICMS-ST ficam no custo.',
  presumido_abate_icms_2027: 'Lucro Presumido, nota com CBS e IBS cobrados: o custo de aquisição abate só o ICMS recuperável. IPI e ICMS-ST ficam no custo.',
  regime_sem_credito: 'O regime do perfil fiscal não abate créditos no custo de aquisição.',
  sem_perfil_fiscal: 'O estabelecimento não tem regime tributário na data da nota: o custo de aquisição não abate créditos. Configure o regime em Configurações fiscais.',
};

const rulesOf = (regime: AcquisitionTaxRegime | null, icms: boolean, pisCofins: boolean, reason: AcquisitionCreditReason): AcquisitionCreditRules => ({
  regime, abates: { icms, pisCofins, ipi: false, icmsSt: false }, reason, message: MESSAGES[reason],
});

/**
 * Quais créditos o regime do estabelecimento abate do custo de aquisição (tabela do topo do arquivo). `reform2027` (FIX-CUSTO-2027):
 * a nota foi emitida desde o início da cobrança da CBS. PIS e COFINS acabaram nessa data (ADCT, art. 126, II; LC 214/2025, art. 542), então
 * nenhum regime os abate; se a nota ainda os destacar, a pessoa confere na entrada.
 */
export function acquisitionCreditRules(policy: AcquisitionCreditPolicy | null | undefined, options: { reform2027?: boolean } = {}): AcquisitionCreditRules {
  const regime = policy?.regime ?? null;
  if (regime === null || !(ACQUISITION_TAX_REGIMES as readonly string[]).includes(regime)) return rulesOf(null, false, false, 'sem_perfil_fiscal');
  const known = regime as AcquisitionTaxRegime;
  if (SIMPLES.has(known)) return rulesOf(known, false, false, 'simples_sem_credito');
  if (known === 'lucro_presumido') return rulesOf(known, true, false, options.reform2027 ? 'presumido_abate_icms_2027' : 'presumido_abate_icms');
  if (known === 'lucro_real' && options.reform2027) return rulesOf(known, true, false, 'real_abate_icms_2027');
  if (known === 'lucro_real') {
    return policy?.pisCofinsRegime === 'nao_cumulativo'
      ? rulesOf(known, true, true, 'real_abate_icms_pis_cofins')
      : rulesOf(known, true, false, 'real_cumulativo_abate_icms');
  }
  return rulesOf(known, false, false, 'regime_sem_credito');
}

/** O que um item da nota traz para o crédito (centavos). */
export interface AcquisitionItemTaxes {
  /** ICMS destacado (`vICMS`) ou crédito do Simples (`vCredICMSSN`). Ausente = 0. */
  icmsCents?: number;
  /** CST do PIS e da COFINS escritos pelo fornecedor. */
  pisCst?: string | null;
  cofinsCst?: string | null;
  /** CRT do emitente da nota (1 e 2 = Simples; 3 = regime normal; 4 = MEI). */
  emitterCrt?: string | null;
  /** Aquisição do item com o ICMS, sem IPI nem ICMS-ST: produto − desconto + frete + seguro + outras despesas. */
  acquisitionCents?: number;
  /** NCM do item na nota. */
  ncm?: string | null;
  /** A compra é para uso da empresa (material de uso ou bem do ativo), e não para revender ou produzir. */
  ownUse?: boolean;
}

/** Por que um item ficou sem um crédito que a compra comum daria. */
export type CreditWithheldReason = ConcentratedGroup | 'produto_a_conferir' | 'sem_ncm' | 'uso_proprio';

export const CREDIT_WITHHELD_MESSAGES: Readonly<Record<CreditWithheldReason, string>> = {
  concentrado: 'Sem crédito de PIS e Cofins: este produto já pagou o imposto na fábrica ou na importação, e a lei não dá crédito a quem compra para revender. Se ele for usado na produção, confira com o contador.',
  bebida: 'Sem crédito automático de PIS e Cofins: água, refrigerante e cerveja têm regra própria, e quem vende direto ao consumidor pode não ter crédito. Confira com o contador se há crédito e de quanto.',
  produto_a_conferir: 'Sem crédito de PIS e Cofins: o código do produto (NCM) pode ser de item que já pagou o imposto na fábrica, e a nota do fornecedor do Simples não diz. Confira o produto com o contador.',
  sem_ncm: 'Sem crédito de PIS e Cofins: a nota não traz o código do produto (NCM) completo, e sem ele não dá para saber se a lei permite. Peça o código ao fornecedor e confira com o contador.',
  uso_proprio: 'Compra para uso da empresa: sem crédito automático de ICMS, PIS e Cofins. Máquina ou outro bem durável pode ter crédito em parcelas: confira com o contador.',
};

export interface RecoverableCredits {
  icmsCents: number;
  pisCents: number;
  cofinsCents: number;
  totalCents: number;
}

export const NO_RECOVERABLE_CREDITS: RecoverableCredits = Object.freeze({ icmsCents: 0, pisCents: 0, cofinsCents: 0, totalCents: 0 });

/** O motivo de o item ficar sem crédito de PIS e COFINS pelo produto; `null` = o produto permite. */
function productWithheldReason({ ncm, pisCst, cofinsCst }: AcquisitionItemTaxes): CreditWithheldReason | null {
  const product = concentratedProduct(ncm);
  if (product?.certainty === 'vedado') return product.group;
  if (pisCst === COMMON_RATE_CST && cofinsCst === COMMON_RATE_CST) return null;
  if (product) return 'produto_a_conferir';
  return validNcm(ncm) === null ? 'sem_ncm' : null;
}

/** O que avisar no item: só quando o regime e a situação da nota dariam um crédito que o produto ou o destino da compra tirou. */
export function creditWithheldReason(rules: AcquisitionCreditRules, taxes: AcquisitionItemTaxes): CreditWithheldReason | null {
  if (taxes.ownUse) return rules.abates.icms || rules.abates.pisCofins ? 'uso_proprio' : null;
  const credits = creditCstsOf(taxes.emitterCrt);
  if (!rules.abates.pisCofins || ![taxes.pisCst, taxes.cofinsCst].some((cst) => cst && credits.has(cst))) return null;
  return productWithheldReason(taxes);
}

/** O crédito recuperável do item pelo regime, em centavos. */
export function recoverableCredits(rules: AcquisitionCreditRules, taxes: AcquisitionItemTaxes): RecoverableCredits {
  if (taxes.ownUse) return { ...NO_RECOVERABLE_CREDITS };
  const icmsCents = rules.abates.icms ? taxes.icmsCents ?? 0 : 0;
  const base = rules.abates.pisCofins && productWithheldReason(taxes) === null ? Math.max(0, (taxes.acquisitionCents ?? 0) - (taxes.icmsCents ?? 0)) : 0;
  const credits = creditCstsOf(taxes.emitterCrt);
  const pisCents = taxes.pisCst && credits.has(taxes.pisCst) ? taxOf(base, PIS_CREDIT_PPM) : 0;
  const cofinsCents = taxes.cofinsCst && credits.has(taxes.cofinsCst) ? taxOf(base, COFINS_CREDIT_PPM) : 0;
  return { icmsCents, pisCents, cofinsCents, totalCents: icmsCents + pisCents + cofinsCents };
}
