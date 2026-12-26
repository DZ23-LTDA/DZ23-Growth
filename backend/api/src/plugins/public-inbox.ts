import { z } from 'zod';
import { CompanyInboxPeople, DrizzleInboxRepository, InboxError, InboxService, InMemoryInboxRepository, readActivePeople } from '../inbox/index.js';
import { CallbackChannelProvider, createOmnichannelOutboxProcessor, DrizzleOmnichannelRepository, InboxIntelligenceService, InboxQualityService, InMemoryOmnichannelRepository, OMNICHANNEL_OUTBOX_DISPATCH_ROUTE, OMNICHANNEL_WORKER_SERVICE_NAME, OmnichannelError, OmnichannelOutboundDispatcher, OmnichannelOutboxWorker, OmnichannelService } from '../omnichannel/index.js';
import { postgresExistingEvolution, readEvolutionPolicy, WhatsAppChannelSelection } from '../omnichannel/channel-selection.js';
import { deliveryLabel, outboundReason } from '../omnichannel/provider-reasons.js';
import { dueOutboxScopes, OutboxTicker } from '../omnichannel/outbox-ticker.js';
import { DrizzleDunningRepository } from '../dunning/dunning.repository.js';
import { dunningOutboundPolicy } from '../dunning/whatsapp-queue.js';
import type { InboxMessage } from '../inbox/index.js';
import type { InboxQualitySample, OmnichannelOutboxLeaseStore } from '../omnichannel/index.js';
import { errorResponse } from '../core/responses.js';
import { requireInternalNetwork } from '../security/index.js';
import { createHash, randomUUID } from 'node:crypto';
import { isWhatsAppSendNotStarted, sendWhatsAppForScope } from '../routes/whatsapp/whatsapp-outbound.handlers.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { markLeaving } from '../security/leaving-port.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/index.js';
import { requireValidLicense } from '../billing/index.js';
import { canViewAllOf, filterByAccess, requireAccess } from '../access-control/require-access.js';
import type { AccessTarget } from '../access-control/access-policy.js';
import type { AccessAction } from '../access-control/access.types.js';
import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ProtectedRoutePolicy } from '../security/index.js';
import { postgresCommercialContextReaders, searchCommercialContext } from '../commercial-context/commercial-context.js';
import type { CommercialContextReaders } from '../commercial-context/commercial-context.js';
import { financeReadBackendOf, listVisibleTitles } from '../finance/finance-read-backend.js';
import { documentQuery, documentParams } from './openapi-request-body.js';
import type { FinanceReadBackend } from '../finance/finance-read-backend.js';

declare module 'fastify' {
  interface FastifyInstance {
    inbox: InboxService;
    omnichannel: OmnichannelService;
    omnichannelOutbox: OmnichannelOutboxWorker;
    omnichannelDispatch: OmnichannelOutboundDispatcher;
    /** F7-B1: por qual WhatsApp a empresa pode enviar (Meta da empresa; Evolution só a que já existia). */
    whatsappChannels: WhatsAppChannelSelection;
  }
}
const inboxTarget = (action: AccessAction): AccessTarget => ({ resource: 'inbox', action });
const setupTarget: AccessTarget = { resource: 'settings', action: 'edit' };
const query = z.object({ companyId: z.string().trim().min(1).optional() }).strict();
const params = z.object({ id: z.string().uuid() }).strict();
const resendParams = z.object({ id: z.string().uuid(), messageId: z.string().uuid() }).strict();
const channel = z.enum([
  'meta_whatsapp',
  'evolution',
  'web_chat',
]);
const priority = z.enum(['low', 'normal', 'high', 'urgent']);
const status = z.enum(['open', 'pending', 'assigned', 'resolved']);
const createBody = z
  .object({
    queueId: z.string().uuid(),
    customerName: z.string().trim().min(1).max(200),
    channel,
    priority: priority.optional(),
    recipient: z.object({
      externalId: z.string().trim().min(1).max(500),
      phone: z.string().trim().regex(/^\+[1-9]\d{7,14}$/u).optional(),
      email: z.string().trim().email().max(320).optional(),
    }).strict().optional(),
    providerConversationId: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.channel === 'meta_whatsapp' || value.channel === 'evolution') && !value.recipient?.phone) {
      context.addIssue({ code: 'custom', path: ['recipient', 'phone'], message: 'WhatsApp conversations require an E.164 recipient phone.' });
    }
  });
const updateBody = z
  .object({
    expectedVersion: z.number().int().positive(),
    status: status.optional(),
    priority: priority.optional(),
    assigneeActorId: z.string().trim().min(1).max(200).nullable().optional(),
    unreadCount: z.number().int().min(0).max(100_000).optional(),
  })
  .strict()
  .refine(
    (value) => Object.keys(value).some((key) => key !== 'expectedVersion'),
    'At least one mutation is required.',
  );
const mention = z
  .object({
    actorId: z.string().trim().min(1).max(200),
    offset: z.number().int().min(0),
    length: z.number().int().positive().max(200),
  })
  .strict();
const messageBody = z
  .object({
    body: z.string().trim().max(10_000).default(''),
    direction: z.enum(['inbound', 'outbound', 'internal']),
    kind: z.enum(['text', 'audio', 'image', 'document']).default('text'),
    mediaAssetId: z.string().uuid().optional(),
    mentions: z.array(mention).max(50).optional(),
    /** F7-B1: modelo aprovado na Meta; o texto e a categoria vêm do modelo guardado, nunca de quem pede. */
    template: z.object({
      name: z.string().trim().min(1).max(512), language: z.string().trim().min(2).max(20), params: z.array(z.string().max(1024)).max(50).default([]),
    }).strict().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.template && (value.body || value.mediaAssetId || value.direction !== 'outbound' || value.kind !== 'text'))
      context.addIssue({ code: 'custom', path: ['template'], message: 'A template message carries no text or attachment of its own.' });
    if (!value.body && !value.mediaAssetId && !value.template)
      context.addIssue({ code: 'custom', path: ['body'], message: 'Text or a stored attachment is required.' });
    if (value.mediaAssetId && (value.direction !== 'outbound' || value.kind === 'text'))
      context.addIssue({ code: 'custom', path: ['mediaAssetId'], message: 'Stored attachments require an outbound media kind.' });
    if (!value.mediaAssetId && value.kind !== 'text')
      context.addIssue({ code: 'custom', path: ['mediaAssetId'], message: 'Media messages require a stored attachment.' });
  });
const queueBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    routingMode: z.enum(['manual', 'round_robin', 'least_loaded', 'sla']).default('manual'),
    maxConcurrentPerAgent: z.number().int().min(1).max(100).default(10),
    // FUSO-3: sem fuso no pedido, o horário de atendimento da fila nova é o da empresa.
    timezone: z.string().trim().min(1).max(100).optional(),
  })
  .strict();
const queuePatch = queueBody
  .partial()
  .extend({ active: z.boolean().optional() })
  .strict()
  .refine((value) => Object.keys(value).length > 0);
const teamBody = z
  .object({ queueId: z.string().uuid(), name: z.string().trim().min(1).max(120) })
  .strict();
const teamPatch = z
  .object({ name: z.string().trim().min(1).max(120).optional(), active: z.boolean().optional() })
  .strict()
  .refine((value) => Object.keys(value).length > 0);
const memberBody = z
  .object({
    queueId: z.string().uuid(),
    teamId: z.string().uuid(),
    actorId: z.string().trim().min(1).max(200),
    capacity: z.number().int().min(1).max(100),
    availability: z.enum(['online', 'busy', 'offline']),
  })
  .strict();
const hoursBody = z
  .object({
    windows: z
      .array(
        z
          .object({
            weekday: z.number().int().min(0).max(6),
            opensAt: z.string().regex(/^\d{2}:\d{2}$/u),
            closesAt: z.string().regex(/^\d{2}:\d{2}$/u),
          })
          .strict(),
      )
      .max(21),
  })
  .strict();
const holidayBody = z
  .object({ holidayDate: z.string().date(), name: z.string().trim().min(1).max(120) })
  .strict();
const labelBody = z
  .object({ name: z.string().trim().min(1).max(80), color: z.string().regex(/^#[0-9a-f]{6}$/iu) })
  .strict();
const macroBody = z
  .object({ title: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(10_000) })
  .strict();
const auditQuery = query
  .extend({
    conversationId: z.string().uuid().optional(),
    action: z.string().trim().min(1).max(120).optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
  })
  .strict();
const idempotency = z
  .string()
  .trim()
  .min(16)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/u);
const channelIngestParams = z.object({ channel: z.enum(['web_chat']) }).strict();
const channelIngestBody = z.object({
  queueId: z.string().uuid(),
  providerMessageId: z.string().trim().min(1).max(500),
  providerConversationId: z.string().trim().min(1).max(500).optional(),
  sender: z.object({
    externalId: z.string().trim().min(1).max(500), displayName: z.string().trim().min(1).max(200).optional(),
    email: z.string().email().max(320).optional(), phone: z.string().trim().min(8).max(32).optional(),
  }).strict(),
  kind: z.enum(['text', 'audio', 'image', 'document']),
  body: z.string().max(100_000),
  media: z.object({ externalId: z.string().max(500).optional(), url: z.string().url().max(2048).optional(), mimeType: z.string().max(255).optional(), fileName: z.string().max(500).optional(), sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(), sizeBytes: z.number().int().min(0).max(25 * 1024 * 1024).optional() }).strict().optional(),
  occurredAt: z.string().datetime().optional(),
}).strict();
const intelligenceBody = z.object({ text: z.string().trim().min(1).max(100_000) }).strict();
const surveyBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('csat'), score: z.number().int().min(1).max(5) }).strict(),
  z.object({ kind: z.literal('nps'), score: z.number().int().min(0).max(10) }).strict(),
]);

export async function registerPublicInboxRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const inboxRepository = config.get('NODE_ENV') === 'test'
      ? new InMemoryInboxRepository()
      : new DrizzleInboxRepository(app.database);
  const omnichannelRepository = config.get('NODE_ENV') === 'test'
      ? new InMemoryOmnichannelRepository(inboxRepository as InMemoryInboxRepository)
      // F7-B7: a cobrança espera na mesma fila; logo antes de enviar, a parcela é conferida de novo.
      : new DrizzleOmnichannelRepository(app.database, undefined, dunningOutboundPolicy(new DrizzleDunningRepository(app.database)));
  // FIX-F7-W2B: o responsável é uma pessoa da empresa que pode atender, conferida no servidor.
  const people = config.get('NODE_ENV') === 'test' ? undefined : new CompanyInboxPeople((scope) => readActivePeople(app.database, scope), app.access);
  app.decorate('inbox', new InboxService(inboxRepository, undefined, omnichannelRepository, people));
  app.decorate('omnichannel', new OmnichannelService(omnichannelRepository));
  const existingEvolution = postgresExistingEvolution(app.database);
  app.decorate('whatsappChannels', new WhatsAppChannelSelection({
    evolutionPolicy: readEvolutionPolicy({ WHATSAPP_EVOLUTION_POLICY: config.get('WHATSAPP_EVOLUTION_POLICY') }),
    isExistingEvolution: config.get('NODE_ENV') === 'test' ? async () => false : existingEvolution,
    isMetaConnected: async (scope) => (await app.integrationConnections.resolveRuntimeCredentialSet(scope, 'meta_whatsapp')) !== undefined,
  }));
  // F0-D8b (DEC-51): no modo dedicado quem consome a fila é o dz23-worker-omnichannel (os dois
  // efeitos); o worker interno da API não reclama linha nenhuma, para nunca haver dois
  // consumidores da mesma linha. No modo api (padrão) segue como antes.
  const dedicatedDispatch = config.get('OMNICHANNEL_OUTBOX_DISPATCH_MODE') === 'dedicated';
  const apiOutboxStore: OmnichannelOutboxLeaseStore = dedicatedDispatch
    ? { ...pickLeaseStore(omnichannelRepository), claimOutbox: async () => [] }
    : omnichannelRepository;
  if (dedicatedDispatch) {
    app.log.info({ event: 'omnichannel_outbox.api_worker_disabled', mode: 'dedicated' },
      'Omnichannel outbox: API internal worker claims nothing; the dedicated worker sends via the internal route');
  }
  app.decorate('omnichannelOutbox', new OmnichannelOutboxWorker(
    apiOutboxStore, createOmnichannelOutboxProcessor(omnichannelRepository, app.omnichannel.providers, undefined, app.log),
    { workerId: `inbox-api-${process.pid}`, logger: app.log },
  ));
  if (!dedicatedDispatch && config.get('NODE_ENV') !== 'test') {
    const ticker = new OutboxTicker({ dueScopes: () => dueOutboxScopes(app.database), run: (scope) => app.omnichannelOutbox.runOnce(scope), logger: app.log });
    app.addHook('onReady', async () => ticker.start());
    app.addHook('onClose', () => ticker.stop());
  }
  app.decorate('omnichannelDispatch', new OmnichannelOutboundDispatcher(omnichannelRepository, omnichannelRepository, app.omnichannel.providers));
  registerChannelProviders(app);
  registerPolicies(app);
  if (dedicatedDispatch) registerOutboxDispatchRoute(app, config);
  const mutation = {
    config: {
      rateLimit: {
        max: Math.min(config.get('RATE_LIMIT_MAX'), 60),
        timeWindow: config.get('RATE_LIMIT_WINDOW'),
      },
    },
  };
  // DEC-65 (F0-G A2): sem licença válida o inbox fica SOMENTE LEITURA. Toda rota de escrita
  // (fila, equipe, membro, horário, etiqueta, macro, conversa, mensagem, reenvio, atribuição,
  // pesquisa, inteligência, ingestão e execução da fila) passa por aqui: 402
  // BILLING_LICENSE_REQUIRED, como nas cotas. A leitura (GET) continua liberada.
  // F1-FIX13: o perfil de acesso decide ANTES da licença, do corpo e do banco (403
  // ACCESS_ACTION_DENIED). Conversas, mensagens, etiquetas e respostas prontas usam o recurso
  // `inbox`; a estrutura do atendimento (fila, equipe, membro, horário, feriado) é configuração da
  // empresa e exige `settings.edit`, como os catálogos do financeiro.
  const writable = async (request: FastifyRequest, target: AccessTarget) => {
    const scope = resolve(request, 'workspace:data:write');
    await requireAccess(request, target);
    await requireValidLicense(app.billing.licenses, scope);
    return scope;
  };
  const readable = async (request: FastifyRequest) => {
    const scope = resolve(request, 'workspace:data:read');
    await requireAccess(request, inboxTarget('view'));
    return scope;
  };
  // Listas respeitam `view`: perfil com "só as suas" em conversas vê só as atribuídas a ele (e a
  // trilha e a qualidade só dessas). Os perfis prontos não usam "só as suas" no atendimento.
  const visibleConversations = async (request: FastifyRequest, scope: { tenantId: string; companyId: string }) => {
    const conversations = await app.inbox.list(scope);
    if (await canViewAllOf(request, 'inbox')) return { conversations, all: true };
    const actorId = request.actor?.id ?? '';
    return { conversations: conversations.filter((item) => item.assigneeActorId === actorId), all: false };
  };
  // A ação vale para a conversa: com "só as suas", só a atribuída a quem pede (ACCESS_OWN_ONLY).
  const conversationFor = async (request: FastifyRequest, scope: { tenantId: string; companyId: string }, id: string, action: AccessAction) => {
    const conversation = await app.inbox.findConversation(scope, id);
    await requireAccess(request, { resource: 'inbox', action, record: conversation.assigneeActorId ? { ownerId: conversation.assigneeActorId } : {} });
    return conversation;
  };
  app.get('/api/inbox/queues', { schema: documentQuery(query) }, async (request) => {
    const scope = await readable(request);
    return successResponse(await app.inbox.listQueues(scope), request.id);
  });
  app.get('/api/inbox/channels/health', { schema: documentQuery(query) }, async (request) => {
    const scope = await readable(request);
    return successResponse(await app.omnichannel.providers.health(scope, [
      'meta_whatsapp', 'evolution', 'web_chat',
    ]), request.id);
  });
  app.post('/api/inbox/channels/:channel/ingest', mutation, async (request) => {
    requireAuthentication(request);
    const scope = await writable(request, inboxTarget('create'));
    const { channel: channelValue } = channelIngestParams.parse(request.params);
    const body = channelIngestBody.parse(request.body);
    const result = await app.omnichannel.ingest(scope, channelValue, body.queueId, {
      providerMessageId: body.providerMessageId,
      ...(body.providerConversationId ? { providerConversationId: body.providerConversationId } : {}),
      idempotencyKey: idempotency.parse(request.headers['idempotency-key']),
      sender: {
        externalId: body.sender.externalId,
        ...(body.sender.displayName ? { displayName: body.sender.displayName } : {}),
        ...(body.sender.email ? { email: body.sender.email } : {}),
        ...(body.sender.phone ? { phone: body.sender.phone } : {}),
      }, kind: body.kind, body: body.body,
      ...(body.media ? { media: {
        ...(body.media.externalId ? { externalId: body.media.externalId } : {}),
        ...(body.media.url ? { url: body.media.url } : {}),
        ...(body.media.mimeType ? { mimeType: body.media.mimeType } : {}),
        ...(body.media.fileName ? { fileName: body.media.fileName } : {}),
        ...(body.media.sha256 ? { sha256: body.media.sha256 } : {}),
        ...(body.media.sizeBytes === undefined ? {} : { sizeBytes: body.media.sizeBytes }),
      } } : {}),
      occurredAt: body.occurredAt ? new Date(body.occurredAt) : new Date(),
    });
    void app.omnichannelOutbox.runOnce(scope).catch((error) => app.log.error({ event: 'omnichannel_outbox_run_failed', err: error, requestId: request.id }, 'Omnichannel outbox run failed'));
    return successResponse(result, request.id);
  });
  app.post('/api/inbox/outbox/run', mutation, async (request) => {
    requireAuthentication(request);
    const scope = await writable(request, inboxTarget('create'));
    // A própria rota manda enviar o que está na fila: para uma ação de IA, é falar com alguém de fora.
    await markLeaving('mensagem');
    return successResponse(await app.omnichannelOutbox.runOnce(scope), request.id);
  });
  app.post('/api/inbox/queues', mutation, async (request) => {
    const actor = requireAuthentication(request);
    const scope = await writable(request, setupTarget);
    return successResponse(
      await app.inbox.createQueue({
        ...scope,
        ...queueBody.parse(request.body),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.patch('/api/inbox/queues/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.updateQueue({
        ...(await writable(request, setupTarget)),
        ...params.parse(request.params),
        ...queuePatch.parse(request.body),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.delete('/api/inbox/queues/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.deleteQueue({
        ...(await writable(request, setupTarget)),
        ...params.parse(request.params),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.get('/api/inbox/teams', { schema: documentQuery(query) }, async (request) =>
    successResponse(await app.inbox.listTeams(await readable(request)), request.id),
  );
  app.post('/api/inbox/teams', mutation, async (request) => {
    const actor = requireAuthentication(request);
    const scope = await writable(request, setupTarget);
    return successResponse(
      await app.inbox.createTeam({ ...scope, ...teamBody.parse(request.body), actorId: actor.id }),
      request.id,
    );
  });
  app.patch('/api/inbox/teams/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.updateTeam({
        ...(await writable(request, setupTarget)),
        ...params.parse(request.params),
        ...teamPatch.parse(request.body),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.delete('/api/inbox/teams/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.deleteTeam({
        ...(await writable(request, setupTarget)),
        ...params.parse(request.params),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.get('/api/inbox/members', async (request) => {
    const scope = await readable(request);
    const queueId = z
      .string()
      .uuid()
      .parse((request.query as Record<string, unknown>).queueId);
    return successResponse(await app.inbox.listMembers(scope, queueId), request.id);
  });
  app.put('/api/inbox/members', mutation, async (request) => {
    const actor = requireAuthentication(request);
    const scope = await writable(request, setupTarget);
    const body = memberBody.parse(request.body);
    return successResponse(
      await app.inbox.saveMember({
        ...scope,
        queueId: body.queueId,
        teamId: body.teamId,
        actorIdMember: body.actorId,
        capacity: body.capacity,
        availability: body.availability,
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.delete('/api/inbox/members/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.deleteMember({
        ...(await writable(request, setupTarget)),
        ...params.parse(request.params),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.get('/api/inbox/queues/:id/business-hours', { schema: { ...documentQuery(query), ...documentParams(params) } }, async (request) =>
    successResponse(
      await app.inbox.listBusinessHours(
        await readable(request),
        params.parse(request.params).id,
      ),
      request.id,
    ),
  );
  app.put('/api/inbox/queues/:id/business-hours', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.replaceBusinessHours({
        ...(await writable(request, setupTarget)),
        queueId: params.parse(request.params).id,
        ...hoursBody.parse(request.body),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.get('/api/inbox/queues/:id/holidays', { schema: { ...documentQuery(query), ...documentParams(params) } }, async (request) =>
    successResponse(
      await app.inbox.listHolidays(
        await readable(request),
        params.parse(request.params).id,
      ),
      request.id,
    ),
  );
  app.post('/api/inbox/queues/:id/holidays', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.createHoliday({
        ...(await writable(request, setupTarget)),
        queueId: params.parse(request.params).id,
        ...holidayBody.parse(request.body),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.patch('/api/inbox/holidays/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.updateHoliday({
        ...(await writable(request, setupTarget)),
        ...params.parse(request.params),
        ...holidayBody.partial().parse(request.body),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.delete('/api/inbox/holidays/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.deleteHoliday({
        ...(await writable(request, setupTarget)),
        ...params.parse(request.params),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.get('/api/inbox/labels', { schema: documentQuery(query) }, async (request) =>
    successResponse(
      await app.inbox.listLabels(await readable(request)),
      request.id,
    ),
  );
  app.post('/api/inbox/labels', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.createLabel({
        ...(await writable(request, inboxTarget('create'))),
        ...labelBody.parse(request.body),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.patch('/api/inbox/labels/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.updateLabel({
        ...(await writable(request, inboxTarget('edit'))),
        ...params.parse(request.params),
        ...labelBody.partial().parse(request.body),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.delete('/api/inbox/labels/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.deleteLabel({
        ...(await writable(request, inboxTarget('delete'))),
        ...params.parse(request.params),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.get('/api/inbox/macros', { schema: documentQuery(query) }, async (request) =>
    successResponse(
      await app.inbox.listMacros(await readable(request)),
      request.id,
    ),
  );
  app.post('/api/inbox/macros', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.createMacro({
        ...(await writable(request, inboxTarget('create'))),
        ...macroBody.parse(request.body),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.patch('/api/inbox/macros/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.updateMacro({
        ...(await writable(request, inboxTarget('edit'))),
        ...params.parse(request.params),
        ...macroBody.partial().extend({ active: z.boolean().optional() }).parse(request.body),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.delete('/api/inbox/macros/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    return successResponse(
      await app.inbox.deleteMacro({
        ...(await writable(request, inboxTarget('delete'))),
        ...params.parse(request.params),
        actorId: actor.id,
      }),
      request.id,
    );
  });
  app.get('/api/inbox/audit', { schema: documentQuery(auditQuery) }, async (request) => {
    const scope = await readable(request);
    const parsed = auditQuery.parse(request.query);
    const events = await app.inbox.listAudit(scope, {
      ...(parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
      ...(parsed.action ? { action: parsed.action } : {}),
      limit: parsed.limit,
    });
    const visible = await visibleConversations(request, scope);
    const ids = new Set(visible.conversations.map((item) => item.id));
    return successResponse(
      events
        .filter((item) => visible.all || (item.conversationId !== undefined && ids.has(item.conversationId)))
        // F7-B2: vínculo com venda, cobrança ou nota só pelo painel, que confere o acesso de cada um.
        .filter((item) => item.action !== 'conversation.link_created' && item.action !== 'conversation.link_removed')
        .map((item) => ({ ...item, createdAt: item.createdAt.toISOString() })),
      request.id,
    );
  });
  app.get('/api/inbox/conversations', { schema: documentQuery(query) }, async (request) => {
    const scope = await readable(request);
    const { conversations } = await visibleConversations(request, scope);
    // R-F7-55: o que está na fila sem motivo gravado diz o que espera.
    const waiting = (message: InboxMessage) => message.direction === 'outbound' && message.deliveryStatus === 'queued' && !message.reasonCode;
    const reasons = await omnichannelRepository.waitingReasons({ scope, now: new Date(), messageIds: conversations.flatMap((item) => item.messages.filter(waiting).map(({ id }: InboxMessage) => id)) });
    return successResponse(conversations.map((item) => viewConversation({
      ...item, messages: item.messages.map((message: InboxMessage) => (reasons.has(message.id) ? { ...message, reasonCode: reasons.get(message.id)! } : message)),
    })), request.id);
  });
  app.post('/api/inbox/conversations/:id/intelligence', mutation, async (request) => {
    const actor = requireAuthentication(request);
    const scope = await writable(request, inboxTarget('view'));
    const { id } = params.parse(request.params);
    await conversationFor(request, scope, id, 'view');
    const service = new InboxIntelligenceService(
      { search: (searchScope, searchQuery, domains) => searchWorkspaceContext(app, request, searchScope, searchQuery, domains) },
      { record: async (event) => app.inbox.recordAudit({
        ...event.scope, id: randomUUID(), conversationId: event.conversationId, actorId: event.actorId,
        action: 'sofia.intelligence_decision', metadata: {
          reasonCode: event.reasonCode, inputHash: event.inputHash, contextCount: event.contextCount,
        }, createdAt: new Date(),
      }) },
      app.log,
    );
    return successResponse(await service.analyze({ scope, conversationId: id, actorId: actor.id, ...intelligenceBody.parse(request.body) }), request.id);
  });
  app.get('/api/inbox/quality', { schema: documentQuery(query) }, async (request) => {
    const scope = await readable(request);
    const { conversations } = await visibleConversations(request, scope);
    const audits = await app.inbox.listAudit(scope, { limit: 500 });
    return successResponse(new InboxQualityService().report(qualitySamples(conversations, audits, new Date())), request.id);
  });
  app.post('/api/inbox/conversations/:id/surveys', mutation, async (request) => {
    const actor = requireAuthentication(request);
    const scope = await writable(request, inboxTarget('edit'));
    const { id } = params.parse(request.params);
    await conversationFor(request, scope, id, 'edit');
    const body = surveyBody.parse(request.body);
    const key = idempotency.parse(request.headers['idempotency-key']);
    const idempotencyHash = createHash('sha256').update(key).digest('hex');
    const existing = await app.inbox.findAuditByIdempotency(scope, id, 'quality.survey_submitted', idempotencyHash);
    if (existing) {
      if (existing.metadata.kind !== body.kind || existing.metadata.score !== body.score)
        throw new OmnichannelError('INBOX_SURVEY_IDEMPOTENCY_CONFLICT', 'Idempotency-Key was used with another survey.', 409);
      return successResponse({ submitted: true, duplicate: true }, request.id);
    }
    await app.inbox.recordAudit({ ...scope, id: randomUUID(), conversationId: id, actorId: actor.id,
      action: 'quality.survey_submitted', metadata: { kind: body.kind, score: body.score, idempotencyHash }, createdAt: new Date() });
    return successResponse({ submitted: true, duplicate: false }, request.id);
  });
  app.post('/api/inbox/conversations', mutation, async (request) => {
    const actor = requireAuthentication(request);
    const scope = await writable(request, inboxTarget('create'));
    const body = createBody.parse(request.body);
    return successResponse(
      viewConversation(
        await app.inbox.create({
          ...scope,
          queueId: body.queueId,
          customerName: body.customerName,
          channel: body.channel,
          ...(body.priority ? { priority: body.priority } : {}),
          ...(body.recipient ? { recipient: {
            externalId: body.recipient.externalId,
            displayName: body.customerName,
            ...(body.recipient.email ? { email: body.recipient.email } : {}),
            ...(body.recipient.phone ? { phone: body.recipient.phone } : {}),
          } } : {}),
          ...(body.providerConversationId ? { providerConversationId: body.providerConversationId } : {}),
          actorId: actor.id,
        }),
      ),
      request.id,
    );
  });
  app.patch('/api/inbox/conversations/:id', mutation, async (request) => {
    const actor = requireAuthentication(request);
    const scope = await writable(request, inboxTarget('edit'));
    const { id } = params.parse(request.params);
    const body = updateBody.parse(request.body);
    await conversationFor(request, scope, id, 'edit');
    return successResponse(
      viewConversation(
        await app.inbox.update({
          ...scope,
          id,
          expectedVersion: body.expectedVersion,
          ...(body.status ? { status: body.status } : {}),
          ...(body.priority ? { priority: body.priority } : {}),
          ...(body.assigneeActorId !== undefined ? { assigneeActorId: body.assigneeActorId } : {}),
          ...(body.unreadCount !== undefined ? { unreadCount: body.unreadCount } : {}),
          actorId: actor.id,
        }),
      ),
      request.id,
    );
  });
  // F0-D8c (DEC-52): reenvio EXPLÍCITO de uma mensagem com envio incerto. Cria uma NOVA mensagem
  // (nova linha na fila, novo Idempotency-Key obrigatório), audita `message.resent` com o id da
  // original e nunca reabre a linha incerta. Mesma permissão e escopo do envio normal.
  app.post('/api/inbox/conversations/:id/messages/:messageId/resend', mutation, async (request) => {
    const actor = requireAuthentication(request);
    const scope = await writable(request, inboxTarget('create'));
    const { id, messageId } = resendParams.parse(request.params);
    const conversation = await conversationFor(request, scope, id, 'create');
    if (conversation.channel === 'evolution') {
      const [health] = await app.omnichannel.providers.health(scope, ['evolution']);
      if (health?.state !== 'healthy') {
        throw new InboxError(
          'INBOX_CHANNEL_UNAVAILABLE',
          'WhatsApp desta empresa está desconectado. Reconecte a instância antes de reenviar.',
          409,
        );
      }
    }
    const message = await app.inbox.resendUncertainMessage({
      ...scope, conversationId: id, messageId, actorId: actor.id,
      idempotencyKey: idempotency.parse(request.headers['idempotency-key']),
    });
    void app.omnichannelOutbox.runOnce(scope).catch((error) => app.log.error({ event: 'omnichannel_outbox_run_failed', err: error, requestId: request.id }, 'Omnichannel outbox run failed'));
    return successResponse(viewMessage(message), request.id);
  });
  app.post('/api/inbox/conversations/:id/messages', mutation, async (request) => {
    const actor = requireAuthentication(request);
    const scope = await writable(request, inboxTarget('create'));
    const { id } = params.parse(request.params);
    const body = messageBody.parse(request.body);
    const conversation = await conversationFor(request, scope, id, 'create');
    if (body.direction === 'outbound') {
      if (conversation.channel === 'evolution') {
        const [health] = await app.omnichannel.providers.health(scope, ['evolution']);
        if (health?.state !== 'healthy') {
          throw new InboxError(
            'INBOX_CHANNEL_UNAVAILABLE',
            'WhatsApp desta empresa está desconectado. Reconecte a instância antes de enviar.',
            409,
          );
        }
      }
    }
    const key = idempotency.parse(request.headers['idempotency-key']);
    if (body.mediaAssetId) {
      const asset = await app.assets.get(scope, body.mediaAssetId);
      if (asset.status !== 'ready' || asset.purpose !== 'attachment')
        throw new InboxError('INBOX_MEDIA_ASSET_INVALID', 'Attachment is not ready for delivery.', 409);
    }
    const message = await app.inbox.addMessage({
          ...scope,
          body: body.body,
          direction: body.direction,
          kind: body.kind,
          ...(body.mediaAssetId ? { mediaAssetId: body.mediaAssetId } : {}),
          ...(body.mentions ? { mentions: body.mentions } : {}),
          ...(body.template ? { template: body.template } : {}),
          conversationId: id,
          idempotencyKey: key,
          actorId: actor.id,
        });
    if (body.direction === 'outbound')
      void app.omnichannelOutbox.runOnce(scope).catch((error) => app.log.error({ event: 'omnichannel_outbox_run_failed', err: error, requestId: request.id }, 'Omnichannel outbox run failed'));
    return successResponse(viewMessage(message), request.id);
  });
}

function pickLeaseStore(repository: OmnichannelOutboxLeaseStore): OmnichannelOutboxLeaseStore {
  return {
    claimOutbox: (input) => repository.claimOutbox(input),
    completeOutbox: (input) => repository.completeOutbox(input),
    renewOutbox: (input) => repository.renewOutbox(input),
    failClaimedOutbox: (input) => repository.failClaimedOutbox(input),
  };
}

const dispatchParams = z.object({ id: z.string().uuid() }).strict();
const EDGE_PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'x-real-ip'] as const;
const dispatchBody = z.object({ leaseToken: z.string().uuid() }).strict();

/**
 * F0-D8b (DEC-51): rota interna que o dz23-worker-omnichannel chama para enviar um
 * `outbound_send`. Só o serviço dz23-omnichannel-worker, com o token próprio
 * (OMNICHANNEL_WORKER_SERVICE_TOKEN), e esse serviço só alcança esta rota (allowlist no
 * plugin internal-auth). A rede é conferida quando há allowlist de IP/CIDR ou fora de
 * produção; em produção sem allowlist a borda (proxy) não publica /api/internal.
 * A resposta nunca traz conteúdo nem destinatário: só status e provider_message_id.
 */
function registerOutboxDispatchRoute(app: FastifyInstance, config: ConfigService) {
  const enforceNetwork = config.get('NODE_ENV') !== 'production'
    || config.get('INTERNAL_ROUTES_ALLOWED_IPS').length > 0
    || config.get('INTERNAL_ROUTES_ALLOWED_CIDRS').length > 0;
  const fail = (request: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string, details?: Record<string, unknown>) =>
    reply.code(status).send(errorResponse({ code, message, requestId: request.id, ...(details ? { details } : {}) }));
  // F0-D8c: defesa em profundidade. O worker chama a API direto pela rede interna
  // (http://dz23-api:3333), nunca pela borda; um pedido com cabeçalho de proxy veio pela borda
  // (Traefik) e é recusado, a menos que a confiança em proxy interno esteja ligada de propósito.
  const refuseEdgeHeaders = !config.get('INTERNAL_TRUST_PROXY_HEADERS');
  app.post(OMNICHANNEL_OUTBOX_DISPATCH_ROUTE, {
    preHandler: [async (request: FastifyRequest) => { if (enforceNetwork) requireInternalNetwork(request); }],
  }, async (request, reply) => {
    if (refuseEdgeHeaders && EDGE_PROXY_HEADERS.some((header) => request.headers[header] !== undefined)) {
      return fail(request, reply, 403, 'INTERNAL_ROUTE_EDGE_FORBIDDEN', 'Internal route is not reachable through the edge proxy.');
    }
    const service = request.isInternalService ? request.internalService : undefined;
    if (!service) return fail(request, reply, 401, 'INTERNAL_SERVICE_AUTH_REQUIRED', 'Internal service authentication is required.');
    if (service.serviceName !== OMNICHANNEL_WORKER_SERVICE_NAME) return fail(request, reply, 403, 'INTERNAL_SERVICE_NOT_ALLOWED', 'Internal service is not allowed.');
    const params = dispatchParams.safeParse(request.params);
    const body = dispatchBody.safeParse(request.body);
    if (!params.success || !body.success) return fail(request, reply, 400, 'OMNICHANNEL_OUTBOX_DISPATCH_INVALID', 'Outbox id and lease token must be UUIDs.');
    try {
      const result = await app.omnichannelDispatch.dispatch({ id: params.data.id, leaseToken: body.data.leaseToken });
      request.log.info({ event: 'omnichannel_outbox.dispatch', outboxId: params.data.id, outcome: result.status }, 'omnichannel outbox dispatched');
      if (result.status === 'already_sent' && !result.correlated) {
        request.log.warn({ event: 'omnichannel_outbox.already_sent_uncorrelated', outboxId: params.data.id }, 'already sent dispatch has no message to correlate');
      }
      return successResponse(result, request.id);
    } catch (error) {
      if (error instanceof OmnichannelError) {
        const reasonCode = (error as { reasonCode?: string }).reasonCode;
        request.log.warn({ event: 'omnichannel_outbox.dispatch_failed', outboxId: params.data.id, code: error.code, ...(reasonCode ? { reasonCode } : {}) }, 'omnichannel outbox dispatch failed');
        return fail(request, reply, error.statusCode, error.code, error.message, reasonCode ? { reasonCode } : undefined);
      }
      throw error;
    }
  });
}

function registerChannelProviders(app: FastifyInstance) {
  app.omnichannel.providers.register(new CallbackChannelProvider('web_chat', async () => ({ state: 'healthy' }), async (input) => ({ providerMessageId: `web:${input.idempotencyKey}`, status: 'accepted' })));
  for (const channelValue of ['meta_whatsapp', 'evolution'] as const) {
    app.omnichannel.providers.register(new CallbackChannelProvider(channelValue, async (scope) => {
      if (channelValue === 'meta_whatsapp') {
        const connection = (await app.integrationConnections.list(scope)).find((item) => item.providerId === 'meta_whatsapp');
        if (!connection) return { state: 'never_configured', reasonCode: 'META_WHATSAPP_NOT_CONFIGURED' };
        if (connection.status === 'error') return { state: 'degraded', reasonCode: connection.lastErrorCode ?? 'META_WHATSAPP_CONNECTION_ERROR' };
        return { state: connection.status === 'connected' ? 'healthy' : 'configured', lastSyncAt: new Date(connection.lastTestedAt) };
      }
      const observed = await app.evolutionTenantInstances.observeState(scope).catch(() => undefined);
      if (!observed?.exists) return { state: 'never_configured', reasonCode: 'EVOLUTION_NOT_CONFIGURED' };
      return observed.connected
        ? { state: 'healthy' }
        : { state: 'disconnected', reasonCode: `EVOLUTION_${observed.state.toUpperCase()}` };
    }, async (input) => {
      const recipient = input.recipient.phone ?? input.recipient.externalId;
      // F0-D8c (DEC-52): o erro diz se o provedor chegou a ser chamado. F0-D8d: só a exceção
      // MARCADA por sendWhatsAppForScope (fase anterior ao adaptador: configuração,
      // destinatário, mídia, instância de outra empresa) vira recusa/não tentado; qualquer outra
      // é resultado desconhecido. `skipped` também é antes da chamada HTTP. `failed` veio da
      // chamada: 4xx do provedor é recusa (não saiu), 429 é limite (não processou), o resto é
      // resultado desconhecido.
      let result: Awaited<ReturnType<typeof sendWhatsAppForScope>>;
      try {
        result = await sendWhatsAppForScope(app, {
          ...input.scope, actorId: 'omnichannel-outbox', requestId: input.idempotencyKey, idempotencyKey: input.idempotencyKey,
          to: recipient, text: input.body, provider: channelValue,
          ...(input.template ? { template: input.template } : {}), ...(input.confirm ? { confirm: input.confirm } : {}),
          ...(input.media?.externalId ? { mediaAssetId: input.media.externalId } : {}),
        });
      } catch (error) {
        const value = (error ?? {}) as { code?: unknown };
        const outcome = whatsAppSendExceptionOutcome(error);
        const code = typeof value.code === 'string' ? value.code : outcome === 'uncertain' ? 'CHANNEL_SEND_FAILED' : 'CHANNEL_SEND_NOT_ATTEMPTED';
        throw Object.assign(new OmnichannelError(code, outcome === 'uncertain'
          ? 'WhatsApp send failed with an unknown provider result.'
          : 'WhatsApp send was refused before calling the provider.', 502), { dispatchOutcome: outcome });
      }
      if (!result.messageId || result.status !== 'sent') {
        const reasonCode = result.reasonCode ?? 'CHANNEL_SEND_FAILED';
        throw Object.assign(new OmnichannelError(reasonCode, 'WhatsApp provider did not accept the message.', 502), { dispatchOutcome: result.outcome ?? whatsAppDispatchOutcome(result.status, reasonCode), ...(result.throttle ? { throttle: result.throttle } : {}) });
      }
      // A successful provider HTTP response only means that Evolution accepted
      // the request. Device delivery is established later by messages.update;
      // keep the canonical Inbox state honest until that receipt arrives.
      return { providerMessageId: result.messageId, status: 'accepted' };
    }));
  }
}

/**
 * F0-D8d: o que se sabe de uma EXCEÇÃO de sendWhatsAppForScope. Só a marcada como anterior ao
 * adaptador pode ser recusa (4xx) ou "não tentado"; qualquer outra é incerta (nunca libera
 * reenvio automático).
 */
export function whatsAppSendExceptionOutcome(error: unknown): 'not_attempted' | 'rejected' | 'uncertain' {
  if (!isWhatsAppSendNotStarted(error)) return 'uncertain';
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500 ? 'rejected' : 'not_attempted';
}

/** F0-D8c: o que se sabe de um envio de WhatsApp que não devolveu id do provedor. */
export function whatsAppDispatchOutcome(status: 'sent' | 'skipped' | 'failed', reasonCode: string): 'not_attempted' | 'rejected' | 'uncertain' {
  if (status === 'skipped') return 'not_attempted';
  const http = /_HTTP_(\d{3})$/u.exec(reasonCode)?.[1];
  if (http === '429') return 'not_attempted';
  if (http && http.startsWith('4') && http !== '408') return 'rejected';
  return 'uncertain';
}

function resolve(
  request: FastifyRequest,
  permission: 'workspace:data:read' | 'workspace:data:write',
) {
  const { companyId } = query.parse({
    companyId: (request.query as Record<string, unknown>)?.companyId,
  });
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}
function viewConversation(
  value: Awaited<ReturnType<InboxService['create']>> & { messages?: unknown[] },
) {
  return {
    ...value,
    createdAt: value.createdAt.toISOString(),
    updatedAt: value.updatedAt.toISOString(),
    ...(value.firstResponseDueAt
      ? { firstResponseDueAt: value.firstResponseDueAt.toISOString() }
      : {}),
    ...(value.resolutionDueAt ? { resolutionDueAt: value.resolutionDueAt.toISOString() } : {}),
    ...(value.firstRespondedAt ? { firstRespondedAt: value.firstRespondedAt.toISOString() } : {}),
    ...(value.resolvedAt ? { resolvedAt: value.resolvedAt.toISOString() } : {}),
    ...(value.messages
      ? {
          messages: value.messages.map((item) =>
            viewMessage(item as Awaited<ReturnType<InboxService['addMessage']>>),
          ),
        }
      : {}),
  };
}
function viewMessage(value: Awaited<ReturnType<InboxService['addMessage']>>) {
  // F7-B1: o motivo e o rótulo vão prontos, em português; o código interno, quem iniciou e as variáveis do modelo não saem.
  const { reasonCode, initiative: _initiative, template, ...rest } = value;
  const code = value.deliveryStatus === 'uncertain' ? 'OMNICHANNEL_DISPATCH_UNCERTAIN' : value.deliveryStatus === 'failed' ? reasonCode ?? 'CHANNEL_DELIVERY_FAILED' : value.deliveryStatus === 'queued' ? reasonCode : undefined;
  const reason = value.direction === 'outbound' ? outboundReason(code) : undefined;
  return {
    ...rest, createdAt: value.createdAt.toISOString(),
    ...(template ? { template: { name: template.name, language: template.language } } : {}),
    ...(value.direction === 'outbound' ? { deliveryLabel: deliveryLabel(value.deliveryStatus) } : {}),
    ...(reason ? { reason } : {}),
  };
}
function registerPolicies(app: FastifyInstance) {
  const read = [
    '/api/inbox/channels/health',
    '/api/inbox/queues',
    '/api/inbox/teams',
    '/api/inbox/members',
    '/api/inbox/queues/:id/business-hours',
    '/api/inbox/queues/:id/holidays',
    '/api/inbox/labels',
    '/api/inbox/macros',
    '/api/inbox/audit',
    '/api/inbox/conversations',
    '/api/inbox/quality',
  ];
  const write: Array<[string, string]> = [
    ['POST', '/api/inbox/channels/:channel/ingest'],
    ['POST', '/api/inbox/outbox/run'],
    ['POST', '/api/inbox/queues'],
    ['PATCH', '/api/inbox/queues/:id'],
    ['DELETE', '/api/inbox/queues/:id'],
    ['POST', '/api/inbox/teams'],
    ['PATCH', '/api/inbox/teams/:id'],
    ['DELETE', '/api/inbox/teams/:id'],
    ['PUT', '/api/inbox/members'],
    ['DELETE', '/api/inbox/members/:id'],
    ['PUT', '/api/inbox/queues/:id/business-hours'],
    ['POST', '/api/inbox/queues/:id/holidays'],
    ['PATCH', '/api/inbox/holidays/:id'],
    ['DELETE', '/api/inbox/holidays/:id'],
    ['POST', '/api/inbox/labels'],
    ['PATCH', '/api/inbox/labels/:id'],
    ['DELETE', '/api/inbox/labels/:id'],
    ['POST', '/api/inbox/macros'],
    ['PATCH', '/api/inbox/macros/:id'],
    ['DELETE', '/api/inbox/macros/:id'],
    ['POST', '/api/inbox/conversations'],
    ['PATCH', '/api/inbox/conversations/:id'],
    ['POST', '/api/inbox/conversations/:id/messages'],
    ['POST', '/api/inbox/conversations/:id/messages/:messageId/resend'],
    ['POST', '/api/inbox/conversations/:id/intelligence'],
    ['POST', '/api/inbox/conversations/:id/surveys'],
  ];
  for (const path of read)
    app.routePolicyRegistry.register(policy('GET', path, 'workspace:data:read'));
  for (const [method, path] of write)
    app.routePolicyRegistry.register(policy(method, path, 'workspace:data:write'));
}

/** `now`: lido uma vez na rota, igual para todas as conversas da resposta. */
export function qualitySamples(
  conversations: Awaited<ReturnType<InboxService['list']>>,
  audits: Awaited<ReturnType<InboxService['listAudit']>>,
  now: Date,
): InboxQualitySample[] {
  return conversations.map((conversation) => {
    const events = audits.filter((event) => event.conversationId === conversation.id);
    const surveyEvent = events.find((event) => event.action === 'quality.survey_submitted');
    const survey = surveyEvent && (surveyEvent.metadata.kind === 'csat' || surveyEvent.metadata.kind === 'nps') && typeof surveyEvent.metadata.score === 'number'
      ? { kind: surveyEvent.metadata.kind as 'csat' | 'nps', score: surveyEvent.metadata.score, submittedAt: surveyEvent.createdAt }
      : undefined;
    const resolutionEvent = events.find((event) => event.action === 'conversation.updated' && event.metadata.toStatus === 'resolved');
    const late = (due: Date | undefined, done: Date | undefined) => Boolean(due && (done ?? now) > due);
    const slaBreached = late(conversation.firstResponseDueAt, conversation.firstRespondedAt) || late(conversation.resolutionDueAt, conversation.resolvedAt);
    return {
      channel: conversation.channel, queueId: conversation.queueId,
      ...(conversation.assigneeActorId ? { agentId: conversation.assigneeActorId } : {}),
      ...(resolutionEvent ? { resolvedBy: /sofia/iu.test(resolutionEvent.actorId) ? 'sofia' as const : 'human' as const } : {}),
      createdAt: conversation.createdAt,
      ...(conversation.firstRespondedAt ? { firstRespondedAt: conversation.firstRespondedAt } : {}),
      ...(conversation.resolvedAt ? { resolvedAt: conversation.resolvedAt } : {}),
      slaBreached,
      reopened: events.some((event) => event.metadata.fromStatus === 'resolved' && event.metadata.toStatus !== 'resolved'),
      transferred: events.some((event) => event.metadata.fromAssigneeActorId && event.metadata.toAssigneeActorId && event.metadata.fromAssigneeActorId !== event.metadata.toAssigneeActorId),
      ...(survey ? { survey } : {}),
    };
  });
}

/**
 * Registros da empresa que dão contexto à análise da conversa. F1-FIX3 item 7 (risco 2): só os que o
 * perfil de quem pede pode ver (filterByAccess, falha fechada); a contagem do contexto sai da
 * mesma lista filtrada.
 * F2-I2: o domínio `sales` lê clientes de `parties` e oportunidades do funil (domínio novo), nunca
 * `workspace_records` (contacts/deals), com a regra das telas ("só os seus", CPF só para quem edita).
 * F3-C4: o domínio `finance` lê os títulos do RAZÃO com a visibilidade da API de títulos (B5), nunca o
 * financeiro antigo de `workspace_records`.
 */
export async function searchWorkspaceContext(
  app: FastifyInstance,
  request: FastifyRequest,
  scope: { tenantId: string; companyId: string },
  searchQuery: string,
  domains: readonly string[],
  commercialReaders?: CommercialContextReaders,
  financeReaders?: FinanceReadBackend<unknown>,
) {
  const map = {
    finance: ['financial-documents'], fiscal: ['financial-documents'],
    operations: ['tasks', 'projects'],
  } as const;
  const domain = domains[0] ?? 'unknown';
  const commercial = domains.includes('sales') ? await salesContext() : [];
  const finance = domains.includes('finance') ? await financeContext() : [];
  async function financeContext() {
    // Sem controle de acesso na requisição (ou falha ao obtê-lo): nada (falha fechada).
    const service = request.server?.access;
    if (!service) return [];
    const access = await service.forRequest(request);
    const backend = financeReaders ?? financeReadBackendOf(app);
    const rows = await backend.transaction(scope, (tx) => listVisibleTitles(backend, tx, scope, {
      actorId: requireAuthentication(request).id, access, filter: { q: searchQuery.slice(0, 200) }, limit: 5,
    }));
    const seen = new Set<string>();
    return rows.filter((row) => !seen.has(row.documentId) && seen.add(row.documentId))
      .map((row) => ({ domain, recordId: row.documentId, label: (row.partyName ? `${row.description} · ${row.partyName}` : row.description).slice(0, 200) }));
  }
  async function salesContext() {
    // Sem controle de acesso na requisição (ou falha ao obtê-lo): nada (falha fechada).
    const service = request.server?.access;
    if (!service) return [];
    const access = await service.forRequest(request);
    const items = await searchCommercialContext(commercialReaders ?? postgresCommercialContextReaders(app.database), {
      scope, actorId: requireAuthentication(request).id, access,
      kinds: ['customers', 'opportunities'], query: searchQuery, limit: 5,
    });
    return items.map((item) => ({ domain, recordId: item.id, label: item.label.slice(0, 200) }));
  }
  const resources = domains.flatMap((entry) => map[entry as keyof typeof map] ?? []);
  const rows = await Promise.all(resources.map(async (resource) => {
    const result = await app.workspaceRecords.list({ ...scope, resource, q: searchQuery, page: 1, pageSize: 5 });
    return { domain, resource, items: await filterByAccess(request, resource, result.items) };
  }));
  return [...commercial, ...finance, ...rows.flatMap(({ domain: rowDomain, resource, items }) => items.map((item) => ({
    domain: rowDomain, recordId: String(item.id ?? ''), label: String(item.name ?? item.title ?? item.description ?? resource).slice(0, 200),
  })))].filter((item) => item.recordId).slice(0, 10);
}
function policy(
  method: string,
  path: string,
  permission: 'workspace:data:read' | 'workspace:data:write',
): ProtectedRoutePolicy {
  return {
    method,
    path,
    mode: 'permission',
    description: 'Canonical tenant/company-scoped Inbox operation.',
    permission: {
      permission,
      context: (request) => {
        const membership = request.membershipContext;
        const companyId =
          membership?.companyId ??
          (membership?.allowedCompanyIds.length === 1
            ? membership.allowedCompanyIds[0]
            : undefined);
        return {
          tenantId: membership?.tenantId ?? '',
          ...(companyId ? { companyId } : {}),
          scope: 'company',
        };
      },
    },
  };
}
