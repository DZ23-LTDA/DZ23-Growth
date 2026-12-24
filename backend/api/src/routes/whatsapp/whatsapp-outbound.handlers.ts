import { createHash, randomUUID } from 'node:crypto';

import { createSofiaChannelAdapter } from '../../ai/sofia/channels/sofia-channel.adapters.js';
import { requireValidLicense } from '../../billing/index.js';
import { successResponse } from '../../core/responses.js';
import { requireAccess } from '../../access-control/require-access.js';
import { InboxError } from '../../inbox/index.js';
import { channelError } from '../../omnichannel/channel-selection.js';
import { deliveryLabel, metaFailure, outboundReason } from '../../omnichannel/provider-reasons.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { WhatsAppClientConfigurationError, WhatsAppClientRequestError } from '../../whatsapp/index.js';
import { sendWhatsAppTestMessageSchema } from './whatsapp.schemas.js';
import { resolvePreferredWhatsAppProvider } from './whatsapp-channel-preference.handlers.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {
  SofiaChannelDeliveryResult,
  SofiaChannelInboundEvent,
  SofiaExternalChannelProvider,
} from '../../ai/sofia/channels/sofia-channel.types.js';
import type { SuccessResponse } from '../../core/responses.js';
import type { ChannelDeliveryStatus } from '../../omnichannel/index.js';
import type { OutboundReason, ThrottleTarget } from '../../omnichannel/provider-reasons.js';

/** Resultado de UMA chamada ao provedor (fila). `outcome`: o que se sabe dela quando não há id. */
type WhatsAppSendResult = {
  provider: 'meta_whatsapp' | 'evolution';
  status: SofiaChannelDeliveryResult['status'];
  messageId?: string;
  reasonCode?: string;
  outcome?: 'rejected' | 'not_attempted';
  throttle?: ThrottleTarget;
};

/** F7-B1: a mensagem de teste entra na fila; a resposta diz em que pé ela está, nunca "enviada" antes da hora. */
type WhatsAppTestMessageResult = {
  provider: 'meta_whatsapp' | 'evolution';
  status: ChannelDeliveryStatus | 'skipped';
  label?: string;
  messageId?: string;
  conversationId?: string;
  reasonCode?: string;
  reason?: OutboundReason;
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
  /** F7-B1: modelo aprovado (só na Meta). */
  template?: { name: string; language: string; params: string[]; parameterNames: string[] | null };
  /** F7-B1: a última conferência da política; roda colada na chamada ao provedor. */
  confirm?: () => Promise<void>;
};

const TEST_MESSAGE_WAIT_MS = 10_000;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{16,128}$/u;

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
  const headerKey = request.headers['idempotency-key'];
  if (headerKey !== undefined && (typeof headerKey !== 'string' || !IDEMPOTENCY_KEY.test(headerKey))) {
    throw new WhatsAppRouteError('INBOX_IDEMPOTENCY_KEY_INVALID', 'A valid Idempotency-Key is required.');
  }

  return successResponse(await enqueueTestMessage(app, {
    ...scope,
    actorId: request.actor?.id ?? 'authenticated-user',
    idempotencyKey: headerKey ?? randomUUID(),
    to: body.to,
    text: body.text,
    ...(body.mediaAssetId ? { mediaAssetId: body.mediaAssetId } : {}),
    ...(body.provider ? { provider: body.provider } : {}),
    ...(body.channelKey ? { channelKey: body.channelKey } : {}),
  }), request.id);
}

/**
 * F7-B1 (R-F7-05): a mensagem de teste é uma mensagem do atendimento como outra: entra na conversa, passa pela política, vai para a
 * fila e sai pelo mesmo caminho. Espera um pouco pelo resultado para a tela poder mostrá-lo.
 */
async function enqueueTestMessage(app: FastifyInstance, input: WhatsAppRouteScope & {
  actorId: string; idempotencyKey: string; to: string; text: string; mediaAssetId?: string; provider?: 'meta_whatsapp' | 'evolution'; channelKey?: string;
}): Promise<WhatsAppTestMessageResult> {
  const scope = { tenantId: input.tenantId, companyId: input.companyId };
  const prepared = await prepareQueuedWhatsApp(app, input);
  const { provider } = prepared;
  if ('skipped' in prepared) return { provider, status: 'skipped', reasonCode: prepared.skipped, reason: outboundReason(prepared.skipped)! };
  const media = input.mediaAssetId ? await resolveOutboundMedia(app, scope, input.mediaAssetId) : undefined;

  const conversation = await app.inbox.create({ ...scope, actorId: input.actorId, queueId: await prepared.queueId(), ...prepared.conversation });
  const message = {
    ...scope, actorId: input.actorId, conversationId: conversation.id, body: input.text, direction: 'outbound' as const, idempotencyKey: input.idempotencyKey,
    ...(media && input.mediaAssetId ? { mediaAssetId: input.mediaAssetId, kind: media.messageType } : {}),
  };
  await app.inbox.addMessage(message);
  await runQueueBriefly(app, scope);
  // A mesma chave devolve a mensagem como ela está agora; nada é criado de novo.
  const current = await app.inbox.addMessage(message);
  const reason = current.deliveryStatus === 'failed' || current.deliveryStatus === 'uncertain' || current.deliveryStatus === 'queued' ? outboundReason(current.reasonCode) : undefined;
  return { provider, status: current.deliveryStatus, label: deliveryLabel(current.deliveryStatus), messageId: current.id, conversationId: conversation.id, ...(reason ? { reasonCode: reason.code, reason } : {}) };
}

type QueuedWhatsApp = { provider: 'meta_whatsapp' | 'evolution'; queueId(): Promise<string>; conversation: Pick<Parameters<FastifyInstance['inbox']['create']>[0], 'customerName' | 'channel' | 'recipient'> };

/**
 * F7-C5: o que se confere antes de pôr na fila uma mensagem que começa pela empresa: licença, canal da própria empresa e destinatário.
 * A mensagem de teste e as ações da Sofia usam este mesmo caminho. Nada é gravado nem enviado aqui.
 */
export async function prepareQueuedWhatsApp(app: FastifyInstance, input: WhatsAppRouteScope & { to: string; provider?: 'meta_whatsapp' | 'evolution'; channelKey?: string; displayName?: string }):
Promise<QueuedWhatsApp | { provider: 'evolution' | 'meta_whatsapp'; skipped: 'EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED' }> {
  const scope = { tenantId: input.tenantId, companyId: input.companyId };
  await requireValidLicense(app.billing.licenses, scope);
  const preferred = input.provider ? undefined : await resolvePreferredWhatsAppProvider(app, scope);
  const provider = await app.whatsappChannels.choose(scope, { ...(input.provider ? { requested: input.provider } : {}), ...(preferred ? { preferred } : {}) });
  if (!await resolveCompanyChannel(app, scope, provider, input.channelKey)) return { provider, skipped: 'EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED' };
  const recipient = normalizeRecipient(input.to, provider);
  const displayName = input.displayName ?? recipient;
  return {
    provider,
    conversation: { customerName: displayName, channel: provider, recipient: { externalId: recipient, displayName, ...(BUSINESS_SCOPED_USER_ID.test(recipient) ? {} : { phone: recipient }) } },
    queueId: async () => {
      const queue = (await app.inbox.listQueues(scope)).find((item) => item.active);
      if (!queue) throw new InboxError('INBOX_QUEUE_REQUIRED', 'A empresa ainda não tem uma fila de atendimento. Crie uma em Configurações e envie de novo.', 409);
      return queue.id;
    },
  };
}

/** Dá uma volta na fila e espera um pouco, para a tela poder mostrar o resultado. Falhou ou demorou: a fila continua sozinha. */
export async function runQueueBriefly(app: FastifyInstance, scope: WhatsAppRouteScope): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    app.omnichannelOutbox.runOnce(scope).catch((error: unknown) => app.log.error({ event: 'omnichannel_outbox_run_failed', err: error }, 'Omnichannel outbox run failed')),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, TEST_MESSAGE_WAIT_MS); }),
  ]);
  clearTimeout(timer);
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

export async function sendWhatsAppForScope(app: FastifyInstance, input: ScopedWhatsAppSendInput): Promise<WhatsAppSendResult> {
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
  // F7-B1: a política é conferida aqui, colada na chamada: depois de achar a credencial e montar o corpo, nada mais acontece entre o
  // "pode" e o envio.
  const scopedFetch: typeof fetch = async (resource, init) => {
    await input.confirm?.();
    return fetch(resource, operationSignal
      ? { ...init, signal: init?.signal ? AbortSignal.any([init.signal, operationSignal]) : operationSignal }
      : init);
  };
  // Daqui em diante o provedor pode ter sido chamado: nenhuma exceção recebe a marca.
  const adapter = createSofiaChannelAdapter(provider, app.config, scopedFetch, app.integrationConnections);
  const delivery = await adapter.send({
    to: normalizedRecipient,
    text: input.text,
    credentials: 'empresa',
    scope: { tenantId: input.tenantId, companyId: input.companyId },
    ...(input.template ? { template: input.template } : {}),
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
  })).catch((error: unknown): Omit<WhatsAppSendResult, 'provider'> => {
    if (error instanceof WhatsAppClientRequestError && error.providerCode) {
      app.log.warn({ event: 'whatsapp_provider_refused', provider, providerCode: error.providerCode, tenantId: input.tenantId, companyId: input.companyId }, 'WhatsApp provider answered with an error');
    }
    return whatsAppFailure(error);
  });

  return { provider, ...delivery };
}

/** Códigos em que a própria Meta não diz se processou (página "error-codes"): nunca viram recusa. */
const AMBIGUOUS_META_CODES = new Set(['1', '2', '131000', '131016']);

/**
 * F7-B1: decide pelo CÓDIGO da Meta, não pelo HTTP (é o que a documentação manda). Recusa conhecida ou 4xx com código: não saiu.
 * Limite: não processou, espera. Sem código, tempo esgotado ou erro dela: não se sabe.
 */
function whatsAppFailure(error: unknown): Omit<WhatsAppSendResult, 'provider'> {
  // Falta dado para montar o pedido: a chamada não aconteceu.
  if (error instanceof WhatsAppClientConfigurationError) return { status: 'failed', reasonCode: error.code, outcome: 'rejected' };
  if (error instanceof WhatsAppClientRequestError && error.providerCode) {
    const known = metaFailure(error.providerCode);
    if (known) return { status: 'failed', reasonCode: known.code, outcome: known.outcome, ...('throttle' in known ? { throttle: known.throttle } : {}) };
    if (error.statusCode === 400 && !AMBIGUOUS_META_CODES.has(error.providerCode)) return { status: 'failed', reasonCode: 'WHATSAPP_PROVIDER_REJECTED', outcome: 'rejected' };
  }
  return { status: 'failed', reasonCode: sanitizeWhatsAppDeliveryError(error) };
}

/**
 * O canal que é da própria empresa. Meta: a conexão dela, nunca a do ambiente. Evolution: a instância dela, se a política deixa.
 * `undefined`: a instância existe e está desconectada.
 */
async function resolveCompanyChannel(app: FastifyInstance, scope: WhatsAppRouteScope, provider: 'meta_whatsapp' | 'evolution', requestedKey?: string): Promise<string | undefined> {
  if (provider === 'meta_whatsapp') {
    const connection = await app.integrationConnections.resolveRuntimeCredentialSet(scope, 'meta_whatsapp');
    const number = connection?.credentials.phoneNumberId;
    if (!number) throw channelError('WHATSAPP_CONNECTION_REQUIRED');
    if (requestedKey && requestedKey !== number) throw new WhatsAppRouteError('WHATSAPP_META_CHANNEL_FORBIDDEN', 'Este número não é o da conexão da empresa.', 403);
    return number;
  }
  await app.whatsappChannels.assertEvolutionAllowed(scope);
  // Tenant delivery must use an instance owned by this exact company. Never fall back to EVOLUTION_INSTANCE_DEFAULT: it is a
  // process-wide setting and could point at another tenant's instance or the DZ23 test account.
  const owned = await app.evolutionTenantInstances.observeState(scope).catch(() => undefined);
  if (!owned?.connected) return undefined;
  // PONTOS-W2: instância cujo número já é da Meta ou de outra empresa não envia.
  await app.evolutionTenantInstances.confirmNumber(scope);
  if (requestedKey && requestedKey !== owned.instance.instanceName) {
    throw new WhatsAppRouteError('WHATSAPP_EVOLUTION_CHANNEL_FORBIDDEN', 'Evolution channel is outside the authenticated company.', 403);
  }
  return owned.instance.instanceName;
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

  // F7-B1 (R-F7-01): a Meta vale com a conexão da própria empresa; sem escolha pedida, vale a preferência, e depois o que existe.
  const preferred = input.provider ? undefined : await resolvePreferredWhatsAppProvider(app, scope);
  const provider = await app.whatsappChannels.choose(scope, { ...(input.provider ? { requested: input.provider } : {}), ...(preferred ? { preferred } : {}) });
  // Quem não vem da fila não pergunta à política: não alcança a Meta. Desde a F7-C5, `whatsapp.send_text` também sai pela fila.
  if (provider === 'meta_whatsapp' && !input.confirm) throw new WhatsAppRouteError('WHATSAPP_QUEUE_REQUIRED', 'O WhatsApp oficial só envia pela fila do atendimento.', 409);
  if (input.template && provider !== 'meta_whatsapp') throw new WhatsAppRouteError('MESSAGING_TEMPLATE_NOT_APPROVED', 'Modelo de mensagem só sai pelo WhatsApp oficial.', 409);

  const normalizedRecipient = normalizeRecipient(input.to, provider);
  const channelKey = await resolveCompanyChannel(app, scope, provider, input.channelKey);
  if (!channelKey) {
    return { status: 'skipped' as const, result: { provider, status: 'skipped' as const, reasonCode: 'EVOLUTION_TENANT_INSTANCE_NOT_CONNECTED' } };
  }
  const resolvedRoute = await app.sofiaOrchestrator.resolveRouteForScope(provider, channelKey, scope.tenantId, scope.companyId);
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

/** F7-A2: identidade de quem não mostra o telefone; a Meta exige o valor inteiro, sem alterar. */
const BUSINESS_SCOPED_USER_ID = /^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/u;

function normalizeRecipient(value: string, provider: 'meta_whatsapp' | 'evolution'): string {
  if (provider === 'meta_whatsapp' && BUSINESS_SCOPED_USER_ID.test(value.trim())) return value.trim();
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
