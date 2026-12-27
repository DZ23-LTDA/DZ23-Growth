import {
  EvolutionClientConfigurationError,
  EvolutionClientRequestError,
} from '../../whatsapp/evolution-instance.client.js';
import { successResponse } from '../../core/responses.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type { EvolutionConnectionState } from '../../whatsapp/evolution-instance.client.js';
import type { EvolutionTenantScope } from '../../whatsapp/evolution-tenant-instance.types.js';

type EvolutionConnectResult = {
  instanceName: string;
  state: EvolutionConnectionState | 'connecting';
  qrCode?: string;
  pairingCode?: string;
};

type EvolutionStateResult = {
  instanceName: string;
  state: EvolutionConnectionState;
  connected: boolean;
  connectedPhoneNumber?: string;
};

export async function handleConnectEvolutionInstance(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<EvolutionConnectResult>> {
  const scope = await requireEvolutionScope(request, app);
  // D18/D6b: conectar um número novo ocupa a cota de números de WhatsApp. Hoje
  // a arquitetura tem uma instância Evolution por empresa; reconectar a mesma
  // instância não ocupa vaga nova.
  // A cota é uma só no grupo: a trava faz duas empresas não pegarem o mesmo último lugar.
  const owned = await app.evolutionTenantInstances.resolveOwnedInstanceName(scope);
  const result = !owned && app.hasDecorator('billing')
    ? await app.billing.limits.withCountedLimit({ tenantId: scope.tenantId, companyId: scope.companyId, key: 'whatsappNumbers' }, async (assertRoom) => {
      await assertRoom(0);
      return app.evolutionTenantInstances.connect(scope);
    })
    : await app.evolutionTenantInstances.connect(scope);
  logEvolutionLifecycle(request, scope, 'connect', result.instance.lifecycleStatus, result.state);
  return successResponse({
    instanceName: result.instance.instanceName,
    state: result.state,
    ...(result.qrCode ? { qrCode: result.qrCode } : {}),
    ...(result.pairingCode ? { pairingCode: result.pairingCode } : {}),
  }, request.id);
}

export async function handleGetEvolutionConnectionState(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<EvolutionStateResult>> {
  const scope = await requireEvolutionScope(request, app);
  const result = await app.evolutionTenantInstances.state(scope);
  logEvolutionLifecycle(request, scope, 'state', result.instance.lifecycleStatus, result.state);
  return successResponse({
    instanceName: result.instance.instanceName,
    state: result.state,
    connected: result.connected,
    ...(result.connectedPhoneNumber ? { connectedPhoneNumber: result.connectedPhoneNumber } : {}),
  }, request.id);
}

export async function handleDisconnectEvolutionInstance(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ instanceName: string; disconnected: true }>> {
  const scope = await requireEvolutionScope(request, app);
  const result = await app.evolutionTenantInstances.disconnect(scope);
  logEvolutionLifecycle(request, scope, 'disconnect', 'disconnected', 'close');
  return successResponse(result, request.id);
}

export async function handleActivateEvolutionInstance(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ instanceName: string; active: true }>> {
  const scope = await requireEvolutionScope(request, app);
  await app.billing.features.requireModuleFeature({
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    featureKey: 'sofia.ai',
    ...(request.actor?.id ? { actorId: request.actor.id } : {}),
    ...(request.actor?.role ? { actorRole: request.actor.role } : {}),
    requestId: request.id,
  });
  const result = await app.evolutionTenantInstances.activate(scope);
  logEvolutionLifecycle(request, scope, 'activate', 'ready', 'open');
  return successResponse(result, request.id);
}

export async function handleActivateMetaSofia(
  request: FastifyRequest,
  _app: FastifyInstance,
): Promise<never> {
  requireWhatsAppManagementScope(request);
  throw new EvolutionRouteError(
    'META_WHATSAPP_RESERVED_FOR_DZ23_SUPPORT',
    'The official Meta WhatsApp number is managed exclusively by DZ23 Support.',
    403,
  );
}

export async function handleDeleteMetaConnection(
  request: FastifyRequest,
  _app: FastifyInstance,
): Promise<never> {
  requireWhatsAppManagementScope(request);
  throw new EvolutionRouteError(
    'META_WHATSAPP_RESERVED_FOR_DZ23_SUPPORT',
    'The official Meta WhatsApp number is managed exclusively by DZ23 Support.',
    403,
  );
}

export async function handleDeleteEvolutionInstance(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ instanceName: string; deleted: true }>> {
  const scope = await requireEvolutionScope(request, app);
  const result = await app.evolutionTenantInstances.delete(scope);
  logEvolutionLifecycle(request, scope, 'delete', 'deleted', 'close');
  return successResponse(result, request.id);
}

async function requireEvolutionScope(request: FastifyRequest, app: FastifyInstance): Promise<EvolutionTenantScope> {
  const scope = requireWhatsAppManagementScope(request);
  // A licença é conferida em plugins/license-gate.ts: ver o estado e desconectar continuam sem ela (DEC-65).
  await app.billing.features.requireModuleFeature({
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    featureKey: 'whatsapp.evolution',
    ...(request.actor?.id ? { actorId: request.actor.id } : {}),
    ...(request.actor?.role ? { actorRole: request.actor.role } : {}),
    requestId: request.id,
  });
  return scope;
}

function requireWhatsAppManagementScope(request: FastifyRequest): EvolutionTenantScope & { actorId: string } {
  requireAuthentication(request);
  const membership = request.membershipContext;
  const actorId = request.actor?.id;
  const tenantId = membership?.tenantId ?? request.actor?.tenantId;
  const companyId = membership?.companyId
    ?? (membership?.allowedCompanyIds.length === 1 ? membership.allowedCompanyIds[0] : undefined)
    ?? request.actor?.companyId;

  if (!actorId || !tenantId || !companyId || !membership?.allowedCompanyIds.includes(companyId)) {
    throw new EvolutionRouteError(
      'EVOLUTION_COMPANY_CONTEXT_REQUIRED',
      'An authorized company context is required to manage its WhatsApp instance.',
      403,
    );
  }

  const canManageCompany = membership.companyId === companyId
    && (membership.companyRole === 'company_owner' || membership.companyRole === 'company_admin');
  const canManageTenant = membership.tenantRole === 'tenant_owner'
    || membership.tenantRole === 'tenant_admin'
    || membership.tenantRole === 'platform_owner';
  if (!canManageCompany && !canManageTenant) {
    throw new EvolutionRouteError(
      'EVOLUTION_INSTANCE_MANAGEMENT_FORBIDDEN',
      'Only an authorized company owner or administrator can manage this WhatsApp instance.',
      403,
    );
  }

  requirePermission(request, 'workspace:data:write', { tenantId, companyId, scope: 'company' });
  return { tenantId, companyId, actorId };
}


export class EvolutionRouteError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'EvolutionRouteError';
  }
}

function logEvolutionLifecycle(
  request: FastifyRequest,
  scope: EvolutionTenantScope,
  operation: 'connect' | 'state' | 'activate' | 'disconnect' | 'delete',
  lifecycleStatus: string,
  connectionState: string,
): void {
  request.log.info({
    event: 'evolution_lifecycle',
    requestId: request.id,
    actorId: scope.actorId,
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    operation,
    lifecycleStatus,
    connectionState,
  });
}

export { EvolutionClientConfigurationError, EvolutionClientRequestError };
