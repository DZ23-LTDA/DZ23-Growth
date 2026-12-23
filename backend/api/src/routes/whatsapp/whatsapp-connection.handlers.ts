import {
  EvolutionClientConfigurationError,
  EvolutionClientRequestError,
} from '../../whatsapp/evolution-instance.client.js';
import { successResponse } from '../../core/responses.js';
import { channelError } from '../../omnichannel/channel-selection.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { IntegrationConnectionError } from '../../integration-connections/integration-connection.errors.js';
import { whatsAppNumberInUse, whatsAppNumberKey } from '../../whatsapp/whatsapp-number-claims.js';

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
  const owned = await app.evolutionTenantInstances.resolveOwnedInstanceName(scope);
  if (!owned && app.hasDecorator('billing')) {
    await app.billing.limits.assertCanAdd({
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      key: 'whatsappNumbers',
      current: 0,
    });
  }
  // F7-B1 (R-F7-38): só a instância que já existia reconecta; número novo entra pela Meta.
  await app.whatsappChannels.assertEvolutionAllowed(scope);
  const result = await app.evolutionTenantInstances.connect(scope);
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
  await app.billing.features.requireFeature({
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

/** F7-B1 (R-F7-01): liga a Sofia no número da conexão da própria empresa. O número de suporte da DZ23 e o de outra empresa, não. */
export async function handleActivateMetaSofia(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ phoneNumberId: string; active: true }>> {
  const scope = requireWhatsAppManagementScope(request);
  await app.billing.features.requireFeature({
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    featureKey: 'sofia.ai',
    actorId: scope.actorId,
    ...(request.actor?.role ? { actorRole: request.actor.role } : {}),
    requestId: request.id,
  });
  const phoneNumberId = await connectedMetaNumber(app, scope);
  if (!phoneNumberId) throw channelError('WHATSAPP_CONNECTION_REQUIRED');
  await assertMetaNumberFree(app, scope, phoneNumberId);
  // Conexão feita antes da PONTOS-W2: o teste lê o telefone na Meta e reserva o número antes de ligar a resposta automática.
  if (!await app.integrationConnections.hasWhatsAppNumber(scope)) await app.integrationConnections.test(scope, 'meta_whatsapp');
  await app.sofiaOrchestrator.saveManagedRoute(metaRoute(scope, phoneNumberId, 'active'));
  logMetaLifecycle(request, scope, 'activate');
  return successResponse({ phoneNumberId, active: true as const }, request.id);
}

export async function handleDeleteMetaConnection(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ providerId: 'meta_whatsapp'; deleted: true }>> {
  const scope = requireWhatsAppManagementScope(request);
  await archiveMetaRoute(app, scope);
  await app.integrationConnections.disconnect(scope, 'meta_whatsapp');
  logMetaLifecycle(request, scope, 'delete');
  return successResponse({ providerId: 'meta_whatsapp' as const, deleted: true as const }, request.id);
}

/** A rota sai antes da conexão: sem credencial, uma rota ativa responderia por um número que a empresa já desligou. */
export async function archiveMetaRoute(app: FastifyInstance, scope: EvolutionTenantScope): Promise<void> {
  const phoneNumberId = await connectedMetaNumber(app, scope);
  if (phoneNumberId && await app.sofiaOrchestrator.resolveRouteForScope('meta_whatsapp', phoneNumberId, scope.tenantId, scope.companyId)) {
    await app.sofiaOrchestrator.saveManagedRoute(metaRoute(scope, phoneNumberId, 'archived'));
  }
}

/** Erro 5xx cujo texto foi escrito para a pessoa ler. */
const shown = (error: IntegrationConnectionError) => Object.assign(error, { expose: true });

/** PONTOS-W2 (B25): o telefone que a Meta informou, já conferido contra a Evolution. Não deu para conferir → não conecta. */
export async function metaNumberToClaim(app: FastifyInstance, scope: EvolutionTenantScope, phone: string | undefined): Promise<string> {
  if (!phone || !whatsAppNumberKey(phone)) {
    throw shown(new IntegrationConnectionError('META_WHATSAPP_NUMBER_UNKNOWN', 'A Meta não informou o telefone deste número. Confira o número no painel da Meta e tente de novo.', 502));
  }
  const holder = await app.evolutionTenantInstances.openInstanceWith(scope, phone).catch(() => {
    throw shown(new IntegrationConnectionError('WHATSAPP_NUMBER_CHECK_UNAVAILABLE', 'Não deu para conferir se este número já está ligado em outra conexão. Tente de novo em instantes.', 503));
  });
  if (holder) throw whatsAppNumberInUse('meta_whatsapp', holder === 'propria');
  return phone;
}

async function connectedMetaNumber(app: FastifyInstance, scope: EvolutionTenantScope): Promise<string | undefined> {
  return (await app.integrationConnections.resolveRuntimeCredentialSet(scope, 'meta_whatsapp'))?.credentials.phoneNumberId;
}

/** O número de suporte é da DZ23; o de outra empresa continua com ela. Vale ao salvar a credencial e ao ativar. */
export async function assertMetaNumberFree(app: FastifyInstance, scope: { tenantId: string; companyId: string }, phoneNumberId: string): Promise<void> {
  if (phoneNumberId === app.config.get('WHATSAPP_PHONE_NUMBER_ID')) {
    throw new EvolutionRouteError('META_WHATSAPP_RESERVED_FOR_DZ23_SUPPORT', 'Este é o número de suporte da DZ23. Conecte o número da própria empresa.', 403);
  }
  const owner = await app.sofiaOrchestrator.resolveRoute('meta_whatsapp', phoneNumberId);
  if (owner && (owner.tenantId !== scope.tenantId || owner.companyId !== scope.companyId)) {
    throw new EvolutionRouteError('WHATSAPP_NUMBER_IN_USE', 'Este número já atende outra empresa no DZ23. Desligue-o lá antes de usar aqui.', 409);
  }
}

function metaRoute(scope: EvolutionTenantScope, phoneNumberId: string, status: 'active' | 'archived') {
  return {
    provider: 'meta_whatsapp' as const, channelKey: phoneNumberId, displayName: 'WhatsApp oficial (Meta)', tenantId: scope.tenantId, companyId: scope.companyId,
    // A mesma base de conhecimento da rota da Evolution: trocar de canal não faz a Sofia esquecer o que aprendeu.
    project: 'dz23' as const, qdrantCollection: `dz23_${scope.tenantId}_${scope.companyId}`.replace(/[^a-zA-Z0-9_-]/gu, '_'), status,
  };
}

function logMetaLifecycle(request: FastifyRequest, scope: EvolutionTenantScope, operation: 'activate' | 'delete'): void {
  request.log.info({ event: 'meta_whatsapp_lifecycle', requestId: request.id, actorId: scope.actorId, tenantId: scope.tenantId, companyId: scope.companyId, operation });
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
  await app.billing.features.requireFeature({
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
