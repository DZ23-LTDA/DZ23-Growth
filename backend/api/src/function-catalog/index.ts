/** F7-K1: catálogo de funções do sistema (ADR-0012). */
export { ACTION_CARDS } from './entries/index.js';
export { CATALOG_LISTS, deferredCards, exclusions, pendingCards, waitingFunctions } from './exclusions.js';
export { cardJsonSchema } from './json-schema.js';
export type { CardJsonSchema, JsonSchema } from './json-schema.js';
export { AREA_NAMES, READ_ROUTES, buildReadCards } from './read-cards.js';
export { FunctionCatalogError, buildCatalog, canConfirmOutsideSession, coverageProblems, isRead } from './registry.js';
export { MAX_RESULTS, SCREENS, screenOf } from './search.js';
export * from './types.js';
export { ACTIONS_BY_CLOSED_VERSION, CATALOG_VERSION, versionProblem } from './versions.js';
