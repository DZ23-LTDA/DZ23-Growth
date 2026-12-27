import { randomUUID } from 'node:crypto';

import { createSofiaForgetAuditEvent } from './sofia-forget.audit.js';
import { validateSofiaForgetRequest } from './sofia-forget.policy.js';
import { AuthorizeSofiaForgetUseCase, permissionForForgetScope } from './authorization/index.js';
import {
  assertTenantContextMatchesInput,
  createTenantContext,
  tenantRuntimeScope,
} from '../../../tenant/index.js';
import {
  InMemorySofiaForgetIdempotencyRepository,
  createSofiaForgetIdempotencyScope,
  hashSofiaForgetRequest,
  targetIdForRequest,
} from './idempotency/index.js';

import type {
  SofiaForgetAuditPayload,
  SofiaForgetAuditRepository,
  SofiaForgetExecutor,
  SofiaForgetRequest,
  SofiaForgetResult,
} from './sofia-forget.types.js';
import type { SofiaForgetIdempotencyRepository } from './idempotency/index.js';
import type { TenantContext } from '../../../tenant/index.js';

export class RequestSofiaForgetUseCase {
  constructor(
    private readonly audit: SofiaForgetAuditRepository,
    private readonly authorization = new AuthorizeSofiaForgetUseCase(),
    private readonly idempotency: SofiaForgetIdempotencyRepository = new InMemorySofiaForgetIdempotencyRepository(),
    /** Sem ele o pedido só é registrado (`scheduled`): nada foi apagado. */
    private readonly executor?: SofiaForgetExecutor,
  ) {}

  async execute(input: SofiaForgetRequest): Promise<SofiaForgetResult> {
    const tenantContext = input.tenantContext ?? createUseCaseTenantContext(input);
    assertTenantContextMatchesInput(tenantContext, input);
    const effectiveInput = applyTenantRuntime(input, tenantContext);
    const basePayload = toAuditPayload(effectiveInput, 0);
    await this.audit.record(tenantContext, createSofiaForgetAuditEvent({
      action: 'forget_requested',
      status: 'requested',
      payload: basePayload,
    }));

    const policy = validateSofiaForgetRequest(effectiveInput);
    const payload = toAuditPayload(effectiveInput, policy.retentionDays);

    if (!policy.allowed) {
      return this.deny(effectiveInput, payload, policy.retentionDays, policy.code, policy.reason);
    }

    if (!effectiveInput.idempotencyKey?.trim()) {
      return this.deny(
        effectiveInput,
        payload,
        policy.retentionDays,
        'SOFIA_FORGET_IDEMPOTENCY_KEY_REQUIRED',
        'Sofia forget requires an idempotency key.',
      );
    }

    const authorization = this.authorization.execute(effectiveInput);
    if (!authorization.allowed) {
      return this.deny(
        effectiveInput,
        payload,
        policy.retentionDays,
        authorization.code ?? 'SOFIA_FORGET_PERMISSION_DENIED',
        authorization.reason ?? 'Sofia forget permission denied.',
      );
    }

    if (!effectiveInput.dryRun?.valid || effectiveInput.dryRun.affectedScope !== effectiveInput.scope) {
      return this.deny(
        effectiveInput,
        payload,
        policy.retentionDays,
        'SOFIA_FORGET_DRY_RUN_REQUIRED',
        'Sofia forget requires a valid dry-run before scheduling.',
      );
    }

    const idempotencyScope = createSofiaForgetIdempotencyScope(effectiveInput);
    const existingRecord = await this.idempotency.get(tenantContext, idempotencyScope);
    if (existingRecord) {
      return existingRecord.result;
    }

    await this.audit.record(tenantContext, createSofiaForgetAuditEvent({
      action: 'forget_validated',
      status: 'validated',
      payload,
    }));
    const executed = this.executor ? await this.run(this.executor, effectiveInput, tenantContext, payload) : undefined;
    await this.audit.record(tenantContext, createSofiaForgetAuditEvent(executed
      ? { action: 'forget_completed', status: 'completed', payload: { ...payload, physicalDeleteExecuted: true } }
      : { action: 'forget_scheduled', status: 'scheduled', payload }));

    const result: SofiaForgetResult = {
      success: true,
      status: executed ? 'completed' : 'scheduled',
      scope: effectiveInput.scope,
      tenantId: effectiveInput.tenantId,
      retentionDays: policy.retentionDays,
      physicalDeleteExecuted: executed !== undefined,
      ...(executed ? { erasedItems: executed.erasedItems, ...(executed.doubtfulItems ? { doubtfulItems: executed.doubtfulItems } : {}) } : {}),
      ...optionalIdentifiers(effectiveInput),
      dryRun: effectiveInput.dryRun,
    };

    await this.idempotency.save(tenantContext, {
      id: randomUUID(),
      tenantId: effectiveInput.tenantId,
      userId: effectiveInput.authorization?.userId ?? '',
      scope: effectiveInput.scope,
      targetType: effectiveInput.scope,
      targetId: targetIdForRequest(effectiveInput),
      idempotencyKeyHash: idempotencyScope.idempotencyKeyHash,
      requestHash: hashSofiaForgetRequest(effectiveInput),
      result,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: null,
    });

    return result;
  }

  private async run(executor: SofiaForgetExecutor, input: SofiaForgetRequest, tenantContext: TenantContext, payload: SofiaForgetAuditPayload): Promise<{ erasedItems: number; doubtfulItems?: number }> {
    try {
      return await executor(input);
    } catch (error) {
      await this.audit.record(tenantContext, createSofiaForgetAuditEvent({
        action: 'forget_failed', status: 'failed', payload: { ...payload, code: 'SOFIA_FORGET_EXECUTION_FAILED' },
      }));
      throw error;
    }
  }

  private async deny(
    input: SofiaForgetRequest,
    payload: SofiaForgetAuditPayload,
    retentionDays: number,
    code: string,
    reason: string,
  ): Promise<SofiaForgetResult> {
    await this.audit.record(input.tenantContext ?? createUseCaseTenantContext(input), createSofiaForgetAuditEvent({
      action: 'forget_denied',
      status: 'denied',
      payload: {
        ...payload,
        code,
        reason,
      },
    }));

    return {
      success: false,
      status: 'denied',
      scope: input.scope,
      tenantId: input.tenantId,
      retentionDays,
      physicalDeleteExecuted: false,
      code,
      ...optionalIdentifiers(input),
      ...(input.dryRun ? { dryRun: input.dryRun } : {}),
    };
  }
}

function toAuditPayload(input: SofiaForgetRequest, retentionDays: number): SofiaForgetAuditPayload {
  const requestedBy = input.requestedBy ?? input.authorization?.userId ?? input.auditContext?.actorId;
  const actorRole = input.authorization?.actor?.role ?? input.authorization?.role ?? input.auditContext?.actorRole;
  const requestId = input.requestId ?? input.auditContext?.requestId;

  return {
    tenantId: input.tenantId,
    scope: input.scope,
    retentionDays,
    physicalDeleteExecuted: false,
    metadataKeys: input.metadataKeys ?? [],
    ...optionalIdentifiers(input),
    ...(input.sensitivity ? { sensitivity: input.sensitivity } : {}),
    ...(typeof input.explicitAllowTenantWide === 'boolean' ? { explicitAllowTenantWide: input.explicitAllowTenantWide } : {}),
    ...(typeof input.physicalDeleteRequested === 'boolean' ? { physicalDeleteRequested: input.physicalDeleteRequested } : {}),
    ...(requestedBy ? { requestedBy } : {}),
    ...(actorRole ? { actorRole } : {}),
    permission: permissionForForgetScope(input.scope),
    ...(requestId ? { requestId } : {}),
    ...(input.auditContext?.ip ? { ip: input.auditContext.ip } : {}),
    ...(input.auditContext?.userAgent ? { userAgent: input.auditContext.userAgent } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
  };
}

function applyTenantRuntime(input: SofiaForgetRequest, tenantContext: TenantContext): SofiaForgetRequest {
  const tenantScope = tenantRuntimeScope(tenantContext);

  return {
    ...input,
    tenantId: tenantScope.tenantId,
    ...(tenantScope.companyId ? { companyId: tenantScope.companyId } : {}),
    tenantContext,
  };
}

function optionalIdentifiers(input: SofiaForgetRequest): Pick<
  SofiaForgetResult,
  'documentId' | 'companyId' | 'customerId' | 'conversationId' | 'module'
> {
  return {
    ...(input.documentId ? { documentId: input.documentId } : {}),
    ...(input.companyId ? { companyId: input.companyId } : {}),
    ...(input.customerId ? { customerId: input.customerId } : {}),
    ...(input.conversationId ? { conversationId: input.conversationId } : {}),
    ...(input.module ? { module: input.module } : {}),
  };
}

function createUseCaseTenantContext(input: SofiaForgetRequest): TenantContext {
  return createTenantContext({
    identity: {
      tenantId: input.tenantId,
      ...(input.companyId ? { companyId: input.companyId } : {}),
      ...(input.authorization?.userId ? { actorId: input.authorization.userId } : {}),
      ...(input.authorization?.role ? { actorRole: input.authorization.role } : {}),
      ...(input.requestId ? { requestId: input.requestId } : {}),
    },
    scope: input.companyId ? 'company' : 'tenant',
    source: 'request_context',
    policy: {
      allowedCompanyIds: input.companyId ? [input.companyId] : [],
    },
  });
}
