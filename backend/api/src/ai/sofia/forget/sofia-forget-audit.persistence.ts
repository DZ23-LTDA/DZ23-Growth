import { sanitizeSofiaForgetAuditEvent } from './sofia-forget.audit.js';
import {
  TenantRepositoryGuardError,
  assertTenantScopedMutation,
  assertTenantScopedQuery,
  assertTenantWideReadAllowed,
} from '../../../database/index.js';

import type {
  SofiaForgetAuditEvent,
  SofiaForgetAuditRepository,
  SofiaForgetScope,
  SofiaForgetStatus,
} from './sofia-forget.types.js';
import type { AiMemorySensitivity } from '../../memory/index.js';
import { createTenantContext, type TenantContext } from '../../../tenant/index.js';

export type SofiaForgetAuditTargetType = SofiaForgetScope;

export type SofiaForgetAuditPersistenceRow = {
  id: string;
  tenantId: string;
  companyId: string | null;
  userId: string | null;
  requestId: string | null;
  scope: SofiaForgetScope;
  status: SofiaForgetStatus;
  targetType: SofiaForgetAuditTargetType;
  targetId: string | null;
  module: string | null;
  sensitivity: AiMemorySensitivity | null;
  explicitAllowTenantWide: boolean;
  physicalDeleteRequested: boolean;
  physicalDeleteExecuted: boolean;
  reasonCode: string | null;
  errorCode: string | null;
  metadataKeys: string[];
  createdAt: Date;
};

export interface SofiaForgetAuditPersistenceClient {
  insert(row: SofiaForgetAuditPersistenceRow): Promise<void>;
  findByTenant(tenantId: string): Promise<SofiaForgetAuditPersistenceRow[]>;
  findByTarget(tenantId: string, targetType: SofiaForgetAuditTargetType, targetId: string): Promise<SofiaForgetAuditPersistenceRow[]>;
  findByStatus(tenantId: string, status: SofiaForgetStatus): Promise<SofiaForgetAuditPersistenceRow[]>;
}

export class SofiaForgetAuditUnavailableError extends Error {
  readonly code = 'SOFIA_FORGET_AUDIT_UNAVAILABLE';

  constructor(message = 'Sofia forget audit persistence is unavailable.') {
    super(message);
    this.name = 'SofiaForgetAuditUnavailableError';
  }
}

export class DrizzleSofiaForgetAuditRepository implements SofiaForgetAuditRepository {
  constructor(private readonly client: SofiaForgetAuditPersistenceClient) {}

  async record(tenantContext: TenantContext | undefined, event?: SofiaForgetAuditEvent): Promise<void> {
    const { context, auditEvent } = normalizeRecordArgs(tenantContext, event);
    assertTenantScopedMutation(context, {
      tenantId: auditEvent.payload.tenantId,
      ...(auditEvent.payload.companyId ? { companyId: auditEvent.payload.companyId } : {}),
    });

    try {
      await this.client.insert(toPersistenceRow(sanitizeSofiaForgetAuditEvent(auditEvent)));
    } catch {
      throw new SofiaForgetAuditUnavailableError();
    }
  }

  async listByTenant(tenantContext: TenantContext | undefined, tenantId?: string): Promise<SofiaForgetAuditEvent[]> {
    const { context, value: scopedTenantId } = normalizeValueArgs(tenantContext, tenantId, 'tenantId');
    assertTenantScopedQuery(context, { tenantId: scopedTenantId });
    // F0-B7: leitura do inquilino inteiro (sem filtro de empresa) só para papel de inquilino/plataforma.
    assertTenantWideReadAllowed(context);

    try {
      const rows = await this.client.findByTenant(scopedTenantId);

      return rows.map(toAuditEvent);
    } catch {
      throw new SofiaForgetAuditUnavailableError();
    }
  }

  async listByTarget(
    tenantContext: TenantContext | undefined,
    targetType?: SofiaForgetScope,
    targetId?: string,
  ): Promise<SofiaForgetAuditEvent[]> {
    const { context, value: scopedTargetType } = normalizeValueArgs(tenantContext, targetType, 'targetType');
    const scopedTargetId = requireValue(targetId, 'targetId');
    const tenantId = context?.identity.tenantId ?? '';
    assertTenantScopedQuery(context, { tenantId });
    assertTenantWideReadAllowed(context);

    try {
      const rows = await this.client.findByTarget(tenantId, scopedTargetType, scopedTargetId);
      return rows.map(toAuditEvent);
    } catch {
      throw new SofiaForgetAuditUnavailableError();
    }
  }

  async listByStatus(tenantContext: TenantContext | undefined, status?: SofiaForgetStatus): Promise<SofiaForgetAuditEvent[]> {
    const { context, value: scopedStatus } = normalizeValueArgs(tenantContext, status, 'status');
    const tenantId = context?.identity.tenantId ?? '';
    assertTenantScopedQuery(context, { tenantId });
    assertTenantWideReadAllowed(context);

    try {
      const rows = await this.client.findByStatus(tenantId, scopedStatus);
      return rows.map(toAuditEvent);
    } catch {
      throw new SofiaForgetAuditUnavailableError();
    }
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

function contextFromSofiaPayload(payload: SofiaForgetAuditEvent['payload']): TenantContext {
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

function toPersistenceRow(event: SofiaForgetAuditEvent): SofiaForgetAuditPersistenceRow {
  return {
    id: event.id,
    tenantId: event.payload.tenantId,
    companyId: event.payload.companyId ?? null,
    userId: event.payload.requestedBy ?? null,
    requestId: event.payload.requestId ?? null,
    scope: event.payload.scope,
    status: event.status,
    targetType: event.payload.scope,
    targetId: targetIdFromPayload(event),
    module: event.payload.module ?? null,
    sensitivity: event.payload.sensitivity ?? null,
    explicitAllowTenantWide: event.payload.explicitAllowTenantWide ?? false,
    physicalDeleteRequested: event.payload.physicalDeleteRequested ?? false,
    physicalDeleteExecuted: event.payload.physicalDeleteExecuted,
    reasonCode: event.payload.code ?? null,
    errorCode: event.status === 'failed' ? event.payload.code ?? 'SOFIA_FORGET_FAILED' : null,
    metadataKeys: event.payload.metadataKeys,
    createdAt: new Date(event.occurredAt),
  };
}

function toAuditEvent(row: SofiaForgetAuditPersistenceRow): SofiaForgetAuditEvent {
  return sanitizeSofiaForgetAuditEvent({
    id: row.id,
    action: actionFromStatus(row.status),
    status: row.status,
    occurredAt: row.createdAt.toISOString(),
    payload: {
      tenantId: row.tenantId,
      scope: row.scope,
      retentionDays: 0,
      physicalDeleteExecuted: row.physicalDeleteExecuted,
      metadataKeys: row.metadataKeys,
      ...(row.companyId ? { companyId: row.companyId } : {}),
      ...(row.userId ? { requestedBy: row.userId } : {}),
      ...(row.requestId ? { requestId: row.requestId } : {}),
      ...(row.module ? { module: row.module } : {}),
      ...(row.sensitivity ? { sensitivity: row.sensitivity } : {}),
      explicitAllowTenantWide: row.explicitAllowTenantWide,
      physicalDeleteRequested: row.physicalDeleteRequested,
      ...(row.reasonCode ? { code: row.reasonCode } : {}),
      ...targetPayload(row),
    },
  });
}

function targetIdFromPayload(event: SofiaForgetAuditEvent): string | null {
  const payload = event.payload;

  if (payload.scope === 'memory_document') {
    return payload.documentId ?? null;
  }

  if (payload.scope === 'customer') {
    return payload.customerId ?? null;
  }

  if (payload.scope === 'conversation') {
    return payload.conversationId ?? null;
  }

  if (payload.scope === 'company') {
    return payload.companyId ?? null;
  }

  if (payload.scope === 'tenant') {
    return payload.tenantId;
  }

  return payload.module ?? null;
}

function targetPayload(row: SofiaForgetAuditPersistenceRow): Partial<SofiaForgetAuditEvent['payload']> {
  if (!row.targetId) {
    return {};
  }

  if (row.scope === 'memory_document') {
    return { documentId: row.targetId };
  }

  if (row.scope === 'customer') {
    return { customerId: row.targetId };
  }

  if (row.scope === 'conversation') {
    return { conversationId: row.targetId };
  }

  if (row.scope === 'company') {
    return { companyId: row.targetId };
  }

  return {};
}

function actionFromStatus(status: SofiaForgetStatus): SofiaForgetAuditEvent['action'] {
  if (status === 'requested') {
    return 'forget_requested';
  }

  if (status === 'validated') {
    return 'forget_validated';
  }

  if (status === 'denied') {
    return 'forget_denied';
  }

  if (status === 'scheduled') {
    return 'forget_scheduled';
  }

  if (status === 'completed') {
    return 'forget_completed';
  }

  return 'forget_failed';
}
