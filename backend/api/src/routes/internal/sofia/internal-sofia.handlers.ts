import { DryRunSofiaForgetUseCase } from '../../../ai/sofia/index.js';
import { createSofiaForgetUseCaseForRequest } from '../../../composition/index.js';
import { requireAuthentication } from '../../../security/index.js';
import { applyInternalRoutePolicy, internalSuccess } from '../internal-route.helpers.js';
import { internalSofiaForgetPolicyForScope } from './internal-sofia.policies.js';
import {
  internalSofiaForgetSchema,
  internalSofiaLogSchema,
  internalSofiaQueueSchema,
  internalSofiaRouteSchema,
} from './internal-sofia.schemas.js';

import type { FastifyRequest } from 'fastify';
import type {
  RequestScopedSofiaForgetUseCase,
  SofiaForgetCompositionDependencies,
} from '../../../composition/index.js';
import type { SuccessResponse } from '../../../core/responses.js';
import type {
  SofiaChannelRoute,
  SofiaConversationLog,
  SofiaForgetRequest,
  SofiaForgetResult,
  SofiaHumanQueueItem,
  SofiaOrchestratorService,
} from '../../../ai/sofia/index.js';

export type InternalSofiaForgetHandlerDependencies = {
  useCaseDependencies: SofiaForgetCompositionDependencies;
  createUseCaseForRequest?: (
    request: FastifyRequest,
    dependencies: SofiaForgetCompositionDependencies,
  ) => RequestScopedSofiaForgetUseCase;
};

export type InternalSofiaOrchestratorHandlerDependencies = {
  sofiaOrchestrator: SofiaOrchestratorService;
};

export type InternalSofiaRouteResult = {
  found: boolean;
  route?: Pick<SofiaChannelRoute,
    | 'id'
    | 'provider'
    | 'channelKey'
    | 'displayName'
    | 'tenantId'
    | 'companyId'
    | 'project'
    | 'qdrantCollection'
    | 'autoReplyEnabled'
    | 'businessHours'
  >;
};

export type InternalSofiaLogResult = {
  duplicate: boolean;
  log?: SofiaConversationLog;
};

export type InternalSofiaQueueResult = {
  queued: true;
  item: SofiaHumanQueueItem;
};

export async function handleInternalSofiaForget(
  request: FastifyRequest,
  dependencies: InternalSofiaForgetHandlerDependencies,
): Promise<SuccessResponse<SofiaForgetResult>> {
  const body = internalSofiaForgetSchema.parse(request.body);
  applyInternalRoutePolicy(request, internalSofiaForgetPolicyForScope(body.scope));
  const useCase = (dependencies.createUseCaseForRequest ?? createSofiaForgetUseCaseForRequest)(
    request,
    dependencies.useCaseDependencies,
  );
  const forget = toSofiaForgetRequest(body, useCase.tenantContext.identity);
  // Quem pede e a conferência prévia vêm do servidor, nunca do corpo: sem os dois o pedido é sempre negado.
  const actor = requireAuthentication(request);
  const result = await useCase.execute({
    ...forget,
    requestId: request.id,
    authorization: { userId: actor.id, tenantId: forget.tenantId, ...(forget.companyId ? { companyId: forget.companyId } : {}), actor, permissions: [] },
    dryRun: new DryRunSofiaForgetUseCase().execute(forget),
  });

  return internalSuccess(request, result);
}

export async function handleInternalSofiaRoute(
  request: FastifyRequest,
  dependencies: InternalSofiaOrchestratorHandlerDependencies,
): Promise<SuccessResponse<InternalSofiaRouteResult>> {
  const body = internalSofiaRouteSchema.parse(request.body);
  const route = await dependencies.sofiaOrchestrator.resolveRoute(body.provider, body.channelKey);

  if (!route) {
    return internalSuccess(request, { found: false });
  }

  return internalSuccess(request, {
    found: true,
    route: {
      id: route.id,
      provider: route.provider,
      channelKey: route.channelKey,
      ...(route.displayName ? { displayName: route.displayName } : {}),
      tenantId: route.tenantId,
      ...(route.companyId ? { companyId: route.companyId } : {}),
      project: route.project,
      qdrantCollection: route.qdrantCollection,
      autoReplyEnabled: route.autoReplyEnabled,
      ...(route.businessHours ? { businessHours: route.businessHours } : {}),
    },
  });
}

export async function handleInternalSofiaLog(
  request: FastifyRequest,
  dependencies: InternalSofiaOrchestratorHandlerDependencies,
): Promise<SuccessResponse<InternalSofiaLogResult>> {
  const body = internalSofiaLogSchema.parse(request.body);
  const duplicate = await dependencies.sofiaOrchestrator.hasConversationLog(body.messageId, body.direction, body.tenantId);

  if (body.checkOnly || duplicate) {
    return internalSuccess(request, { duplicate });
  }

  const log = await dependencies.sofiaOrchestrator.logConversation({
    tenantId: body.tenantId,
    ...(body.companyId ? { companyId: body.companyId } : {}),
    project: body.project,
    contactWaId: body.contactWaId,
    direction: body.direction,
    messageId: body.messageId,
    messageType: body.messageType,
    ...(body.intent ? { intent: body.intent } : {}),
    ...(typeof body.confidence === 'number' ? { confidence: body.confidence } : {}),
    ...(body.provider ? { provider: body.provider } : {}),
    status: body.status,
    ...(typeof body.latencyMs === 'number' ? { latencyMs: body.latencyMs } : {}),
    ...(body.rawEventHash ? { rawEventHash: body.rawEventHash } : {}),
  });

  return internalSuccess(request, { duplicate: false, log });
}

export async function handleInternalSofiaQueue(
  request: FastifyRequest,
  dependencies: InternalSofiaOrchestratorHandlerDependencies,
): Promise<SuccessResponse<InternalSofiaQueueResult>> {
  const body = internalSofiaQueueSchema.parse(request.body);
  const item = await dependencies.sofiaOrchestrator.enqueueHuman({
    tenantId: body.tenantId,
    ...(body.companyId ? { companyId: body.companyId } : {}),
    project: body.project,
    contactWaId: body.contactWaId,
    ...(body.contactName ? { contactName: body.contactName } : {}),
    messageId: body.messageId,
    ...(body.messageText ? { messageText: body.messageText } : {}),
    reason: body.reason,
    ...(body.intent ? { intent: body.intent } : {}),
    ...(typeof body.confidence === 'number' ? { confidence: body.confidence } : {}),
    status: body.status,
  });

  return internalSuccess(request, { queued: true, item });
}

function toSofiaForgetRequest(
  body: ReturnType<typeof internalSofiaForgetSchema.parse>,
  tenant: { tenantId: string; companyId?: string },
): Omit<SofiaForgetRequest, 'auditContext' | 'tenantContext'> {
  const companyId = tenant.companyId ?? body.companyId;

  return {
    tenantId: tenant.tenantId,
    scope: body.scope,
    idempotencyKey: body.idempotencyKey,
    ...(body.documentId ? { documentId: body.documentId } : {}),
    ...(companyId ? { companyId } : {}),
    ...(body.customerId ? { customerId: body.customerId } : {}),
    ...(body.conversationId ? { conversationId: body.conversationId } : {}),
    ...(body.module ? { module: body.module } : {}),
    ...(body.metadataKeys ? { metadataKeys: body.metadataKeys } : {}),
    ...(body.sensitivity ? { sensitivity: body.sensitivity } : {}),
    ...(typeof body.explicitAllowTenantWide === 'boolean' ? { explicitAllowTenantWide: body.explicitAllowTenantWide } : {}),
    ...(typeof body.physicalDeleteRequested === 'boolean' ? { physicalDeleteRequested: body.physicalDeleteRequested } : {}),
    ...(body.reason ? { reason: body.reason } : {}),
  };
}
