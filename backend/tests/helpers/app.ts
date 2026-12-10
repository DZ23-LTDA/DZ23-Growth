import { buildApp } from '../../api/src/app.js';
import { InMemoryAuditTrailStore } from '../../api/src/audit-trail/index.js';
import type { AuditTrailQueryRepository, AuditTrailRepository } from '../../api/src/audit-trail/index.js';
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
import type { BillingService } from '../../api/src/billing/index.js';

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
  membershipFallbackData?: InMemoryMembershipRepositoryData;
  companiesFallbackData?: InMemoryCompanyRepositoryData;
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
  storageService?: StorageService;
  agentExecutions?: AgentExecutionService;
  agentTools?: AgentToolService;
  moduleAccess?: WorkspaceModuleAccess;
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

export async function buildTestApp(overrides: NodeJS.ProcessEnv = {}, options: BuildTestAppOptions = {}) {
  const config = ConfigService.fromEnv(validEnv({ AUDIT_IP_SALT: TEST_AUDIT_IP_SALT, ...overrides }));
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
  const companySettings = new CompanySettingsService(new InMemoryCompanySettingsRepository({}, {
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
    undefined,
    // Cobrança: por padrão a do app, sem assinatura. Um teste que exercita rota
    // protegida por direito precisa de uma licença ativa, porque a verificação
    // nega licença ausente ANTES de olhar qualquer exceção.
    options.billing,
    undefined,
    options.agentExecutions,
    options.agentTools,
    options.moduleAccess ?? new InMemoryWorkspaceModuleAccessService(new Set(['trace', 'fiscal'])),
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
    options.privacySubjects ?? { store: inMemoryPrivacySubjectsStore({ parties: partiesDependencies.store?.repository ?? partiesRepository }) },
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
    options.establishments ?? { backend: inMemoryEstablishmentBackend() },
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
