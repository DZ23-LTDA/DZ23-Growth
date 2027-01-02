/**
 * F4-C1: regras tributárias versionadas e bi-temporais (ADR-0004). O motor (C3/C4) recebe um `TaxRuleResolver`
 * montado com repositório e relógio injetados; nada aqui lê o relógio do servidor.
 */
export * from './tax-rule.types.js';
export { REFORM_CHARGE_SINCE, reformCharges, reformChargeStart } from './reform-calendar.js';
export {
  canonicalMatchKey,
  compareSpecificity,
  instantKey,
  isCalendarDate,
  isVisibleAt,
  matchApplies,
  normalizeMatch,
  normalizeRuleContent,
  sameRuleContent,
  SCOPE_RANK,
  scopeKey,
  specificityVector,
} from './tax-rule.model.js';
export type { TaxRuleContent } from './tax-rule.model.js';
export { createTaxRuleResolver, selectTaxRule, taxKindLabel, validateQuery } from './tax-rule.resolver.js';
export { PostgresTaxRuleRepository, recordCompanyTaxRuleVersion, selectTaxRuleCandidates } from './tax-rule.repository.js';
export type { CompanyTaxRuleWrite, TaxRuleCandidateQuery, TaxRuleRepository } from './tax-rule.repository.js';
export { InMemoryTaxRuleRepository } from './in-memory-tax-rule.repository.js';
export { icmsBaseAnswerOf, icmsBaseExceptionOf } from './icms-base-choice.js';
export type { IcmsBaseChoiceInput } from './icms-base-choice.js';
export { CompanyTaxRulesService, inMemoryCompanyTaxRulesBackend, postgresCompanyTaxRulesBackend } from './company-tax-rules.service.js';
export type {
  CompanyTaxRuleAudit,
  CompanyTaxRulesBackend,
  CompanyTaxRulesList,
  CompanyTaxRulesScope,
  CompanyTaxRuleView,
  IcmsBaseChoiceView,
  InMemoryCompanyTaxRulesBackend,
} from './company-tax-rules.service.js';
export {
  applyNationalTaxRules,
  CATALOG_LOAD_LOCK,
  DEFAULT_TAX_RULE_FILES,
  defaultOriginalsDirectory,
  NATIONAL_TAX_RULES_FORMAT,
  readNationalTaxRulesFile,
  readTaxRuleFiles,
} from './tax-rule.loader.js';
export type { CatalogApplySummary, CatalogClient, CatalogRuleEntry, NationalTaxRulesFile, TaxRuleFilesBundle } from './tax-rule.loader.js';
