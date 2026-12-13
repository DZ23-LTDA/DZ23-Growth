/**
 * F4-C2: perfil fiscal versionado do estabelecimento e regras por operação (natureza de operação). O motor (C3/C4) e a
 * emissão (D4/H1) leem `profileAt(scope, establishmentId, factDate, knownAt)` e `operationRuleAt(...)`; a escolha do
 * provedor (D5) lê `fiscalProviderOverride` (DEC-69: `null` = `open_notas_br`). Nada aqui lê o relógio do servidor.
 */
export * from './fiscal-profile.types.js';
export {
  BACKFILL_REASON,
  BACKFILL_VALID_FROM,
  FiscalProfileService,
  profileDefaultsFor,
  profileFromCompanyRegime,
  toFiscalProfileVersion,
} from './fiscal-profile.service.js';
export type { BackfilledProfile, FiscalProfileActorContext, FiscalProfileAuditWriter, FiscalProfileChanged } from './fiscal-profile.service.js';
export {
  DEFAULT_OPERATION_RULES,
  DEFAULT_OPERATION_RULES_VALID_FROM,
  OperationRuleService,
  defaultOperationRuleId,
  normalizeOperationRuleInput,
  toOperationRule,
} from './operation-rule.service.js';
export type { DefaultOperationRule } from './operation-rule.service.js';
export { PostgresFiscalProfileRepository, postgresFiscalProfileBackend, translateFiscalProfileError } from './fiscal-profile.repository.js';
export type { FiscalProfileBackend, FiscalProfileRepository, NewOperationRuleRow, NewProfileRow, OperationRuleRow, ProfileRow } from './fiscal-profile.repository.js';
export { InMemoryFiscalProfileRepository, inMemoryFiscalProfileBackend } from './in-memory-fiscal-profile.repository.js';
export type { InMemoryFiscalProfileBackend } from './in-memory-fiscal-profile.repository.js';
