import type { TenantContext, TenantValidationCode } from '../context/index.js';

export type TenantEventName =
  | 'tenant_resolved'
  | 'tenant_validation_failed'
  | 'tenant_context_created'
  | 'tenant_context_invalidated';

export type TenantEvent = {
  name: TenantEventName;
  tenantId?: string;
  companyId?: string;
  requestId?: string;
  code?: TenantValidationCode;
  occurredAt: string;
};

export interface TenantEventPublisher {
  publish(event: TenantEvent): Promise<void>;
}

export class InMemoryTenantEventPublisher implements TenantEventPublisher {
  private readonly events: TenantEvent[] = [];

  async publish(event: TenantEvent): Promise<void> {
    this.events.push(sanitizeTenantEvent(event));
  }

  list(): TenantEvent[] {
    return this.events.map(sanitizeTenantEvent);
  }
}

export function tenantEventFromContext(name: TenantEventName, context: TenantContext): TenantEvent {
  return {
    name,
    tenantId: context.identity.tenantId,
    ...(context.identity.companyId ? { companyId: context.identity.companyId } : {}),
    ...(context.identity.requestId ? { requestId: context.identity.requestId } : {}),
    occurredAt: new Date().toISOString(),
  };
}

function sanitizeTenantEvent(event: TenantEvent): TenantEvent {
  return {
    name: event.name,
    ...(event.tenantId ? { tenantId: event.tenantId } : {}),
    ...(event.companyId ? { companyId: event.companyId } : {}),
    ...(event.requestId ? { requestId: event.requestId } : {}),
    ...(event.code ? { code: event.code } : {}),
    occurredAt: event.occurredAt,
  };
}
