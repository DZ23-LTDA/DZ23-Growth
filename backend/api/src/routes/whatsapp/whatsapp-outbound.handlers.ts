import { createHash } from 'node:crypto';

import { createSofiaChannelAdapter } from '../../ai/sofia/channels/sofia-channel.adapters.js';
import { requireValidLicense } from '../../billing/index.js';
import { successResponse } from '../../core/responses.js';
import { requireAssetAccess } from '../../access-control/asset-access.js';
import { requireAccess } from '../../access-control/require-access.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { sendWhatsAppTestMessageSchema } from './whatsapp.schemas.js';
import { resolvePreferredWhatsAppProvider } from './whatsapp-channel-preference.handlers.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {
  SofiaChannelDeliveryResult,
  SofiaChannelInboundEvent,
  SofiaExternalChannelProvider,
} from '../../ai/sofia/channels/sofia-channel.types.js';
import type { SuccessResponse } from '../../core/responses.js';

type WhatsAppTestMessageResult = {
  provider: 'meta_whatsapp' | 'evolution';
  status: SofiaChannelDeliveryResult['status'];
  messageId?: string;
  reasonCode?: string;
};

type WhatsAppRouteScope = {
  tenantId: string;
  companyId: string;
};

export type ScopedWhatsAppSendInput = WhatsAppRouteScope & {
  actorId: string;
  requestId: string;
  to: string;
  text: string;
  mediaAssetId?: string;
  provider?: 'meta_whatsapp' | 'evolution';
  channelKey?: string;
  signal?: AbortSignal;
  /** F0-D8c: chave estável da linha de envio (correlation_id), repassada ao adaptador. */
  idempotencyKey?: string;
};

export async function handleSendWhatsAppTestMessage(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<WhatsAppTestMessageResult>> {
  requireAuthentication(request);
  const scope = resolveWhatsAppRouteScope(request);

  requirePermission(request, 'workspace:data:write', {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    scope: 'company',
  });
  // F1-FIX13: enviar mensagem pelo WhatsApp da empresa é mandar mensagem de atendimento
  // (`inbox.create`), decidido antes do corpo e do provedor.
  // Decisão (F1-FIX15 item 6, confirmada): a mensagem de teste é um ENVIO pelo canal já conectado,
  // o mesmo que quem atende faz numa conversa; por isso `inbox.create`, e não `settings.edit`.
  // Escolher o canal de saída (PUT /api/whatsapp/channel-preference) é configuração da empresa e
  // fica em `settings.edit`; conectar/desconectar a instância exige dono/administrador (papel).
  await requireAccess(request, { resource: 'inbox', action: 'create' });
  const body = sendWhatsAppTestMessageSchema.parse(request.body);
  if (body.mediaAssetId) await requireAssetAccess(app, request, scope, body.mediaAssetId, 'read');

  return successResponse(await sendWhatsAppForScope(app, {
    ...scope,
    actorId: request.actor?.id ?? 'authenticated-user',
    requestId: request.id,
    to: body.to,
    text: body.text,
    ...(body.mediaAssetId ? { mediaAssetId: body.mediaAssetId } : {}),
    ...(body.provider ? { provider: body.provider } : {}),
    ...(body.channelKey ? { channelKey: body.channelKey } : {}),
  }), request.id);
}

/**
 * F0-D8d: marca de "o provedor não foi chamado". sendWhatsAppForScope marca TODA exceção da
 * fase anterior ao adaptador (mídia, provedor, destinatário, instância, rota); exceção sem a
 * marca pode ter vindo depois de adapter.send começar e deve ser tratada como resultado
 * desconhecido por quem precisa de "no máximo uma vez" (fila do omnichannel).
 */
const NOT_STARTED = Symbol.for('dz23.whatsapp.send_not_started');

function markWhatsAppSendNotStarted(error: unknown): unknown {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    Object.defineProperty(error, NOT_STARTED, { value: true, enumerable: false, configurable: true });
  }
  return error;
}

export function isWhatsAppSendNotStarted(error: unknown): boolean {
  return error !== null && (typeof error === 'object' || typeof error === 'function') && (error as Record<symbol, unknown>)[NOT_STARTED] === true;
}

export async function sendWhatsAppForScope(app: FastifyInstance, input: ScopedWhatsAppSendInput): Promise<WhatsAppTestMessageResult> {
  let prepared: Awaited<ReturnType<typeof prepareWhatsAppSend>>;
  try {
    prepared = await prepareWhatsAppSend(app, input);
  } catch (error) {
    throw markWhatsAppSendNotStarted(error);
  }
  if (prepared.status === 'skipped') return prepared.result;
  const { provider, channelKey, normalizedRecipient, media, resolvedRoute } = prepared;
  const operationSignal = input.signal;
  // Also combines rather than overwrites: this wrapper sits outside the adapter's
  // timeout wrapper, so replacing the signal here cancelled the timeout the
  // adapter had just installed.
  const scopedFetch: typeof fetch = operationSignal
    ? (resource, init) => fetch(resource, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, operationSignal]) : operationSignal,
      })
    : fetch;
  // Daqui em diante o provedor pode ter sido chamado: nenhuma exceção recebe a marca.
  const adapter = createSofiaChannelAdapter(provider, app.config, scopedFetch, app.integrationConnections);
  const delivery = await adapter.send({
    to: normalizedRecipient,
    text: input.text,
    messageType: media?.messageType ?? 'text',
    ...(media ? { mediaUrl: media.url, mediaMimeType: media.mimeType, mediaFilename: media.filename } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
  }, buildSyntheticEvent({
    provider,
    channelKey,
    to: normalizedRecipient,
    text: input.text,
    requestId: input.requestId,
    resolvedRoute,
  })).catch((error: unknown): SofiaChannelDeliveryResult => ({
    status: 'failed',
    reasonCode: sanitizeWhatsAppDeliveryError(error),
  }));

  return {
    provider,
    status: delivery.status,
    ...(delivery.messageId ? { messageId: delivery.messageId } : {}),
    ...(delivery.reasonCode ? { reasonCode: delivery.reasonCode } : {}),
  };
}

/** Fase anterior ao adaptador: nada aqui chama o provedor de WhatsApp. */
async function prepareWhatsAppSend(app: FastifyInstance, input: ScopedWhatsAppSendInput) {
  const scope = { tenantId: input.tenantId, companyId: input.companyId };
  // DEC-65 (F0-G A2): sem licença válida nenhum WhatsApp de empresa sai (rota, fila do inbox,
  // rota interna do worker e ferramenta do agente passam por aqui). O erro é 402
  // BILLING_LICENSE_REQUIRED e fica marcado como "provedor não chamado": na fila a linha vai
  // para dead_letter com esse código, nunca para envio incerto.
  await requireValidLicense(app.billing.licenses, scope);
  const media = input.mediaAssetId
    ? await resolveOutboundMedia(app, scope, input.mediaAssetId)
    : undefined;

  if (input.provider === 'meta_whatsapp') {
    throw new WhatsAppRouteError(
      'META_WHATSAPP_RESERVED_FOR_DZ23_SUPPORT',
      'The official Meta WhatsApp number is reserved for DZ23 Support.',
      403,
    );
  }
  const storedProvider = input.provider ? undefined : await resolvePreferredWhatsAppProvider(app, scope);
  const provider = input.provider ?? storedProvider ?? 'evolution';
  if (provider !== 'evolution') {
    throw new WhatsAppRouteError('WHATSAPP_TENANT_PROVIDER_FORBIDDEN', 'Tenant WhatsApp delivery requires Evolution.', 403);
  }

  const normalizedRecipient = normalizeRecipient(input.to);
  const ownedEvolution = await app.evolutionTenantInstances.observeState(scope).catch(() => undefined);
  // Tenant delivery must use an instance owned by this exact company. Never
  // fall back to EVOLUTION_INSTANCE_DEFAULT: it is a process-wide setting and
  // could point at another tenant's instance or the DZ23 test account.
  if (!ownedEvolution?.connected) {
    return { status: 'skipped' as const, result: { provider, status: 'skipped' as const, reasonCode: 'EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED' } };
  }
  if (input.channelKey && input.channelKey !== ownedEvolution.instance.instanceName) {
    throw new WhatsAppRouteError(
      'WHATSAPP_EVOLUTION_CHANNEL_FORBIDDEN',
      'Evolution channel is outside the authenticated company.',
      403,
    );
  }
  const channelKey = ownedEvolution.instance.instanceName;
  const resolvedRoute = channelKey
    ? await app.sofiaOrchestrator.resolveRouteForScope(provider, channelKey, scope.tenantId, scope.companyId)
    : undefined;
  return { status: 'ready' as const, provider, channelKey, normalizedRecipient, media, resolvedRoute };
}

async function resolveOutboundMedia(app: FastifyInstance, scope: WhatsAppRouteScope, assetId: string) {
  const result = await app.assets.downloadUrl({ ...scope, id: assetId });
  if (result.asset.purpose !== 'attachment') {
    throw new WhatsAppRouteError('WHATSAPP_MEDIA_ASSET_FORBIDDEN', 'Asset is not a WhatsApp attachment.', 403);
  }
  const messageType = result.asset.mimeType.startsWith('image/') ? 'image' as const : 'document' as const;
  return { url: result.downloadUrl, mimeType: result.asset.mimeType, filename: result.asset.filename, messageType };
}

function resolveWhatsAppRouteScope(request: FastifyRequest): WhatsAppRouteScope {
  const membershipContext = request.membershipContext;
  if (!membershipContext) {
    throw new WhatsAppRouteError('WHATSAPP_MEMBERSHIP_REQUIRED', 'Membership context is required.', 401);
  }

  const companyId = membershipContext.companyId ?? membershipContext.allowedCompanyIds[0];
  if (!companyId) {
    throw new WhatsAppRouteError('WHATSAPP_COMPANY_REQUIRED', 'Company context is required.');
  }

  if (!membershipContext.allowedCompanyIds.includes(companyId)) {
    throw new WhatsAppRouteError('WHATSAPP_COMPANY_FORBIDDEN', 'Company context is not allowed.', 403);
  }

  return {
    tenantId: membershipContext.tenantId,
    companyId,
  };
}

function normalizeRecipient(value: string): string {
  const digits = value.replace(/\D/gu, '');
  if (digits.length < 8 || digits.length > 15) {
    throw new WhatsAppRouteError('WHATSAPP_RECIPIENT_INVALID', 'WhatsApp recipient is invalid.');
  }

  return digits;
}

function buildSyntheticEvent(input: {
  provider: SofiaExternalChannelProvider;
  channelKey?: string | undefined;
  to: string;
  text: string;
  requestId: string;
  resolvedRoute?: SofiaChannelInboundEvent['resolvedRoute'];
}): SofiaChannelInboundEvent {
  const messageId = `test:${input.requestId}`;

  return {
    provider: input.provider,
    channel: 'whatsapp',
    ...(input.channelKey ? { channelKey: input.channelKey } : {}),
    contactWaId: input.to,
    messages: [{
      messageId,
      from: input.to,
      type: 'text',
      text: input.text,
    }],
    statuses: [],
    rawEventHash: createHash('sha256')
      .update(`${input.provider}:${input.channelKey ?? 'default'}:${input.to}:${input.requestId}`)
      .digest('hex'),
    ...(input.resolvedRoute ? { resolvedRoute: input.resolvedRoute } : {}),
  };
}

function sanitizeWhatsAppDeliveryError(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }

  if (error instanceof Error && error.name) {
    return error.name;
  }

  return 'WHATSAPP_PROVIDER_DELIVERY_FAILED';
}

class WhatsAppRouteError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'WhatsAppRouteError';
  }
}
