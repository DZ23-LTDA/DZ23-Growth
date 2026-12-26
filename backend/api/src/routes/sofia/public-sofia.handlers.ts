import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

import {
  createSofiaEnterpriseService,
  normalizeSofiaChannelEvent,
  SofiaChannelGateway,
} from '../../ai/sofia/index.js';
import { requireAccess } from '../../access-control/require-access.js';
import { sofiaChatContextAccess } from '../../ai/sofia/enterprise/sofia-enterprise.actions.js';
import { PlanLicenseRequiredError, requireValidLicense } from '../../billing/index.js';
import { successResponse } from '../../core/responses.js';
import {
  authenticatedSofiaMessageSchema,
  publicApiSofiaMessageSchema,
} from './public-sofia.schemas.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type {
  SofiaChannelInboundEvent,
  SofiaChannelProcessResult,
  SofiaChannelRoute,
} from '../../ai/sofia/index.js';
import type { WhatsAppMessageType } from '../../whatsapp/index.js';
import type { SofiaEnterpriseServiceOverrides } from '../../ai/sofia/enterprise/sofia-enterprise.factory.js';

const pendingEvolutionMessages = new Set<string>();
const pendingEvolutionMessageTtlMs = 30_000;
export async function handleAuthenticatedSofiaMessage(
  request: FastifyRequest,
  app: FastifyInstance,
  // F0-B7: o canal mobile_app saiu com o app mobile; só o chat web autenticado.
  provider: 'web_chat',
): Promise<SuccessResponse<SofiaChannelProcessResult>> {
  if (!request.authenticated || !request.membershipContext) {
    throw new SofiaChannelRouteError('SOFIA_AUTH_REQUIRED', 'Authentication is required.', 401);
  }
  // F1-FIX14: conversar com a Sofia exige ver a Sofia (antes do corpo, da licença e do banco). O
  // contexto que ela monta (registros e memória) é o de atendimento cruzado com este perfil: nada
  // que a pessoa não vê entra no prompt nem volta em `context`.
  const actorAccess = await requireAccess(request, { resource: 'sofia', action: 'view' });
  const contextAccess = sofiaChatContextAccess(request.actor?.id ?? '', actorAccess);

  const body = authenticatedSofiaMessageSchema.parse(request.body);
  // F0-G2 item 2 (DEC-65): o chat web grava no inbox e responde pela Sofia: exige licença
  // válida da empresa, antes de gravar qualquer coisa. Sem empresa no contexto, recusa.
  const licenseCompanyId = request.membershipContext.companyId ?? request.membershipContext.allowedCompanyIds[0];
  if (!licenseCompanyId) throw new PlanLicenseRequiredError();
  await requireValidLicense(app.billing.licenses, { tenantId: request.membershipContext.tenantId, companyId: licenseCompanyId });
  const channelKey = body.channelKey
    ?? request.membershipContext.companyId
    ?? request.membershipContext.allowedCompanyIds[0]
    ?? request.membershipContext.tenantId;
  const event = normalizeSofiaChannelEvent({
    provider,
    channel: 'web',
    channelKey,
    contactId: body.contactId ?? request.actor?.id ?? request.membershipContext.tenantId,
    ...(body.contactName ? { contactName: body.contactName } : {}),
    messageId: body.messageId ?? randomUUID(),
    type: body.type,
    ...(body.text ? { text: body.text } : {}),
    ...(body.media ? { media: body.media } : {}),
    ...(body.history?.length ? { conversationHistory: body.history } : {}),
    rawPayload: sanitizeBody(body),
  });
  event.resolvedRoute = authenticatedRouteForRequest(request, provider, channelKey);
  await ingestSofiaEventIntoCanonicalInbox(app, event, provider);

  return successResponse(await processEvent(app, event, {}, { contextAccess: async () => contextAccess }), request.id);
}

export async function handlePublicApiSofiaMessage(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<SofiaChannelProcessResult>> {
  const body = publicApiSofiaMessageSchema.parse(request.body);
  const apiKey = publicApiKeyFromRequest(request);
  const principal = await app.developerApiKeys.authenticate({
    ...(apiKey ? { token: apiKey } : {}),
    sourceIp: request.ip,
    permission: 'sofia:message',
    requestId: request.id,
  });
  const route = await app.sofiaOrchestrator.resolveRouteForScope(
    'public_api',
    body.channelKey,
    principal.tenantId,
    principal.companyId,
  );
  if (!route) {
    const attemptedRoute = await app.sofiaOrchestrator.resolveRoute('public_api', body.channelKey);
    await app.developerApiKeys.denyChannelScope({
      principal,
      requestId: request.id,
      sourceIp: request.ip,
      channelKey: body.channelKey,
      ...(attemptedRoute?.companyId ? { routeScope: { tenantId: attemptedRoute.tenantId, companyId: attemptedRoute.companyId } } : {}),
    });
  }
  const event = normalizeSofiaChannelEvent({
    provider: 'public_api',
    channel: 'api',
    channelKey: body.channelKey,
    contactId: body.contactId,
    ...(body.contactName ? { contactName: body.contactName } : {}),
    messageId: body.messageId ?? randomUUID(),
    type: body.type,
    ...(body.text ? { text: body.text } : {}),
    ...(body.media ? { media: body.media } : {}),
    ...(body.history?.length ? { conversationHistory: body.history } : {}),
    rawPayload: sanitizeBody(body),
  });
  event.resolvedRoute = route!;

  return successResponse(await processEvent(app, event), request.id);
}

export async function handleEvolutionWebhook(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<SofiaChannelProcessResult>> {
  const evolutionWebhookSecret = app.config.get('EVOLUTION_WEBHOOK_SECRET');
  await assertWebhookSecret(request, evolutionWebhookSecret, 'EVOLUTION_WEBHOOK_SECRET_REQUIRED');
  const payload = request.body as Record<string, unknown>;
  if (evolutionWebhookSecret) {
    await app.providerWebhookEvidence.record({
      scope: 'evolution',
      credentialKey: 'EVOLUTION_WEBHOOK_SECRET',
      credentialSource: 'runtime_env',
      authenticationMethod: 'shared_secret_header',
      payloadHash: sha256(JSON.stringify(payload ?? {})),
      requestIdHash: sha256(request.id),
      verifiedAt: new Date(),
    });
  }
  return handleTrustedEvolutionPayload(request, app, payload);
}

async function handleTrustedEvolutionPayload(
  request: FastifyRequest,
  app: FastifyInstance,
  payload: Record<string, unknown>,
  options: { synchronous?: boolean; idempotencyKey?: string } = {},
): Promise<SuccessResponse<SofiaChannelProcessResult>> {
  const eventName = normalizeEvolutionEventName(stringAt(payload, 'event'));
  const data = evolutionDataObject(payload) ?? payload;
  const fromMe = booleanAt(data, 'key.fromMe');
  const key = stringAt(payload, 'instance') ?? stringAt(payload, 'instanceName') ?? stringAt(data, 'instance');
  const contactId = evolutionContactId(data, payload);
  const providerMessageId = stringAt(data, 'key.id')
    ?? stringAt(data, 'messageId')
    ?? stringAt(payload, 'messageId');
  const messageId = providerMessageId ?? options.idempotencyKey ?? randomUUID();
  const deliveryStatus = normalizeEvolutionDeliveryStatus(eventName, data, payload);
  if (eventName === 'messages.update' && deliveryStatus) {
    return handleEvolutionDeliveryStatus(request, app, {
      instanceName: key,
      providerMessageId: providerMessageId ?? '',
      status: deliveryStatus,
      occurredAt: providerTimestamp(
        stringAt(data, 'update.timestamp')
          ?? stringAt(data, 'timestamp')
          ?? stringAt(payload, 'timestamp'),
      ),
    });
  }
  if (eventName === 'connection.update' && key && stringAt(data, 'state') === 'open') {
    // A pessoa pode ter ligado outro telefone (FIX-F7-W2D). Quem recusa e desliga é o serviço; a Evolution não precisa repetir o aviso.
    await app.evolutionTenantInstances.confirmOpened(key).catch((error: unknown) => {
      app.log.warn({ event: 'evolution_number_not_confirmed', channelKey: maskOperationalId(key), code: (error as { code?: unknown } | null)?.code, requestId: request.id }, 'WhatsApp number could not be confirmed after the connection opened.');
    });
  }
  const text = stringAt(data, 'message.conversation')
    ?? stringAt(data, 'message.extendedTextMessage.text')
    ?? stringAt(payload, 'text');

  const contactName = stringAt(data, 'pushName');
  const isMessageUpsert = !eventName || eventName === 'messages.upsert';
  if (!isMessageUpsert || fromMe || !key || !contactId) {
    return successResponse({
      status: 'skipped',
      provider: 'native',
      channelProvider: 'evolution',
      dispatchedMessages: 0,
      reasonCode: fromMe ? 'SOFIA_EVOLUTION_FROM_ME_IGNORED' : 'SOFIA_EVOLUTION_EVENT_IGNORED',
      replies: [],
    }, request.id);
  }

  const media = evolutionMedia(payload, data);
  const event = normalizeSofiaChannelEvent({
    provider: 'evolution',
    channel: 'whatsapp',
    channelKey: key,
    contactId,
    ...(contactName ? { contactName } : {}),
    messageId,
    type: inferType(payload, text),
    ...(text ? { text } : {}),
    ...(media ? { media } : {}),
    rawPayload: sanitizeProviderPayload(payload),
  });
  const route = await resolveSofiaRoute(app, event);
  if (!route) {
    app.log.warn({
      event: 'sofia_evolution_route_not_found',
      provider: event.provider,
      channelKey: maskOperationalId(event.channelKey),
      contactWaId: maskOperationalId(event.contactWaId),
      messageId: maskOperationalId(event.messages[0]?.messageId),
      requestId: request.id,
    }, 'Evolution WhatsApp message skipped because no active Sofia route was found.');
    return successResponse({
      status: 'skipped',
      provider: 'native',
      channelProvider: 'evolution',
      dispatchedMessages: 0,
      reasonCode: 'SOFIA_EVOLUTION_ROUTE_NOT_FOUND',
      replies: [],
    }, request.id);
  }
  event.resolvedRoute = route;
  await ingestSofiaEventIntoCanonicalInbox(app, event, 'evolution');

  const pendingKey = pendingEvolutionMessageKey(event);
  if (!reservePendingEvolutionMessage(pendingKey)) {
    if (options.synchronous) {
      throw new SofiaChannelRouteError(
        'SOFIA_EVOLUTION_ADAPTER_IN_PROGRESS',
        'The same Evolution message is already being processed.',
        409,
      );
    }
    return successResponse({
      status: 'skipped',
      provider: 'native',
      channelProvider: 'evolution',
      dispatchedMessages: 0,
      duplicateMessages: event.messages.length,
      reasonCode: 'SOFIA_CHANNEL_DUPLICATE_IGNORED',
      replies: [],
    }, request.id);
  }

  if (options.synchronous) {
    try {
      const result = await processEvent(app, event, { deferInboundCommit: true });
      if (result.status === 'failed') {
        throw new SofiaChannelRouteError(
          'SOFIA_EVOLUTION_ADAPTER_RETRY_REQUIRED',
          'Sofia could not complete the Evolution dispatch.',
          503,
        );
      }
      return successResponse(result, request.id);
    } finally {
      pendingEvolutionMessages.delete(pendingKey);
    }
  }

  scheduleSofiaChannelEvent(app, event, request.id, 'SOFIA_EVOLUTION_ASYNC_DISPATCH_FAILED');

  return successResponse({
    status: 'queued',
    provider: 'native',
    channelProvider: 'evolution',
    dispatchedMessages: event.messages.length,
    replies: [],
  }, request.id);
}

async function handleEvolutionDeliveryStatus(
  request: FastifyRequest,
  app: FastifyInstance,
  input: {
    instanceName: string | undefined;
    providerMessageId: string;
    status: 'queued' | 'sent' | 'delivered' | 'read' | 'failed';
    occurredAt: Date;
  },
): Promise<SuccessResponse<SofiaChannelProcessResult>> {
  if (!input.instanceName || !input.providerMessageId) {
    return successResponse({
      status: 'skipped',
      provider: 'native',
      channelProvider: 'evolution',
      dispatchedMessages: 0,
      reasonCode: 'EVOLUTION_DELIVERY_STATUS_INVALID',
      replies: [],
    }, request.id);
  }

  const route = await app.sofiaOrchestrator.resolveRoute('evolution', input.instanceName);
  if (!route?.tenantId || !route.companyId) {
    app.log.warn({
      event: 'evolution_delivery_route_not_found',
      channelKey: maskOperationalId(input.instanceName),
      messageId: maskOperationalId(input.providerMessageId),
      status: input.status,
      requestId: request.id,
    }, 'Evolution delivery update skipped because no active route was found.');
    return successResponse({
      status: 'skipped',
      provider: 'native',
      channelProvider: 'evolution',
      dispatchedMessages: 0,
      reasonCode: 'EVOLUTION_DELIVERY_ROUTE_NOT_FOUND',
      replies: [],
    }, request.id);
  }

  try {
    await app.omnichannel.recordDelivery(
      { tenantId: route.tenantId, companyId: route.companyId },
      'evolution',
      input.providerMessageId,
      input.status,
      input.occurredAt,
    );
  } catch (error) {
    const code = error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'EVOLUTION_DELIVERY_RECORD_FAILED';
    app.log.warn({
      event: 'evolution_delivery_update_not_recorded',
      channelKey: maskOperationalId(input.instanceName),
      messageId: maskOperationalId(input.providerMessageId),
      status: input.status,
      code,
      requestId: request.id,
    }, 'Evolution delivery update was acknowledged but could not be correlated.');
    return successResponse({
      status: 'skipped',
      provider: 'native',
      channelProvider: 'evolution',
      dispatchedMessages: 0,
      reasonCode: code === 'CHANNEL_MESSAGE_NOT_FOUND'
        ? 'EVOLUTION_DELIVERY_MESSAGE_NOT_FOUND'
        : 'EVOLUTION_DELIVERY_RECORD_FAILED',
      replies: [],
    }, request.id);
  }

  return successResponse({
    status: 'queued',
    provider: 'native',
    channelProvider: 'evolution',
    dispatchedMessages: 0,
    reasonCode: 'EVOLUTION_DELIVERY_STATUS_RECORDED',
    replies: [],
  }, request.id);
}

export function normalizeEvolutionDeliveryStatus(
  eventName: string | undefined,
  data: Record<string, unknown>,
  payload: Record<string, unknown>,
): 'queued' | 'sent' | 'delivered' | 'read' | 'failed' | undefined {
  if (eventName !== 'messages.update') return undefined;
  const raw = stringAt(data, 'update.status')
    ?? stringAt(data, 'status')
    ?? stringAt(payload, 'status');
  if (!raw) return undefined;

  const normalized = raw.trim().toUpperCase();
  if (/^\d+$/u.test(normalized)) {
    const numeric = Number(normalized);
    if (numeric === 1) return 'failed';
    if (numeric === 2) return 'queued';
    if (numeric === 3) return 'sent';
    if (numeric === 4) return 'delivered';
    if (numeric === 5 || numeric === 6) return 'read';
    return undefined;
  }

  if (normalized.includes('ERROR') || normalized.includes('FAIL')) return 'failed';
  if (normalized.includes('PENDING') || normalized.includes('QUEU')) return 'queued';
  if (normalized.includes('DELIVERY') || normalized.includes('DELIVER')) return 'delivered';
  if (normalized.includes('READ') || normalized.includes('PLAY')) return 'read';
  if (normalized.includes('SERVER_ACK') || normalized.includes('SENT') || normalized.includes('ACK')) return 'sent';
  return undefined;
}

async function ingestSofiaEventIntoCanonicalInbox(
  app: FastifyInstance,
  event: SofiaChannelInboundEvent,
  channel: 'evolution' | 'web_chat',
): Promise<void> {
  const route = event.resolvedRoute;
  if (!route?.companyId) return;
  const scope = { tenantId: route.tenantId, companyId: route.companyId };
  const queue = (await app.inbox.listQueues(scope)).find((item) => item.active);
  if (!queue) {
    app.log.warn({ code: 'OMNICHANNEL_QUEUE_NOT_CONFIGURED', provider: channel }, 'Channel event accepted without canonical Inbox projection.');
    return;
  }
  for (const message of event.messages) {
    await app.omnichannel.ingest(scope, channel, queue.id, {
      providerMessageId: message.messageId,
      providerConversationId: event.contactWaId ?? message.from,
      idempotencyKey: `${channel}:${message.messageId}`,
      sender: {
        externalId: event.contactWaId ?? message.from,
        ...(event.contactName ? { displayName: event.contactName } : {}),
        phone: event.contactWaId ?? message.from,
      },
      kind: message.type === 'unknown' ? 'text' : message.type,
      body: message.text ?? message.media?.caption ?? '',
      ...(message.media ? { media: {
        ...(message.media.id ? { externalId: message.media.id } : {}),
        ...(message.media.url ? { url: message.media.url } : {}),
        ...(message.media.mimeType ? { mimeType: message.media.mimeType } : {}),
        ...(message.media.filename ? { fileName: message.media.filename } : {}),
        ...(message.media.sha256 ? { sha256: message.media.sha256 } : {}),
      } } : {}),
      occurredAt: providerTimestamp(message.timestamp),
    });
  }
}

function providerTimestamp(value: string | undefined): Date {
  if (!value) return new Date();
  const numeric = Number(value);
  const parsed = Number.isFinite(numeric)
    ? new Date(numeric < 10_000_000_000 ? numeric * 1000 : numeric)
    : new Date(value);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

async function processEvent(
  app: FastifyInstance,
  event: Parameters<SofiaChannelGateway['process']>[0],
  options: Parameters<SofiaChannelGateway['process']>[1] = {},
  overrides: SofiaEnterpriseServiceOverrides = {},
) {
  return new SofiaChannelGateway(
    app.config,
    createSofiaEnterpriseService(app, overrides),
    fetch,
    app.integrationConnections,
    app.billing.licenses,
  ).process(event, options);
}

async function resolveSofiaRoute(
  app: FastifyInstance,
  event: Parameters<SofiaChannelGateway['process']>[0],
): Promise<SofiaChannelRoute | undefined> {
  const channelKey = event.channelKey ?? event.phoneNumberId;
  return channelKey ? app.sofiaOrchestrator.resolveRoute(event.provider, channelKey) : undefined;
}

function scheduleSofiaChannelEvent(
  app: FastifyInstance,
  event: Parameters<SofiaChannelGateway['process']>[0],
  requestId: string,
  failureCode: string,
): void {
  setImmediate(() => {
    const startedAt = Date.now();
    void processEvent(app, event)
      .then((result) => {
        app.log.info({
          code: 'SOFIA_ASYNC_CHANNEL_DISPATCH_COMPLETED',
          requestId,
          provider: event.provider,
          ...(event.channelKey ? { channelKey: maskIdentifier(event.channelKey) } : {}),
          messageCount: event.messages.length,
          status: result.status,
          dispatchedMessages: result.dispatchedMessages,
          latencyMs: elapsedMs(startedAt),
          ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
          ...(result.duplicateMessages ? { duplicateMessages: result.duplicateMessages } : {}),
        }, 'Sofia async channel dispatch completed.');
      })
      .catch((error: unknown) => {
        app.log.error({
          code: failureCode,
          requestId,
          provider: event.provider,
          ...(event.channelKey ? { channelKey: maskIdentifier(event.channelKey) } : {}),
          messageCount: event.messages.length,
          latencyMs: elapsedMs(startedAt),
          error: sanitizeAsyncDispatchError(error),
        }, 'Sofia async channel dispatch failed.');
      })
      // Keep the short-lived reservation until its TTL expires. Releasing it as
      // soon as a fast async dispatch completed reopened a race in which an
      // immediate provider retry was queued a second time before the durable
      // inbound log could be observed by the webhook handler.
  });
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

export function sanitizeAsyncDispatchError(error: unknown): { name?: string; code?: string; message: string } {
  if (error instanceof Error) {
    const code = typeof (error as Error & { code?: unknown }).code === 'string'
      ? (error as Error & { code: string }).code
      : undefined;
    return {
      name: error.name,
      ...(code ? { code } : {}),
      message: redactAsyncDispatchErrorMessage(error.message),
    };
  }

  return { message: 'Unknown async dispatch error.' };
}

function redactAsyncDispatchErrorMessage(message: string): string {
  return message
    .replace(/(token|secret|password|senha|hash|authorization|cookie|api[_-]?key)\s*[:=]\s*\S+/giu, '$1=[redacted]')
    .replace(/Bearer\s+\S+/giu, 'Bearer [redacted]');
}

function maskIdentifier(value: string): string {
  if (value.length <= 6) {
    return '***';
  }

  return `${value.slice(0, 3)}***${value.slice(-3)}`;
}

function publicApiKeyFromRequest(request: FastifyRequest): string | undefined {
  const dedicated = request.headers['x-sofia-api-key'] ?? request.headers['x-api-key'];
  if (typeof dedicated === 'string' && dedicated.trim()) return dedicated;
  const authorization = request.headers.authorization;
  if (typeof authorization === 'string' && /^Bearer\s+/iu.test(authorization)) {
    return authorization.replace(/^Bearer\s+/iu, '').trim() || undefined;
  }
  return undefined;
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function assertWebhookSecret(request: FastifyRequest, expected: string | undefined, missingCode: string): Promise<void> {
  if (!expected) {
    if (request.server.config.get('NODE_ENV') === 'production') {
      throw new SofiaChannelRouteError(missingCode, 'Webhook secret is not configured.', 503);
    }

    return;
  }

  if (matchesAnyEvolutionWebhookSecret(request, expected)) {
    return;
  }

  throw new SofiaChannelRouteError('SOFIA_WEBHOOK_UNAUTHORIZED', 'Unauthorized Sofia channel request.', 401);
}

function matchesAnyEvolutionWebhookSecret(request: FastifyRequest, expected: string): boolean {
  return [
    headerValue(request, 'x-dz23-webhook-secret'),
    headerValue(request, 'x-evolution-webhook-secret'),
    headerValue(request, 'x-webhook-secret'),
    headerValue(request, 'apikey'),
  ].some((actual) => typeof actual === 'string' && safeEqual(actual, expected));
}

function headerValue(request: FastifyRequest, headerName: string): string | undefined {
  const actualHeader = request.headers[headerName];
  return Array.isArray(actualHeader) ? actualHeader[0] : actualHeader;
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function inferType(payload: Record<string, unknown>, text: string | undefined): WhatsAppMessageType {
  if (text) return 'text';
  if (objectAt(payload, 'data.message.audioMessage')) return 'audio';
  if (objectAt(payload, 'data.message.imageMessage')) return 'image';
  if (objectAt(payload, 'data.message.documentMessage')) return 'document';
  return 'unknown';
}

function evolutionMedia(payload: Record<string, unknown>, data: Record<string, unknown>): {
  id?: string;
  mimeType?: string;
  caption?: string;
  filename?: string;
  voice?: boolean;
  url?: string;
} | undefined {
  const media = objectAt(data, 'message.audioMessage')
    ?? objectAt(data, 'message.imageMessage')
    ?? objectAt(data, 'message.documentMessage');
  if (!media) {
    return undefined;
  }

  const url = firstString(
    media,
    ['url', 'mediaUrl', 'downloadUrl', 'streamingUrl'],
    payload,
    ['data.mediaUrl', 'data.url', 'mediaUrl', 'url'],
  );
  const id = firstString(media, ['id', 'mediaId', 'fileSha256', 'fileEncSha256']);
  const mimeType = firstString(media, ['mimetype', 'mimeType']);
  const caption = firstString(media, ['caption']);
  const filename = firstString(media, ['fileName', 'filename']);
  const voice = booleanAt(media, 'ptt') || booleanAt(media, 'voice');

  return {
    ...(id ? { id } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(caption ? { caption } : {}),
    ...(filename ? { filename } : {}),
    ...(voice ? { voice } : {}),
    ...(url && isHttpUrl(url) ? { url } : {}),
  };
}

function normalizeEvolutionEventName(value: string | undefined): string | undefined {
  return value?.trim().toLowerCase().replace(/[_-]+/gu, '.');
}

function evolutionContactId(data: Record<string, unknown>, payload: Record<string, unknown>): string | undefined {
  const primary = stringAt(data, 'key.remoteJid') ?? stringAt(data, 'remoteJid') ?? stringAt(payload, 'from');
  if (primary && isEvolutionSendableRecipient(primary)) {
    return primary;
  }

  if (primary && !isEvolutionLidRecipient(primary)) {
    return primary;
  }

  return [
    stringAt(data, 'sender'),
    stringAt(data, 'senderPn'),
    stringAt(data, 'senderJid'),
    stringAt(data, 'participant'),
    stringAt(data, 'key.remoteJidAlt'),
    stringAt(data, 'key.participant'),
    stringAt(data, 'contextInfo.participant'),
    stringAt(data, 'message.extendedTextMessage.contextInfo.participant'),
    stringAt(payload, 'sender'),
    stringAt(payload, 'senderPn'),
    stringAt(payload, 'remoteJidAlt'),
    stringAt(payload, 'participant'),
  ].find((candidate): candidate is string => Boolean(candidate && isEvolutionSendableRecipient(candidate))) ?? primary;
}

function isEvolutionLidRecipient(value: string): boolean {
  return value.trim().toLowerCase().endsWith('@lid');
}

function isEvolutionSendableRecipient(value: string): boolean {
  const trimmed = value.trim();
  const [jidUser, jidDomain] = trimmed.split('@');
  if (jidDomain && jidDomain.toLowerCase() !== 's.whatsapp.net') {
    return false;
  }

  const digits = jidUser?.replace(/\D/gu, '');
  return Boolean(digits && digits.length >= 8);
}

function pendingEvolutionMessageKey(event: Parameters<SofiaChannelGateway['process']>[0]): string {
  const messageId = event.messages[0]?.messageId ?? 'unknown';
  return `${event.provider}:${event.channelKey ?? 'unknown'}:${messageId}`;
}

function reservePendingEvolutionMessage(key: string): boolean {
  if (pendingEvolutionMessages.has(key)) {
    return false;
  }

  pendingEvolutionMessages.add(key);
  setTimeout(() => pendingEvolutionMessages.delete(key), pendingEvolutionMessageTtlMs).unref?.();
  return true;
}

function objectAt(value: unknown, path: string): Record<string, unknown> | undefined {
  const item = getAt(value, path);
  return item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : undefined;
}

function evolutionDataObject(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const data = getAt(payload, 'data');
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>;
  }

  if (Array.isArray(data)) {
    return data.find((entry): entry is Record<string, unknown> => (
      Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry)
    ));
  }

  return undefined;
}

function stringAt(value: unknown, path: string): string | undefined {
  const item = getAt(value, path);
  if (typeof item === 'string' && item.trim().length > 0) return item;
  if (typeof item === 'number') return String(item);
  return undefined;
}

function firstString(
  primary: Record<string, unknown>,
  primaryPaths: string[],
  secondary?: Record<string, unknown>,
  secondaryPaths: string[] = [],
): string | undefined {
  for (const path of primaryPaths) {
    const value = stringAt(primary, path);
    if (value) return value;
  }

  if (!secondary) {
    return undefined;
  }

  for (const path of secondaryPaths) {
    const value = stringAt(secondary, path);
    if (value) return value;
  }

  return undefined;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

function booleanAt(value: unknown, path: string): boolean {
  const item = getAt(value, path);
  if (item === true) return true;
  if (item === 1) return true;
  if (typeof item === 'string') return item.trim().toLowerCase() === 'true';
  return false;
}

function getAt(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, key) => {
    if (current && typeof current === 'object' && key in current) {
      return (current as Record<string, unknown>)[key];
    }

    return undefined;
  }, value);
}

function sanitizeBody(body: Record<string, unknown>): Record<string, unknown> {
  return {
    type: body.type,
    messageId: body.messageId,
    hasText: typeof body.text === 'string' && body.text.length > 0,
    hasMedia: Boolean(body.media),
  };
}

function sanitizeProviderPayload(payload: Record<string, unknown>): Record<string, unknown> {
  return {
    providerPayload: true,
    topLevelKeys: Object.keys(payload).slice(0, 12),
  };
}

function maskOperationalId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (value.length <= 8) return `${value.slice(0, 2)}***`;
  return `${value.slice(0, 4)}***${value.slice(-4)}`;
}

function authenticatedRouteForRequest(
  request: FastifyRequest,
  provider: 'web_chat',
  channelKey: string,
): SofiaChannelRoute {
  const membership = request.membershipContext;
  const tenantId = membership?.tenantId ?? request.actor?.tenantId ?? channelKey;
  const companyId = membership?.companyId ?? membership?.allowedCompanyIds[0] ?? request.actor?.companyId;
  const now = new Date().toISOString();
  const project = 'dz23-web';
  const collectionParts = ['dz23', tenantId, companyId ?? 'tenant']
    .map((part) => part.replace(/[^a-zA-Z0-9_-]+/gu, '_'))
    .join('_');

  return {
    id: `${provider}:${channelKey}`,
    provider,
    channelKey,
    displayName: 'DZ23 Web Chat',
    tenantId,
    ...(companyId ? { companyId } : {}),
    project,
    qdrantCollection: collectionParts,
    autoReplyEnabled: true,
    status: 'active',
    createdAt: now,
    updatedAt: now,
  };
}

export class SofiaChannelRouteError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'SofiaChannelRouteError';
  }
}
