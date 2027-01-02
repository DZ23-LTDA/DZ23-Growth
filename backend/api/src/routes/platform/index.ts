export {
  handlePlatformAudit,
  handlePlatformAiMemory,
  handlePlatformBilling,
  handlePlatformCompanies,
  handlePlatformFeatureFlags,
  handlePlatformIntegrationRotate,
  handlePlatformEvolutionInventory,
  handlePlatformIntegrations,
  handlePlatformIntegrationTest,
  handlePlatformLogs,
  handlePlatformOverview,
  handlePlatformSaveSettings,
  handlePlatformSecurityAlerts,
  handlePlatformSecretRotation,
  handlePlatformSecretRotationAttest,
  handlePlatformServices,
  handlePlatformHealth,
  handlePlatformSettings,
  handlePlatformTenants,
  handlePlatformUsers,
  handlePlatformWebhookRetry,
  handlePlatformWebhooks,
} from './platform.handlers.js';

export { handlePlatformSecondFactorRequests, handlePlatformSecondFactorResolve } from './second-factor-requests.handlers.js';
export { handlePlatformCloseUnreleasedPayment, handlePlatformUnreleasedPayments } from './unreleased-payments.handlers.js';
export { handlePlatformCloseUnknownRefund, handlePlatformUnknownRefunds } from './unknown-refunds.handlers.js';
export { handlePlatformStoppedWork, handlePlatformStoppedWorkRetry } from './stopped-work.handlers.js';
export { handlePlatformAggregate } from './platform-aggregate.handlers.js';
export type {
  PlatformAggregateEntry,
  PlatformAggregateOrigem,
  PlatformAggregateProduct,
  PlatformAggregateResponse,
  PlatformAggregateRow,
} from './platform-aggregate.types.js';
export type { PlatformAggregateRepository } from './platform-aggregate.repository.js';
