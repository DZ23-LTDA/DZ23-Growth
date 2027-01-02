import { buildApp } from '../../api/src/app.js';
import { InMemoryAuditTrailStore } from '../../api/src/audit-trail/index.js';
import type { AuditTrailQueryRepository, AuditTrailRepository } from '../../api/src/audit-trail/index.js';
import type { LicenseGateDependencies } from '../../api/src/plugins/license-gate.js';
import type { AgentExecutionService, AgentToolService } from '../../api/src/agent-executions/index.js';
import {
  AiMemoryAuditRepositoryFactory,
  AiMemoryAuditService,
  QdrantMemoryService,
} from '../../api/src/ai/memory/index.js';
import {
  SofiaForgetAuditRepositoryFactory,
  SofiaForgetAuditService,
  SofiaForgetIdempotencyRepositoryFactory,
  SofiaForgetIdempotencyService,
  SofiaOrchestratorRepositoryFactory,
  SofiaOrchestratorService,
} from '../../api/src/ai/sofia/index.js';
import {
  AccountFlowRepositoryFactory,
  AccountFlowService,
  AuthAttemptRepositoryFactory,
  AuthAttemptsService,
  AuthSessionAuditRepositoryFactory,
  AuthSessionAuditService,
  CredentialRepositoryFactory,
  CredentialsService,
  SessionRepositoryFactory,
  SessionsService,
} from '../../api/src/auth/index.js';
import {
  CompaniesService,
  CompanyPolicy,
  CompanyRepositoryFactory,
  CompanySettingsService,
  InMemoryCompanySettingsRepository,
} from '../../api/src/companies/index.js';
import { ConfigService } from '../../api/src/config/config.service.js';
import { DatabaseService } from '../../api/src/database/index.js';
import { MembershipRepositoryFactory, MembershipService } from '../../api/src/membership/index.js';
import {
  InMemoryOperationalOnboardingWriter,
  OperationalOnboardingService,
} from '../../api/src/operational-onboarding/index.js';
import { RedisService } from '../../api/src/redis/index.js';
import { createTenantContext } from '../../api/src/tenant/index.js';
import {
  DisconnectedObjectStorageClient,
  DisconnectedSignedUrlService,
  StorageAuditRepositoryFactory,
  StorageAuditService,
  StorageService,
} from '../../api/src/storage/index.js';
import { UserRepositoryFactory, UsersService } from '../../api/src/users/index.js';
import { validEnv } from './env.js';

import type {
  AiMemoryAuditRepository,
  QdrantClientAdapter,
} from '../../api/src/ai/memory/index.js';
import type { InMemorySofiaOrchestratorData } from '../../api/src/ai/sofia/index.js';
import type { AuthSessionAuditRepository } from '../../api/src/auth/index.js';
import type {
  AccountFlowRepository,
  AuthAttemptRepository,
  CredentialRepository,
} from '../../api/src/auth/index.js';
import type { InMemoryCompanyRepositoryData } from '../../api/src/companies/index.js';
import type { InMemoryMembershipRepositoryData } from '../../api/src/membership/index.js';
import type { OperationalOnboardingWriter } from '../../api/src/operational-onboarding/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../../api/src/workspace-records/index.js';
import type { WorkspaceModuleAccess } from '../../api/src/workspace-records/index.js';
import type { InMemoryUserRepositoryData } from '../../api/src/users/index.js';
import type { BillingProvisioningService, BillingService } from '../../api/src/billing/index.js';

import { inMemoryPartiesStore, pricingPartyDefaults, InMemoryPartiesRepository } from '../../api/src/parties/index.js';
import { inMemoryPricingApiBackend } from '../../api/src/pricing/index.js';
import type { PricingPluginDependencies } from '../../api/src/plugins/pricing.js';
import { inMemoryCommissionStore } from '../../api/src/commissions/index.js';
import { InMemoryPricingRepository } from '../../api/src/pricing/index.js';
import type { CommissionsPluginDependencies } from '../../api/src/plugins/commissions.js';
import { InMemoryCatalogRepository } from '../../api/src/catalog/index.js';
import { inMemorySalesStore } from '../../api/src/sales/sales.service.js';
import type { SalesPluginDependencies } from '../../api/src/plugins/sales.js';
import { inMemoryContractsStore } from '../../api/src/recurring-contracts/contracts.service.js';
import type { RecurringContractsPluginDependencies } from '../../api/src/plugins/recurring-contracts.js';
import { inMemoryImportBackend } from '../../api/src/imports/import.backend.js';
import type { ImportsPluginDependencies } from '../../api/src/plugins/imports.js';
import { RecordingCommissionsPort, RecordingReceivablesPort } from './sales-test-ports.js';
import type { PartiesPluginDependencies } from '../../api/src/plugins/parties.js';
import { creditChecksForTestApp } from './credit-checks.js';
import type { CreditChecksPluginDependencies } from '../../api/src/plugins/credit-checks.js';
import { inMemoryCrmStore } from '../../api/src/crm/index.js';
import type { CrmPluginDependencies } from '../../api/src/plugins/crm.js';
import { inMemoryPrivacySubjectsStore } from '../../api/src/privacy/subject-requests/index.js';
import type { PrivacySubjectsPluginDependencies } from '../../api/src/plugins/privacy-subjects.js';
import { InMemoryQuoteShareLinks, SimulatedQuoteEmailSender } from '../../api/src/sales/quote-share.service.js';
import type { SalesQuoteSharePluginDependencies } from '../../api/src/plugins/sales-quote-share.js';
import { inMemoryFinanceSetupBackend } from '../../api/src/finance/setup/setup.service.js';
import type { FinanceSetupPluginDependencies } from '../../api/src/plugins/finance-setup.js';
import { InMemoryStatementsRepository } from '../../api/src/banking/statements/index.js';
import { InMemoryStatementPdfRepository } from '../../api/src/banking/statements/statement-pdf.repository.js';
import type { BankingStatementsPluginDependencies } from '../../api/src/plugins/banking-statements.js';
import { FINANCE_WORKER_HEALTH_PREFIX, ProviderHealthRegistry, createProviderHealthEntries, inMemoryProviderHealthStore } from '../../api/src/integrations/health/index.js';
import type { IntegrationHealthPluginDependencies } from '../../api/src/plugins/integration-health.js';
import { InMemoryBankConnectionsRepository } from '../../api/src/banking/connections/index.js';
import { InMemoryWebhookEventsRepository } from '../../api/src/integrations/webhook-events/index.js';
import type { BankingConnectionsPluginDependencies } from '../../api/src/plugins/banking-connections.js';
import { InMemoryChargesRepository } from '../../api/src/payments/charges/index.js';
import { NO_PAYMENT_CONNECTIONS } from '../../api/src/payments/payment-connections.js';
import type { PaymentsChargesPluginDependencies } from '../../api/src/plugins/payments-charges.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../../api/src/finance/ledger/ledger.service.js';
import { inMemoryRecurrencesBackend } from '../../api/src/finance/recurrences/recurrences.service.js';
import type { FinanceRecurrencesPluginDependencies } from '../../api/src/plugins/finance-recurrences.js';
import { InMemoryPaymentWebhookRepository, ledgerSettlementPort } from '../../api/src/payments/webhooks/index.js';
import type { PaymentWebhooksPluginDependencies } from '../../api/src/plugins/payment-webhooks.js';
import { InMemoryPixMandatesRepository } from '../../api/src/payments/mandates/index.js';
import type { PaymentsMandatesPluginDependencies } from '../../api/src/plugins/payments-mandates.js';
import { createBatchPartnerResolver, inMemoryPaymentBatchesBackend } from '../../api/src/payments/batches/index.js';
import type { PaymentsBatchesPluginDependencies } from '../../api/src/plugins/payments-batches.js';
import { InMemoryFinancePeriodRepository } from '../../api/src/finance/period-lock/index.js';
import { InMemoryFinanceAttachmentStore, inMemoryFinanceTitlesBackend } from '../../api/src/plugins/finance-titles.js';
import type { FinanceTitlesPluginDependencies } from '../../api/src/plugins/finance-titles.js';
import { inMemoryCashFlowBackend } from '../../api/src/finance/cash-flow/index.js';
import type { FinanceCashFlowPluginDependencies } from '../../api/src/plugins/finance-cash-flow.js';
import { inMemoryDreBackend } from '../../api/src/finance/dre/dre.service.js';
import { InMemoryFinanceLedgerRepository } from '../../api/src/finance/ledger/index.js';
import { InMemoryFinanceSetupRepository } from '../../api/src/finance/setup/index.js';
import type { FinanceDrePluginDependencies } from '../../api/src/plugins/finance-dre.js';
import { inMemoryReconciliationApiBackend } from '../../api/src/plugins/banking-reconciliation.js';
import type { BankingReconciliationPluginDependencies } from '../../api/src/plugins/banking-reconciliation.js';
import { createDdaPartnerResolver, inMemoryDdaBackend } from '../../api/src/banking/dda/index.js';
import type { BankingDdaPluginDependencies } from '../../api/src/plugins/banking-dda.js';
import { StaticChannelResolver } from '../../api/src/dunning/channels/simulated.channels.js';
import { InMemoryDunningRepository } from '../../api/src/dunning/dunning.repository.js';
import type { DunningPluginDependencies } from '../../api/src/plugins/dunning.js';
import type { DunningDeliveryPluginDependencies } from '../../api/src/plugins/dunning-delivery.js';
import { DunningDeliveryService, InMemoryDunningDeliveryStore } from '../../api/src/dunning/delivery-receipts.js';
import type { EstablishmentPluginDependencies } from '../../api/src/plugins/establishments.js';
import { inMemoryEstablishmentBackend } from '../../api/src/establishments/index.js';
import type { FiscalProfilePluginDependencies } from '../../api/src/plugins/fiscal-profile.js';
import { inMemoryFiscalProfileBackend } from '../../api/src/fiscal/profile/index.js';
import type { FiscalCertificatePluginDependencies } from '../../api/src/plugins/fiscal-certificates.js';
import { inMemoryCertificateStore } from '../../api/src/fiscal/certificates/index.js';
import type { FiscalDocumentPluginDependencies } from '../../api/src/plugins/fiscal-documents.js';
import type { FiscalWebhookPluginDependencies } from '../../api/src/plugins/fiscal-webhooks.js';
import type { FiscalModelsPluginDependencies } from '../../api/src/plugins/fiscal-models.js';
import type { FiscalFilePluginDependencies } from '../../api/src/plugins/fiscal-files.js';
import type { FiscalPreviewPluginDependencies } from '../../api/src/plugins/fiscal-preview.js';
import type { FiscalTransportPluginDependencies } from '../../api/src/plugins/fiscal-transport.js';
import { inMemoryTransportServiceBackend, transportTaxNotAvailable } from '../../api/src/fiscal/transport/index.js';
import type { FiscalTransportPreviewPluginDependencies } from '../../api/src/plugins/fiscal-transport-preview.js';
import type { FiscalCorrectionLetterPluginDependencies } from '../../api/src/plugins/fiscal-correction-letter.js';
import type { FiscalDeliveryPluginDependencies } from '../../api/src/plugins/fiscal-delivery.js';
import type { FiscalVoidNumbersPluginDependencies } from '../../api/src/plugins/fiscal-void-numbers.js';
import type { SalesFiscalPluginDependencies } from '../../api/src/plugins/sales-fiscal.js';
import type { FiscalReturnPluginDependencies } from '../../api/src/plugins/fiscal-returns.js';
import type { FiscalAutoIssuePluginDependencies } from '../../api/src/plugins/fiscal-auto-issue.js';
import type { FiscalRulesPluginDependencies } from '../../api/src/plugins/fiscal-rules.js';
import { inMemoryAutoIssueBackend } from '../../api/src/fiscal/origins/auto-issue.repository.js';
import { inMemoryCompanyTaxRulesBackend } from '../../api/src/fiscal/tax-rules/index.js';
import type { FiscalReceivedPayablePluginDependencies } from '../../api/src/plugins/fiscal-received-payables.js';
import type { FiscalBellPluginDependencies } from '../../api/src/plugins/fiscal-bell.js';
import type { FiscalTelecomPluginDependencies } from '../../api/src/plugins/fiscal-telecom.js';
import type { FiscalGasPluginDependencies } from '../../api/src/plugins/fiscal-gas.js';
import type { FiscalCarrierPluginDependencies } from '../../api/src/plugins/fiscal-carrier.js';
import { InMemoryNfcomRepository } from '../../api/src/fiscal/telecom/index.js';
import { InMemoryGasRepository } from '../../api/src/fiscal/gas/index.js';
import { inMemoryCarrierSettingsStore } from '../../api/src/fiscal/transport/carrier-settings.js';
import { inMemoryAuthorityDivergences } from '../../api/src/fiscal/alerts/authority-divergences.js';
import { inMemorySalesWithoutDocument } from '../../api/src/fiscal/alerts/sales-without-document.js';
import { inMemoryYearEndPending } from '../../api/src/fiscal/alerts/year-end-pending.js';
import { inMemoryFiscalManifestationBackend } from '../../api/src/fiscal/received/index.js';
import { inMemoryReceivedPayableBackend, inMemoryReceivedProductImportBackend } from '../../api/src/fiscal/received/index.js';
import { InMemorySettlementLinkStore } from '../../api/src/fiscal/settlement/index.js';
import { inMemoryFiscalReturnBackend } from '../../api/src/fiscal/events/returns/index.js';
import type { InMemoryFiscalIssuanceBackend } from '../../api/src/fiscal/issuance/index.js';
import { InMemoryFiscalOriginLinkRepository, inMemoryFiscalOriginSources, originDraftDependenciesFrom } from '../../api/src/fiscal/origins/index.js';
import type { FiscalOriginSources } from '../../api/src/fiscal/origins/index.js';
import { EstablishmentService } from '../../api/src/establishments/index.js';
import { FiscalProfileService } from '../../api/src/fiscal/profile/index.js';
import { InMemoryContractsRepository } from '../../api/src/recurring-contracts/in-memory-contracts.repository.js';
import { inMemoryManifestBackend } from '../../api/src/fiscal/manifest/index.js';
import type { ManifestBackend } from '../../api/src/fiscal/manifest/index.js';
import type { FiscalManifestPluginDependencies } from '../../api/src/plugins/fiscal-manifests.js';
import type { FiscalFleetPluginDependencies } from '../../api/src/plugins/fiscal-fleet.js';
import type { FiscalDcePluginDependencies } from '../../api/src/plugins/fiscal-dce.js';
import { inMemoryDceBackend } from '../../api/src/fiscal/dce/index.js';
import type { FiscalCancellationPluginDependencies } from '../../api/src/plugins/fiscal-cancellation.js';
import type { FiscalReceivedPluginDependencies } from '../../api/src/plugins/fiscal-received.js';
import { inMemoryFiscalReceivedBackend } from '../../api/src/fiscal/received/index.js';
import { inMemoryInventoryLocationBackend } from '../../api/src/inventory/locations/index.js';
import type { InventoryLocationPluginDependencies } from '../../api/src/plugins/inventory-locations.js';
import { inMemoryPurchaseBackend } from '../../api/src/purchases/purchases.backend.js';
import type { PurchasesPluginDependencies } from '../../api/src/plugins/purchases-orders.js';
import { inMemoryTerminalBackend } from '../../api/src/pos/terminals/index.js';
import type { PosTerminalPluginDependencies } from '../../api/src/plugins/pos-terminals.js';
import { inMemoryServiceOrderBackend } from '../../api/src/service-orders/index.js';
import { serviceOrderAcceptanceAnonymizerOwnTransaction } from './service-order-anonimizador-memoria.js';
import type { ServiceOrderPluginDependencies } from '../../api/src/plugins/service-orders.js';
import { inMemoryInventoryV2Backend, type InventoryV2PluginDependencies } from '../../api/src/plugins/inventory-v2.js';
import { inMemoryShiftBackend } from '../../api/src/pos/shifts/index.js';
import type { PosV2PluginDependencies } from '../../api/src/plugins/pos-v2.js';
import { inMemoryAppointmentBackend } from '../../api/src/appointments/index.js';
import type { AppointmentPluginDependencies } from '../../api/src/plugins/appointments.js';
import { inMemoryTefBackend } from '../../api/src/pos/tef/index.js';
import type { PosTefPluginDependencies } from '../../api/src/plugins/pos-tef.js';
import { InMemoryStockLedgerRepository, StockLedgerService } from '../../api/src/inventory/ledger/index.js';
import { inMemoryReceiptBackend } from '../../api/src/purchases/receipts/receipt.backend.js';
import type { InMemoryReceiptRepository } from '../../api/src/purchases/receipts/receipt.repository.js';
import type { PurchaseReceiptsPluginDependencies } from '../../api/src/plugins/purchases-receipts.js';
import { inMemoryInventoryLotsBackend, type InventoryLotsPluginDependencies } from '../../api/src/plugins/inventory-lots.js';
import { inMemoryHoldBackend } from '../../api/src/inventory/reservations/index.js';
import { inMemoryTransferBackend } from '../../api/src/inventory/transfers/index.js';
import type { InventoryReservationPluginDependencies } from '../../api/src/plugins/inventory-reservations.js';
import type { InventoryTransferPluginDependencies } from '../../api/src/plugins/inventory-transfers.js';
import { inMemoryCountBackend } from '../../api/src/inventory/counts/index.js';
import type { InventoryCountPluginDependencies } from '../../api/src/plugins/inventory-counts.js';
import { inMemoryProductionBackend } from '../../api/src/inventory/production/index.js';
import type { InventoryProductionPluginDependencies } from '../../api/src/plugins/inventory-production.js';
import { InMemoryReceivedDocuments, InMemoryXmlEntryRepository, inMemoryXmlEntryBackend } from '../../api/src/purchases/xml-entry/index.js';
import type { PurchaseXmlEntryPluginDependencies } from '../../api/src/plugins/purchases-xml-entry.js';
import { fakeSaleV2Backend } from './pos-sale-v2-fake.js';
import type { PosV2SalesPluginDependencies } from '../../api/src/plugins/pos-v2-sales.js';
import { InMemoryInventoryAnalyticsRepository, inMemoryInventoryAnalyticsBackend } from '../../api/src/inventory/analytics/index.js';
import type { InventoryAnalyticsPluginDependencies } from '../../api/src/plugins/inventory-analytics.js';
import { InMemoryOpenManualReceiptStore, inMemoryPayablesBackend } from '../../api/src/purchases/payables/index.js';
import type { PurchasePayablesPluginDependencies } from '../../api/src/plugins/purchases-payables.js';
import type { ServiceOrderExecutionPluginDependencies } from '../../api/src/plugins/service-orders-execution.js';
import { inMemoryCardReconBackend } from '../../api/src/card-reconciliation/index.js';
import type { CardReconciliationPluginDependencies } from '../../api/src/plugins/card-reconciliation.js';
import type { PurchaseReturnsPluginDependencies } from '../../api/src/plugins/purchases-returns.js';
import { inMemoryPurchaseReturnBackend } from '../../api/src/purchases/returns/index.js';
import type { PosSyncPluginDependencies } from '../../api/src/plugins/pos-sync.js';
import { fakeOfflineSync } from './pos-offline-sync-fake.js';
import type { ServiceOrderBillingPluginDependencies } from '../../api/src/plugins/service-orders-billing.js';
import type { PosOverviewPluginDependencies } from '../../api/src/plugins/pos-overview.js';
import type { PosReportsPluginDependencies } from '../../api/src/plugins/pos-reports.js';
import type { ReportsLibraryPluginDependencies } from '../../api/src/plugins/reports-library.js';
import type { OperationalSummaryPluginDependencies } from '../../api/src/plugins/reports-operational-summary.js';
import type { ReportsBuilderPluginDependencies } from '../../api/src/plugins/reports-builder.js';
import { InMemoryDefinitionsRepository } from '../../api/src/reports/builder/in-memory-definitions.repository.js';
import { InMemoryViewsRepository } from '../../api/src/reports/views/index.js';
import type { ReportsExportsPluginDependencies } from '../../api/src/plugins/reports-exports.js';
import { InMemoryReportExportBackend } from '../../api/src/reports/export/in-memory-export.repository.js';
import type { ReportsSchedulesPluginDependencies } from '../../api/src/plugins/reports-schedules.js';
import { InMemoryReportScheduleBackend } from '../../api/src/reports/schedules/index.js';
import type { FinancePeriodLockPluginDependencies } from '../../api/src/plugins/finance-period-lock.js';
import type { FinanceCancelledReturnsPluginDependencies } from '../../api/src/plugins/finance-cancelled-returns.js';
import type { InMemoryFinanceTitlesBackend } from '../../api/src/finance/ledger/titles.service.js';
import type { CustomerHealthPluginDependencies } from '../../api/src/plugins/customer-health.js';

export type BuildTestAppOptions = {
  /** F2-B3: dependências da API de pessoas (padrão: em memória). */
  parties?: PartiesPluginDependencies;
  /** F2-B5: dependências da consulta de crédito (padrão: em memória sobre as pessoas do app de teste, sem provedor). */
  creditChecks?: CreditChecksPluginDependencies;
  /** F2-C3: dependências da API de preços (padrão: em memória, ligada às pessoas em memória). */
  pricing?: PricingPluginDependencies;
  /** F2-C6: dependências da API de comissões (padrão: em memória). */
  commissions?: CommissionsPluginDependencies;
  /** F2-C4: dependências da API de vendas (padrão: em memória, com portas que só registram). */
  sales?: Partial<SalesPluginDependencies>;
  /** F2-D3: dependências da API de contratos recorrentes (padrão: em memória, sem índice no cache). */
  recurringContracts?: RecurringContractsPluginDependencies;
  /** F2-E1: dependências da importação por planilha (padrão: em memória, sobre as pessoas do app de teste). */
  imports?: ImportsPluginDependencies;
  /** F2-C7: dependências do funil (padrão: em memória, com as mesmas vendas em memória). */
  crm?: Partial<CrmPluginDependencies>;
  /** F2-H3: dependências da LGPD do titular (padrão: em memória, sobre as pessoas do app de teste). */
  privacySubjects?: PrivacySubjectsPluginDependencies;
  /** F2-C9: dependências do orçamento por link (padrão: em memória, simulador de e-mail). */
  quoteShare?: SalesQuoteSharePluginDependencies;
  /** F3-B4: dependências dos cadastros do financeiro (padrão: em memória, sem padrões provisionados). */
  financeSetup?: FinanceSetupPluginDependencies;
  /** F3-D1: dependências dos extratos (padrão: em memória, sem contas bancárias). */
  bankingStatements?: BankingStatementsPluginDependencies;
  /** F3-F1: dependências do cartão de saúde das integrações (padrão: guarda em memória, entradas do registro com o ambiente de teste). */
  integrationHealth?: IntegrationHealthPluginDependencies;
  /** F3-D3: dependências das conexões de Open Finance (padrão: em memória, extrato compartilhado com `bankingStatements`, provedor pelo ambiente de teste). */
  bankingConnections?: BankingConnectionsPluginDependencies;
  /** F3-E1: dependências das cobranças (padrão: em memória, sem conexão de provedor → 503 "aguardando credencial"). */
  paymentsCharges?: PaymentsChargesPluginDependencies;
  /** F3-B5: dependências da API de títulos (padrão: razão em memória sobre os MESMOS cadastros de `financeSetup`, anexos em memória, cobranças do app). */
  financeTitles?: FinanceTitlesPluginDependencies;
  /** F3-B6: dependências de saldos e fluxo de caixa (padrão: razão e cadastros em memória, vazios). */
  financeCashFlow?: FinanceCashFlowPluginDependencies;
  /** F3-B7: dependências do DRE e dos modelos (padrão: em memória, razão e cadastros vazios; sem modelo gravado o DRE usa o padrão do código). */
  financeDre?: FinanceDrePluginDependencies;
  /** F3-B8: dependências das recorrências (padrão: em memória, cadastros e razão vazios). */
  financeRecurrences?: FinanceRecurrencesPluginDependencies;
  /** F3-E5: dependências dos webhooks de pagamento e pagamentos sem título (padrão: em memória, sem conexão de provedor). */
  paymentWebhooks?: PaymentWebhooksPluginDependencies;
  /** F3-E6: dependências do Pix Automático (padrão: em memória, sem PSP). */
  paymentsMandates?: PaymentsMandatesPluginDependencies;
  /** F3-E8: pagamento em lote (padrão: em memória sobre o MESMO razão e cadastros dos títulos; sem parceiro → 503). */
  paymentsBatches?: PaymentsBatchesPluginDependencies;
  /** F3-D5: dependências da API de conciliação (padrão: em memória sobre o MESMO razão e cadastros de `financeTitles`). */
  bankingReconciliation?: BankingReconciliationPluginDependencies;
  /** F3-D6: DDA (padrão: em memória sobre o MESMO razão, cadastros e pessoas dos títulos; sem parceiro → 503). */
  bankingDda?: BankingDdaPluginDependencies;
  /** F3-E7: dependências da régua (padrão: em memória, todos os canais "sem provedor" — nada é enviado). */
  dunning?: DunningPluginDependencies;
  dunningDelivery?: DunningDeliveryPluginDependencies;
  /** F4-A3: estabelecimentos (padrão: em memória). */
  establishments?: EstablishmentPluginDependencies;
  /** F4-C2: perfil fiscal (padrão: em memória). */
  fiscalProfile?: FiscalProfilePluginDependencies;
  /** F4-D6: certificados (padrão: em memória). */
  fiscalCertificates?: FiscalCertificatePluginDependencies;
  /** F4-D4: documentos fiscais v2 (padrão do plugin). */
  fiscalDocuments?: FiscalDocumentPluginDependencies;
  /** F4-D5: provedores fiscais e aviso do provedor (padrão do plugin). */
  fiscalWebhooks?: FiscalWebhookPluginDependencies;
  /** F4-M7: catálogo de modelos (padrão do plugin). */
  fiscalModels?: FiscalModelsPluginDependencies;
  /** F4-G1: arquivo fiscal (padrão do plugin). */
  fiscalFiles?: FiscalFilePluginDependencies;
  /** F4-C5: prévia de impostos (padrão do plugin). */
  fiscalPreview?: FiscalPreviewPluginDependencies;
  /** F4-M1: prestação de transporte (padrão: em memória). */
  fiscalTransport?: FiscalTransportPluginDependencies;
  /** F4-M4: declaração de conteúdo da DC-e (padrão: em memória, credenciamento pendente). */
  fiscalDce?: FiscalDcePluginDependencies;
  /** F4-E1: cancelamento (padrão: os mesmos documentos e provedores da emissão). */
  fiscalCancellation?: FiscalCancellationPluginDependencies;
  /** F4-F1: notas recebidas (padrão: em memória, sem estabelecimento; fonte do roteador, desligada no teste). */
  fiscalReceived?: FiscalReceivedPluginDependencies;
  /** F4-M2: prévia de impostos do transporte. Padrão no app de teste: a porta da emissão segue "não disponível". */
  fiscalTransportPreview?: FiscalTransportPreviewPluginDependencies;
  /** F4-E2: carta de correção (padrão do plugin: sem banco no teste, o teste injeta backend, provedores e relógio). */
  fiscalCorrectionLetter?: FiscalCorrectionLetterPluginDependencies;
  /** F4-M3: manifesto e eventos do MDF-e (padrão: em memória; o leitor de origem da emissão usa o MESMO backend). */
  fiscalManifests?: FiscalManifestPluginDependencies;
  /** F4-M3: frota (padrão: a frota do mesmo backend em memória do manifesto). */
  fiscalFleet?: FiscalFleetPluginDependencies;
  /** F4-E3: inutilização de numeração (o teste injeta backend, provedores e relógio). */
  fiscalVoidNumbers?: FiscalVoidNumbersPluginDependencies;
  /** F4-G2: envio ao cliente e ao contador e exportação por competência (o teste injeta backend e canal). */
  fiscalDelivery?: FiscalDeliveryPluginDependencies;
  /** F4-H1: nota a partir da venda, do contrato e do PDV (o teste injeta emissão, prévia, fontes e rascunho). */
  salesFiscal?: Partial<SalesFiscalPluginDependencies> & { sources?: FiscalOriginSources<unknown> };
  /** F4-E4: devolução e complementar (padrão: pedidos em memória sobre os documentos em memória do teste, quando houver). */
  fiscalReturns?: FiscalReturnPluginDependencies;
  /** F4-H2: emissão automática (padrão: em memória; estabelecimentos do MESMO backend de estabelecimentos). */
  fiscalAutoIssue?: FiscalAutoIssuePluginDependencies;
  /** F4-I5: regras tributárias da empresa (padrão: em memória, vazio). */
  fiscalRules?: FiscalRulesPluginDependencies;
  /** F4-F3 + F4-H4: conta a pagar da nota recebida e vínculo nota × liquidação (padrão: em memória; o contrato F3↔F4 desligado). */
  fiscalReceivedPayables?: FiscalReceivedPayablePluginDependencies;
  /** F4-PEND-SRV (item 5): sino fiscal (padrão: vendas sem nota vazias e alertas de manifestação em memória). */
  fiscalBell?: FiscalBellPluginDependencies;
  /** F4-M5: cadastros da NFCom (padrão: em memória). */
  fiscalTelecom?: FiscalTelecomPluginDependencies;
  /** F4-M6: unidades consumidoras e leituras da NFGas (padrão: em memória). */
  fiscalGas?: FiscalGasPluginDependencies;
  fiscalCarrier?: FiscalCarrierPluginDependencies;
  /** F5-B1: depósitos do estoque (padrão: em memória, sem unidades de negócio). */
  inventoryLocations?: InventoryLocationPluginDependencies;
  /** F5-C1: compras — cotações e pedidos usam o MESMO objeto (padrão: em memória, sem fornecedor nem produto). */
  purchases?: PurchasesPluginDependencies;
  /** F5-D1: terminais do PDV (padrão: em memória). */
  posTerminals?: PosTerminalPluginDependencies;
  /** F5-E1: ordens de serviço (padrão: em memória; o MESMO backend vai para a anonimização do titular). */
  serviceOrders?: ServiceOrderPluginDependencies;
  /** F5-B2: razão de estoque v2 (padrão: em memória). */
  inventoryV2?: InventoryV2PluginDependencies;
  /** F5-D2: turno do PDV (padrão: em memória). */
  posV2?: PosV2PluginDependencies;
  /** F5-E2: agenda tipada (padrão: em memória). */
  appointments?: AppointmentPluginDependencies;
  /** F5-D4: maquininha/TEF (padrão: em memória e sem provedor — "pronto, aguardando credencial"). */
  posTef?: PosTefPluginDependencies;
  /** F5-C2: recebimento de compra (padrão: em memória, com compras e razão próprios e vazios). */
  purchaseReceipts?: PurchaseReceiptsPluginDependencies;
  /** F5-B3: lotes e alertas de vencimento (padrão: em memória). */
  inventoryLots?: InventoryLotsPluginDependencies;
  /** F5-B4: reservas e bloqueios (padrão: em memória). */
  inventoryReservations?: InventoryReservationPluginDependencies;
  /** F5-B4: transferências entre depósitos (padrão: em memória). */
  inventoryTransfers?: InventoryTransferPluginDependencies;
  /** F5-B5: inventário com contagem cega (padrão: em memória). */
  inventoryCounts?: InventoryCountPluginDependencies;
  /** F5-B6: ficha técnica e produção (padrão: em memória). */
  inventoryProduction?: InventoryProductionPluginDependencies;
  /** F5-C3: entrada por XML (padrão: em memória, com recebimento, razão, notas e entradas próprios e vazios). */
  purchaseXmlEntry?: PurchaseXmlEntryPluginDependencies;
  /** F5-D3: venda do PDV v2 (padrão: backend de teste em memória, sem maquininha e sem espelho em Vendas). */
  posV2Sales?: PosV2SalesPluginDependencies;
  /** F5-B7: indicadores de estoque (padrão: em memória, sobre um razão vazio). */
  inventoryAnalytics?: InventoryAnalyticsPluginDependencies;
  /** F5-C4: vínculo nota × recebimento e custo de compra (padrão: em memória, recebimento, notas, entradas e financeiro próprios e vazios). */
  purchasePayables?: PurchasePayablesPluginDependencies;
  /** F5-E3: execução da OS (padrão: o MESMO backend em memória das OS; sem portas de estoque/agenda — quem chama a rota passa `execution`). */
  serviceOrdersExecution?: ServiceOrderExecutionPluginDependencies;
  /** F5-D5: conciliação de cartões (padrão: em memória, sem pagamentos do PDV). */
  cardReconciliation?: CardReconciliationPluginDependencies;
  /** F5-C5: devolução de compra (padrão: em memória, sobre um recebimento vazio e sem porta financeira). */
  purchaseReturns?: PurchaseReturnsPluginDependencies;
  /** F5-D6: venda offline do PDV (padrão: backend falso da fila, sem espelho em Vendas). */
  posSync?: PosSyncPluginDependencies;
  /** F5-E4: faturamento da OS (padrão: o MESMO backend em memória das OS). */
  serviceOrdersBilling?: ServiceOrderBillingPluginDependencies;
  /** F5-H3: visão do caixa (padrão: leitor falso neutro — nenhum turno, nenhuma pendência — e nenhuma unidade da empresa). */
  posOverview?: PosOverviewPluginDependencies;
  /** F5-R1: relatório de vendas do caixa (padrão: leitor falso neutro — nenhuma venda — e nenhuma unidade da empresa). */
  posReports?: PosReportsPluginDependencies;
  reportsLibrary?: ReportsLibraryPluginDependencies;
  reportsOperationalSummary?: OperationalSummaryPluginDependencies;
  reportsBuilder?: ReportsBuilderPluginDependencies;
  reportsExports?: ReportsExportsPluginDependencies;
  reportsSchedules?: ReportsSchedulesPluginDependencies;
  customerHealth?: CustomerHealthPluginDependencies;
  /**
   * Conferência da assinatura em toda gravação. Padrão do app de teste: assinatura em dia (cada teste trata da
   * sua rota). 'real' = a conferência de produção, sobre `billing`; é o que os testes da licença usam.
   */
  licenseGate?: 'real' | LicenseGateDependencies;
  /** R27 DIN-1: trava do mês no financeiro (padrão: em memória, sobre o razão dos títulos do teste). */
  financePeriodLock?: FinancePeriodLockPluginDependencies;
  financeCancelledReturns?: FinanceCancelledReturnsPluginDependencies;
  membershipFallbackData?: InMemoryMembershipRepositoryData;
  companiesFallbackData?: InMemoryCompanyRepositoryData;
  /** Configurações da empresa (padrão: em memória). R27 DIN-1 usa a do Postgres. */
  companySettingsRepository?: ConstructorParameters<typeof CompanySettingsService>[0];
  usersFallbackData?: InMemoryUserRepositoryData;
  aiMemoryAdapter?: QdrantClientAdapter;
  aiMemoryAuditRepository?: AiMemoryAuditRepository;
  authSessionAuditRepository?: AuthSessionAuditRepository;
  authAttemptRepository?: AuthAttemptRepository;
  credentialRepository?: CredentialRepository;
  accountFlowRepository?: AccountFlowRepository;
  sofiaOrchestratorFallbackData?: InMemorySofiaOrchestratorData;
  operationalOnboardingWriter?: OperationalOnboardingWriter;
  billing?: BillingService;
  /** Cadastro público e teste grátis. Padrão: o de produção (Postgres). */
  billingProvisioning?: BillingProvisioningService;
  storageService?: StorageService;
  agentExecutions?: AgentExecutionService;
  agentTools?: AgentToolService;
  /** 'real' = o serviço de produção sobre `billing` (o padrão do teste não olha a licença). */
  moduleAccess?: 'real' | WorkspaceModuleAccess;
  /** F1-D3: trilha de auditoria (padrão: em memória, devolvida em `auditTrail`). */
  auditTrailRepository?: AuditTrailRepository & AuditTrailQueryRepository;
};

const defaultMembershipFallbackData: InMemoryMembershipRepositoryData = {
  tenantMemberships: [
    { actorId: 'user-1', tenantId: 'tenant_1', role: 'manager', status: 'active' },
    { actorId: 'manager-1', tenantId: 'tenant_1', role: 'manager', status: 'active' },
    { actorId: 'viewer-1', tenantId: 'tenant_1', role: 'viewer', status: 'active' },
    { actorId: 'tenant_admin-1', tenantId: 'tenant_1', role: 'tenant_admin', status: 'active' },
    { actorId: 'tenant_owner-1', tenantId: 'tenant_1', role: 'tenant_owner', status: 'active' },
    { actorId: 'operator-1', tenantId: 'tenant_1', role: 'operator', status: 'active' },
    { actorId: 'system-1', tenantId: 'tenant_1', role: 'system', status: 'active' },
    { actorId: 'platform_owner-1', tenantId: 'tenant_1', role: 'platform_owner', status: 'active' },
  ],
  companyMemberships: [
    { actorId: 'user-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' },
    { actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' },
    { actorId: 'viewer-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'viewer', status: 'active' },
    { actorId: 'tenant_admin-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' },
    { actorId: 'tenant_owner-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' },
    { actorId: 'operator-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'operator', status: 'active' },
    { actorId: 'system-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'system', status: 'active' },
    { actorId: 'platform_owner-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'platform_owner', status: 'active' },
  ],
};

const defaultCompaniesFallbackData: InMemoryCompanyRepositoryData = {
  companies: [
    {
      id: 'company-1',
      tenantId: 'tenant_1',
      slug: 'company-one',
      name: 'Company One',
      status: 'active',
      type: 'services_and_commerce',
      createdAt: '2026-07-02T00:00:00.000Z',
      updatedAt: '2026-07-02T00:00:00.000Z',
    },
  ],
};

const defaultUsersFallbackData: InMemoryUserRepositoryData = {
  users: [
    'user-1',
    'manager-1',
    'viewer-1',
    'tenant_admin-1',
    'tenant_owner-1',
    'operator-1',
    'system-1',
    'platform_owner-1',
  ].map((id) => ({
    id,
    email: `${id}@dz23.com.br`,
    status: 'active',
    profile: { displayName: id },
    createdAt: '2026-07-02T00:00:00.000Z',
    updatedAt: '2026-07-02T00:00:00.000Z',
  })),
};

/**
 * F1-FIX1 item 16: sal FICTÍCIO (>= 32 caracteres) do hash de IP da trilha de auditoria. Em produção
 * o plugin da D2 recusa subir sem ele (AUDIT_IP_SALT_REQUIRED); os testes que montam o app com
 * NODE_ENV=production precisam dele. Para provar a recusa, passe `AUDIT_IP_SALT: undefined`.
 */
export const TEST_AUDIT_IP_SALT = 'sal-de-teste-ficticio-da-trilha-de-auditoria-0001';

/** Endereços da chave de acesso: em produção o app não sobe sem eles. Para provar a recusa, passe `undefined`. */
const TEST_PRODUCTION_PASSKEYS = {
  WEBAUTHN_ORIGIN: 'https://app.dz23.com.br', WEBAUTHN_ADMIN_ORIGIN: 'https://adm.dz23.com.br', WEBAUTHN_RP_ID: 'dz23.com.br',
};

export async function buildTestApp(overrides: NodeJS.ProcessEnv = {}, options: BuildTestAppOptions = {}) {
  const config = ConfigService.fromEnv(validEnv({
    AUDIT_IP_SALT: TEST_AUDIT_IP_SALT, ...(overrides.NODE_ENV === 'production' ? TEST_PRODUCTION_PASSKEYS : {}), ...overrides,
  }));
  const database = new DatabaseService(config);
  const redis = new RedisService(config);
  const storage = options.storageService ?? new StorageService(config, new DisconnectedObjectStorageClient(), new DisconnectedSignedUrlService());
  const storageAudit = new StorageAuditService(new StorageAuditRepositoryFactory(config, database));
  const aiMemory = new QdrantMemoryService(config, options.aiMemoryAdapter);
  const aiMemoryAudit = new AiMemoryAuditService(new AiMemoryAuditRepositoryFactory(config, database, {
    ...(options.aiMemoryAuditRepository ? { fallbackRepository: options.aiMemoryAuditRepository } : {}),
  }));
  const sofiaForgetAudit = new SofiaForgetAuditService(new SofiaForgetAuditRepositoryFactory(config, database));
  const sofiaForgetIdempotency = new SofiaForgetIdempotencyService(
    new SofiaForgetIdempotencyRepositoryFactory(config, database),
  );
  const sofiaOrchestrator = new SofiaOrchestratorService(new SofiaOrchestratorRepositoryFactory(config, database, {
    ...(options.sofiaOrchestratorFallbackData ? { fallbackData: options.sofiaOrchestratorFallbackData } : {}),
  }));
  const users = new UsersService(new UserRepositoryFactory(config, database, {
    fallbackData: options.usersFallbackData ?? defaultUsersFallbackData,
  }));
  const credentials = new CredentialsService(new CredentialRepositoryFactory(config, database, {
    ...(options.credentialRepository ? { fallbackRepository: options.credentialRepository } : {}),
  }));
  const authAttempts = new AuthAttemptsService(new AuthAttemptRepositoryFactory(config, database, {
    ...(options.authAttemptRepository ? { fallbackRepository: options.authAttemptRepository } : {}),
  }));
  const accountFlows = new AccountFlowService(new AccountFlowRepositoryFactory(config, database, {
    ...(options.accountFlowRepository ? { fallbackRepository: options.accountFlowRepository } : {}),
  }));
  const authSessionAudit = new AuthSessionAuditService(new AuthSessionAuditRepositoryFactory(config, database, {
    ...(options.authSessionAuditRepository ? { fallbackRepository: options.authSessionAuditRepository } : {}),
  }));
  const sessions = new SessionsService(new SessionRepositoryFactory(config, database), authSessionAudit);
  const membership = new MembershipService(new MembershipRepositoryFactory(config, database, {
    fallbackData: options.membershipFallbackData ?? defaultMembershipFallbackData,
  }));
  const companies = new CompaniesService(new CompanyRepositoryFactory(config, database, {
    fallbackData: options.companiesFallbackData ?? defaultCompaniesFallbackData,
  }), new CompanyPolicy(), membership);
  // F1-FIX1: o tipo da empresa acompanha o ramo dentro do mesmo upsert (no Drizzle, mesma transação).
  const companySettings = new CompanySettingsService(options.companySettingsRepository ?? new InMemoryCompanySettingsRepository({}, {
    syncCompanyType: async ({ tenantId, companyId, branch }) => {
      await companies.syncCompanyTypeWithBranch(createTenantContext({
        identity: { tenantId },
        scope: 'tenant',
        source: 'system_operation',
        systemOperation: true,
        policy: { allowSystemOperation: true },
      }), companyId, branch);
    },
  }), companies);
  const operationalOnboardingWriter = options.operationalOnboardingWriter ?? new InMemoryOperationalOnboardingWriter();
  const operationalOnboarding = new OperationalOnboardingService(operationalOnboardingWriter);
  const auditTrail = options.auditTrailRepository ?? new InMemoryAuditTrailStore();
  const partiesRepository = new InMemoryPartiesRepository();
  const pricingBackend = inMemoryPricingApiBackend({ parties: partiesRepository });
  const partiesDependencies = options.parties ?? { store: inMemoryPartiesStore(partiesRepository, pricingPartyDefaults(pricingBackend.memory.pricing)) };
  const salesDependencies = options.sales ?? {
    receivables: new RecordingReceivablesPort(),
    commissions: new RecordingCommissionsPort(),
    store: inMemorySalesStore(),
    lookups: { parties: new InMemoryPartiesRepository(), catalog: new InMemoryCatalogRepository(), pricing: new InMemoryPricingRepository() },
  };
  // F4-A3/C2/H1: estabelecimentos e perfil fiscal em memória, os MESMOS nas rotas deles e no rascunho da nota da venda.
  const establishmentsDependencies = options.establishments ?? { backend: inMemoryEstablishmentBackend() };
  const fiscalProfileDependencies = options.fiscalProfile ?? { backend: inMemoryFiscalProfileBackend({ clock: { now: () => new Date() } }) };
  // F3-D3: as conexões de Open Finance gravam no MESMO extrato da importação de arquivo (D1).
  const statementsDefault = new InMemoryStatementsRepository();
  // F3-PDF: com extrato em memória, o rascunho do PDF também fica em memória (sem isso o padrão é o Drizzle).
  const bankingStatements = options.bankingStatements ?? { repository: statementsDefault, pdfRepository: new InMemoryStatementPdfRepository(statementsDefault) };
  // F3-B5: os títulos usam os MESMOS cadastros em memória dos cadastros financeiros.
  const financeSetup = options.financeSetup ?? { backend: inMemoryFinanceSetupBackend() };
  const financeTitles = options.financeTitles ?? {
    backend: inMemoryFinanceTitlesBackend({
      setup: (financeSetup.backend ?? inMemoryFinanceSetupBackend()).repository,
      parties: new InMemoryFinancePartyReader(),
    }),
    attachments: new InMemoryFinanceAttachmentStore(),
  };
  // F4-M3: um só backend em memória para o manifesto, o leitor de origem do MDF-e e a frota.
  const manifests = inMemoryManifestBackend();
  const fiscalDocumentsBackend = options.fiscalDocuments?.backend as Partial<InMemoryFiscalIssuanceBackend> | undefined;
  const memoryFiscalDocuments = fiscalDocumentsBackend?.memory ? (fiscalDocumentsBackend as InMemoryFiscalIssuanceBackend) : null;
  // F5-E1 + junção F5 onda 1: um só backend em memória das OS para as rotas e para a anonimização do titular (LGPD).
  const serviceOrderBackend = options.serviceOrders?.backend ?? inMemoryServiceOrderBackend();
  const app = await buildApp(
    config,
    database,
    redis,
    storage,
    storageAudit,
    aiMemory,
    aiMemoryAudit,
    sofiaForgetAudit,
    sofiaForgetIdempotency,
    sofiaOrchestrator,
    users,
    membership,
    companies,
    companySettings,
    credentials,
    authAttempts,
    accountFlows,
    authSessionAudit,
    sessions,
    operationalOnboarding,
    options.billingProvisioning,
    // Cobrança: por padrão a do app, sem assinatura. Um teste que exercita rota
    // protegida por direito precisa de uma licença ativa, porque a verificação
    // nega licença ausente ANTES de olhar qualquer exceção.
    options.billing,
    undefined,
    options.agentExecutions,
    options.agentTools,
    options.moduleAccess === 'real' ? undefined : options.moduleAccess ?? new InMemoryWorkspaceModuleAccessService(new Set(['trace', 'fiscal'])),
    undefined,
    auditTrail,
    partiesDependencies,
    options.creditChecks ?? creditChecksForTestApp(partiesDependencies),
    options.pricing ?? { backend: pricingBackend },
    options.commissions ?? { store: inMemoryCommissionStore({ pricing: new InMemoryPricingRepository() }), receivables: { statusForSale: async () => [] } },
    salesDependencies,
    options.recurringContracts ?? {
      store: inMemoryContractsStore(),
      lookups: { parties: new InMemoryPartiesRepository(), catalog: new InMemoryCatalogRepository(), pricing: new InMemoryPricingRepository() },
      indexProjection: { latestAccumulated12m: async () => null },
    },
    // F3-C7: os destinos do financeiro (títulos e saldos iniciais) gravam no MESMO razão e cadastros dos títulos.
    options.imports ?? { backend: inMemoryImportBackend({
      parties: partiesRepository,
      catalog: new InMemoryCatalogRepository(),
      ...(financeTitles.backend ? { finance: { ledger: financeTitles.backend.ledger, setup: financeTitles.backend.setup } } : {}),
    }) },
    options.crm ?? { sales: salesDependencies as CrmPluginDependencies['sales'], store: inMemoryCrmStore(), lookups: { parties: new InMemoryPartiesRepository(), pricing: new InMemoryPricingRepository() } },
    // Junção F5 onda 1: o pedido do titular anonimiza também os aceites das OS (memória: transação própria da OS).
    options.privacySubjects ?? {
      store: inMemoryPrivacySubjectsStore({ parties: partiesDependencies.store?.repository ?? partiesRepository }),
      linkedAnonymizers: [serviceOrderAcceptanceAnonymizerOwnTransaction(serviceOrderBackend)],
    },
    options.quoteShare ?? { links: new InMemoryQuoteShareLinks(), email: new SimulatedQuoteEmailSender(), seller: { seller: async () => ({ name: 'Empresa de teste' }) } },
    financeSetup,
    bankingStatements,
    options.integrationHealth ?? { registry: inMemoryIntegrationHealthRegistry(config) },
    options.bankingConnections ?? {
      repository: new InMemoryBankConnectionsRepository(),
      ...(bankingStatements.repository ? { statementsRepository: bankingStatements.repository } : {}),
      webhookEvents: new InMemoryWebhookEventsRepository(),
    },
    options.paymentsCharges ?? (() => {
      const chargesRepository = new InMemoryChargesRepository();
      return {
        backend: { repository: chargesRepository, publicScope: chargesRepository, transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => chargesRepository.atomically(() => work(undefined)) },
        connections: NO_PAYMENT_CONNECTIONS,
      };
    })(),
    financeTitles,
    options.financeCashFlow ?? { backend: inMemoryCashFlowBackend() },
    options.financeDre ?? (() => {
      const setup = new InMemoryFinanceSetupRepository();
      return { backend: inMemoryDreBackend({ setup, ledger: new InMemoryFinanceLedgerRepository({ setup }) }) };
    })(),
    options.financeRecurrences ?? (() => {
      const setup = new InMemoryFinanceSetupRepository();
      return { backend: inMemoryRecurrencesBackend({ setup, ledger: new InMemoryFinanceLedgerRepository({ setup }), parties: new InMemoryFinancePartyReader() }) };
    })(),
    options.paymentWebhooks ?? (() => {
      const repository = new InMemoryPaymentWebhookRepository();
      const setup = new InMemoryFinanceSetupRepository();
      const ledger = new InMemoryFinanceLedgerRepository({ setup });
      return {
        backend: { repository, owners: repository, transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => repository.atomically(() => work(undefined)) },
        events: new InMemoryWebhookEventsRepository(),
        ledger: (audit) => ledgerSettlementPort({ service: new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties: new InMemoryFinancePartyReader(), audit })), ledger, setup }),
        connections: NO_PAYMENT_CONNECTIONS,
      } satisfies PaymentWebhooksPluginDependencies;
    })(),
    options.paymentsMandates ?? (() => {
      const mandatesRepository = new InMemoryPixMandatesRepository();
      return {
        backend: { repository: mandatesRepository, owners: mandatesRepository, transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => mandatesRepository.atomically(() => work(undefined)) },
        connections: NO_PAYMENT_CONNECTIONS,
      };
    })(),
    options.paymentsBatches ?? {
      backend: inMemoryPaymentBatchesBackend({ ledger: financeTitles.backend!.ledger, setup: financeTitles.backend!.setup, parties: financeTitles.backend!.parties }),
      partner: createBatchPartnerResolver({ env: { PAYMENT_BOLETO_PROVIDER: 'none', PAYMENT_BATCH_PROVIDER: 'none' }, connections: NO_PAYMENT_CONNECTIONS }),
    },
    // F3-D5: a conciliação usa o MESMO razão e cadastros em memória dos títulos.
    options.bankingReconciliation ?? (financeTitles.backend ? { backend: inMemoryReconciliationApiBackend({ titles: financeTitles.backend }) } : {}),
    options.bankingDda ?? {
      backend: inMemoryDdaBackend({ ledger: financeTitles.backend!.ledger, setup: financeTitles.backend!.setup, parties: financeTitles.backend!.parties }),
      partner: createDdaPartnerResolver({ env: { PAYMENT_BOLETO_PROVIDER: 'none', PAYMENT_BATCH_PROVIDER: 'none' }, connections: NO_PAYMENT_CONNECTIONS }),
    },
    options.dunning ?? (() => {
      const repository = new InMemoryDunningRepository();
      return {
        backend: { repository, transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => repository.atomically(() => work(undefined)) },
        channels: new StaticChannelResolver({}),
      } satisfies DunningPluginDependencies;
    })(),
    // F3-FIX4 (E7): aviso de entrega em memória, sem segredo (cada provedor responde 503).
    options.dunningDelivery ?? { service: new DunningDeliveryService({ store: new InMemoryDunningDeliveryStore(), secrets: { zenviaToken: null, metaAppSecret: null, resendWebhookSecret: null } }) },
    // F4-A3: estabelecimentos em memória.
    establishmentsDependencies,
    // F4-C2: perfil fiscal e regras por operação em memória.
    fiscalProfileDependencies,
    // F4-D6: certificados em memória.
    options.fiscalCertificates ?? { store: inMemoryCertificateStore() },
    // F4-D4: documentos fiscais v2.
    options.fiscalDocuments ?? {},
    // F4-D5: provedores fiscais e aviso do provedor.
    options.fiscalWebhooks ?? {},
    // F4-M7: catálogo de modelos por ramo.
    { branch: undefined, ...(options.fiscalModels ?? {}) }, // sem leitor de ramo do Postgres no app de teste
    // F4-G1: arquivo fiscal.
    options.fiscalFiles ?? {},
    // F4-C5: prévia de impostos.
    options.fiscalPreview ?? {},
    // F4-M1: prestação de transporte em memória (o leitor de origem da emissão usa o MESMO repositório).
    { backend: inMemoryTransportServiceBackend(), ...(options.fiscalTransport ?? {}) },
    // F4-M4: declaração de conteúdo (DC-e) em memória.
    { backend: inMemoryDceBackend() as unknown as NonNullable<FiscalDcePluginDependencies['backend']>, ...(options.fiscalDce ?? {}) },
    // F4-E1: cancelamento.
    options.fiscalCancellation ?? {},
    // F4-F1: notas recebidas em memória.
    { backend: inMemoryFiscalReceivedBackend({ establishments: [] }), ...(options.fiscalReceived ?? {}) },
    // F4-M2: o app de teste mantém a emissão de CT-e sem cálculo (FISCAL_ENGINE_NOT_READY, como o fiscal-origin-routing espera),
    // salvo quando o teste injeta `taxes` ou `service`.
    { taxes: transportTaxNotAvailable, ...(options.fiscalTransportPreview ?? {}) },
    // F4-E2: carta de correção.
    options.fiscalCorrectionLetter ?? {},
    // F4-M3: manifesto e frota em memória (a frota padrão é a do backend do manifesto).
    { backend: manifests as unknown as ManifestBackend<unknown>, ...(options.fiscalManifests ?? {}) },
    { backend: { fleet: manifests.fleet, transaction: manifests.transaction }, ...(options.fiscalFleet ?? {}) },
    // F4-E3: inutilização de numeração.
    options.fiscalVoidNumbers ?? {},
    // F4-G2: envio e exportação.
    options.fiscalDelivery ?? {},
    // F4-H1: nota a partir da venda, do contrato e do PDV em memória (as mesmas vendas, pessoas e catálogo das rotas de vendas).
    {
      sources: inMemoryFiscalOriginSources({
        sales: (salesDependencies.store ?? inMemorySalesStore()).repository,
        parties: salesDependencies.lookups?.parties ?? new InMemoryPartiesRepository(),
        catalog: salesDependencies.lookups?.catalog ?? new InMemoryCatalogRepository(),
        contracts: new InMemoryContractsRepository(),
      }),
      drafts: originDraftDependenciesFrom({
        establishments: new EstablishmentService(establishmentsDependencies.backend ?? inMemoryEstablishmentBackend()) as unknown as EstablishmentService<unknown>,
        profiles: new FiscalProfileService({ backend: fiscalProfileDependencies.backend ?? inMemoryFiscalProfileBackend({ clock: { now: () => new Date() } }),
          clock: { now: () => new Date() } }) as unknown as FiscalProfileService<unknown>,
        clock: { now: () => new Date() },
      }),
      links: new InMemoryFiscalOriginLinkRepository(),
      ...(options.salesFiscal ?? {}),
    },
    // F4-E4: devolução e complementar — os pedidos ficam em memória sobre os MESMOS documentos em memória do teste.
    { ...(memoryFiscalDocuments ? { backend: inMemoryFiscalReturnBackend(memoryFiscalDocuments) } : {}), ...(options.fiscalReturns ?? {}) },
    // F4-H2: emissão automática em memória, com os estabelecimentos em memória do app de teste.
    {
      backend: inMemoryAutoIssueBackend(),
      establishments: async (scope, id) => {
        const found = (await new EstablishmentService(establishmentsDependencies.backend ?? inMemoryEstablishmentBackend()).list(scope)).find((row) => row.id === id);
        return found ? { id: found.id, name: found.name, cnpj: found.cnpj, active: found.active, headOffice: found.isHeadOffice } : null;
      },
      ...(options.fiscalAutoIssue ?? {}),
    },
    // F4-I5: regras tributárias da empresa em memória.
    { backend: inMemoryCompanyTaxRulesBackend({ now: () => new Date() }), ...(options.fiscalRules ?? {}) },
    // F4-F3 + F4-H4: conta a pagar sugerida e vínculos em memória; o contrato F3↔F4 (retenção na autorização) fica desligado no app de teste.
    (() => {
      const setup = new InMemoryFinanceSetupRepository();
      const links = new InMemorySettlementLinkStore();
      return {
        contract: null,
        backend: inMemoryReceivedPayableBackend({ ledger: new InMemoryFinanceLedgerRepository({ setup }), setup, parties: new InMemoryFinancePartyReader() }),
        links: { transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined), repository: links.links },
        // FIX-O8 (item 16): importação de produtos da recebida em memória (o app de teste nunca cai no Postgres).
        productImport: inMemoryReceivedProductImportBackend(),
        ...(options.fiscalReceivedPayables ?? {}),
      };
    })(),
    // F4-PEND-SRV (item 5): sino fiscal em memória.
    { sales: inMemorySalesWithoutDocument([]), authorityDivergences: inMemoryAuthorityDivergences([]), yearEnd: inMemoryYearEndPending([]), manifestationBackend: inMemoryFiscalManifestationBackend(inMemoryFiscalReceivedBackend({ establishments: [] })), ...(options.fiscalBell ?? {}) },
    // F4-M5/M6: cadastros da NFCom e da NFGas em memória.
    { backend: { repository: new InMemoryNfcomRepository(), transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined) }, ...(options.fiscalTelecom ?? {}) },
    { backend: { repository: new InMemoryGasRepository(), transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined) }, ...(options.fiscalGas ?? {}) },
    // FIX-O9 (item 10): RNTRC do transportador por estabelecimento em memória.
    { store: inMemoryCarrierSettingsStore(), ...(options.fiscalCarrier ?? {}) },
    // F5-B1: depósitos em memória.
    { backend: inMemoryInventoryLocationBackend(), ...(options.inventoryLocations ?? {}) },
    // F5-C1: compras em memória (o MESMO objeto para cotações e pedidos).
    { backend: inMemoryPurchaseBackend(), ...(options.purchases ?? {}) },
    // F5-D1: terminais do PDV em memória.
    { backend: inMemoryTerminalBackend(), ...(options.posTerminals ?? {}) },
    // F5-E1: ordens de serviço em memória.
    { ...(options.serviceOrders ?? {}), backend: serviceOrderBackend },
    // F5-B2: razão de estoque v2 em memória.
    { backend: inMemoryInventoryV2Backend(), ...(options.inventoryV2 ?? {}) },
    // F5-D2: turno do PDV em memória.
    { backend: inMemoryShiftBackend(), ...(options.posV2 ?? {}) },
    // F5-E2: agenda tipada em memória.
    { backend: inMemoryAppointmentBackend(), ...(options.appointments ?? {}) },
    // F5-D4: maquininha/TEF em memória, sem provedor (o teste que quer o simulador passa `provider`).
    { backend: inMemoryTefBackend(), provider: null, ...(options.posTef ?? {}) },
    // F5-C2: recebimento em memória (o teste do fluxo inteiro passa `backend` com o cenário dele).
    (() => {
      const ledgerRepository = new InMemoryStockLedgerRepository();
      return { backend: inMemoryReceiptBackend({ ledgerRepository, ledger: new StockLedgerService(ledgerRepository) }), ...(options.purchaseReceipts ?? {}) };
    })(),
    // F5-B3: lotes e alertas de vencimento em memória.
    { backend: inMemoryInventoryLotsBackend(), ...(options.inventoryLots ?? {}) },
    // F5-B4: reservas/bloqueios e transferências em memória.
    { backend: inMemoryHoldBackend(), ...(options.inventoryReservations ?? {}) },
    { backend: inMemoryTransferBackend(), ...(options.inventoryTransfers ?? {}) },
    // F5-B5: inventário em memória.
    { backend: inMemoryCountBackend(), ...(options.inventoryCounts ?? {}) },
    // F5-B6: ficha técnica e produção em memória.
    { backend: inMemoryProductionBackend(), ...(options.inventoryProduction ?? {}) },
    // F5-C3: entrada por XML em memória (o teste do fluxo inteiro passa `backend` com o cenário dele).
    (() => {
      const ledgerRepository = new InMemoryStockLedgerRepository();
      const receiptBackend = inMemoryReceiptBackend({ ledgerRepository, ledger: new StockLedgerService(ledgerRepository) });
      return {
        backend: inMemoryXmlEntryBackend({ receiptBackend, documents: new InMemoryReceivedDocuments(), entries: new InMemoryXmlEntryRepository() }),
        ...(options.purchaseXmlEntry ?? {}),
      };
    })(),
    // F5-D3: venda do PDV v2 com backend de teste em memória, sem maquininha e sem espelho em Vendas.
    { backend: fakeSaleV2Backend().backend, tefProvider: null, salesSync: async () => true, ...(options.posV2Sales ?? {}) },
    // F5-B7: indicadores sobre um razão em memória vazio (o teste da rota passa `backend` com o cenário dele).
    { backend: inMemoryInventoryAnalyticsBackend(new InMemoryInventoryAnalyticsRepository(new InMemoryStockLedgerRepository())), ...(options.inventoryAnalytics ?? {}) },
    // F5-C4: vínculo nota × recebimento e custo de compra em memória (o teste do fluxo inteiro passa os backends do cenário dele).
    (() => {
      // JUNCAO-O11 (triagem O10, T9): os backends trocados pelo teste valem também para o recebimento manual em aberto.
      const overrides = options.purchasePayables ?? {};
      const ledgerRepository = new InMemoryStockLedgerRepository();
      const receiptBackend = overrides.receiptBackend ?? inMemoryReceiptBackend({ ledgerRepository, ledger: new StockLedgerService(ledgerRepository) });
      const payablesBackend = overrides.payablesBackend ?? inMemoryPayablesBackend();
      const entries = overrides.entries ?? new InMemoryXmlEntryRepository();
      return {
        receiptBackend, payablesBackend, entries,
        // FIX-O10B: recebimento manual em aberto sobre os recebimentos, o cadastro e as notas desta mesma memória.
        openReceipts: memoryOpenManualReceipts(receiptBackend, payablesBackend, entries),
        ...overrides,
      };
    })(),
    // F5-E3: execução da OS sobre o MESMO backend em memória das OS.
    { backend: serviceOrderBackend, ...(options.serviceOrdersExecution ?? {}) },
    // F5-D5: conciliação de cartões em memória (o teste do fluxo passa `backend` com as vendas dele).
    { backend: inMemoryCardReconBackend(), ownerBusinessUnitIds: async () => [], ...(options.cardReconciliation ?? {}) },
    // F5-C5: devolução de compra sobre um recebimento em memória vazio, sem porta financeira (o teste da rota passa o backend do cenário dele).
    (() => {
      const ledgerRepository = new InMemoryStockLedgerRepository();
      return { backend: inMemoryPurchaseReturnBackend(inMemoryReceiptBackend({ ledgerRepository, ledger: new StockLedgerService(ledgerRepository) })),
        ...(options.purchaseReturns ?? {}) };
    })(),
    // F5-D6: venda offline do PDV sobre a fila falsa (sem espelho em Vendas).
    { backend: fakeOfflineSync().backend, salesSync: async () => true, ...(options.posSync ?? {}) },
    // F5-E4: faturamento da OS sobre o MESMO backend em memória das OS.
    { backend: serviceOrderBackend, ...(options.serviceOrdersBilling ?? {}) },
    // F5-H3: visão do caixa com leitor falso neutro (zero turnos, zero pendências); o teste da rota passa o leitor do cenário dele.
    {
      reader: { read: async () => ({ openCount: 0, longOpenCount: 0, longOpen: [], offlinePendingCount: 0 }) },
      ownerBusinessUnitIds: async () => [],
      ...(options.posOverview ?? {}),
    },
    // F5-R1: relatório de vendas do caixa com leitor falso neutro (nenhuma venda); o teste da rota passa o leitor do cenário dele.
    {
      reader: { read: async () => ({ kind: 'ok' as const, sales: [], items: [], payments: [] }) },
      ownerBusinessUnitIds: async () => [],
      ...(options.posReports ?? {}),
    },
    // F6-B2: biblioteca sem banco (a real começa vazia): fuso padrão e transação que recusa; o teste da rota passa a biblioteca e o executor dele.
    { timeZoneOf: async () => 'America/Sao_Paulo', executor: { run: async () => { throw new Error('REPORTS_EXECUTOR_NOT_CONFIGURED'); } }, ...(options.reportsLibrary ?? {}) },
    // F6-I1: resumo operacional sem banco: fuso padrão e transação que recusa; o teste da rota passa o leitor e o executor dele.
    { timeZoneOf: async () => 'America/Sao_Paulo', executor: { run: async () => { throw new Error('REPORTS_EXECUTOR_NOT_CONFIGURED'); } }, ...(options.reportsOperationalSummary ?? {}) },
    // F6-D1: construtor sem banco: repositórios em memória, fuso padrão e transação de leitura que recusa; o teste da rota passa os dele.
    { definitions: new InMemoryDefinitionsRepository(), views: new InMemoryViewsRepository(), timeZoneOf: async () => 'America/Sao_Paulo',
      executor: { run: async () => { throw new Error('REPORTS_EXECUTOR_NOT_CONFIGURED'); } }, ...(options.reportsBuilder ?? {}) },
    // F6-D2: exportações sem banco: pedidos em memória, fuso padrão e transação que recusa; o teste da rota passa as dependências dele.
    { backend: new InMemoryReportExportBackend(), timeZoneOf: async () => 'America/Sao_Paulo', executor: { run: async () => { throw new Error('REPORTS_EXECUTOR_NOT_CONFIGURED'); } }, ...(options.reportsExports ?? {}) },
    // F6-E1: envios agendados sem banco: agendamentos em memória e fuso padrão.
    { backend: new InMemoryReportScheduleBackend(), timeZoneOf: async () => 'America/Sao_Paulo', ...(options.reportsSchedules ?? {}) },
    // F6-I2: saúde do cliente sem banco: fuso padrão e transação que recusa; o teste da rota passa o leitor e o executor dele.
    { timeZoneOf: async () => 'America/Sao_Paulo', executor: { run: async () => { throw new Error('REPORTS_EXECUTOR_NOT_CONFIGURED'); } }, ...(options.customerHealth ?? {}) },
    options.licenseGate === 'real' ? {} : options.licenseGate ?? { check: async () => ({ allowed: true }) },
    // R27 DIN-1: trava do mês em memória, sobre o MESMO razão dos títulos do teste.
    (() => {
      const ledger = (financeTitles.backend as Partial<InMemoryFinanceTitlesBackend> | undefined)?.ledger ?? new InMemoryFinanceLedgerRepository({ setup: new InMemoryFinanceSetupRepository() });
      return {
        backend: { repository: new InMemoryFinancePeriodRepository(ledger), transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined), auditTransaction: () => undefined },
        ...(options.financePeriodLock ?? {}),
      };
    })(),
    // R27 DIN-1: nenhuma nota de devolução cancelada; o Postgres real está em r27-din1-devolucao-cancelada.integration.
    options.financeCancelledReturns ?? {
      backend: { notes: async () => [], transaction: <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined), auditTransaction: () => undefined,
        cancellations: { plan: async () => { throw new Error('sem notas no app de teste'); }, undoReturn: async () => { throw new Error('sem notas no app de teste'); }, lock: async () => undefined } },
    },
  );

  return {
    app,
    config,
    database,
    redis,
    storage,
    storageAudit,
    aiMemory,
    aiMemoryAudit,
    sofiaForgetAudit,
    sofiaForgetIdempotency,
    sofiaOrchestrator,
    users,
    credentials,
    authAttempts,
    accountFlows,
    authSessionAudit,
    sessions,
    membership,
    companies,
    companySettings,
    operationalOnboarding,
    operationalOnboardingWriter,
    auditTrail,
    async close() {
      await sofiaForgetIdempotency.shutdown();
      await sofiaForgetAudit.shutdown();
      await sofiaOrchestrator.shutdown();
      await authAttempts.shutdown();
      await accountFlows.shutdown();
      await authSessionAudit.shutdown();
      await credentials.shutdown();
      await sessions.shutdown();
      await users.shutdown();
      await membership.shutdown();
      await companies.shutdown();
      await aiMemoryAudit.shutdown();
      await aiMemory.shutdown();
      await storage.shutdown();
      await redis.shutdown();
      await database.shutdown();
      await app.close();
    },
  };
}

/** F3-F1: registro de saúde do app de teste — guarda em memória, entradas reais com o ambiente de teste. */
function inMemoryIntegrationHealthRegistry(config: ConfigService): ProviderHealthRegistry {
  const store = inMemoryProviderHealthStore();
  const entries = createProviderHealthEntries({
    env: config.env,
    workerRows: async (scope) => (await store.list(scope)).filter((row) => row.providerId.startsWith(FINANCE_WORKER_HEALTH_PREFIX)),
  });
  return new ProviderHealthRegistry({ entries, store });
}

/**
 * FIX-O10B / JUNCAO-O11 (triagem O10, T9): o recebimento manual em aberto da memória sobre os recebimentos, o cadastro e as notas
 * dos backends dados. A emissão da nota vira `AAAA-MM-DDT12:00:00.000Z` (antes a data se perdia e a janela de 90 dias não valia);
 * nota sem chave de acesso não tem entrada.
 */
export function memoryOpenManualReceipts(
  receiptBackend: NonNullable<PurchasePayablesPluginDependencies['receiptBackend']>,
  payablesBackend: NonNullable<PurchasePayablesPluginDependencies['payablesBackend']>,
  entries: NonNullable<PurchasePayablesPluginDependencies['entries']>,
): InMemoryOpenManualReceiptStore {
  return new InMemoryOpenManualReceiptStore({
    receipts: (scope) => (listsAllReceipts(receiptBackend.receipts) ? receiptBackend.receipts.allOf(scope) : []),
    partyDocument: (scope, partyId) => entries.partyDocument(undefined, scope, partyId),
    note: memoryOpenReceiptNote(payablesBackend, entries),
  });
}

/**
 * JUNCAO-O12 (T-O11-14 c): qualquer loja de recebimentos que saiba listar tudo (`allOf`) serve — não só a classe da memória —, para
 * um dublê personalizado não sumir em silêncio com `[]`.
 */
function listsAllReceipts(store: object): store is Pick<InMemoryReceiptRepository, 'allOf'> {
  return typeof (store as { allOf?: unknown }).allOf === 'function';
}

/** A nota vista pelo recebimento manual em aberto (memória): emitente, emissão ISO (meio-dia UTC) e se já tem entrada. */
export function memoryOpenReceiptNote(
  payablesBackend: NonNullable<PurchasePayablesPluginDependencies['payablesBackend']>,
  entries: NonNullable<PurchasePayablesPluginDependencies['entries']>,
): (scope: { tenantId: string; companyId: string }, noteId: string) => Promise<{ emitterCnpj: string; issuedAt: string | null; entered: boolean } | null> {
  return async (scope, noteId) => {
    const note = await payablesBackend.notes.find(undefined, scope, noteId);
    if (!note) return null;
    const entered = typeof note.accessKey === 'string' && note.accessKey !== '' ? (await entries.findByAccessKey(undefined, scope, note.accessKey)) !== null : false;
    return { emitterCnpj: note.emitterCnpj, issuedAt: note.issuedOn ? `${note.issuedOn}T12:00:00.000Z` : null, entered };
  };
}