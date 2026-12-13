/**
 * F4-M6 (REQ-F4-113; adendo DEC-69, Parte M): impostos da NFGas (76) — ICMS (alíquota interna da regra da empresa,
 * decisão 2 do plano), PIS/COFINS (C3) e IBS/CBS (C4, indicador `ind_nfgas` da cClassTrib) pelo núcleo das notas por
 * contrato (`utility/utility-tax.ts`). Fonte do leiaute: MOC NFGas 1.00g Anexo I (imposto, campos 129–226), NT NFGas
 * 2026.004 v1.02 e 2026.002 RTC. Sem grupo de ICMS do Simples no leiaute: recusa. Puro: sem banco, sem relógio.
 */
import { calculateUtilityTaxes } from '../utility/utility-tax.js';

import type { FiscalProfileVersion, OperationRule } from '../../profile/fiscal-profile.types.js';
import type { UtilityTaxDependencies, UtilityTaxOutcome } from '../utility/utility-tax.js';

export interface GasTaxInput {
  factDate: string;
  knownAt: Date;
  establishment: { id: string; uf: string; cityIbge: string; profile: FiscalProfileVersion };
  /** Local do consumo: município da unidade consumidora. */
  consumer: { uf: string; cityIbge: string };
  /** Regra por operação "Fornecimento de gás" (C2) vigente na data do fato. */
  operation: OperationRule;
  /** vProd de cada item, em centavos. */
  items: Array<{ itemId: string; valueCents: number }>;
}

/** ICMS, PIS, COFINS e IBS/CBS por item da NFGas. Recusa com TODAS as lacunas juntas (`{ ok: false, gaps }`). */
export function calculateGasTaxes(input: GasTaxInput, deps: UtilityTaxDependencies): Promise<UtilityTaxOutcome> {
  return calculateUtilityTaxes({ model: 'nfgas', ...input }, deps);
}
