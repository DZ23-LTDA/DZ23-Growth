import { randomUUID } from 'node:crypto';

import { redactAiMemoryContent } from '../../memory/index.js';
import {
  TenantRepositoryGuardError,
  assertTenantScopedMutation,
  assertTenantScopedQuery,
} from '../../../database/index.js';

import type {
  SofiaForgetAuditEvent,
  SofiaForgetAuditPayload,
  SofiaForgetAuditRepository,
} from './sofia-forget.types.js';
import { createTenantContext, type TenantContext } from '../../../tenant/index.js';

const sensitiveMetadataFragments = ['password', 'secret', 'token', 'apiKey', 'api_key', 'authorization', 'cookie'];
const maxUserAgentLength = 240;

export class InMemorySofiaForgetAuditRepository implements SofiaForgetAuditRepository {
  private readonly events: SofiaForgetAuditEvent[] = [];

  async record(tenantContext: TenantContext | undefined, event?: SofiaForgetAuditEvent): Promise<void> {
    const { context, auditEvent } = normalizeRecordArgs(tenantContext, event);
    assertTenantScopedMutation(context, {
      tenantId: auditEvent.payload.tenantId,
      ...(auditEvent.payload.companyId ? { companyId: auditEvent.payload.companyId } : {}),
    });
    this.events.push(sanitizeSofiaForgetAuditEvent(auditEvent));
  }

  async listByTenant(tenantContext: TenantContext | undefined, tenantId?: string): Promise<SofiaForgetAuditEvent[]> {
    const { context, value: scopedTenantId } = normalizeValueArgs(tenantContext, tenantId, 'tenantId');
    assertTenantScopedQuery(context, { tenantId: scopedTenantId });

    return this.events
      .filter((event) => event.payload.tenantId === scopedTenantId)
      .map(sanitizeSofiaForgetAuditEvent);
  }

  async listByTarget(
    tenantContext: TenantContext | undefined,
    targetType?: SofiaForgetAuditEvent['payload']['scope'],
    targetId?: string,
  ): Promise<SofiaForgetAuditEvent[]> {
    const { context, value: scopedTargetType } = normalizeValueArgs(tenantContext, targetType, 'targetType');
    const scopedTargetId = requireValue(targetId, 'targetId');
    const tenantId = context?.identity.tenantId ?? '';
    assertTenantScopedQuery(context, { tenantId });

    return this.events
      .filter((event) => (
        event.payload.tenantId === tenantId
        && event.payload.scope === scopedTargetType
        && targetIdFromPayload(event.payload) === scopedTargetId
      ))
      .map(sanitizeSofiaForgetAuditEvent);
  }

  async listByStatus(tenantContext: TenantContext | undefined, status?: SofiaForgetAuditEvent['status']): Promise<SofiaForgetAuditEvent[]> {
    const { context, value: scopedStatus } = normalizeValueArgs(tenantContext, status, 'status');
    const tenantId = context?.identity.tenantId ?? '';
    assertTenantScopedQuery(context, { tenantId });

    return this.events
      .filter((event) => event.payload.tenantId === tenantId && event.status === scopedStatus)
      .map(sanitizeSofiaForgetAuditEvent);
  }
}

function requireEvent(event: SofiaForgetAuditEvent | undefined): SofiaForgetAuditEvent {
  if (!event) {
    throw new TenantRepositoryGuardError('TENANT_REQUIRED', 'Sofia forget audit record requires TenantContext.');
  }

  return event;
}

function requireValue<TValue extends string>(value: TValue | undefined, name: string): TValue {
  if (!value?.trim()) {
    throw new TenantRepositoryGuardError('TENANT_REQUIRED', `Sofia forget audit ${name} query requires TenantContext.`);
  }

  return value;
}

function normalizeRecordArgs(
  tenantContext: TenantContext | SofiaForgetAuditEvent | undefined,
  event: SofiaForgetAuditEvent | undefined,
): { context: TenantContext | undefined; auditEvent: SofiaForgetAuditEvent } {
  if (!event && tenantContext && 'payload' in tenantContext) {
    return {
      context: contextFromSofiaPayload(tenantContext.payload),
      auditEvent: tenantContext,
    };
  }

  return {
    context: tenantContext as TenantContext | undefined,
    auditEvent: requireEvent(event),
  };
}

function normalizeValueArgs<TValue extends string>(
  tenantContext: TenantContext | TValue | undefined,
  value: TValue | undefined,
  name: string,
): { context: TenantContext | undefined; value: TValue } {
  if (!value && typeof tenantContext === 'string') {
    return {
      context: contextFromSofiaPayload({ tenantId: tenantContext, scope: 'tenant', retentionDays: 0, physicalDeleteExecuted: false, metadataKeys: [] }),
      value: tenantContext as TValue,
    };
  }

  return {
    context: tenantContext as TenantContext | undefined,
    value: requireValue(value, name),
  };
}

function contextFromSofiaPayload(payload: SofiaForgetAuditPayload): TenantContext {
  return createTenantContext({
    identity: {
      tenantId: payload.tenantId,
      ...(payload.companyId ? { companyId: payload.companyId } : {}),
    },
    scope: payload.companyId ? 'company' : 'tenant',
    source: 'request_context',
    policy: {
      allowedCompanyIds: payload.companyId ? [payload.companyId] : [],
    },
  });
}

export function createSofiaForgetAuditEvent(
  event: Omit<SofiaForgetAuditEvent, 'id' | 'occurredAt'>,
): SofiaForgetAuditEvent {
  return sanitizeSofiaForgetAuditEvent({
    id: randomUUID(),
    occurredAt: new Date().toISOString(),
    ...event,
  });
}

export function sanitizeSofiaForgetAuditEvent(event: SofiaForgetAuditEvent): SofiaForgetAuditEvent {
  return {
    id: event.id,
    action: event.action,
    status: event.status,
    occurredAt: event.occurredAt,
    payload: sanitizeSofiaForgetAuditPayload(event.payload),
  };
}

export function sanitizeSofiaForgetAuditPayload(payload: SofiaForgetAuditPayload): SofiaForgetAuditPayload {
  return {
    tenantId: payload.tenantId,
    scope: payload.scope,
    retentionDays: payload.retentionDays,
    physicalDeleteExecuted: payload.physicalDeleteExecuted,
    metadataKeys: [...new Set(payload.metadataKeys.map(redactMetadataKey))].sort(),
    ...(payload.documentId ? { documentId: payload.documentId } : {}),
    ...(payload.companyId ? { companyId: payload.companyId } : {}),
    ...(payload.customerId ? { customerId: payload.customerId } : {}),
    ...(payload.conversationId ? { conversationId: payload.conversationId } : {}),
    ...(payload.module ? { module: payload.module } : {}),
    ...(payload.sensitivity ? { sensitivity: payload.sensitivity } : {}),
    ...(typeof payload.explicitAllowTenantWide === 'boolean' ? { explicitAllowTenantWide: payload.explicitAllowTenantWide } : {}),
    ...(typeof payload.physicalDeleteRequested === 'boolean' ? { physicalDeleteRequested: payload.physicalDeleteRequested } : {}),
    ...(payload.requestedBy ? { requestedBy: payload.requestedBy } : {}),
    ...(payload.actorRole ? { actorRole: payload.actorRole } : {}),
    ...(payload.permission ? { permission: payload.permission } : {}),
    ...(payload.requestId ? { requestId: payload.requestId } : {}),
    ...(payload.ip ? { ip: payload.ip } : {}),
    ...(payload.userAgent ? { userAgent: sanitizeUserAgent(payload.userAgent) } : {}),
    ...(payload.code ? { code: payload.code } : {}),
    ...(payload.reason ? { reason: redactAiMemoryContent(payload.reason).slice(0, 240) } : {}),
  };
}

function sanitizeUserAgent(userAgent: string): string {
  return userAgent.replace(/[\r\n\t]/gu, ' ').trim().slice(0, maxUserAgentLength);
}

function targetIdFromPayload(payload: SofiaForgetAuditPayload): string | undefined {
  if (payload.scope === 'memory_document') {
    return payload.documentId;
  }

  if (payload.scope === 'customer') {
    return payload.customerId;
  }

  if (payload.scope === 'conversation') {
    return payload.conversationId;
  }

  if (payload.scope === 'company') {
    return payload.companyId;
  }

  if (payload.scope === 'tenant') {
    return payload.tenantId;
  }

  return payload.module;
}

function redactMetadataKey(key: string): string {
  const normalized = key.toLowerCase();

  if (sensitiveMetadataFragments.some((fragment) => normalized.includes(fragment.toLowerCase()))) {
    return '[redacted-metadata-key]';
  }

  return key;
}
