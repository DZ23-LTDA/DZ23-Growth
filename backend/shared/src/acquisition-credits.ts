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
 * - Os valores do crédito vêm SÓ do documento (XML da NF-e autorizada): ICMS destacado (`vICMS`) ou, de fornecedor do Simples, o
 *   crédito permitido (`vCredICMSSN`); `vPIS` e `vCOFINS` dos grupos PIS/COFINS do item. Nada é estimado por alíquota.
 *
 * Módulo puro (sem banco): os valores são centavos inteiros e a soma é exata (sem arredondamento; ADR-0001).
 */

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
  real_abate_icms_pis_cofins: 'Lucro Real: o custo de aquisição abate o ICMS, o PIS e a COFINS recuperáveis da nota. IPI e ICMS-ST ficam no custo.',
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

/** Os tributos de um item da nota que podem virar crédito (centavos do documento). */
export interface AcquisitionItemTaxes {
  /** ICMS destacado (`vICMS`) ou crédito do Simples (`vCredICMSSN`). Ausente = 0. */
  icmsCents?: number;
  pisCents?: number;
  cofinsCents?: number;
}

export interface RecoverableCredits {
  icmsCents: number;
  pisCents: number;
  cofinsCents: number;
  totalCents: number;
}

export const NO_RECOVERABLE_CREDITS: RecoverableCredits = Object.freeze({ icmsCents: 0, pisCents: 0, cofinsCents: 0, totalCents: 0 });

/** O crédito recuperável do item pelo regime: soma exata, em centavos (sem rateio nem arredondamento). */
export function recoverableCredits(rules: AcquisitionCreditRules, taxes: AcquisitionItemTaxes): RecoverableCredits {
  const icmsCents = rules.abates.icms ? taxes.icmsCents ?? 0 : 0;
  const pisCents = rules.abates.pisCofins ? taxes.pisCents ?? 0 : 0;
  const cofinsCents = rules.abates.pisCofins ? taxes.cofinsCents ?? 0 : 0;
  return { icmsCents, pisCents, cofinsCents, totalCents: icmsCents + pisCents + cofinsCents };
}
