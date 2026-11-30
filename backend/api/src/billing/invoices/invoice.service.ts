import type { BillingRepository } from '../repositories/index.js';

export class InvoiceService {
  constructor(private readonly repository: BillingRepository) {}

  async recordInvoiceEvent(input: {
    tenantId: string;
    companyId?: string;
    stripeInvoiceId?: string;
    status: 'paid' | 'payment_failed';
  }): Promise<void> {
    await this.repository.recordBillingEvent({
      id: crypto.randomUUID(),
      tenantId: input.tenantId,
      ...(input.companyId ? { companyId: input.companyId } : {}),
      eventType: input.status === 'paid' ? 'webhook_processed' : 'webhook_processed',
      status: input.status === 'paid' ? 'processed' : 'failed',
      ...(input.status === 'payment_failed' ? { reasonCode: 'INVOICE_PAYMENT_FAILED' } : {}),
      metadata: {
        ...(input.stripeInvoiceId ? { stripeInvoiceId: input.stripeInvoiceId } : {}),
        status: input.status,
      },
      createdAt: new Date().toISOString(),
    });
  }
}
