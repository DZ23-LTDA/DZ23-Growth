import { createHash } from 'node:crypto';

import {
  createSofiaEnterpriseService,
  SofiaChannelGateway,
} from '../../ai/sofia/index.js';
import {
  LoggerWhatsAppAuditRecorder,
  normalizeMetaWhatsAppWebhook,
  verifyMetaWhatsAppSignature,
} from '../../whatsapp/index.js';
import { successResponse } from '../../core/responses.js';
import { parseMetaWhatsAppCredentials } from '../../integration-connections/index.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SofiaChannelRoute } from '../../ai/sofia/index.js';
import type { SuccessResponse } from '../../core/responses.js';
import type { ChannelDeliveryStatus, ChannelIdentity } from '../../omnichannel/index.js';

type StatusCounts = { recorded: number; unmatched: number; ignored: number };
type RoutedMetaWhatsAppEvent = ReturnType<typeof normalizeMetaWhatsAppWebhook>[number] & {
  resolvedRoute?: SofiaChannelRoute;
};
type ManagedMetaContext = { tenantId: string; companyId: string; phoneNumberId: string; verifyToken: string; appSecret: string };

export async function handleMetaWhatsAppWebhookVerification(
  request: FastifyRequest,
  reply: FastifyReply,
  app: FastifyInstance,
  managed?: ManagedMetaContext,
): Promise<FastifyReply> {
  const query = request.query as Record<string, string | undefined>;
  const mode = query['hub.mode'];
  const token = query['hub.verify_token'];
  const challenge = query['hub.challenge'];
  const expectedToken = managed?.verifyToken ?? app.config.get('WHATSAPP_VERIFY_TOKEN');

  if (!expectedToken || mode !== 'subscribe' || token !== expectedToken || !challenge) {
    return reply.status(403).send({
      success: false,
      code: 'WHATSAPP_WEBHOOK_VERIFICATION_FAILED',
      message: 'WhatsApp webhook verification failed.',
      requestId: request.id,
    });
  }

  await app.providerWebhookEvidence.record({
    scope: 'meta-whatsapp',
    credentialKey: 'WHATSAPP_VERIFY_TOKEN',
    credentialSource: managed ? 'managed_connection' : 'runtime_env',
    authenticationMethod: 'challenge_token',
    payloadHash: sha256(`${mode}:${challenge}`),
    requestIdHash: sha256(request.id),
    verifiedAt: new Date(),
  });

  return reply.type('text/plain').send(challenge);
}

export async function handleMetaWhatsAppWebhookPost(
  request: FastifyRequest,
  app: FastifyInstance,
  managed?: ManagedMetaContext,
): Promise<SuccessResponse<{
  received: true;
  events: number;
  messages: number;
  /** F7-A2: mensagens sem id ou sem identidade. */
  invalid: number;
  dispatch: {
    queued: number;
    skipped: number;
    failed: number;
  };
  /** F7-A2: retornos de entrega: gravados, de mensagem ainda desconhecida (guardados) e ignorados. */
  statuses: StatusCounts;
}>> {
  const requestWithRawBody = request as FastifyRequest & { rawBody?: Buffer };
  const rawBody = requestWithRawBody.rawBody
    ?? (typeof request.body === 'string' || Buffer.isBuffer(request.body)
      ? Buffer.from(request.body)
      : Buffer.from(JSON.stringify(request.body ?? {})));
  const appSecret = managed?.appSecret ?? app.config.get('WHATSAPP_APP_SECRET');
  const signature = request.headers['x-hub-signature-256'];
  const signatureHeader = typeof signature === 'string' ? signature : undefined;
  const audit = new LoggerWhatsAppAuditRecorder(request.log);

  if (app.config.get('NODE_ENV') === 'production' && !appSecret) {
    await audit.record({
      action: 'webhook_rejected',
      status: 'denied',
      provider: 'meta_whatsapp',
      requestId: request.id,
      reasonCode: 'SIGNATURE_SECRET_NOT_CONFIGURED',
    });
    throw new MetaWhatsAppWebhookRouteError(
      'WHATSAPP_WEBHOOK_SIGNATURE_NOT_CONFIGURED',
      'WhatsApp webhook signature verification is not configured.',
      503,
    );
  }

  if (appSecret && !verifyMetaWhatsAppSignature(rawBody, signatureHeader, appSecret)) {
    await audit.record({
      action: 'webhook_rejected',
      status: 'denied',
      provider: 'meta_whatsapp',
      requestId: request.id,
      reasonCode: 'INVALID_SIGNATURE',
    });
    if (managed) await app.integrationConnections.recordRuntimeOperation({ tenantId: managed.tenantId, companyId: managed.companyId, actorId: 'meta-webhook' }, 'meta_whatsapp', 'process_webhook', 'failure', 'WHATSAPP_WEBHOOK_SIGNATURE_INVALID');
    throw new MetaWhatsAppWebhookRouteError(
      'WHATSAPP_WEBHOOK_SIGNATURE_INVALID',
      'WhatsApp webhook signature is invalid.',
      401,
    );
  }

  if (appSecret) {
    await app.providerWebhookEvidence.record({
      scope: 'meta-whatsapp',
      credentialKey: 'WHATSAPP_APP_SECRET',
      credentialSource: managed ? 'managed_connection' : 'runtime_env',
      authenticationMethod: 'hmac_sha256',
      payloadHash: sha256(rawBody),
      requestIdHash: sha256(request.id),
      verifiedAt: new Date(),
    });
  }

  const events = normalizeMetaWhatsAppWebhook(rawBody);
  const dispatch = { queued: 0, skipped: 0, failed: 0 };
  const statuses: StatusCounts = { recorded: 0, unmatched: 0, ignored: 0 };
  let managedFailureCode: string | undefined;

  for (const event of events) {
    await audit.record({
      action: 'message_normalized',
      status: 'success',
      provider: 'meta_whatsapp',
      requestId: request.id,
      messageCount: event.messages.length,
      messageTypes: Array.from(new Set(event.messages.map((message) => message.type))),
      rawEventHash: event.rawEventHash,
      ...(event.phoneNumberId ? { phoneNumberId: maskIdentifier(event.phoneNumberId) } : {}),
    });

    if (event.invalidMessages) {
      await audit.record({
        action: 'message_normalized', status: 'failed', provider: 'meta_whatsapp', requestId: request.id,
        messageCount: event.invalidMessages, reasonCode: 'WHATSAPP_MESSAGE_WITHOUT_IDENTITY', rawEventHash: event.rawEventHash,
      });
    }

    if (event.messages.length === 0 && event.statuses.length === 0 && !event.systemEvent) {
      dispatch.skipped += 1;
      continue;
    }

    if (managed && event.phoneNumberId !== managed.phoneNumberId) {
      managedFailureCode = 'META_WHATSAPP_CONNECTION_SCOPE_MISMATCH';
      dispatch.skipped += 1;
      await audit.record({
        action: 'webhook_rejected', status: 'denied', provider: 'meta_whatsapp', requestId: request.id,
        reasonCode: 'META_WHATSAPP_CONNECTION_SCOPE_MISMATCH', rawEventHash: event.rawEventHash,
      });
      continue;
    }

    const route = await resolveMetaWhatsAppRoute(app, event, managed);
    // F7-A2 (D-1): retorno de entrega e troca de identidade não dependem de haver mensagem, fila de
    // atendimento nem rota da Sofia; a conexão da própria empresa já diz de quem é o aviso.
    const scope = managed
      ? { tenantId: managed.tenantId, companyId: managed.companyId }
      : route?.companyId ? { tenantId: route.tenantId, companyId: route.companyId } : undefined;
    if (scope) {
      await recordMetaStatuses(app, audit, scope, event, request.id, statuses);
      await recordMetaIdentityChange(app, audit, scope, event, request.id);
      if (event.messages.length === 0) continue;
    }
    if (!route) {
      if (managed) managedFailureCode = 'SOFIA_META_WHATSAPP_ROUTE_NOT_FOUND';
      dispatch.skipped += 1;
      await audit.record({
        action: 'message_dispatched',
        status: 'skipped',
        provider: 'meta_whatsapp',
        requestId: request.id,
        messageCount: 0,
        rawEventHash: event.rawEventHash,
        ...(event.phoneNumberId ? { phoneNumberId: maskIdentifier(event.phoneNumberId) } : {}),
        reasonCode: 'SOFIA_META_WHATSAPP_ROUTE_NOT_FOUND',
      });
      continue;
    }

    if (event.messages.length === 0) {
      // Rota sem empresa: não há onde gravar o aviso.
      dispatch.skipped += 1;
      continue;
    }

    const routedEvent: RoutedMetaWhatsAppEvent = {
      ...event,
      resolvedRoute: route,
    };
    await ingestMetaIntoCanonicalInbox(app, routedEvent);
    dispatch.queued += 1;
    scheduleMetaWhatsAppDispatch(app, audit, routedEvent, request.id);
  }

  if (managed) await app.integrationConnections.recordRuntimeOperation(
    { tenantId: managed.tenantId, companyId: managed.companyId, actorId: 'meta-webhook' },
    'meta_whatsapp',
    'process_webhook',
    managedFailureCode ? 'failure' : 'success',
    managedFailureCode,
  );

  return successResponse({
    received: true,
    events: events.length,
    messages: events.reduce((total, event) => total + event.messages.length, 0),
    invalid: events.reduce((total, event) => total + (event.invalidMessages ?? 0), 0),
    dispatch,
    statuses,
  }, request.id);
}

/** Hora do provedor (segundos); ausente ou inválida, vale a do recebimento. */
function providerTime(value: string | undefined): Date {
  return value && /^\d{1,11}$/u.test(value) ? new Date(Number(value) * 1000) : new Date();
}

async function recordMetaStatuses(
  app: FastifyInstance,
  audit: LoggerWhatsAppAuditRecorder,
  scope: { tenantId: string; companyId: string },
  event: RoutedMetaWhatsAppEvent,
  requestId: string,
  counts: StatusCounts,
): Promise<void> {
  for (const item of event.statuses) {
    const status = deliveryStatusOf(item.status);
    if (!item.messageId || item.messageId.length > 500 || !status) {
      counts.ignored += 1;
      await audit.record({
        action: 'delivery_status', status: 'skipped', provider: 'meta_whatsapp', requestId, rawEventHash: event.rawEventHash,
        reasonCode: 'WHATSAPP_STATUS_NOT_RECOGNIZED',
      });
      continue;
    }
    const reasonCode = status === 'failed' ? (item.errorCode ? `META_${item.errorCode}` : 'CHANNEL_DELIVERY_FAILED') : undefined;
    const matched = await app.omnichannelDispatch.repository.updateDelivery({
      scope, channel: 'meta_whatsapp', providerMessageId: item.messageId, status, occurredAt: providerTime(item.timestamp),
      ...(reasonCode ? { reasonCode } : {}),
      ...(item.callbackData ? { correlationId: item.callbackData } : {}),
    });
    counts[matched ? 'recorded' : 'unmatched'] += 1;
    // Mensagem que não está na caixa (a resposta direta da Sofia, até a C1) só tem este registro da falha.
    if (reasonCode) {
      await audit.record({
        action: 'delivery_status', status: 'failed', provider: 'meta_whatsapp', requestId, rawEventHash: event.rawEventHash, reasonCode,
      });
    }
  }
}

async function recordMetaIdentityChange(
  app: FastifyInstance,
  audit: LoggerWhatsAppAuditRecorder,
  scope: { tenantId: string; companyId: string },
  event: RoutedMetaWhatsAppEvent,
  requestId: string,
): Promise<void> {
  const change = event.systemEvent;
  if (!change) return;
  const outcome = await app.omnichannelDispatch.repository.recordIdentityChange({
    scope, channel: 'meta_whatsapp', providerEventId: change.eventId, eventType: change.type, payloadHash: event.rawEventHash,
    ...(change.previousUserId ? { previousUserId: change.previousUserId } : {}),
    ...(change.userId ? { userId: change.userId } : {}),
    ...(change.waId ? { phone: change.waId } : {}),
    occurredAt: providerTime(change.timestamp),
  });
  await audit.record({
    action: 'contact_identity_changed', status: outcome === 'updated' ? 'success' : 'skipped', provider: 'meta_whatsapp', requestId,
    rawEventHash: event.rawEventHash, reasonCode: outcome === 'review' ? 'CHANNEL_IDENTITY_REVIEW_REQUIRED' : change.type.toUpperCase(),
  });
}

async function ingestMetaIntoCanonicalInbox(app: FastifyInstance, event: RoutedMetaWhatsAppEvent): Promise<void> {
  const route = event.resolvedRoute;
  if (!route?.companyId) return;
  const scope = { tenantId: route.tenantId, companyId: route.companyId };
  const queue = (await app.inbox.listQueues(scope)).find((item) => item.active);
  if (!queue) {
    app.log.warn({ code: 'OMNICHANNEL_QUEUE_NOT_CONFIGURED', provider: 'meta_whatsapp' }, 'Meta event accepted without canonical Inbox projection.');
    return;
  }
  for (const message of event.messages) {
    // F7-A2 (D-2): sem telefone, a identidade é o BSUID; ele nunca é gravado como telefone.
    const externalId = event.contactWaId ?? message.from;
    const phone = externalId === message.senderUserId ? undefined : externalId;
    const displayName = event.contactName ?? (event.username ? `@${event.username}` : undefined);
    const identities: ChannelIdentity[] = [
      ...(phone ? [{ kind: 'telefone' as const, value: phone }] : []),
      ...(message.senderUserId ? [{ kind: 'bsuid' as const, value: message.senderUserId }] : []),
      ...(event.username ? [{ kind: 'usuario' as const, value: event.username }] : []),
    ];
    await app.omnichannel.ingest(scope, 'meta_whatsapp', queue.id, {
      providerMessageId: message.messageId,
      providerConversationId: externalId,
      idempotencyKey: `meta:${message.messageId}`,
      sender: {
        externalId,
        ...(displayName ? { displayName } : {}),
        ...(phone ? { phone } : {}),
        identities,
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
      occurredAt: providerTime(message.timestamp),
    });
  }
}

function deliveryStatusOf(value: string | undefined): Exclude<ChannelDeliveryStatus, 'uncertain'> | undefined {
  // `played` é a primeira reprodução de um áudio: quem ouviu, leu.
  if (value === 'played') return 'read';
  return value === 'accepted' || value === 'queued' || value === 'sent' || value === 'delivered' || value === 'read' || value === 'failed' ? value : undefined;
}

export class MetaWhatsAppWebhookRouteError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'MetaWhatsAppWebhookRouteError';
  }
}

function maskIdentifier(value: string): string {
  if (value.length <= 6) {
    return '***';
  }

  return `${value.slice(0, 3)}***${value.slice(-3)}`;
}

function scheduleMetaWhatsAppDispatch(
  app: FastifyInstance,
  audit: LoggerWhatsAppAuditRecorder,
  event: RoutedMetaWhatsAppEvent,
  requestId: string,
): void {
  setImmediate(() => {
    const startedAt = Date.now();
    const gateway = new SofiaChannelGateway(app.config, createSofiaEnterpriseService(app), fetch, app.integrationConnections, app.billing.licenses);
    void gateway.process(event)
      .then(async (result) => {
        await audit.record({
          action: 'message_dispatched',
          status: result.status === 'queued' ? 'success' : result.status,
          provider: 'meta_whatsapp',
          requestId,
          messageCount: result.dispatchedMessages,
          rawEventHash: event.rawEventHash,
          latencyMs: elapsedMs(startedAt),
          ...(event.phoneNumberId ? { phoneNumberId: maskIdentifier(event.phoneNumberId) } : {}),
          ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
        });
      })
      .catch(async (error: unknown) => {
        app.log.error({
          code: 'META_WHATSAPP_ASYNC_DISPATCH_FAILED',
          requestId,
          rawEventHash: event.rawEventHash,
          latencyMs: elapsedMs(startedAt),
          error: sanitizeAsyncDispatchError(error),
        }, 'Meta WhatsApp async dispatch failed.');
        await audit.record({
          action: 'message_dispatched',
          status: 'failed',
          provider: 'meta_whatsapp',
          requestId,
          rawEventHash: event.rawEventHash,
          ...(event.phoneNumberId ? { phoneNumberId: maskIdentifier(event.phoneNumberId) } : {}),
          reasonCode: 'META_WHATSAPP_ASYNC_DISPATCH_FAILED',
        });
      });
  });
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function resolveMetaWhatsAppRoute(
  app: FastifyInstance,
  event: ReturnType<typeof normalizeMetaWhatsAppWebhook>[number],
  managed?: ManagedMetaContext,
): Promise<SofiaChannelRoute | undefined> {
  const channelKey = event.channelKey ?? event.phoneNumberId;
  if (!channelKey) return undefined;
  const route = managed
    ? await app.sofiaOrchestrator.resolveRouteForScope('meta_whatsapp', channelKey, managed.tenantId, managed.companyId)
    : await app.sofiaOrchestrator.resolveRoute('meta_whatsapp', channelKey);
  return route;
}

export async function resolveManagedMetaContext(request: FastifyRequest, app: FastifyInstance): Promise<ManagedMetaContext> {
  const connectionId = (request.params as { connectionId?: string }).connectionId?.trim();
  const runtime = connectionId
    ? await app.integrationConnections.resolveRuntimeCredentialSetById(connectionId, 'meta_whatsapp')
    : undefined;
  if (!runtime) throw new MetaWhatsAppWebhookRouteError('META_WHATSAPP_CONNECTION_NOT_FOUND', 'Meta WhatsApp connection was not found.', 404);
  const credentials = parseMetaWhatsAppCredentials(runtime.credentials);
  return { tenantId: runtime.tenantId, companyId: runtime.companyId, phoneNumberId: credentials.phoneNumberId, verifyToken: credentials.verifyToken, appSecret: credentials.appSecret };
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
