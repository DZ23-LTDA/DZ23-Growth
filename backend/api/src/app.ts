import Fastify, { LogController } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { randomUUID } from 'node:crypto';

import { AiMemoryAuditRepositoryFactory, AiMemoryAuditService, createQdrantMemoryService } from './ai/memory/index.js';
import type { AgentExecutionService, AgentToolService } from './agent-executions/index.js';
import { WorkspaceModuleAccessService } from './workspace-records/index.js';
import type { WorkspaceModuleAccess } from './workspace-records/index.js';
import {
  SofiaForgetAuditRepositoryFactory,
  SofiaForgetAuditService,
  SofiaForgetIdempotencyRepositoryFactory,
  SofiaForgetIdempotencyService,
  SofiaOrchestratorRepositoryFactory,
  SofiaOrchestratorService,
} from './ai/sofia/index.js';
import {
  AccountFlowRepositoryFactory,
  AccountFlowService,
  Argon2PasswordVerifier,
  AuthAttemptRepositoryFactory,
  AuthAttemptsService,
  AuthSessionAuditRepositoryFactory,
  AuthSessionAuditService,
  CredentialRepositoryFactory,
  CredentialsService,
  SessionRepositoryFactory,
  SessionsService,
} from './auth/index.js';
import {
  BillingService,
  BillingProvisioningService,
  BillingRepositoryFactory,
  BillingRepositoryProxy,
  DrizzleBillingProvisioningRepository,
  InMemoryBillingRepository,
  ResendProvisioningEmailSender,
  StripeNodeBillingGateway,
  createBillingPlansFromEnv,
} from './billing/index.js';
import {
  CompaniesService,
  CompanyPolicy,
  CompanyRepositoryFactory,
  CompanySettingsRepository,
  CompanySettingsService,
} from './companies/index.js';
import { ConfigService } from './config/config.service.js';
import { createLoggerOptions } from './core/logger.js';
import { DatabaseService } from './database/index.js';
import { DeveloperApiKeyRepositoryFactory, DeveloperApiKeyService } from './developer/index.js';
import { registerPublicAssetRoutes } from './plugins/public-assets.js';
import { MembershipRepositoryFactory, MembershipService } from './membership/index.js';
import { DeploymentPlanRepository, OperationalOnboardingRepository, OperationalOnboardingService } from './operational-onboarding/index.js';
import { registerAccountFlowsPlugin } from './plugins/account-flows.js';

declare module 'fastify' {
  interface FastifyInstance {
    workspaceModuleAccess: WorkspaceModuleAccess;
    analytics: AnalyticsService;
    /** F7-K1: catálogo de funções do sistema. Só depois do `ready`, com todas as rotas no contrato. */
    getFunctionCatalog(): FunctionCatalog;
  }
}
import { registerAgentExecutionsPlugin } from './plugins/agent-executions.js';
import { registerAssetsPlugin } from './plugins/assets.js';
import { registerAiMemoryPlugin } from './plugins/ai-memory.js';
import { registerAuthPlugin } from './plugins/auth.js';
import { registerAuthAttemptsPlugin } from './plugins/auth-attempts.js';
import { registerAuthSessionAuditPlugin } from './plugins/auth-session-audit.js';
import { registerBillingPlugin } from './plugins/billing.js';
import { registerBillingProvisioningPlugin } from './plugins/billing-provisioning.js';
import { registerCompaniesPlugin } from './plugins/companies.js';
import { registerConfigPlugin } from './plugins/config.js';
import { registerCredentialsPlugin } from './plugins/credentials.js';
import { registerDatabasePlugin } from './plugins/database.js';
import { registerDeveloperApiKeysPlugin } from './plugins/developer-api-keys.js';
import { registerErrorHandlerPlugin } from './plugins/error-handler.js';
import { registerMembershipPlugin } from './plugins/membership.js';
import { registerOperationalOnboardingPlugin } from './plugins/operational-onboarding.js';
import { registerProviderWebhookEvidencePlugin } from './plugins/provider-webhook-evidence.js';
import { registerInternalRoutesPlugin } from './plugins/internal-routes.js';
import { registerInternalAuthPlugin } from './plugins/internal-auth.js';
import { registerInternalNetworkPlugin } from './plugins/internal-network.js';
import { registerLoggerPlugin } from './plugins/logger.js';
import { registerDelegatedAuthPlugin } from './plugins/delegated-auth.js';
import { registerOAuthClientRoutes } from './plugins/oauth-clients.js';
import { registerConnectionPermissionRoutes } from './plugins/connection-permissions.js';
import { registerConnectionOperationRoutes } from './plugins/connection-operations.js';
import { registerOAuthServerRoutes, type OAuthServerPluginDependencies } from './plugins/oauth-server.js';
import { registerPublicAuthRoutes } from './plugins/public-auth.js';
import { registerPublicAuthTotpRoutes } from './plugins/public-auth-totp.js';
import { registerPublicAutomationRoutes } from './plugins/public-automations.js';
import { registerPublicBillingRoutes } from './plugins/public-billing.js';
import { registerPublicBrandingRoutes } from './plugins/public-branding.js';
import { registerPublicBusinessUnitRoutes } from './plugins/public-business-units.js';
import { registerPublicDeveloperRoutes } from './plugins/public-developer.js';
import { registerPublicDashboardRoutes } from './plugins/public-dashboard.js';
import { registerPublicDocumentRoutes } from './plugins/public-documents.js';
import { registerPublicObservabilityRoutes } from './plugins/public-observability.js';
import { registerPublicOperationalIntelligenceRoutes } from './plugins/public-operational-intelligence.js';
import { registerPublicFiscalFocusRoutes } from './plugins/public-fiscal-focus.js';
import { registerPublicIntegrationConnectionRoutes } from './plugins/public-integration-connections.js';
import { registerPublicIntegrationOAuthRoutes } from './plugins/public-integration-oauth.js';
import { registerInboxLinksRoutes, type InboxLinksPluginDependencies } from './plugins/inbox-links.js';
import { registerPublicApiV1, type PublicApiV1Dependencies } from './plugins/public-api-v1.js';
import { PUBLIC_API_V1_DELEGATED_ROUTES } from './public-api/v1/catalog.js';
import { ROUTE_ACCESS_INVENTORY } from './access-control/route-access-inventory.js';
import { ACTION_CARDS, buildCatalog, buildReadCards, type FunctionCatalog, type OpenApiSource } from './function-catalog/index.js';
import { registerTemporaryFilesCleanup } from './function-catalog/temporary-files.js';
import { registerPublicInboxRoutes } from './plugins/public-inbox.js';
import { registerPublicOnboardingRoutes } from './plugins/public-onboarding.js';
import { registerPublicPasskeyRoutes } from './plugins/public-passkeys.js';
import { registerPublicPrivacyRoutes } from './plugins/public-privacy.js';
import { registerPublicWebVitalsRoutes } from './plugins/public-web-vitals.js';
import { registerPublicProfileRoutes } from './plugins/public-profile.js';
import { registerPublicPlatformRoutes } from './plugins/public-platform.js';
import { registerPublicPosRoutes } from './plugins/public-pos.js';
import { registerPublicPushRoutes } from './plugins/public-push.js';
import { registerPublicSofiaRoutes } from './plugins/public-sofia.js';
import { registerPublicWebhookRoutes } from './plugins/public-webhooks.js';
import { registerPublicWhatsAppRoutes } from './plugins/public-whatsapp.js';
import { registerPublicWorkspaceRecordRoutes } from './plugins/public-workspace-records.js';
import { registerAccessControl, registerAccessProfileRoutes } from './plugins/access-profiles.js';
import { registerCompaniesCreateRoutes } from './plugins/companies-create.js';
import { registerPartiesRoutes } from './plugins/parties.js';
import { registerCatalogRoutes } from './plugins/catalog.js';
import { registerPricingRoutes } from './plugins/pricing.js';
import { CommissionsService, drizzleCommissionStore } from './commissions/index.js';
import { postgresLedgerCommissionPayables } from './commissions/ledger-commission-payables.adapter.js';
import { auditSinkOf, AuditWriteError, recordAuditMaybeInForeignTransaction } from './audit-trail/audit-writer.js';
import { ReconciliationService, postgresReconciliationDeps, reconciliationStatementHooks } from './banking/reconciliation/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from './finance/ledger/ledger.service.js';
import type { FinanceLedgerAuditWriter } from './finance/ledger/ledger.service.js';
import type { DatabaseTransaction } from './database/index.js';
import { createLedgerFinanceRefs } from './finance/ledger-finance-refs.js';
import { createLedgerReceivablesAdapter } from './finance/ledger-receivables.adapter.js';
import { postgresSalesLookups } from './sales/sales.service.js';
import { withPosLedgerReceivables } from './pos/pos-ledger-receivables.js';
import { registerCommissionsRoutes } from './plugins/commissions.js';
import type { CommissionsPluginDependencies } from './plugins/commissions.js';
import { registerSalesRoutes } from './plugins/sales.js';
import { registerSalesReportsRoutes } from './plugins/sales-reports.js';
import { registerCrmRoutes } from './plugins/crm.js';
import type { CrmPluginDependencies } from './plugins/crm.js';
import type { SalesPluginDependencies } from './plugins/sales.js';
import { registerRecurringContractsRoutes } from './plugins/recurring-contracts.js';
import { registerRecurringContractsAdjustmentsRoutes } from './plugins/recurring-contracts-adjustments.js';
import type { RecurringContractsPluginDependencies } from './plugins/recurring-contracts.js';
import { registerImportsRoutes } from './plugins/imports.js';
import { registerLegacyMigrationReportRoutes } from './plugins/legacy-migration-report.js';
import type { ImportsPluginDependencies } from './plugins/imports.js';
import { registerPrivacySubjectsRoutes } from './plugins/privacy-subjects.js';
import type { PrivacySubjectsPluginDependencies } from './plugins/privacy-subjects.js';
import type { LinkedPartyAnonymizer } from './privacy/subject-requests/index.js';
import { registerInventoryLocationRoutes, type InventoryLocationPluginDependencies } from './plugins/inventory-locations.js';
import { registerPurchaseOrdersRoutes, type PurchasesPluginDependencies } from './plugins/purchases-orders.js';
import { registerPurchaseQuotationsRoutes } from './plugins/purchases-quotations.js';
import { registerPosTerminalRoutes, type PosTerminalPluginDependencies } from './plugins/pos-terminals.js';
import { registerServiceOrderRoutes, type ServiceOrderPluginDependencies } from './plugins/service-orders.js';
import { registerInventoryV2Routes, type InventoryV2PluginDependencies } from './plugins/inventory-v2.js';
import { registerPosV2Routes, type PosV2PluginDependencies } from './plugins/pos-v2.js';
import { registerAppointmentRoutes, type AppointmentPluginDependencies } from './plugins/appointments.js';
import { registerPosTefRoutes, type PosTefPluginDependencies } from './plugins/pos-tef.js';
import { registerPurchaseReceiptsRoutes, type PurchaseReceiptsPluginDependencies } from './plugins/purchases-receipts.js';
import { registerInventoryLotsRoutes, type InventoryLotsPluginDependencies } from './plugins/inventory-lots.js';
import { registerInventoryReservationRoutes, type InventoryReservationPluginDependencies } from './plugins/inventory-reservations.js';
import { registerInventoryTransferRoutes, type InventoryTransferPluginDependencies } from './plugins/inventory-transfers.js';
import { registerInventoryCountRoutes, type InventoryCountPluginDependencies } from './plugins/inventory-counts.js';
import { registerInventoryProductionRoutes, type InventoryProductionPluginDependencies } from './plugins/inventory-production.js';
import { registerPurchaseXmlEntryRoutes, type PurchaseXmlEntryPluginDependencies } from './plugins/purchases-xml-entry.js';
import { registerPosV2SalesRoutes, type PosV2SalesPluginDependencies } from './plugins/pos-v2-sales.js';
import { registerInventoryAnalyticsRoutes, type InventoryAnalyticsPluginDependencies } from './plugins/inventory-analytics.js';
import { registerReportsLibraryRoutes, type ReportsLibraryPluginDependencies } from './plugins/reports-library.js';
import { registerOperationalSummaryRoutes, type OperationalSummaryPluginDependencies } from './plugins/reports-operational-summary.js';
import { DATASET_WORKSPACE_MODULE, registerReportsBuilderRoutes, type ReportsBuilderPluginDependencies } from './plugins/reports-builder.js';
import { registerReportsExportsRoutes, type ReportsExportsPluginDependencies } from './plugins/reports-exports.js';
import { registerReportsSchedulesRoutes, type ReportsSchedulesPluginDependencies } from './plugins/reports-schedules.js';
import { registerCustomerHealthRoutes, type CustomerHealthPluginDependencies } from './plugins/customer-health.js';
import { registerMessagingPolicyRoutes, type MessagingPolicyPluginDependencies } from './plugins/messaging-policy.js';
import { definitionExportResolver } from './reports/builder/definition-export.js';
import { postgresDefinitionsRepository } from './reports/views/index.js';
import { registerPurchasePayablesRoutes, type PurchasePayablesPluginDependencies } from './plugins/purchases-payables.js';
import { postgresPurchaseReceiptEffects } from './purchases/payables/index.js';
import { registerServiceOrderExecutionRoutes, type ServiceOrderExecutionPluginDependencies } from './plugins/service-orders-execution.js';
import { registerCardReconciliationRoutes, type CardReconciliationPluginDependencies } from './plugins/card-reconciliation.js';
import { registerPurchaseReturnsRoutes, type PurchaseReturnsPluginDependencies } from './plugins/purchases-returns.js';
import { postgresPurchaseReturnFinance } from './purchases/returns/index.js';
import { registerPosSyncRoutes, type PosSyncPluginDependencies } from './plugins/pos-sync.js';
import { registerPosOverviewRoutes, type PosOverviewPluginDependencies } from './plugins/pos-overview.js';
import { registerPosReportsRoutes, type PosReportsPluginDependencies } from './plugins/pos-reports.js';
import { registerServiceOrderBillingRoutes, type ServiceOrderBillingPluginDependencies } from './plugins/service-orders-billing.js';
import { createSalesInventoryWithReservations } from './inventory/sales-inventory.wiring.js';
import { postgresServiceOrderBackend } from './service-orders/index.js';
import { serviceOrderAcceptanceAnonymizer } from './service-orders/acceptance/party-anonymizer-link.js';
import { registerSalesQuoteShareRoutes } from './plugins/sales-quote-share.js';
import type { SalesQuoteSharePluginDependencies } from './plugins/sales-quote-share.js';
import { registerFinanceSetupRoutes } from './plugins/finance-setup.js';
import type { FinanceSetupPluginDependencies } from './plugins/finance-setup.js';
import { registerBankingStatementPdfRoutes, registerBankingStatementsRoutes } from './plugins/banking-statements.js';
import type { BankingStatementsPluginDependencies } from './plugins/banking-statements.js';
import { registerIntegrationHealthRoutes } from './plugins/integration-health.js';
import type { IntegrationHealthPluginDependencies } from './plugins/integration-health.js';
import { registerBankingConnectionsRoutes } from './plugins/banking-connections.js';
import type { BankingConnectionsPluginDependencies } from './plugins/banking-connections.js';
import { registerOpenFinanceWebhookRoutes } from './plugins/open-finance-webhook.js';
import { bankConnectionsHealthDeps } from './banking/connections/connections.health.js';
import { authorizer as chargesAuthorizer, chargesServiceOptions, registerPaymentsChargesRoutes, type PaymentsChargesPluginDependencies } from './plugins/payments-charges.js';
import { registerPublicChargesRoutes } from './plugins/public-charges.js';
import { registerFinanceTitlesRoutes, type FinanceTitlesPluginDependencies } from './plugins/finance-titles.js';
import { registerSofiaExtractionsRoutes, type SofiaExtractionsPluginDependencies } from './plugins/sofia-extractions.js';
import { registerFinanceCashFlowRoutes } from './plugins/finance-cash-flow.js';
import type { FinanceCashFlowPluginDependencies } from './plugins/finance-cash-flow.js';
import { registerFinanceDreRoutes } from './plugins/finance-dre.js';
import type { FinanceDrePluginDependencies } from './plugins/finance-dre.js';
import { registerFinanceRecurrencesRoutes } from './plugins/finance-recurrences.js';
import type { FinanceRecurrencesPluginDependencies } from './plugins/finance-recurrences.js';
import { registerMarketplaceOrderRoutes } from './plugins/marketplace-orders.js';
import { registerMarketplaceWebhookRoutes } from './plugins/marketplace-webhooks.js';
import { registerPaymentWebhookRoutes } from './plugins/payment-webhooks.js';
import type { PaymentWebhooksPluginDependencies } from './plugins/payment-webhooks.js';
import { pixMandateEventsFor, registerPaymentsMandatesRoutes, type PaymentsMandatesPluginDependencies } from './plugins/payments-mandates.js';
import { paymentBatchesServiceFor, registerPaymentsBatchesRoutes, type PaymentsBatchesPluginDependencies } from './plugins/payments-batches.js';
import { registerBankingReconciliationRoutes, type BankingReconciliationPluginDependencies } from './plugins/banking-reconciliation.js';
import { registerBankingDdaRoutes, type BankingDdaPluginDependencies } from './plugins/banking-dda.js';
import { registerDunningRoutes, type DunningPluginDependencies } from './plugins/dunning.js';
import { registerDunningDeliveryRoutes, type DunningDeliveryPluginDependencies } from './plugins/dunning-delivery.js';
import { registerEstablishmentRoutes, type EstablishmentPluginDependencies } from './plugins/establishments.js';
import { registerFiscalProfileRoutes, type FiscalProfilePluginDependencies } from './plugins/fiscal-profile.js';
import { registerFiscalCertificateRoutes, type FiscalCertificatePluginDependencies } from './plugins/fiscal-certificates.js';
import { registerFiscalDocumentRoutes, type FiscalDocumentPluginDependencies } from './plugins/fiscal-documents.js';
import { registerFiscalWebhookRoutes, type FiscalWebhookPluginDependencies } from './plugins/fiscal-webhooks.js';
import { postgresIssuerSetupReader } from './fiscal/issuer-account/index.js';
import { registerFiscalModelRoutes, type FiscalModelsPluginDependencies } from './plugins/fiscal-models.js';
import { registerFiscalFileRoutes, type FiscalFilePluginDependencies } from './plugins/fiscal-files.js';
import { registerFiscalPreviewRoutes, defaultFiscalPreviewService, type FiscalPreviewPluginDependencies } from './plugins/fiscal-preview.js';
import { createTaxFiscalDocumentComposer, manualFiscalOriginReader, postgresFiscalIssuanceBackend } from './fiscal/issuance/index.js';
import type { FiscalIssuanceBackend } from './fiscal/issuance/index.js';
import { fiscalIssuanceRouting } from './fiscal/issuance/origin-routing.js';
import { postgresFiscalBranchReader } from './fiscal/catalog/index.js';
import { FiscalArchiveService, postgresFiscalArchiveBackend } from './fiscal/archive/index.js';
import type { FiscalArchiveBackend } from './fiscal/archive/index.js';
import { createCteDocumentComposer, createCteOriginReader, postgresTransportServiceBackend } from './fiscal/transport/index.js';
import type { TransportServiceBackend } from './fiscal/transport/index.js';
import { transportEmitterChoice } from './fiscal/transport/carrier-settings.js';
import { createDceFiscalDocumentComposer, environmentFromResolver } from './fiscal/dce/index.js';
import { registerFiscalTransportRoutes, type FiscalTransportPluginDependencies } from './plugins/fiscal-transport.js';
import { createDceWiring, registerFiscalDceRoutes, type FiscalDcePluginDependencies } from './plugins/fiscal-dce.js';
import { postgresFiscalEventQueue, type FiscalEventQueue } from './fiscal/events/event-sends.js';
import { registerFiscalCancellationRoutes, type FiscalCancellationPluginDependencies } from './plugins/fiscal-cancellation.js';
import { registerFiscalReceivedRoutes, type FiscalReceivedPluginDependencies } from './plugins/fiscal-received.js';
import { createTransportTaxPort } from './fiscal/tax-engine/transport/index.js';
import {
  defaultTransportTaxPreviewService,
  registerFiscalTransportPreviewRoutes,
  type FiscalTransportPreviewPluginDependencies,
} from './plugins/fiscal-transport-preview.js';
import { registerFiscalCorrectionLetterRoutes, type FiscalCorrectionLetterPluginDependencies } from './plugins/fiscal-correction-letter.js';
import { registerFunctionFileRoutes } from './plugins/function-files.js';
import { registerFiscalDeliveryRoutes, type FiscalDeliveryPluginDependencies } from './plugins/fiscal-delivery.js';
import { registerFiscalVoidNumbersRoutes, type FiscalVoidNumbersPluginDependencies } from './plugins/fiscal-void-numbers.js';
import { ownOnlyFor as fiscalOwnOnlyFor, registerSalesFiscalRoutes, type SalesFiscalPluginDependencies } from './plugins/sales-fiscal.js';
import { registerFiscalReturnRoutes, type FiscalReturnPluginDependencies } from './plugins/fiscal-returns.js';
import { registerFiscalAutoIssueRoutes, type FiscalAutoIssuePluginDependencies } from './plugins/fiscal-auto-issue.js';
import { registerFiscalRulesRoutes, type FiscalRulesPluginDependencies } from './plugins/fiscal-rules.js';
import { registerFiscalReceivedPayableRoutes, type FiscalReceivedPayablePluginDependencies } from './plugins/fiscal-received-payables.js';
import { registerFiscalBellRoutes, type FiscalBellPluginDependencies } from './plugins/fiscal-bell.js';
import { postgresFiscalFinanceContract, withSettlementEffects, type SettlementLinkService } from './fiscal/settlement/index.js';
import { returnFinanceEffects, type FinanceReturnPort } from './fiscal/events/returns/index.js';
import { postgresCertificateStore, withCertificateRemovalGuard, type CertificateStore } from './fiscal/certificates/index.js';
import { postgresFiscalReturnBackend, withFiscalReturns } from './fiscal/events/returns/index.js';
import type { FiscalReturnBackend } from './fiscal/events/returns/index.js';
import { AutoAccountingEventSink, FiscalAccountingRecorder } from './accounting-events/index.js';
import { PostgresTaxCalculationRepository } from './fiscal/tax-engine/calculation.repository.js';
import type { TaxCalculationRepository } from './fiscal/tax-engine/calculation.repository.js';
import { postgresFiscalOriginSources, postgresOriginDraftDependencies, salesFiscalOriginReaders, withManualIdentification, type FiscalOriginSources } from './fiscal/origins/index.js';
import { createMdfeDocumentComposer, createMdfeOriginReader, postgresManifestBackend } from './fiscal/manifest/index.js';
import type { ManifestBackend } from './fiscal/manifest/index.js';
import { fiscalReferenceMunicipalityNames } from './fiscal/dce/index.js';
import { FiscalReferenceService, PostgresFiscalReferenceRepository } from './fiscal-reference/index.js';
import { registerFiscalManifestRoutes, type FiscalManifestPluginDependencies } from './plugins/fiscal-manifests.js';
import { registerFiscalFleetRoutes, type FiscalFleetPluginDependencies } from './plugins/fiscal-fleet.js';
import { composeNfcom, createNfcomComposer, createUtilityPreviewPort } from './fiscal/telecom/index.js';
import { composeNfgas, createNfgasComposer } from './fiscal/gas/index.js';
import { defaultUtilityEngine, registerFiscalTelecomRoutes, type FiscalTelecomPluginDependencies } from './plugins/fiscal-telecom.js';
import { registerFiscalGasRoutes, type FiscalGasPluginDependencies } from './plugins/fiscal-gas.js';
import { registerFiscalCarrierRoutes, type FiscalCarrierPluginDependencies } from './plugins/fiscal-carrier.js';
import { createOpenNotasReceivedClient, routerReceivedSource } from './fiscal/received/index.js';
import { integrationPaymentConnections } from './payments/payment-connections.js';
import type { PricingPluginDependencies } from './plugins/pricing.js';
import type { PartiesPluginDependencies } from './plugins/parties.js';
import { registerCreditChecksRoutes } from './plugins/credit-checks.js';
import type { CreditChecksPluginDependencies } from './plugins/credit-checks.js';
import { registerFiscalReferenceRoutes } from './plugins/fiscal-reference.js';
import { registerSearchRoutes } from './plugins/search.js';
import { registerOnboardingMissionsRoutes } from './plugins/onboarding-missions.js';
import { requestScopedSearchAccess } from './search/search.service.js';
import { registerPublicLookupRoutes } from './plugins/public-lookups.js';
import { registerPublicLookupsCnpjRoutes } from './plugins/public-lookups-cnpj.js';
import { registerPublicLookupsHolidaysCepRoutes } from './plugins/public-lookups-holidays-cep.js';
import { registerAuditTrailRoutes } from './plugins/audit-trail.js';
import type { AuditRequest, AuditTrailQueryRepository, AuditTrailRepository } from './audit-trail/index.js';
import { registerRequestIdPlugin } from './plugins/request-id.js';
import { registerRedisPlugin } from './plugins/redis.js';
import { registerRoutePolicyPlugin } from './plugins/route-policy.js';
import { registerSecurityPlugins } from './plugins/security.js';
import { registerSessionsPlugin } from './plugins/sessions.js';
import { registerSofiaOrchestratorPlugin } from './plugins/sofia-orchestrator.js';
import { registerStoragePlugin } from './plugins/storage.js';
import { registerSwagger } from './plugins/swagger.js';
import { registerUsersPlugin } from './plugins/users.js';
import { RedisService } from './redis/index.js';
import { registerSystemRoutes } from './routes/system.js';
import { StorageAuditRepositoryFactory, StorageAuditService, StorageService } from './storage/index.js';
import { UserRepositoryFactory, UsersService } from './users/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createAnalytics, type AnalyticsService } from './analytics/index.js';

export async function buildApp(
  config = ConfigService.fromEnv(),
  database = new DatabaseService(config),
  redis = new RedisService(config),
  storage = new StorageService(config),
  storageAudit = new StorageAuditService(new StorageAuditRepositoryFactory(config, database)),
  aiMemory = createQdrantMemoryService(config),
  aiMemoryAudit = new AiMemoryAuditService(new AiMemoryAuditRepositoryFactory(config, database)),
  sofiaForgetAudit = new SofiaForgetAuditService(new SofiaForgetAuditRepositoryFactory(config, database)),
  sofiaForgetIdempotency = new SofiaForgetIdempotencyService(
    new SofiaForgetIdempotencyRepositoryFactory(config, database),
  ),
  sofiaOrchestrator = new SofiaOrchestratorService(new SofiaOrchestratorRepositoryFactory(config, database)),
  users = new UsersService(new UserRepositoryFactory(config, database)),
  membership = new MembershipService(new MembershipRepositoryFactory(config, database)),
  companies = new CompaniesService(new CompanyRepositoryFactory(config, database), new CompanyPolicy(), membership),
  companySettings = new CompanySettingsService(new CompanySettingsRepository(database), companies),
  credentials = new CredentialsService(new CredentialRepositoryFactory(config, database)),
  authAttempts = new AuthAttemptsService(new AuthAttemptRepositoryFactory(config, database)),
  accountFlows = new AccountFlowService(new AccountFlowRepositoryFactory(config, database)),
  authSessionAudit = new AuthSessionAuditService(new AuthSessionAuditRepositoryFactory(config, database)),
  sessions = new SessionsService(new SessionRepositoryFactory(config, database), authSessionAudit),
  operationalOnboarding = new OperationalOnboardingService(new OperationalOnboardingRepository(database), undefined, undefined, new DeploymentPlanRepository(database)),
  billingProvisioning = createBillingProvisioningService(config, database, credentials),
  billing = createBillingService(config, database, billingProvisioning),
  developerApiKeys = new DeveloperApiKeyService(new DeveloperApiKeyRepositoryFactory(config, database)),
  agentExecutions?: AgentExecutionService,
  agentTools?: AgentToolService,
  moduleAccess?: WorkspaceModuleAccess,
  // Fica no fim da lista de propósito: `buildApp` é chamado com argumentos
  // posicionais, e inserir um parâmetro no meio desloca todos os seguintes.
  analytics = createAnalytics(config),
  // F1-D3: trilha de auditoria injetável (testes). Padrão: Postgres com o banco no ar; em memória só
  // fora de produção e sem banco; em produção sem banco, falha fechada (ver SelectingAuditTrailRepository).
  auditTrailRepository?: AuditTrailRepository & AuditTrailQueryRepository,
  // F2-B3: pessoas injetáveis (app de teste: em memória). Padrão: Postgres.
  parties: PartiesPluginDependencies = {},
  // F2-B5: consulta de crédito injetável (app de teste: em memória sobre as pessoas em memória). Padrão: Postgres + CREDIT_PROVIDER do ambiente.
  creditChecks: CreditChecksPluginDependencies = {},
  // F2-C3: preços injetáveis (app de teste: em memória). Padrão: Postgres.
  pricing: PricingPluginDependencies = {},
  // F2-C6: comissões injetáveis (app de teste: em memória). Padrão: Postgres.
  commissions?: CommissionsPluginDependencies,
  // F2-C4: vendas (app de teste: portas e repositórios em memória). Padrão: Postgres + C5 + C6.
  sales: Partial<SalesPluginDependencies> = {},
  // F2-D3: contratos recorrentes (app de teste: em memória). Padrão: Postgres + cache de índices (D2), só leitura.
  recurringContracts: RecurringContractsPluginDependencies = {},
  // F2-E1: importação por planilha (app de teste: em memória). Padrão: Postgres.
  imports: ImportsPluginDependencies = {},
  // F2-C7: funil injetável (app de teste: em memória). Padrão: Postgres + as mesmas portas das vendas.
  crm: Partial<CrmPluginDependencies> = {},
  // F2-H3: LGPD do titular injetável (app de teste: em memória sobre as pessoas em memória). Padrão: Postgres.
  privacySubjects: PrivacySubjectsPluginDependencies = {},
  // F2-C9: orçamento por link (app de teste: em memória, com o simulador de e-mail). Padrão: Postgres, sem e-mail (503).
  quoteShare: SalesQuoteSharePluginDependencies = {},
  // F3-B4: cadastros do financeiro injetáveis (app de teste: em memória). Padrão: Postgres.
  financeSetup: FinanceSetupPluginDependencies = {},
  // F3-D1: extratos (OFX/CSV) injetáveis (app de teste: em memória). Padrão: Postgres.
  bankingStatements: BankingStatementsPluginDependencies = {},
  // F3-F1: cartão de saúde das integrações (app de teste: guarda em memória). Padrão: Postgres + PROVIDER_HEALTH_FACTORIES.
  integrationHealth: IntegrationHealthPluginDependencies = {},
  // F3-D3: conexões de Open Finance e aviso do provedor (app de teste: em memória, extrato compartilhado com a D1). Padrão: Postgres + OPEN_FINANCE_PROVIDER.
  bankingConnections: BankingConnectionsPluginDependencies = {},
  // F3-E1: cobranças (app de teste: em memória, sem provedor). Padrão: Postgres + PAYMENT_*_PROVIDER + conexões cifradas da empresa.
  paymentsCharges: PaymentsChargesPluginDependencies = {},
  // F3-B5: títulos (lançar, baixar, estornar, cancelar, reprogramar, renegociar, transferir, anexar) injetáveis (app de teste: em memória). Padrão: Postgres + app.storage + cobranças do app.
  financeTitles: FinanceTitlesPluginDependencies = {},
  // F3-B6: saldos e fluxo de caixa (app de teste: razão em memória). Padrão: Postgres (agregação no SQL).
  financeCashFlow: FinanceCashFlowPluginDependencies = {},
  // F3-B7: DRE (competência e caixa) e modelos do DRE gerencial (app de teste: em memória). Padrão: Postgres.
  financeDre: FinanceDrePluginDependencies = {},
  // F3-B8: lançamentos recorrentes (app de teste: em memória). Padrão: Postgres.
  financeRecurrences: FinanceRecurrencesPluginDependencies = {},
  // F3-E5: webhooks de pagamento, pagamentos sem título e aviso do Pix (app de teste: em memória). Padrão: Postgres + provedores do ambiente.
  paymentWebhooks: PaymentWebhooksPluginDependencies = {},
  // F3-E6: Pix Automático dos contratos (app de teste: em memória, sem PSP). Padrão: Postgres + PAYMENT_PIX_PROVIDER + conexão pix_bcb da empresa.
  paymentsMandates: PaymentsMandatesPluginDependencies = {},
  // F3-E8: pagamento em lote com alçada (app de teste: em memória sobre o razão dos títulos). Padrão: Postgres + PAYMENT_BATCH_PROVIDER + conexão parceiro_asaas da empresa.
  paymentsBatches: PaymentsBatchesPluginDependencies = {},
  // F3-D5: API de conciliação e regras (app de teste: em memória sobre o razão dos títulos). Padrão: Postgres.
  bankingReconciliation: BankingReconciliationPluginDependencies = {},
  // F3-D6: DDA — boletos contra a empresa viram contas a pagar sugeridas (app de teste: em memória sobre o razão dos títulos). Padrão: Postgres + PAYMENT_BATCH_PROVIDER + conexão parceiro_asaas da empresa.
  bankingDda: BankingDdaPluginDependencies = {},
  // F3-E7: régua de cobrança (app de teste: em memória, sem canal). Padrão: Postgres + SMS_PROVIDER/WHATSAPP_DUNNING_PROVIDER/DUNNING_EMAIL_PROVIDER + conexões da empresa.
  dunning: DunningPluginDependencies = {},
  // F3-FIX4 (E7): aviso de entrega da régua (rota pública). Padrão: Postgres + segredos do ambiente (ZENVIA_WEBHOOK_TOKEN, META_APP_SECRET/WHATSAPP_APP_SECRET, RESEND_WEBHOOK_SECRET).
  dunningDelivery: DunningDeliveryPluginDependencies = {},
  // F4-A3: estabelecimentos (app de teste: em memória). Padrão: Postgres.
  establishments: EstablishmentPluginDependencies = {},
  // F4-C2: perfil fiscal e regras por operação (app de teste: em memória). Padrão: Postgres.
  fiscalProfile: FiscalProfilePluginDependencies = {},
  // F4-D6: certificado A1 (só metadados) e CSC da NFC-e cifrado (app de teste: em memória). Padrão: Postgres + emissor pela porta v2.
  fiscalCertificates: FiscalCertificatePluginDependencies = {},
  // F4-D4: documentos fiscais v2 (app de teste injeta backend, provedores e relógio). Padrão: Postgres.
  fiscalDocuments: FiscalDocumentPluginDependencies = {},
  // F4-D5: provedores fiscais (registro + roteador DEC-69) e aviso do provedor. Padrão: Postgres + ambiente + cofre de integration_connections.
  fiscalWebhooks: FiscalWebhookPluginDependencies = {},
  // F4-M7: catálogo de modelos por ramo e subtipo (só leitura).
  fiscalModels: FiscalModelsPluginDependencies = {},
  // F4-G1: arquivo fiscal (XML/PDF guardados; app de teste injeta backend e armazenamento).
  fiscalFiles: FiscalFilePluginDependencies = {},
  // F4-C5: prévia e simulação de impostos (app de teste injeta serviço e relógio).
  fiscalPreview: FiscalPreviewPluginDependencies = {},
  // F4-M1: prestação de transporte (origem do CT-e) e comprovante de entrega. App de teste: em memória. Padrão: Postgres.
  fiscalTransport: FiscalTransportPluginDependencies = {},
  // F4-M4: declaração de conteúdo (origem da DC-e). App de teste: em memória. Padrão: Postgres + credenciamento pendente.
  fiscalDce: FiscalDcePluginDependencies = {},
  // F4-E1: cancelamento só com o protocolo do evento. Padrão: os mesmos documentos e o roteador da D5.
  fiscalCancellation: FiscalCancellationPluginDependencies = {},
  // F4-F1: notas recebidas (distribuição DF-e). App de teste: em memória. Padrão: Postgres + fonte pelo roteador da D5.
  fiscalReceived: FiscalReceivedPluginDependencies = {},
  // F4-M2: prévia de impostos da prestação de transporte; o MESMO serviço calcula o imposto do CT-e na emissão.
  fiscalTransportPreview: FiscalTransportPreviewPluginDependencies = {},
  // F4-E2: carta de correção (CC-e). App de teste: em memória. Padrão: Postgres + roteador da D5 + arquivo fiscal da G1.
  fiscalCorrectionLetter: FiscalCorrectionLetterPluginDependencies = {},
  // F4-M3: manifesto (origem do MDF-e) e eventos do MDF-e. App de teste: em memória. Padrão: Postgres.
  fiscalManifests: FiscalManifestPluginDependencies = {},
  // F4-M3: frota (veículos e condutores do MDF-e). App de teste: em memória. Padrão: Postgres.
  fiscalFleet: FiscalFleetPluginDependencies = {},
  // F4-E3: inutilização de numeração (NF-e e NFC-e), só onde o emissor oferece. App de teste: em memória. Padrão: Postgres.
  fiscalVoidNumbers: FiscalVoidNumbersPluginDependencies = {},
  // F4-G2: envio da nota ao cliente e ao contador e exportação por competência. App de teste: em memória. Padrão: Postgres.
  fiscalDelivery: FiscalDeliveryPluginDependencies = {},
  // F4-H1: nota a partir da venda, do ciclo do contrato e da venda do PDV. App de teste: em memória. Padrão: Postgres.
  salesFiscal: Partial<SalesFiscalPluginDependencies> & { sources?: FiscalOriginSources<unknown> } = {},
  // F4-E4: devolução e nota complementar (NF-e finalidade 4 e 2). App de teste: em memória. Padrão: Postgres.
  fiscalReturns: FiscalReturnPluginDependencies = {},
  // F4-H2: emissão automática ao receber, ligada pelo dono (configuração por estabelecimento e pendências). App de teste: em memória. Padrão: Postgres.
  fiscalAutoIssue: FiscalAutoIssuePluginDependencies = {},
  // F4-I5 (servidor): regras tributárias da empresa com fonte e quem validou, e as pendentes de ato oficial. App de teste: em memória. Padrão: Postgres.
  fiscalRules: FiscalRulesPluginDependencies = {},
  // F4-F3 + F4-H4: conta a pagar da nota recebida, vínculo nota × liquidação e o contrato F3↔F4 (retenção na autorização, estorno no
  // cancelamento, devolução no financeiro). `contract: null` desliga o contrato (app de teste). Padrão: Postgres.
  fiscalReceivedPayables: FiscalReceivedPayablePluginDependencies & { contract?: { settlement: SettlementLinkService<unknown>; returns: FinanceReturnPort<unknown> } | null } = {},
  // F4-PEND-SRV (item 5): fontes do sino fiscal (vendas sem nota viva, alertas de manifestação). Padrão: Postgres.
  fiscalBell: FiscalBellPluginDependencies = {},
  // F4-M5: NFCom do ciclo do contrato (perfil por serviço, assinante e prévia). App de teste: em memória. Padrão: Postgres.
  fiscalTelecom: FiscalTelecomPluginDependencies = {},
  // F4-M6: NFGas do ciclo do contrato e das leituras (unidade consumidora, leituras e prévia). App de teste: em memória. Padrão: Postgres.
  fiscalGas: FiscalGasPluginDependencies = {},
  // FIX-O9 (item 10): RNTRC do transportador por estabelecimento (ler e gravar, com a trilha). App de teste: em memória. Padrão: Postgres.
  fiscalCarrier: FiscalCarrierPluginDependencies = {},
  // F5-B1: depósitos do estoque (razão v2: GET/POST/PATCH /api/inventory/v2/locations). App de teste: em memória. Padrão: Postgres.
  inventoryLocations: InventoryLocationPluginDependencies = {},
  // F5-C1: compras (cotações, pedidos, alçada e histórico) — o MESMO objeto nos dois plugins. App de teste: em memória. Padrão: Postgres.
  purchases: PurchasesPluginDependencies = {},
  // F5-D1: terminais do PDV (GET/POST/PATCH /api/pos/v2/terminals). App de teste: em memória. Padrão: Postgres.
  posTerminals: PosTerminalPluginDependencies = {},
  // F5-E1: ordens de serviço (itens, checklist, fotos, aceite e estados). App de teste: em memória. Padrão: Postgres.
  serviceOrders: ServiceOrderPluginDependencies = {},
  // F5-B2: razão de estoque v2 (saldos, movimentos, estorno com prévia, conferência). App de teste: em memória. Padrão: Postgres.
  inventoryV2: InventoryV2PluginDependencies = {},
  // F5-D2: turno do PDV (abrir, sangria/suprimento, fechar por forma, reabrir). App de teste: em memória. Padrão: Postgres.
  posV2: PosV2PluginDependencies = {},
  // F5-E2: agenda tipada (agendamentos, expediente, folgas, horários livres). App de teste: em memória. Padrão: Postgres.
  appointments: AppointmentPluginDependencies = {},
  // F5-D4: maquininha/TEF do PDV (cobrar, consultar, desfazer). App de teste: em memória. Padrão: Postgres + TEF_PROVIDER.
  posTef: PosTefPluginDependencies = {},
  // F5-C2: recebimento de compra (conferência e entrada no estoque com custo). App de teste: em memória. Padrão: Postgres.
  purchaseReceipts: PurchaseReceiptsPluginDependencies = {},
  // F5-B3: lotes e validade (lista com saldo, correção, alertas de vencimento do sino). App de teste: em memória. Padrão: Postgres.
  inventoryLots: InventoryLotsPluginDependencies = {},
  // F5-B4: reservas e bloqueios do estoque (manual, liberar, bloquear, liberar bloqueio). App de teste: em memória. Padrão: Postgres.
  inventoryReservations: InventoryReservationPluginDependencies = {},
  // F5-B4: transferência entre depósitos (rascunho, prévia, conclusão atômica, cancelar). App de teste: em memória. Padrão: Postgres.
  inventoryTransfers: InventoryTransferPluginDependencies = {},
  // F5-B5: inventário com contagem cega e ajuste aprovado (abrir, contar, encerrar, revisar, aprovar, cancelar). App de teste: em memória. Padrão: Postgres.
  inventoryCounts: InventoryCountPluginDependencies = {},
  // F5-B6: ficha técnica e produção (versões, ordem, prévia, conclusão, cancelar, estorno). App de teste: em memória. Padrão: Postgres.
  inventoryProduction: InventoryProductionPluginDependencies = {},
  // F5-C3: entrada de compra pelo XML da nota recebida (uma entrada por nota). App de teste: em memória. Padrão: Postgres + app.storage.
  purchaseXmlEntry: PurchaseXmlEntryPluginDependencies = {},
  // F5-D3: venda do PDV v2 (vender, prévia, lista, cancelar com prévia). App de teste: backend de teste. Padrão: Postgres + TEF_PROVIDER.
  posV2Sales: PosV2SalesPluginDependencies = {},
  // F5-B7: indicadores de estoque (curva ABC, giro e cobertura, mínimo/máximo e sugestão de compra). Só leitura. App de teste: em memória. Padrão: Postgres.
  inventoryAnalytics: InventoryAnalyticsPluginDependencies = {},
  // F5-C4: conta a pagar do recebimento (vínculo nota × recebimento manual) e custo de compra. App de teste: em memória. Padrão: Postgres.
  purchasePayables: PurchasePayablesPluginDependencies = {},
  // F5-E3: execução da OS (agenda, peças no estoque, mão de obra). App de teste: em memória. Padrão: Postgres (razão, reservas e agenda).
  serviceOrdersExecution: ServiceOrderExecutionPluginDependencies = {},
  // F5-D5: conciliação de cartões (arquivo do adquirente, casar, confirmar no financeiro, desfazer, pendências). App de teste: em memória. Padrão: Postgres.
  cardReconciliation: CardReconciliationPluginDependencies = {},
  // F5-C5: devolução de compra (razão pela porta e efeito no título pela F3). App de teste: em memória. Padrão: Postgres.
  purchaseReturns: PurchaseReturnsPluginDependencies = {},
  // F5-D6: venda offline do PDV (aparelhos, fila sincronizada, pendências). App de teste: backend falso. Padrão: Postgres.
  posSync: PosSyncPluginDependencies = {},
  // F5-E4: faturamento da OS pela venda de origem ordem_servico. App de teste: backend da OS em memória. Padrão: Postgres.
  serviceOrdersBilling: ServiceOrderBillingPluginDependencies = {},
  // F5-H3: visão do caixa para o Início e o sino (turnos abertos, longos e vendas offline pendentes). App de teste: leitor falso neutro. Padrão: Postgres.
  posOverview: PosOverviewPluginDependencies = {},
  // F5-R1: relatório de vendas do caixa calculado no servidor (totais, cancelamentos, forma de pagamento, vendedor, produto e CSV). App de teste: leitor falso neutro. Padrão: Postgres.
  posReports: PosReportsPluginDependencies = {},
  // F6-B2: biblioteca de relatórios e catálogo de métricas (só leitura). App de teste: biblioteca de teste e transação em memória. Padrão: Postgres.
  reportsLibrary: ReportsLibraryPluginDependencies = {},
  // F6-I1: resumo operacional dos Relatórios calculado no servidor (só leitura). App de teste: leitor e transação do teste. Padrão: Postgres.
  reportsOperationalSummary: OperationalSummaryPluginDependencies = {},
  // F6-D1: construtor, definições versionadas e visões salvas. App de teste: repositórios em memória. Padrão: Postgres.
  reportsBuilder: ReportsBuilderPluginDependencies = {},
  // F6-D2: exportação de relatórios (na hora, em segundo plano e download conferido). App de teste: pedidos em memória. Padrão: Postgres + app.storage.
  reportsExports: ReportsExportsPluginDependencies = {},
  // F6-E1: envios agendados de relatórios. App de teste: agendamentos em memória. Padrão: Postgres.
  reportsSchedules: ReportsSchedulesPluginDependencies = {},
  // F6-I2: saúde do cliente calculada no servidor (só leitura, Estimativa). App de teste: leitor e transação do teste. Padrão: Postgres.
  customerHealth: CustomerHealthPluginDependencies = {},
  // F7-A3: consentimento e modelos de mensagem.
  messagingPolicy: MessagingPolicyPluginDependencies = {},
  // F7-B3: servidor OAuth e identidade delegada. App de teste: em memória. Padrão: Postgres.
  oauthServer: OAuthServerPluginDependencies = {},
  // F7-B2: da conversa ao negócio. Padrão: Postgres e as MESMAS portas de vendas, funil, cobranças e notas.
  inboxLinks: Partial<InboxLinksPluginDependencies> = {},
  // F7-C2: API pública v1 (limites, idempotência e segundo servidor). Padrão: Redis e Postgres.
  publicApiV1: PublicApiV1Dependencies = {},
  // F7-C4: leitura de documentos com conferência. App de teste: em memória. Padrão: Postgres e `SOFIA_MEDIA_READER`.
  sofiaExtractions: SofiaExtractionsPluginDependencies = {},
): Promise<FastifyInstance> {
  const env = config.env;
  const app: FastifyInstance = Fastify({
    logger: createLoggerOptions(env),
    logController: new LogController({ disableRequestLogging: true }),
    // R-F7-46: o id é sempre do servidor; o do cliente, conferido, entra só no log da API v1 (`clientRequestId`).
    genReqId: () => randomUUID(),
    // F7-B3: sem `requestIdHeader`: com ele o Fastify usa o cabeçalho cru do cliente como id.
    requestIdHeader: false,
    trustProxy: buildTrustProxyPolicy(env.TRUST_PROXY_HOPS, env.TRUST_PROXY_ADDRESSES),
  });

  await app.register(fastifyCookie);

  await registerConfigPlugin(app, config);
  await registerDatabasePlugin(app, database);
  // F3-C4: painel, Sofia e caixa de entrada leem o razão; o app de teste usa o MESMO razão em memória dos títulos.
  // Sem decoração (produção), Postgres.
  if (financeTitles.backend) app.decorate('financeReads', financeTitles.backend);
  await registerProviderWebhookEvidencePlugin(app, config);
  await registerDeveloperApiKeysPlugin(app, developerApiKeys);
  await registerUsersPlugin(app, users);
  await registerCredentialsPlugin(app, credentials);
  await registerAuthAttemptsPlugin(app, authAttempts);
  await registerAccountFlowsPlugin(app, accountFlows);
  await registerAuthSessionAuditPlugin(app, authSessionAudit);
  await registerSessionsPlugin(app, sessions);
  await registerBillingProvisioningPlugin(app, billingProvisioning);
  await registerBillingPlugin(app, billing);
  operationalOnboarding.setFeaturePolicy(app.billing.features);
  operationalOnboarding.setAnalytics(analytics.service);
  app.billing.setAnalytics(analytics.service);
  await registerMembershipPlugin(app, membership);
  await registerOperationalOnboardingPlugin(app, operationalOnboarding);
  await registerCompaniesPlugin(app, companies, companySettings);
  await registerSecurityPlugins(app, config);
  await registerAuthPlugin(app, config);
  // F7-B3: logo depois da sessão e antes de qualquer rota: token de aplicativo só entra na lista fechada.
  await registerDelegatedAuthPlugin(app, { routes: [...PUBLIC_API_V1_DELEGATED_ROUTES, ...(oauthServer.delegatedRoutes ?? [])] });
  await registerInternalAuthPlugin(app, config);
  await registerInternalNetworkPlugin(app, config);
  await registerRoutePolicyPlugin(app);
  await registerAiMemoryPlugin(app, aiMemory, aiMemoryAudit, sofiaForgetAudit, sofiaForgetIdempotency);
  await registerSofiaOrchestratorPlugin(app, sofiaOrchestrator);
  await registerRedisPlugin(app, redis);
  await registerStoragePlugin(app, storage, storageAudit);
  registerTemporaryFilesCleanup(app);
  await registerAssetsPlugin(app, config);
  await registerRequestIdPlugin(app);
  await registerLoggerPlugin(app);
  await registerErrorHandlerPlugin(app);
  await registerSwagger(app, config);
  await registerPublicBusinessUnitRoutes(app, config);
  await registerPublicIntegrationConnectionRoutes(app, config);
  await registerAccessControl(app);
  // F7-B3: servidor OAuth (metadados, autorização, troca, aplicativos conectados) e o cadastro manual de aplicativo.
  await registerOAuthServerRoutes(app, config, oauthServer);
  await registerOAuthClientRoutes(app);
  // F7-K2: o que cada conexão pode (grupos, limites e pausa). Só sessão de pessoa.
  await registerConnectionPermissionRoutes(app);
  // F7-K4: o pedido que uma IA preparou, para a pessoa conferir e confirmar no DZ23. Só sessão de pessoa.
  await registerConnectionOperationRoutes(app);
  // F7-FIX-SEG-2: o arquivo que uma função entregou a uma IA, com a conexão conferida a cada download.
  await registerFunctionFileRoutes(app);
  await registerPublicWorkspaceRecordRoutes(app, config);
  const resolvedModuleAccess = moduleAccess ?? new WorkspaceModuleAccessService(
    app.workspaceRecords,
    app.billing.features,
    { list: (scope) => app.integrationConnections.list(scope) },
  );
  app.decorate('workspaceModuleAccess', resolvedModuleAccess);
  analytics.service.attachLogger(app.log);
  app.decorate('analytics', analytics.service);
  app.log.info(
    { provider: analytics.status.provider, configured: analytics.status.configured },
    'analytics provider resolved',
  );
  app.addHook('onClose', async () => {
    await analytics.service.flush();
  });
  await registerPublicDashboardRoutes(app, config, {
    // F2-I2: clientes, funil e vendas do Início sobre os MESMOS repositórios do app (no de teste, os em memória).
    commercial: {
      ...(parties.store ? { parties: parties.store.repository } : {}),
      ...(crm.store ? { opportunities: crm.store.repository } : {}),
      ...(sales.store ? { sales: sales.store.repository } : {}),
    },
  });
  await registerInternalRoutesPlugin(app, config);
  await registerPublicAutomationRoutes(app, config);
  await registerPublicAssetRoutes(app, config);
  await registerPublicAuthRoutes(app, config);
  await registerPublicAuthTotpRoutes(app, config);
  await registerPublicBillingRoutes(app, config);
  await registerPublicBrandingRoutes(app, config);
  await registerPublicOnboardingRoutes(app, config);
  await registerPublicPasskeyRoutes(app, config);
  await registerPublicPrivacyRoutes(app, config);
  await registerPublicWebVitalsRoutes(app, config);
  await registerPublicProfileRoutes(app, config);
  await registerPublicPlatformRoutes(app, config);
  await registerPublicPosRoutes(app, config);
  await registerPublicPushRoutes(app, config);
  await registerPublicSofiaRoutes(app, config);
  await registerPublicWebhookRoutes(app, config);
  await registerPublicWhatsAppRoutes(app, config);
  await registerPublicLookupRoutes(app, config);
  await registerPublicLookupsCnpjRoutes(app, config);
  await registerPublicLookupsHolidaysCepRoutes(app);
  await registerFiscalReferenceRoutes(app);
  await registerAuditTrailRoutes(app, config, auditTrailRepository ? { repository: auditTrailRepository, queryRepository: auditTrailRepository } : {});
  await registerAccessProfileRoutes(app, config);
  await registerCompaniesCreateRoutes(app, config);
  await registerCatalogRoutes(app, config);
  await registerPartiesRoutes(app, parties);
  await registerPricingRoutes(app, pricing);
  // F3-C1: recebíveis da venda e do contrato no razão (LedgerReceivablesAdapter, trilha na transação da
  // venda); categoria, centro de custo e conta da venda conferidos nos cadastros do razão (LedgerFinanceRefs).
  const salesAuditSink = auditSinkOf(app);
  const salesReceivables = createLedgerReceivablesAdapter(app.database, salesAuditSink ? { audit: salesAuditSink } : {});
  const salesLookups = sales.lookups ?? { ...postgresSalesLookups(app.database), finance: createLedgerFinanceRefs(app.database) };
  // F2-F1: comissões (C6) e relatório (C8) leem também as parcelas lançadas pelo PDV.
  const salesReceivablesReads = withPosLedgerReceivables(salesReceivables, app.database);
  // F3-C2: o pagamento da comissão vira título a pagar no razão (LedgerCommissionPayables).
  const commissionsService = new CommissionsService(
    { ...drizzleCommissionStore(app.database), payables: postgresLedgerCommissionPayables() },
    { receivables: salesReceivablesReads },
  );
  await registerCommissionsRoutes(app, commissions ?? { receivables: salesReceivablesReads, service: commissionsService });
  // F5-B8 (junção da onda 3): a venda de Vendas (e a do funil) movimenta o estoque pelo razão da B2 — adaptador real da porta
  // de estoque de Vendas, na MESMA transação da venda, já com a porta Postgres de reservas da B4 (pedido com "reservar no
  // pedido": criar/liberar pela E4; consumir dentro do `post`). O NoopInventoryPort fica até a L1 apagar com varredura. App de
  // teste (vendas em memória, `sales.store`) segue sem estoque, salvo quando o teste passa `sales.inventory`. A trilha do
  // componente de kit que arredonda para 0,000 grava na transação da venda (ator: quem gravou a venda).
  // FIX-F5-O3 (B4): a requisição sintética no tipo mínimo da trilha (AuditRequest), sem cast; o ator vem do evento.
  const salesInventoryRequest: AuditRequest = { id: 'sistema:vendas-estoque', ip: undefined, authenticated: false };
  const salesInventory = sales.inventory ?? (sales.store ? undefined : createSalesInventoryWithReservations({
    audit: async (event, tx, { scope, actorId }) => {
      const sink = auditSinkOf(app);
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, salesInventoryRequest, { ...event, scope, actorKind: 'user', actorId }, tx);
    },
  }));
  await registerSalesRoutes(app, {
    ...sales,
    lookups: salesLookups,
    receivables: sales.receivables ?? salesReceivables,
    commissions: sales.commissions ?? commissionsService,
    ...(salesInventory ? { inventory: salesInventory } : {}),
  });
  // F7-B4: pedidos das lojas, ligação dos anúncios e a loja (usa app.access, app.auditTrail, app.config e app.database).
  await registerMarketplaceOrderRoutes(app);
  await registerCrmRoutes(app, {
    ...crm,
    sales: crm.sales ?? {
      ...sales,
      lookups: salesLookups,
      receivables: sales.receivables ?? salesReceivables,
      commissions: sales.commissions ?? commissionsService,
      ...(salesInventory ? { inventory: salesInventory } : {}),
    },
  });
  // F2-C8: relatório de vendas e resumo do cliente, sobre os mesmos repositórios das vendas, pessoas e consultas de crédito.
  await registerSalesReportsRoutes(app, {
    receivables: sales.receivables ?? salesReceivablesReads,
    // F3-C1: a ficha do cliente (`GET /api/parties/:id/receivables`) lê as parcelas do razão.
    ...(sales.receivables ? {} : { partyReceivables: salesReceivables }),
    ...(sales.store ? { sales: sales.store.repository } : {}),
    ...(sales.lookups ? { salespeople: sales.lookups.pricing } : {}),
    ...(parties.store ? { parties: parties.store.repository } : {}),
    ...(creditChecks.store ? { creditChecks: creditChecks.store } : {}),
  });
  // F2-C9: link público do orçamento, sobre o MESMO armazenamento das vendas.
  await registerSalesQuoteShareRoutes(app, {
    ...(sales.store ? { store: sales.store } : {}),
    ...(sales.lookups ? { parties: sales.lookups.parties } : {}),
    ...quoteShare,
  });
  await registerRecurringContractsRoutes(app, recurringContracts);
  // F2-D4: reajustes do contrato (listar, recusar, editar percentual); mesmas dependências da D3.
  await registerRecurringContractsAdjustmentsRoutes(app, recurringContracts);
  await registerCreditChecksRoutes(app, creditChecks);
  await registerImportsRoutes(app, imports);
  await registerLegacyMigrationReportRoutes(app);
  // F3-B4: categorias, centros de custo, contas bancárias e configurações do financeiro.
  await registerFinanceSetupRoutes(app, financeSetup);
  // F3-B6: saldos por conta e fluxo de caixa diário/mensal (previsto × realizado), só do razão.
  await registerFinanceCashFlowRoutes(app, financeCashFlow);
  // F3-B7: DRE por competência e por caixa (lê só o razão) e modelos do DRE gerencial.
  await registerFinanceDreRoutes(app, financeDre);
  // F3-B8: lançamentos recorrentes (despesa e receita fixa); quem lança os títulos é a rotina `recorrencias` do worker.
  await registerFinanceRecurrencesRoutes(app, financeRecurrences);
  // F3-D4: conciliação automática (regra "conciliar_automatico") nas linhas novas do extrato e do Open Finance,
  // na MESMA transação da importação; ator sistema:conciliacao. App de teste (repositório em memória) fica sem o gancho.
  const reconciliationRequest = { id: 'sistema:conciliacao', ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const reconciliationAudit: FinanceLedgerAuditWriter<DatabaseTransaction> = async (event, tx, actor) => {
    const sink = auditSinkOf(app);
    if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
    await recordAuditMaybeInForeignTransaction(sink, reconciliationRequest, { ...event, actorKind: 'system', actorId: actor.actorId }, tx);
  };
  const reconciliationHooks = reconciliationStatementHooks(new ReconciliationService(postgresReconciliationDeps({
    database: app.database,
    ledger: new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: reconciliationAudit })),
    audit: reconciliationAudit,
  }))) as Pick<BankingStatementsPluginDependencies, 'onNewTransactions'>;
  // F3-D1: importação de extrato (OFX/CSV) e leitura das importações e lançamentos.
  await registerBankingStatementsRoutes(app, bankingStatements.repository || bankingStatements.onNewTransactions ? bankingStatements : { ...reconciliationHooks, ...bankingStatements });
  // F3-PDF: extrato em PDF com conferência humana (rascunho → conferir → importa pelo mesmo caminho do OFX → conciliação).
  await registerBankingStatementPdfRoutes(app, bankingStatements.repository || bankingStatements.onNewTransactions ? bankingStatements : { ...reconciliationHooks, ...bankingStatements });
  // F3-D3: conexões de Open Finance (consentimento, contas ligadas, sincronização) e aviso do provedor.
  const connectionsWithHook = bankingConnections.statementsRepository || bankingConnections.onNewTransactions ? bankingConnections : { ...reconciliationHooks, ...bankingConnections };
  await registerBankingConnectionsRoutes(app, connectionsWithHook);
  await registerOpenFinanceWebhookRoutes(app, connectionsWithHook);
  // F3-F1: cartão de saúde das integrações (usa app.integrationConnections, registrado antes).
  // F3-D3: o cartão "Bancos conectados" lê a situação das conexões da empresa.
  // F3-E1: as conexões cifradas de cobrança (pix_bcb, parceiro_asaas, stripe_connect) alimentam as entradas de saúde.
  const paymentConnections = integrationPaymentConnections(app.integrationConnections);
  await registerIntegrationHealthRoutes(app, {
    ...integrationHealth,
    deps: {
      ...bankConnectionsHealthDeps(app.database),
      pixConnection: paymentConnections.pix,
      partnerConnection: paymentConnections.partner,
      stripeConnectedAccount: paymentConnections.stripeAccount,
      ...integrationHealth.deps,
    },
  });
  // F3-E1: cobranças e página pública (usa app.access, app.auditTrail, app.config e app.integrationConnections).
  await registerPaymentsChargesRoutes(app, paymentsCharges);
  await registerPublicChargesRoutes(app, paymentsCharges);
  // F3-E6: Pix Automático do contrato (usa app.access, app.auditTrail, app.config e app.integrationConnections).
  await registerPaymentsMandatesRoutes(app, paymentsMandates);
  // F3-E5: webhooks de pagamento (corpo bruto, sem sessão), pagamentos sem título e o aviso do Pix.
  // Os eventos `mandate.*` vão ao serviço do Pix Automático (E6) e os de execução de pagamento ao do lote (E8):
  // as duas portas devolvem a MESMA instância usada pelas rotas (uma por app).
  await registerPaymentWebhookRoutes(app, {
    mandates: pixMandateEventsFor(app, paymentsMandates),
    executions: paymentBatchesServiceFor(app, paymentsBatches),
    ...paymentWebhooks,
  });
  // F7-B4: aviso das lojas (corpo cru, sem sessão): só diz qual pedido consultar.
  await registerMarketplaceWebhookRoutes(app);
  // F3-B5: API de títulos; reprogramar/cancelar/renegociar parcela a receber cancela a cobrança viva (E1).
  await registerFinanceTitlesRoutes(app, financeTitles);
  await registerSofiaExtractionsRoutes(app, sofiaExtractions);
  // F3-D5: conciliação (lista com sugestões e trilha, resumo, confirmar, criar título, transferência, ignorar, lote,
  // desfazer) e regras de conciliação (usa app.access, app.auditTrail e app.database).
  await registerBankingReconciliationRoutes(app, bankingReconciliation);
  // F3-E8: pagamento em lote com alçada (usa app.access, app.auditTrail, app.config, app.integrationConnections e app.database).
  await registerPaymentsBatchesRoutes(app, paymentsBatches);
  // F3-D6: DDA (usa app.access, app.auditTrail, app.config, app.integrationConnections e app.database).
  await registerBankingDdaRoutes(app, bankingDda);
  // F3-E7: régua de cobrança e o link público "não quero mais receber" (usa app.access, app.auditTrail, app.config e app.integrationConnections).
  await registerDunningRoutes(app, dunning);
  // F3-FIX4 (E7): aviso de entrega da régua (Zenvia, Meta, Resend), corpo bruto, sem sessão.
  await registerDunningDeliveryRoutes(app, dunningDelivery);
  await registerEstablishmentRoutes(app, establishments);
  await registerFiscalProfileRoutes(app, fiscalProfile);
  // F4-D5: provedores fiscais e o aviso do provedor (rota pública, corpo bruto). Antes da D6 e da D4.
  await registerFiscalWebhookRoutes(app, fiscalWebhooks);
  // F4-D6: certificado A1 e CSC (usa app.access, app.auditTrail, app.config e app.database).
  await registerFiscalCertificateRoutes(app, { providers: app.fiscalProviders.certificateProviders, ...fiscalCertificates });
  // F4-H2 (I5): o MESMO armazenamento de certificados guarda a emissão depois de remover o A1 (erro de certificado ausente).
  const fiscalCertificateStore = fiscalCertificates.store ?? (postgresCertificateStore(app.database) as CertificateStore<unknown>);
  // F4-D4: documentos fiscais v2 (depois de billing, access e auditTrail); o provedor sai do roteador da D5.
  // F4-C5: prévia de impostos; o mesmo serviço compõe o documento na emissão (mesmo previewHash).
  const fiscalPreviewService = fiscalPreview.service ?? defaultFiscalPreviewService(app, fiscalPreview.clock);
  await registerFiscalPreviewRoutes(app, { ...fiscalPreview, service: fiscalPreviewService });
  // Junção O4 (M1 + M4 + E1): as MESMAS peças nas rotas de origem, na emissão da D4 e no cancelamento — documentos,
  // provedores, prestações e declarações compartilhados, para a prévia, a emissão e o cancelamento enxergarem o mesmo estado.
  const fiscalDocumentsBackend = fiscalDocuments.backend ?? (postgresFiscalIssuanceBackend(app.database) as FiscalIssuanceBackend<unknown>);
  // F7-FILA-EXTERNA: cancelar, corrigir, inutilizar e manifestar saem pela fila. Só fica de fora o que um teste monta sem banco.
  const eventQueue = { queue: postgresFiscalEventQueue(config.get('JWT_SECRET')) as FiscalEventQueue<unknown> };
  const issuingProviders = fiscalDocuments.providers ?? withCertificateRemovalGuard(app.fiscalProviders.router, fiscalCertificateStore);
  const transportBackend = fiscalTransport.backend ?? (postgresTransportServiceBackend(app.database) as unknown as TransportServiceBackend<unknown>);
  // F4-M2: ICMS da prestação e IBS/CBS do CT-e — a prévia da prestação e a emissão usam o MESMO cálculo (mesmo previewHash).
  const transportTaxPreviewService = fiscalTransportPreview.service ?? defaultTransportTaxPreviewService(app, fiscalTransportPreview.clock ?? fiscalPreview.clock);
  // F4-M3: o MESMO backend do manifesto nas rotas e no leitor de origem do MDF-e (a prévia, a emissão e os eventos enxergam o mesmo estado).
  const manifestBackend = fiscalManifests.backend ?? (postgresManifestBackend(app.database,
    fiscalReferenceMunicipalityNames(new FiscalReferenceService({ repository: new PostgresFiscalReferenceRepository(app.database) }))) as unknown as ManifestBackend<unknown>);
  // FIX-O10 (5) + FIX-O15 (R-F4-31): o portão do RNTRC do CT-e/MDF-e pergunta o emissor do modelo (a MESMA escolha do roteador,
  // pelo perfil do estabelecimento); pelo open_notas_br, o "tem no cofre" vem das capacidades dele (ONB-T29), lido antes da
  // transação da emissão (preflight do compositor).
  const transportEmitter = transportEmitterChoice(app.fiscalProviders, { warn: (payload) => app.log.warn(payload, 'fiscal.capacidades.rntrc_indisponivel') });
  const dce = createDceWiring(app, fiscalDce);
  // F4-H1: leitores de venda, contrato e PDV e o rascunho por modelo (estabelecimento da A3 e regras da C2), lidos na
  // transação da emissão. As MESMAS peças servem à rota da D4 e às rotas da venda (mesmo previewHash).
  const salesFiscalSources = salesFiscal.sources ?? (postgresFiscalOriginSources(app.database) as unknown as FiscalOriginSources<unknown>);
  const salesFiscalDrafts = salesFiscal.drafts ?? postgresOriginDraftDependencies(app.database, fiscalPreview.clock ?? { now: () => new Date() });
  // F4-M5/M6: NFCom e NFGas do ciclo do contrato — o MESMO motor (perfil, regras, tabelas) e o MESMO rascunho da H1 na prévia e na emissão.
  const utilityDeps = { drafts: salesFiscalDrafts, engine: fiscalTelecom.engine ?? defaultUtilityEngine(app, fiscalPreview.clock) };
  const fiscalRoutingParts = fiscalIssuanceRouting({
    nfcom: createNfcomComposer(utilityDeps),
    nfgas: createNfgasComposer(utilityDeps),
    origins: { prestacao_transporte: createCteOriginReader(transportBackend.repository), declaracao_conteudo: dce.originReader, manifesto: createMdfeOriginReader(manifestBackend),
      ...salesFiscalOriginReaders(salesFiscalSources) },
    transport: createCteDocumentComposer({ taxes: fiscalTransportPreview.taxes ?? createTransportTaxPort(transportTaxPreviewService), emitter: transportEmitter }),
    dce: createDceFiscalDocumentComposer({ capabilities: dce.capabilities, environment: environmentFromResolver(issuingProviders) }),
    base: createTaxFiscalDocumentComposer(fiscalPreviewService),
    mdfe: createMdfeDocumentComposer({ emitter: transportEmitter }),
    originDrafts: salesFiscalDrafts,
    // ONB-T18: a emissão manual ganha a identificação do cadastro (pessoa e produtos), lida na transação da emissão.
    manual: withManualIdentification(manualFiscalOriginReader(), salesFiscalSources),
  });
  // F4-E4: a devolução e a complementar são origens da MESMA emissão (pedido em `fiscal_return_requests`): a rota da D4 e a
  // da venda também as leem (reconsulta e nova tentativa de uma devolução); o plugin da E4 liga as mesmas peças por cima.
  const fiscalReturnBackend = fiscalReturns.backend ?? (postgresFiscalReturnBackend(app.database) as FiscalReturnBackend<unknown>);
  const fiscalRouting = withFiscalReturns(fiscalRoutingParts, fiscalReturnBackend, salesFiscalDrafts);
  // F4-H3: o AccountingEvent fiscal da emissão, da venda, da devolução, do cancelamento e das recebidas vai a UM destino (no
  // app de teste, o MESMO log em memória: o estorno do cancelamento acha a autorização gravada pela emissão); cada rota lê o
  // snapshot do cálculo pelo repositório de cálculo que ela já usa.
  type CalculationReader = Pick<TaxCalculationRepository<unknown>, 'get'>;
  const readerOf = (calculations: unknown): CalculationReader | null =>
    (typeof (calculations as Partial<CalculationReader> | undefined)?.get === 'function' ? (calculations as CalculationReader) : null);
  const fiscalCalculationReader = fiscalDocuments.calculationReader ?? readerOf(fiscalDocuments.calculations)
    ?? (new PostgresTaxCalculationRepository() as unknown as CalculationReader);
  const fiscalAccountingEvents = new AutoAccountingEventSink();
  // F4-H4: o contrato F3↔F4 no Postgres (retenção/estorno embrulhando a porta contábil da H3, devolução pela E4); trilha como sistema.
  const fiscalContractRequest = { id: 'sistema:contrato-fiscal', ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const fiscalContract = fiscalReceivedPayables.contract === undefined
    ? postgresFiscalFinanceContract({
      audit: async (event, tx, actor) => {
        const sink = auditSinkOf(app);
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await recordAuditMaybeInForeignTransaction(sink, fiscalContractRequest, { ...event, actorKind: 'system', actorId: actor.actorId }, tx);
      },
      calculations: fiscalCalculationReader as unknown as Parameters<typeof postgresFiscalFinanceContract>[0]['calculations'],
    }) as unknown as { settlement: SettlementLinkService<unknown>; returns: FinanceReturnPort<unknown> }
    : fiscalReceivedPayables.contract;
  const fiscalAccountingFor = (calculations?: unknown) => {
    const recorder = fiscalDocuments.accounting
      ?? new FiscalAccountingRecorder({ calculations: readerOf(calculations) ?? fiscalCalculationReader, events: fiscalAccountingEvents });
    return fiscalContract ? withSettlementEffects(recorder, fiscalContract.settlement) : recorder;
  };
  const fiscalAccounting = fiscalAccountingFor();
  // F4-E1 item 4 + G1: o gancho "depois de autorizar/cancelar, arquivar" (baixa do provedor que emitiu; falha não desfaz a nota).
  const fiscalStorage = fiscalFiles.storage ?? (app.hasDecorator('storage') ? app.storage : undefined);
  const fiscalArchive = new FiscalArchiveService({
    backend: fiscalFiles.backend ?? (postgresFiscalArchiveBackend(app.database) as FiscalArchiveBackend<unknown>),
    storage: fiscalStorage ?? {
      putObject: async () => { throw new Error('armazenamento não registrado'); },
      createSignedDownloadUrl: async () => { throw new Error('armazenamento não registrado'); },
    },
    clock: fiscalFiles.clock ?? { now: () => new Date() },
    providers: issuingProviders,
    logger: { error: (payload, message) => app.log.error(payload, message), warn: (payload, message) => app.log.warn(payload, message) },
  });
  await registerFiscalDocumentRoutes(app, {
    providers: issuingProviders,
    accounting: fiscalAccounting,
    origins: fiscalRouting.origins,
    composer: fiscalRouting.composer,
    archive: fiscalArchive,
    ...(fiscalCancellation.effects ? { cancellation: fiscalCancellation.effects } : {}),
    ...(fiscalDocuments.backend ? {} : eventQueue),
    ...fiscalDocuments,
    backend: fiscalDocumentsBackend,
  });
  // F4-H1: emitir nota a partir da venda, do ciclo do contrato e da venda do PDV (prévia + emissão da D4, as MESMAS peças).
  const { sources: _salesFiscalSources, ...salesFiscalRest } = salesFiscal;
  const salesFiscalParts: SalesFiscalPluginDependencies = {
    backend: fiscalDocumentsBackend,
    origins: fiscalDocuments.origins ?? fiscalRouting.origins,
    composer: fiscalDocuments.composer ?? fiscalRouting.composer,
    providers: issuingProviders,
    preview: fiscalPreviewService,
    archive: fiscalArchive,
    drafts: salesFiscalDrafts,
    accounting: fiscalAccountingFor(salesFiscal.calculations ?? fiscalDocuments.calculations),
    ...(fiscalCancellation.effects ? { cancellation: fiscalCancellation.effects } : {}),
    ...(fiscalDocuments.calculations ? { calculations: fiscalDocuments.calculations } : {}),
    ...(fiscalDocuments.quota ? { quota: fiscalDocuments.quota } : {}),
    ...(fiscalDocuments.clock ? { clock: fiscalDocuments.clock } : {}),
    ...(fiscalDocuments.audit ? { audit: fiscalDocuments.audit } : {}),
    ...salesFiscalRest,
  };
  await registerSalesFiscalRoutes(app, salesFiscalParts);
  // F4-M1: prestação de transporte e comprovante de entrega (emitir o CT-e é a rota da D4 acima, origem prestacao_transporte).
  await registerFiscalTransportRoutes(app, { documents: fiscalDocumentsBackend, providers: issuingProviders, ...fiscalTransport, backend: transportBackend });
  // F4-M2: prévia de impostos da prestação de transporte (mesmo leitor de origem e mesmo serviço da emissão).
  await registerFiscalTransportPreviewRoutes(app, { ...fiscalTransportPreview, service: transportTaxPreviewService, backend: transportBackend });
  // F4-M3: manifesto e eventos do MDF-e (emitir é a rota da D4 acima, origem manifesto) e a frota.
  await registerFiscalManifestRoutes(app, { documents: fiscalDocumentsBackend, providers: issuingProviders, archive: fiscalArchive, ...fiscalManifests, backend: manifestBackend });
  await registerFiscalFleetRoutes(app, fiscalFleet);
  // F4-M4: declaração de conteúdo (emitir a DC-e é a rota da D4 acima, origem declaracao_conteudo).
  await registerFiscalDceRoutes(app, { ...fiscalDce, backend: dce.backend, capabilities: dce.capabilities });
  // F4-M5/M6: cadastros da NFCom e da NFGas e a prévia do ciclo (o MESMO leitor de origem e o MESMO cálculo da emissão da D4 acima).
  const utilityPreview = (compose: typeof composeNfcom) => createUtilityPreviewPort({
    origins: fiscalRoutingParts.origins, transaction: (scope, work) => fiscalDocumentsBackend.transaction(scope, work),
    compose: (tx, request) => compose(utilityDeps, tx, request),
  });
  await registerFiscalTelecomRoutes(app, { preview: utilityPreview(composeNfcom), ...fiscalTelecom });
  await registerFiscalGasRoutes(app, { preview: utilityPreview(composeNfgas), ...fiscalGas });
  // F4-E1: cancelamento só com o protocolo do evento, sobre os MESMOS documentos e provedores da emissão.
  await registerFiscalCancellationRoutes(app, {
    backend: fiscalDocumentsBackend, providers: issuingProviders, archive: fiscalArchive, accounting: fiscalAccounting,
    ...(fiscalDocuments.backend || fiscalCancellation.backend ? {} : eventQueue), ...fiscalCancellation,
  });
  // F4-E2: carta de correção (NF-e, CT-e, CT-e OS) sobre os MESMOS provedores da emissão; o XML do evento vai ao arquivo fiscal (G1).
  await registerFiscalCorrectionLetterRoutes(app, { providers: issuingProviders, archive: fiscalArchive, ...(fiscalCorrectionLetter.backend ? {} : eventQueue), ...fiscalCorrectionLetter });
  // F4-E4: devolução e complementar pela MESMA emissão da D4 (documentos, origens, compositor, prévia da C5, rascunhos da H1,
  // provedores, arquivo, efeitos do cancelamento e o gravador contábil da H3); o plugin liga a devolução sobre as peças da O4.
  await registerFiscalReturnRoutes(app, {
    backend: fiscalReturnBackend,
    documents: fiscalDocumentsBackend,
    origins: fiscalDocuments.origins ?? fiscalRoutingParts.origins,
    composer: fiscalDocuments.composer ?? fiscalRoutingParts.composer,
    preview: fiscalPreviewService,
    drafts: salesFiscalDrafts,
    providers: issuingProviders,
    archive: fiscalArchive,
    accounting: fiscalAccountingFor(fiscalReturns.calculations ?? fiscalDocuments.calculations),
    ...(fiscalCancellation.effects ? { cancellation: fiscalCancellation.effects } : {}),
    ...(readerOf(fiscalDocuments.calculations) ? { calculations: fiscalDocuments.calculations as NonNullable<FiscalReturnPluginDependencies['calculations']> } : {}),
    ...(fiscalDocuments.quota ? { quota: fiscalDocuments.quota } : {}),
    ...(fiscalDocuments.clock ? { clock: fiscalDocuments.clock } : {}),
    ...(fiscalDocuments.audit ? { audit: fiscalDocuments.audit } : {}),
    // F4-H4: a devolução de venda autorizada avisa o financeiro (abatimento ou crédito do cliente).
    ...(fiscalContract ? { returnEffects: returnFinanceEffects(fiscalContract.returns) } : {}),
    ...fiscalReturns,
  });
  // F4-E3: inutilização de numeração sobre os MESMOS provedores da emissão.
  await registerFiscalVoidNumbersRoutes(app, { providers: issuingProviders, archive: fiscalArchive, ...(fiscalVoidNumbers.backend ? {} : eventQueue), ...fiscalVoidNumbers });
  // F4-G1: arquivos da nota (lista e download com link curto).
  await registerFiscalFileRoutes(app, fiscalFiles);
  // F4-G2: envio ao cliente e ao contador, exportação por competência e o link público dos arquivos.
  await registerFiscalDeliveryRoutes(app, fiscalDelivery);
  // F4-F1: notas recebidas; a fonte é o cliente `/v2/recebidos` do `open_notas_br` pelo roteador da D5 (desligado → 503).
  await registerFiscalReceivedRoutes(app, {
    source: routerReceivedSource(app.fiscalProviders.router, createOpenNotasReceivedClient(env)),
    accounting: fiscalAccounting,
    ...(fiscalReceived.backend || fiscalReceived.manifestationBackend ? {} : eventQueue),
    ...fiscalReceived,
  });
  // F4-M7: catálogo de modelos por ramo e subtipo (usa app.access e o registro de provedores da D5).
  await registerFiscalModelRoutes(app, { providers: app.fiscalProviders.registry, branch: postgresFiscalBranchReader(app.database),
    issuerSetup: postgresIssuerSetupReader(app.database, app.config.env), ...fiscalModels });
  // F4-H2: emissão automática ao receber (configuração por estabelecimento, autorização do dono e pendências); quem emite é a
  // rotina `emissao-automatica` do worker fiscal.
  await registerFiscalAutoIssueRoutes(app, fiscalAutoIssue);
  // F4-I5 (servidor): regras tributárias da empresa com fonte e quem validou, e as pendentes de ato oficial.
  await registerFiscalRulesRoutes(app, fiscalRules);
  // FIX-O9 (item 10): RNTRC do transportador por estabelecimento (a emissão pela Focus lê daqui; sem ele, da conexão).
  await registerFiscalCarrierRoutes(app, fiscalCarrier);
  // F4-F3 + F4-H4: conta a pagar sugerida da nota recebida e o vínculo nota × liquidação.
  const { contract: _fiscalContract, ...fiscalReceivedPayablesRest } = fiscalReceivedPayables;
  await registerFiscalReceivedPayableRoutes(app, fiscalReceivedPayablesRest);
  // F4-PEND-SRV (item 5): sino fiscal (vendas confirmadas sem nota viva; alertas de manifestação das recebidas).
  await registerFiscalBellRoutes(app, fiscalBell);
  // F5 onda 1 (junção): depósitos (B1), compras (C1), terminais do PDV (D1) e ordens de serviço (E1). Todos usam app.access
  // (registerAccessControl) e a trilha (registerAuditTrailRoutes); a OS usa app.storage. Depois das rotas fiscais (a E1 pede
  // "depois de registerFiscalFileRoutes").
  await registerInventoryLocationRoutes(app, inventoryLocations);
  // F5 onda 2 (junção): razão de estoque v2 (B2), logo depois dos depósitos.
  await registerInventoryV2Routes(app, inventoryV2);
  // F5 onda 3 (junção): lotes e alertas de vencimento (B3); reserva, bloqueio e transferência (B4), sobre o razão v2.
  await registerInventoryLotsRoutes(app, inventoryLots);
  await registerInventoryReservationRoutes(app, inventoryReservations);
  await registerInventoryTransferRoutes(app, inventoryTransfers);
  // F5 onda 4 (junção): inventário (B5) e ficha técnica e produção simples (B6), sobre o razão v2.
  await registerInventoryCountRoutes(app, inventoryCounts);
  await registerInventoryProductionRoutes(app, inventoryProduction);
  // F5 onda 5 (junção): indicadores de estoque (B7), leitura do razão v2 numa transação REPEATABLE READ READ ONLY.
  await registerInventoryAnalyticsRoutes(app, inventoryAnalytics);
  await registerReportsLibraryRoutes(app, reportsLibrary);
  await registerOperationalSummaryRoutes(app, reportsOperationalSummary);
  await registerCustomerHealthRoutes(app, customerHealth);
  await registerMessagingPolicyRoutes(app, messagingPolicy);
  await registerReportsBuilderRoutes(app, reportsBuilder);
  // F6-D2 J13 (JUNCAO-W4): o relatório personalizado da D1 como fonte da exportação, lido no MESMO repositório de definições do
  // construtor (Postgres em produção; o de memória no app de teste). O teste pode trocar o resolvedor por `reportsExports.definitions`.
  await registerReportsExportsRoutes(app, {
    definitions: definitionExportResolver({
      repository: reportsBuilder.definitions ?? postgresDefinitionsRepository(app.database),
      workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module],
      ...(reportsBuilder.datasets ? { datasets: reportsBuilder.datasets } : {}),
    }),
    ...reportsExports,
  });
  // F6-E1: o relatório personalizado vem do mesmo repositório de definições do construtor.
  await registerReportsSchedulesRoutes(app, {
    definitions: definitionExportResolver({
      repository: reportsBuilder.definitions ?? postgresDefinitionsRepository(app.database),
      workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module],
      ...(reportsBuilder.datasets ? { datasets: reportsBuilder.datasets } : {}),
    }),
    ...reportsSchedules,
  });
  await registerPurchaseOrdersRoutes(app, purchases);
  await registerPurchaseQuotationsRoutes(app, purchases);
  // F5 onda 5 (junção): a conta a pagar e o último custo (C4) nascem no confirm da C2 e da C3 pela MESMA porta, na mesma
  // transação; só no recebimento do Postgres (o app de teste passa o backend e a porta dele).
  const purchaseReceiptEffects = postgresPurchaseReceiptEffects();
  // F5 onda 3 (junção): recebimento de compra (C2); usa app.access e app.auditTrail; razão de estoque pela porta (mesma tx).
  await registerPurchaseReceiptsRoutes(app, purchaseReceipts.backend ? purchaseReceipts : { payable: purchaseReceiptEffects, ...purchaseReceipts });
  // F5 onda 4 (junção): entrada por XML (C3) — recebimento da C2 em modo XML, razão pela porta, nota recebida lida pela porta (mesma tx).
  await registerPurchaseXmlEntryRoutes(app, purchaseXmlEntry.backend ? purchaseXmlEntry : { payable: purchaseReceiptEffects, ...purchaseXmlEntry });
  // F5 onda 5 (junção): vínculo da nota que chega depois do recebimento manual e leituras de custo (C4).
  // FIX-O11A: o "confirmar e ligar" do vínculo usa a MESMA porta da C4 (último custo, conta, caminho inverso) — só no Postgres.
  await registerPurchasePayablesRoutes(app, purchasePayables.receiptBackend ? purchasePayables : { payable: purchaseReceiptEffects, ...purchasePayables });
  // F5 onda 6 (junção): devolução de compra (C5) — razão pela porta (mesma tx) e abatimento/crédito do fornecedor pela F3 (mesma tx).
  await registerPurchaseReturnsRoutes(app, purchaseReturns.backend ? purchaseReturns : { finance: postgresPurchaseReturnFinance(), ...purchaseReturns });
  await registerPosTerminalRoutes(app, posTerminals);
  // F5 onda 2 (junção): turno do PDV (D2) e maquininha/TEF (D4), depois dos terminais; usam app.access e app.auditTrail.
  await registerPosV2Routes(app, posV2);
  await registerPosTefRoutes(app, posTef);
  // F5 onda 4 (junção): venda do PDV v2 (D3); usa app.access, app.auditTrail, app.pos e app.posSales (o plugin público do PDV
  // decora os dois antes).
  await registerPosV2SalesRoutes(app, posV2Sales);
  // F5 onda 6 (junção): venda offline do PDV (D6) — aparelhos, fila sincronizada e pendências; usa app.access, app.auditTrail,
  // app.pos e app.posSales, como a venda v2.
  await registerPosSyncRoutes(app, posSync);
  // F5 onda 9 (junção): visão do caixa (H3) para o Início e o sino — só leitura; usa app.access e app.database.
  await registerPosOverviewRoutes(app, posOverview);
  // F5-R1: relatório de vendas do caixa (só leitura; usa app.access e app.database), logo depois da visão do caixa.
  await registerPosReportsRoutes(app, posReports);
  // F5 onda 5 (junção): conciliação de cartões (D5); usa app.access e app.auditTrail; o financeiro da F3 pela porta (mesma tx).
  await registerCardReconciliationRoutes(app, cardReconciliation);
  await registerServiceOrderRoutes(app, serviceOrders);
  // F5 onda 2 (junção): agenda tipada (E2), logo depois das ordens de serviço.
  await registerAppointmentRoutes(app, appointments);
  // F5 onda 5 (junção): execução da OS (E3) — agenda, peças e mão de obra —, depois das OS e da agenda.
  await registerServiceOrderExecutionRoutes(app, serviceOrdersExecution);
  // F5 onda 6 (junção): faturamento da OS (E4) — a venda de origem ordem_servico pelo SalesService com as MESMAS portas de
  // vendas (recebíveis do razão, comissões e o estoque da B8, que ignora a origem ordem_servico), na transação da OS.
  await registerServiceOrderBillingRoutes(app, {
    ...serviceOrdersBilling,
    sales: serviceOrdersBilling.sales ?? {
      ...sales,
      lookups: salesLookups,
      receivables: sales.receivables ?? salesReceivables,
      commissions: sales.commissions ?? commissionsService,
      ...(salesInventory ? { inventory: salesInventory } : {}),
    },
  });
  // Junção F5 onda 1 (E1, juncoes.md item 8): o pedido do titular anonimiza também os aceites das OS do cliente, no MESMO
  // COMMIT (Postgres). Com loja própria (app de teste), quem passa a loja passa também os anonimizadores ligados.
  await registerPrivacySubjectsRoutes(app, {
    linkedAnonymizers: privacySubjects.store
      ? []
      : [serviceOrderAcceptanceAnonymizer(postgresServiceOrderBackend(app.database)) as LinkedPartyAnonymizer<unknown>],
    ...privacySubjects,
  });
  await registerSearchRoutes(app, { access: requestScopedSearchAccess(app.access) });
  await registerOnboardingMissionsRoutes(app);
  await registerPublicDeveloperRoutes(app, config);
  await registerPublicDocumentRoutes(app, config);
  await registerPublicObservabilityRoutes(app, config);
  await registerPublicOperationalIntelligenceRoutes(app, config);
  await registerAgentExecutionsPlugin(app, config, database, agentExecutions, agentTools);
  await registerPublicIntegrationOAuthRoutes(app, config);
  await registerPublicInboxRoutes(app, config);
  // F7-B2: da conversa ao negócio, sobre os serviços que já existem.
  await registerInboxLinksRoutes(app, {
    sales: {
      ...sales,
      lookups: salesLookups,
      receivables: sales.receivables ?? salesReceivables,
      commissions: sales.commissions ?? commissionsService,
      ...(salesInventory ? { inventory: salesInventory } : {}),
    },
    crm,
    charges: { options: () => chargesServiceOptions(app, paymentsCharges), authorize: chargesAuthorizer },
    fiscal: { parts: salesFiscalParts, ownOnly: fiscalOwnOnlyFor },
    ...inboxLinks,
  });
  await registerPublicFiscalFocusRoutes(app, config, resolvedModuleAccess);
  await registerSystemRoutes(app, config);
  // F7-C2: depois de todas as telas, que ela reaproveita.
  await registerPublicApiV1(app, config, {
    limits: { perCredential: env.PUBLIC_API_RATE_PER_CREDENTIAL, perCompany: env.PUBLIC_API_RATE_PER_COMPANY, writesPerCredential: env.PUBLIC_API_WRITES_PER_CREDENTIAL },
    ...publicApiV1,
  });
  // F7-K1: montado no primeiro uso, a partir do contrato já completo.
  let functionCatalog: FunctionCatalog | undefined;
  app.decorate('getFunctionCatalog', () => {
    if (functionCatalog) return functionCatalog;
    const openapi: OpenApiSource = app.swagger();
    functionCatalog = buildCatalog(ROUTE_ACCESS_INVENTORY, openapi, [...buildReadCards(openapi), ...ACTION_CARDS]);
    return functionCatalog;
  });

  return app;
}

export function buildTrustProxyPolicy(hops: number, trustedAddresses: readonly string[] = []): false | ((address: string, hop: number) => boolean) {
  if (hops === 0) return false;
  if (hops !== 1) throw new Error('TRUST_PROXY_SINGLE_HOP_REQUIRED');
  if (trustedAddresses.length === 0) throw new Error('TRUST_PROXY_ADDRESS_ALLOWLIST_REQUIRED');
  const allowlist = new Set(trustedAddresses.map(normalizeProxyAddress));
  return (address, hop) => hop === 0 && allowlist.has(normalizeProxyAddress(address));
}

function normalizeProxyAddress(address: string): string {
  return address.toLowerCase().replace(/^::ffff:/u, '');
}

/**
 * F0-D6f (DeepSeek D6e): uma só fábrica de billing por banco — e com ela um só cliente,
 * um só portão de travas (UsageLockGate) e, sem banco, um só repositório em memória.
 * Billing e provisionamento montavam cada um a sua: dois portões somavam vagas acima do
 * pool, e a trava/marcador de assinatura do provisionamento não era a mesma do webhook.
 */
const billingRepositoryFactories = new WeakMap<DatabaseService, BillingRepositoryFactory>();

function sharedBillingRepositoryFactory(config: ConfigService, database: DatabaseService): BillingRepositoryFactory {
  let factory = billingRepositoryFactories.get(database);
  if (!factory) {
    const fallbackRepository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) });
    factory = new BillingRepositoryFactory(config, database, { fallbackRepository });
    billingRepositoryFactories.set(database, factory);
  }
  return factory;
}

function createBillingService(
  config: ConfigService,
  database: DatabaseService,
  provisioning?: BillingProvisioningService,
): BillingService {
  const repositoryFactory = sharedBillingRepositoryFactory(config, database);
  return new BillingService(repositoryFactory, {
    ...billingServiceOptions(config),
    ...(provisioning ? { provisioning } : {}),
    ...checkoutGatewayOptions(config, new BillingRepositoryProxy(repositoryFactory)),
  });
}

function createBillingProvisioningService(
  config: ConfigService,
  database: DatabaseService,
  credentials: CredentialsService,
): BillingProvisioningService {
  const repositoryFactory = sharedBillingRepositoryFactory(config, database);
  return new BillingProvisioningService({
    repository: new DrizzleBillingProvisioningRepository(database),
    billingRepository: new BillingRepositoryProxy(repositoryFactory),
    credentials,
    passwordVerifier: new Argon2PasswordVerifier(),
    emailSender: new ResendProvisioningEmailSender(config),
    appPublicUrl: config.get('APP_PUBLIC_URL'),
  });
}

function billingServiceOptions(config: ConfigService) {
  const stripeWebhookSecret = config.get('STRIPE_WEBHOOK_SECRET');
  const stripeConnectWebhookSecret = config.get('STRIPE_CONNECT_WEBHOOK_SECRET');
  return {
    ...(stripeWebhookSecret ? { stripeWebhookSecret } : {}),
    ...(stripeConnectWebhookSecret ? { stripeConnectWebhookSecret } : {}),
  };
}

function checkoutGatewayOptions(config: ConfigService, repository: BillingRepositoryProxy) {
  // Cobrança só pelo Stripe (D10).
  const checkoutGateway = config.get('STRIPE_SECRET_KEY')
    ? new StripeNodeBillingGateway({
        secretKey: config.get('STRIPE_SECRET_KEY')!,
        repository,
      })
    : undefined;
  return checkoutGateway ? { checkoutGateway } : {};
}
