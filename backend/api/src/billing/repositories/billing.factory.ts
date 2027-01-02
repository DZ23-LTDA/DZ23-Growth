import { DrizzleBillingPersistenceClient } from './billing.database-client.js';
import { BillingUnavailableError, DrizzleBillingRepository } from './billing.persistence.js';
import { InMemoryBillingRepository } from './in-memory-billing.repository.js';
import { stripeProviderEnvironment } from '../provider-environment.js';

import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { BillingRepository } from './billing.repository.js';
import type { InMemoryBillingRepositoryData } from './in-memory-billing.repository.js';

export type BillingRepositoryKind = 'drizzle' | 'in-memory' | 'unavailable';

export type BillingRepositoryFactoryOptions = {
  fallbackData?: InMemoryBillingRepositoryData;
  fallbackRepository?: BillingRepository;
  persistenceClient?: BillingRepository;
};

export type BillingHealthStatus = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: BillingRepositoryKind;
  databaseStatus: 'connected' | 'disconnected';
  checkedAt: string;
  checkoutProvider: 'stripe' | 'none';
  checkoutEnvironment: 'test' | 'live' | 'unknown';
  checkoutGateway: 'configured' | 'not_configured';
  stripeGateway: 'configured' | 'not_configured';
  stripeEnvironment: 'test' | 'live' | 'unknown';
  error?: 'BILLING_UNAVAILABLE';
};

export class BillingRepositoryFactory {
  /**
   * F0-D6e: um só cliente do banco por fábrica — e com ele um só portão de travas
   * (UsageLockGate). Antes cada create() montava cliente e portão novos; dois portões
   * no mesmo processo somavam vagas acima do pool.
   */
  private persistenceClient?: BillingRepository;

  constructor(
    private readonly config: ConfigService,
    private readonly database: DatabaseService,
    private readonly options: BillingRepositoryFactoryOptions = {},
  ) {}

  async create(): Promise<{ repository: BillingRepository; health: BillingHealthStatus }> {
    const databaseStatus = await this.databaseStatus();
    if (databaseStatus === 'connected') {
      return {
        repository: new DrizzleBillingRepository(this.sharedPersistenceClient()),
        health: this.buildHealth('connected', 'drizzle', databaseStatus),
      };
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return {
        repository: this.options.fallbackRepository ?? new InMemoryBillingRepository(this.options.fallbackData),
        health: this.buildHealth('fallback', 'in-memory', databaseStatus),
      };
    }

    return {
      repository: new UnavailableBillingRepository(),
      health: this.buildHealth('unavailable', 'unavailable', databaseStatus, 'BILLING_UNAVAILABLE'),
    };
  }

  private sharedPersistenceClient(): BillingRepository {
    this.persistenceClient ??= this.options.persistenceClient ?? new DrizzleBillingPersistenceClient(this.database);
    return this.persistenceClient;
  }

  async health(): Promise<BillingHealthStatus> {
    const databaseStatus = await this.databaseStatus();
    if (databaseStatus === 'connected') {
      return this.buildHealth('connected', 'drizzle', databaseStatus);
    }

    if (this.config.get('NODE_ENV') !== 'production') {
      return this.buildHealth('fallback', 'in-memory', databaseStatus);
    }

    return this.buildHealth('unavailable', 'unavailable', databaseStatus, 'BILLING_UNAVAILABLE');
  }

  private async databaseStatus(): Promise<'connected' | 'disconnected'> {
    try {
      return (await this.database.health()).status;
    } catch {
      return 'disconnected';
    }
  }

  private buildHealth(
    status: BillingHealthStatus['status'],
    repository: BillingRepositoryKind,
    databaseStatus: BillingHealthStatus['databaseStatus'],
    error?: BillingHealthStatus['error'],
  ): BillingHealthStatus {
    const checkoutProvider = this.checkoutProvider();
    const checkoutGateway = checkoutProvider === 'none' ? 'not_configured' : 'configured';
    const checkoutEnvironment = checkoutProvider === 'stripe'
      ? stripeProviderEnvironment(this.config.get('STRIPE_SECRET_KEY'))
      : 'unknown';
    return {
      status,
      repository,
      databaseStatus,
      checkedAt: new Date().toISOString(),
      checkoutProvider,
      checkoutEnvironment,
      checkoutGateway,
      stripeGateway: this.config.get('STRIPE_SECRET_KEY') ? 'configured' : 'not_configured',
      stripeEnvironment: stripeProviderEnvironment(this.config.get('STRIPE_SECRET_KEY')),
      ...(error ? { error } : {}),
    };
  }

  private checkoutProvider(): BillingHealthStatus['checkoutProvider'] {
    // BILLING_CHECKOUT_PROVIDER só aceita 'stripe' (D10): o checkout existe quando a chave está configurada.
    return this.config.get('STRIPE_SECRET_KEY') ? 'stripe' : 'none';
  }
}

class UnavailableBillingRepository implements BillingRepository {
  async getPlanById(): Promise<never> { throw new BillingUnavailableError(); }
  async getPlanByCode(): Promise<never> { throw new BillingUnavailableError(); }
  async listPlans(): Promise<never> { throw new BillingUnavailableError(); }
  async upsertPlan(): Promise<never> { throw new BillingUnavailableError(); }
  async listPlanFeatures(): Promise<never> { throw new BillingUnavailableError(); }
  async upsertPlanFeature(): Promise<never> { throw new BillingUnavailableError(); }
  async getCustomerByCompany(): Promise<never> { throw new BillingUnavailableError(); }
  async saveCustomer(): Promise<never> { throw new BillingUnavailableError(); }
  async getActiveSubscription(): Promise<never> { throw new BillingUnavailableError(); }
  async getSubscriptionByStripeId(): Promise<never> { throw new BillingUnavailableError(); }
  async listSubscriptions(): Promise<never> { throw new BillingUnavailableError(); }
  async getSubscriptionById(): Promise<never> { throw new BillingUnavailableError(); }
  async recordSubscriptionTombstone(): Promise<never> { throw new BillingUnavailableError(); }
  async getSubscriptionTombstone(): Promise<never> { throw new BillingUnavailableError(); }
  async recordPaymentMovement(): Promise<never> { throw new BillingUnavailableError(); }
  async listPaymentMovements(): Promise<never> { throw new BillingUnavailableError(); }
  async getPlanIntent(): Promise<never> { throw new BillingUnavailableError(); }
  async savePlanIntent(): Promise<never> { throw new BillingUnavailableError(); }
  async markPaymentChecked(): Promise<never> { throw new BillingUnavailableError(); }
  async recordPaymentRelease(): Promise<never> { throw new BillingUnavailableError(); }
  async groupUsage(): Promise<never> { throw new BillingUnavailableError(); }
  async listSubscribedCompanyIds(): Promise<never> { throw new BillingUnavailableError(); }
  async saveSubscription(): Promise<never> { throw new BillingUnavailableError(); }
  async updateSubscriptionStatus(): Promise<never> { throw new BillingUnavailableError(); }
  async enableFeature(): Promise<never> { throw new BillingUnavailableError(); }
  async disableFeature(): Promise<never> { throw new BillingUnavailableError(); }
  async hasFeature(): Promise<never> { throw new BillingUnavailableError(); }
  async listFeatures(): Promise<never> { throw new BillingUnavailableError(); }
  async recordBillingEvent(): Promise<never> { throw new BillingUnavailableError(); }
  async getCheckoutEvent(): Promise<never> { throw new BillingUnavailableError(); }
  async getLatestCheckoutEvent(): Promise<never> { throw new BillingUnavailableError(); }
  async getLatestPublicCheckout(): Promise<never> { throw new BillingUnavailableError(); }
  async recordCurrentCheckout(): Promise<never> { throw new BillingUnavailableError(); }
  async getWebhookEvent(): Promise<never> { throw new BillingUnavailableError(); }
  async recordWebhookEvent(): Promise<never> { throw new BillingUnavailableError(); }
  async claimWebhookEvent(): Promise<never> { throw new BillingUnavailableError(); }
  async completeWebhookEvent(): Promise<never> { throw new BillingUnavailableError(); }
  async releaseWebhookEventClaim(): Promise<never> { throw new BillingUnavailableError(); }
  async closeUnreleasedPayment(): Promise<never> { throw new BillingUnavailableError(); }
  async consumeUsage(): Promise<never> { throw new BillingUnavailableError(); }
  async releaseUsage(): Promise<never> { throw new BillingUnavailableError(); }
  async readUsage(): Promise<never> { throw new BillingUnavailableError(); }
  async reserveStorage(): Promise<never> { throw new BillingUnavailableError(); }
  async confirmStorage(): Promise<never> { throw new BillingUnavailableError(); }
  async releaseStorage(): Promise<never> { throw new BillingUnavailableError(); }
  async storageUsage(): Promise<never> { throw new BillingUnavailableError(); }
  async withUsageLock(): Promise<never> { throw new BillingUnavailableError(); }
  async withSubscriptionLock(): Promise<never> { throw new BillingUnavailableError(); }
}
