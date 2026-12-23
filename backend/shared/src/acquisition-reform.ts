/**
 * FIX-CUSTO-2027 (R-F6-34 e R-F6-35; regra e fontes oficiais em `evidencias/F08/K1/CUSTO-2027.md`): CBS, IBS e Imposto Seletivo no
 * custo de aquisição da nota de compra EMITIDA a partir de 01/01/2027.
 *
 * Os três são cobrados POR FORA (LC 214/2025, art. 12, § 2º, I): não estão no `vProd` nem no `vNF`, só no `vNFTot`. Logo:
 *
 *   | Comprador (perfil fiscal na data da nota)                     | CBS e IBS do item                                    |
 *   |---------------------------------------------------------------|------------------------------------------------------|
 *   | Lucro Real, Lucro Presumido (regime regular)                  | não somam nem subtraem; crédito A CONFIRMAR           |
 *   | Simples que optou pelo regime regular (`simples_hibrido`)     | não somam nem subtraem; crédito A CONFIRMAR           |
 *   | Simples na guia única, MEI                                    | SOMAM ao custo                                        |
 *   | Simples acima do sublimite, imune/isenta, sem perfil          | SOMAM ao custo, com aviso (crédito não é presumido)   |
 *
 * - Monofásico (combustível, `gIBSCBSMono`): SEMPRE soma ao custo. A LC 214, art. 180, veda o crédito do combustível comprado para
 *   distribuição, comercialização ou revenda, e o DZ23 não sabe o destino da compra: no regime regular a pessoa confere.
 * - Imposto Seletivo: SEMPRE soma ao custo, com aviso.
 * - Crédito do fornecedor do Simples (`gTribSN`, NT 2026.005): já está dentro do preço. Só é guardado como crédito a confirmar.
 * - "A confirmar" não é saldo disponível: a apropriação depende da extinção do débito (LC 214, arts. 47 e 48) e é da F8.
 * - Nota de 2026: nada disto vale (a CBS e o IBS de 2026 são de teste e não mudam o custo).
 *
 * Módulo puro: centavos inteiros do documento, soma exata, nada estimado por alíquota (ADR-0001).
 */
import { ACQUISITION_TAX_REGIMES } from './acquisition-credits.js';

import type { AcquisitionCreditPolicy } from './acquisition-credits.js';

/** Primeiro dia de emissão com a regra nova (LC 214/2025, arts. 344 e 347; ADCT, art. 126). */
export const REFORM_COST_SINCE = '2027-01-01';

/** A nota emitida nesta data (AAAA-MM-DD) segue a regra de 2027? */
export function usesReformCost(issuedOn: string): boolean {
  return issuedOn >= REFORM_COST_SINCE;
}

/**
 * Primeiro dia do mês de emissão escrito na chave de acesso (posições 3 a 6, AAMM): a data de quem não tem `dhEmi` nem emissão gravada.
 * Basta o mês, porque a regra muda num dia 1º. null = chave fora do formato.
 */
export function issuedMonthOfAccessKey(accessKey: string | null | undefined): string | null {
  const match = /^\d{2}(\d{2})(0[1-9]|1[0-2])[0-9A-Z]{38}$/u.exec(accessKey ?? '');
  return match ? `20${match[1]}-${match[2]}-01` : null;
}

/** Os tributos da reforma de um item, como vieram na nota (centavos). */
export interface ReformItemTaxes {
  cbsCents: number;
  ibsCents: number;
  /** Combustível monofásico (`vTotCBSMonoItem` e `vTotIBSMonoItem`). */
  monoCbsCents: number;
  monoIbsCents: number;
  /** Imposto Seletivo (`IS/vIS`). */
  selectiveCents: number;
  /** Fornecedor do Simples (`gTribSN`): dentro do preço, fora do total de impostos por fora. */
  simplesCbsCents: number;
  simplesIbsCents: number;
  /** `indTransicao408 = 1`: fornecimento ainda tributado por PIS e COFINS (LC 214, art. 408). */
  transition408: boolean;
}

export const NO_REFORM_TAXES: ReformItemTaxes = Object.freeze({
  cbsCents: 0, ibsCents: 0, monoCbsCents: 0, monoIbsCents: 0, selectiveCents: 0, simplesCbsCents: 0, simplesIbsCents: 0, transition408: false,
});

export type ReformTreatment = 'credito_a_confirmar' | 'soma_ao_custo';
export type ReformTreatmentReason =
  | 'regime_regular' | 'simples_regime_regular' | 'simples_guia_unica' | 'mei' | 'simples_excesso_sublimite' | 'imune_isenta' | 'sem_perfil_fiscal';

export interface ReformCostRules {
  treatment: ReformTreatment;
  reason: ReformTreatmentReason;
  /** Frase para a pessoa, em português. */
  message: string;
}

const RULES: Readonly<Record<ReformTreatmentReason, Omit<ReformCostRules, 'reason'>>> = {
  regime_regular: { treatment: 'credito_a_confirmar', message: 'CBS e IBS são cobrados por fora e ficam fora do custo. O crédito fica guardado como "a confirmar".' },
  simples_regime_regular: {
    treatment: 'credito_a_confirmar', message: 'A empresa do Simples optou pelo regime regular de CBS e IBS: eles ficam fora do custo e o crédito fica guardado como "a confirmar".',
  },
  simples_guia_unica: { treatment: 'soma_ao_custo', message: 'A empresa do Simples paga CBS e IBS na guia única e não tem crédito: os dois somam ao custo.' },
  mei: { treatment: 'soma_ao_custo', message: 'O MEI não tem crédito de CBS e IBS: os dois somam ao custo.' },
  simples_excesso_sublimite: {
    treatment: 'soma_ao_custo', message: 'Empresa do Simples acima do sublimite: não presumimos crédito, então CBS e IBS somam ao custo. Confirme com o contador.',
  },
  imune_isenta: { treatment: 'soma_ao_custo', message: 'Empresa imune ou isenta: não presumimos crédito, então CBS e IBS somam ao custo. Confirme com o contador.' },
  sem_perfil_fiscal: {
    treatment: 'soma_ao_custo',
    message: 'O estabelecimento não tem regime tributário na data da nota: não presumimos crédito, então CBS e IBS somam ao custo. Configure o regime em Configurações fiscais.',
  },
};

function reasonOf(policy: AcquisitionCreditPolicy | null | undefined): ReformTreatmentReason {
  const regime = policy?.regime ?? null;
  if (regime === null || !(ACQUISITION_TAX_REGIMES as readonly string[]).includes(regime)) return 'sem_perfil_fiscal';
  if (regime === 'imune_isenta') return 'imune_isenta';
  // LC 214, art. 41, § 2º: o MEI fica nas regras do próprio regime.
  if (regime === 'mei') return 'mei';
  if (regime === 'lucro_real' || regime === 'lucro_presumido') return 'regime_regular';
  if (policy?.ibsCbsRegime === 'simples_hibrido') return 'simples_regime_regular';
  return regime === 'simples_excesso_sublimite' ? 'simples_excesso_sublimite' : 'simples_guia_unica';
}

/** O que o regime do estabelecimento faz com a CBS e o IBS da nota de 2027 em diante (tabela do topo). */
export function reformCostRules(policy: AcquisitionCreditPolicy | null | undefined): ReformCostRules {
  const reason = reasonOf(policy);
  return { ...RULES[reason], reason };
}

/** Os regimes em que o crédito não é presumido e a pessoa é avisada. */
export const REFORM_UNCERTAIN_REASONS: ReadonlySet<ReformTreatmentReason> = new Set(['simples_excesso_sublimite', 'imune_isenta', 'sem_perfil_fiscal']);

export interface ReformItemOutcome {
  /** Imposto por fora que entra no custo do item. */
  addedToCostCents: number;
  cbsCreditCents: number;
  ibsCreditCents: number;
}

export function reformItemOutcome(rules: ReformCostRules, taxes: ReformItemTaxes): ReformItemOutcome {
  const always = taxes.monoCbsCents + taxes.monoIbsCents + taxes.selectiveCents;
  return rules.treatment === 'credito_a_confirmar'
    ? { addedToCostCents: always, cbsCreditCents: taxes.cbsCents + taxes.simplesCbsCents, ibsCreditCents: taxes.ibsCents + taxes.simplesIbsCents }
    : { addedToCostCents: always + taxes.cbsCents + taxes.ibsCents, cbsCreditCents: 0, ibsCreditCents: 0 };
}

/** Todos os impostos por fora do item (o que o `vNFTot` tem a mais que o `vNF`). */
export function outsideTaxesCents(taxes: ReformItemTaxes): number {
  return taxes.cbsCents + taxes.ibsCents + taxes.monoCbsCents + taxes.monoIbsCents + taxes.selectiveCents;
}

/**
 * De onde veio o valor devido ao fornecedor: `vnf` = nota de 2026 (vale o total da nota, como sempre); `vnftot` = campo da nota;
 * `calculado` = a nota não traz o vNFTot (exigido em produção só a partir de 26/04/2027): vNF + impostos por fora.
 */
export type NoteAmountDueSource = 'vnf' | 'vnftot' | 'calculado';
/** `cents` é nulo só em `vnf` (o chamador usa o total da nota que já usava). */
export type NoteAmountDue = { source: 'vnf'; cents: null } | { source: 'vnftot' | 'calculado'; cents: number };