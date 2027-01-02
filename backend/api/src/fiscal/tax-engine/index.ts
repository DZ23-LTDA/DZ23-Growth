/**
 * F4-C3: motor tributário do regime atual (ADR-0004). Puro: recebe o insumo, o resolvedor das regras (C1) ligado ao
 * escopo e a consulta dos códigos fiscais pela data do fato (B6). As funções de ICMS e PIS/COFINS ficam expostas para
 * reúso pelo CT-e (M2), NFCom (M5) e NFGas (M6) — adendo DEC-69 — sem duplicar regra.
 */
export * from './calculation.types.js';
export { calculateTaxes } from './calculate.js';
export { allocateHeader, itemGrossCents } from './allocation.js';
export type { AllocatedItem, HeaderAmounts, ItemAmounts } from './allocation.js';
export {
  CSOSN_BEHAVIOR,
  ICMS_CST_BEHAVIOR,
  ICMS_MONOPHASE_CSTS,
  icmsBaseCents,
  icmsOwn,
  IMPORTED_ORIGINS,
  ipiIntegratesIcmsBase,
  resolveIcmsRate,
} from './icms.js';
export type { IcmsRate, IcmsRateQuery } from './icms.js';
export { applyMva, icmsSt, resolveIcmsStRule } from './icms-st.js';
export type { IcmsStRule } from './icms-st.js';
export { difalAmount, difalApplies, resolveDifalRule, resolveFcpRule } from './difal.js';
export { IPI_TAXED_CSTS, IPI_UNTAXED_CSTS, ipiAmount, resolveIpiRate, tipiRuleId } from './ipi.js';
export type { IpiRate } from './ipi.js';
export { PIS_COFINS_TAXED_CSTS, PIS_COFINS_UNTAXED_CSTS, pisCofinsAmount, PIS_COFINS_BASE_REVIEW, pisCofinsBaseCents, pisCofinsHighlighted, resolvePisCofinsRate } from './pis-cofins.js';
export { issAmount, resolveIssRate } from './iss.js';
export { computeWithholdings, waived, WITHHOLDING_WAIVERS } from './withholdings.js';
export type { WithholdingItem } from './withholdings.js';
export { CalculationLog, checkCode, line, lookupRule, rateOf, refOf } from './rule-lookup.js';
export type { RuleRef } from './rule-lookup.js';
export { bindTaxRuleResolver, fiscalCodeLookupFromRepository } from './engine-ports.js';
export {
  buildTaxCalculationSnapshot,
  canonicalJson,
  InMemoryTaxCalculationRepository,
  PostgresTaxCalculationRepository,
  taxCalculationId,
  taxInputSha256,
} from './calculation.repository.js';
export type {
  TaxCalculationRepository,
  TaxCalculationScope,
  TaxCalculationSnapshot,
  TaxCalculationSnapshotInput,
} from './calculation.repository.js';
// F4-C4: IBS, CBS e Imposto Seletivo (funções puras reutilizáveis por CT-e, NFCom e NFGas).
export * from './ibs-cbs.js';
export * from './selective-tax.js';
export * from './reform-extension.js';
