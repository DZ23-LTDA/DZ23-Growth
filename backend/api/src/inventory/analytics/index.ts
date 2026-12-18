export { ABC_DEFAULT_CUTS, classifyAbc } from './abc.js';
export { formatHundredths, turnover, turnoverByQuantity } from './turnover.js';
export { replenishmentStatus, suggestPurchase } from './replenishment.js';
export { ANALYTICS_DEFAULT_DAYS, ANALYTICS_MAX_DAYS, resolveAnalyticsPeriod } from './period.js';
export { INVENTORY_ANALYTICS_ERROR_CODES, InventoryAnalyticsError, inventoryAnalyticsErrorStatus } from './analytics.types.js';
export {
  CONSUMPTION_KINDS, CONSUMPTION_RETURN_KINDS, InMemoryInventoryAnalyticsRepository, OPEN_PURCHASE_STATUSES, PostgresInventoryAnalyticsRepository,
  inMemoryInventoryAnalyticsBackend, postgresInventoryAnalyticsBackend,
} from './analytics.repository.js';
export { ANALYTICS_MAX_PRODUCTS, ANALYTICS_SOURCE, InventoryAnalyticsService } from './analytics.service.js';

export type { AbcClass, AbcInputRow, AbcRow } from './abc.js';
export type { ReplenishmentInput, ReplenishmentStatus } from './replenishment.js';
export type {
  AnalyticsBaseQuery, AnalyticsContext, AnalyticsLocation, AnalyticsPeriod, InventoryAnalyticsBackend, InventoryAnalyticsErrorCode, InventoryAnalyticsRepository,
  OpenPurchaseRow, ProductAggregateQuery, ProductAggregateRow,
} from './analytics.types.js';
export type {
  AbcItem, AbcQuery, AbcReport, InventoryAnalyticsDeps, ReplenishmentItem, ReplenishmentQuery, ReplenishmentReport, TurnoverItem, TurnoverReport, TurnoverValueBasis,
  TurnoverValueBlock,
} from './analytics.service.js';
