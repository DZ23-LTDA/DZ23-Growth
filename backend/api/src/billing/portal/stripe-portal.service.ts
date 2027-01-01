import type { PortalSessionInput, PortalSessionResult } from '../billing.types.js';
import type { BillingRepository } from '../repositories/index.js';
import type { BillingCheckoutGateway } from '../billing.gateway.js';

export class StripePortalService {
  constructor(
    private readonly repository: BillingRepository,
    private readonly gateway: BillingCheckoutGateway,
  ) {}

  async createPortalSession(input: PortalSessionInput): Promise<PortalSessionResult> {
    const customer = await this.repository.getCustomerByCompany(input.tenantId, input.companyId);
    if (!customer?.stripeCustomerId) {
      throw new BillingPortalError('BILLING_CUSTOMER_NOT_FOUND', 'Esta empresa ainda não tem cobrança na Stripe. O portal abre depois do primeiro pagamento.');
    }

    const result = await this.gateway.createPortalSession(input);
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: input.tenantId,
      companyId: input.companyId,
      eventType: 'portal_session_created',
      status: 'recorded',
      metadata: { portalSessionId: result.portalSessionId },
      createdAt: new Date().toISOString(),
    });
    return result;
  }
}

export class BillingPortalError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'BillingPortalError';
  }
}
