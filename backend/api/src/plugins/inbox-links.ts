/**
 * F7-B2 (REQ-F7-005, 014 e 056): da conversa ao negócio.
 *
 *   GET  /api/inbox/v2/conversations                        ?cursor&limit&status&channel&queueId&priority&assignee    inbox: view
 *   GET  /api/inbox/v2/conversations/:id/panel                 cadastro, negócios e ações, cada bloco com o acesso da fonte   inbox: view
 *   POST /api/inbox/v2/conversations/:id/contact/confirm       { partyId } uma das sugestões        inbox: edit + customers ou suppliers: view
 *   POST /api/inbox/v2/conversations/:id/contact/link          { partyId } qualquer cadastro visível   idem
 *   POST /api/inbox/v2/conversations/:id/contact/refuse        recusa a sugestão ou desliga o cadastro   idem
 *   PUT  /api/inbox/v2/conversations/:id/chosen-opportunity    { opportunityId } ou { opportunityId: null }   inbox: edit + sales: view
 *   POST /api/inbox/v2/conversations/:id/actions/opportunity   inbox: view + sales: create
 *   POST /api/inbox/v2/conversations/:id/actions/quote|sale    inbox: view + sales: create
 *   POST /api/inbox/v2/conversations/:id/actions/charge        inbox: view + charges: create
 *   POST /api/inbox/v2/conversations/:id/actions/invoice-preview|invoice   inbox: view + fiscal: create
 *   GET  /api/inbox/v2/conversations/:id/assignees                 quem pode receber a conversa agora   inbox: view
 *   GET  /api/inbox/v2/attendants                                  pessoas da empresa que podem atender, para o cadastro da fila   settings: edit
 *   GET  /api/inbox/queues/:id/response-time                inbox: view
 *   PUT  /api/inbox/queues/:id/response-time                { minutes } ou { minutes: null }      settings: edit
 *
 * Tudo é conferido antes do corpo: sessão, empresa, os dois acessos e, na escrita, a licença. As ações pedem o cabeçalho
 * `Idempotency-Key` com a chave que o painel entregou para aquele botão. Conversa de outra empresa → 404 igual ao da inexistente.
 *
 * Junção: `app.ts` chama depois de `registerPublicInboxRoutes`, com as MESMAS portas de vendas, funil, cobranças e notas.
 */
import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage, canViewAllOf, requireAccess, requireAnyAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { requireValidLicense } from '../billing/index.js';
import { successResponse } from '../core/responses.js';
import { CrmService, drizzleCrmStore, postgresCrmLookups, salesQuoteGateway } from '../crm/crm.service.js';
import { CrmApiError } from '../crm/crm.types.js';
import { financeReadBackendOf, listVisibleTitles } from '../finance/finance-read-backend.js';
import { ConversationActionsService } from '../inbox/links/conversation-actions.service.js';
import { PostgresConversationListRepository } from '../inbox/links/conversation-list.repository.js';
import { CustomerPanelService } from '../inbox/links/customer-panel.service.js';
import { LinksService, PostgresLinksStore } from '../inbox/links/index.js';
import { InboxError } from '../inbox/inbox.types.js';
import { ChargesService } from '../payments/charges/index.js';
import { createOpportunityBodySchema } from '../routes/crm/crm.schemas.js';
import { createSalesDocumentBodySchema } from '../routes/sales/sales.schemas.js';
import { NoopInventoryPort } from '../sales/noop-inventory.port.js';
import { canApproveSales, decideSalesRecord, salesFinanceScopes } from '../sales/sales-access.js';
import { salesCostVisible, salesDocumentForViewer } from '../sales/sales-cost-visibility.js';
import { SalesService, postgresSalesLookups, postgresSalesStore, salesDocumentNotFound } from '../sales/sales.service.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentBody, documentQuery, semFiltros, documentParams } from './openapi-request-body.js';
import { chargeVisibility } from './payments-charges.js';
import { createSalesFiscalService } from './sales-fiscal.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/index.js';
import type { CrmStore } from '../crm/crm.service.js';
import type { InboxScope } from '../inbox/inbox.types.js';
import type { ActionContexts, ActionInput, ActionResult, ConversationActionsDependencies } from '../inbox/links/conversation-actions.service.js';
import type { ConversationListFilter, ConversationListRepository } from '../inbox/links/conversation-list.repository.js';
import type { CustomerPanelDependencies } from '../inbox/links/customer-panel.service.js';
import type { LinkContext, LinksStore } from '../inbox/links/index.js';
import type { ChargeContext } from '../payments/charges/index.js';
import type { SalesContext, SalesServiceOptions, SalesStore } from '../sales/sales.service.js';
import type { CrmPluginDependencies } from './crm.js';
import type { SalesPluginDependencies } from './sales.js';
import type { SalesFiscalIssuanceParts } from './sales-fiscal.js';

export type InboxLinksPluginDependencies = {
  sales: SalesPluginDependencies;
  crm?: Pick<CrmPluginDependencies, 'store' | 'lookups'>;
  /** As peças e a regra de acesso de `payments-charges.ts`: nada se repete aqui. */
  charges: { options(): ConversationActionsDependencies<unknown>['charges']; authorize(actorId: string, access: EffectiveAccess): ChargeContext['authorize'] };
  /** As peças e o "só os seus" de `sales-fiscal.ts`. */
  fiscal: { parts: SalesFiscalIssuanceParts; ownOnly(request: FastifyRequest, action: AccessAction): Promise<boolean> };
  store?: LinksStore<unknown>;
  conversations?: ConversationListRepository;
  titles?: CustomerPanelDependencies<unknown>['titles'];
  installmentParty?: ConversationActionsDependencies<unknown>['installmentParty'];
  audit?: AuditSink;
  now?: () => Date;
};

const uuid = z.string().uuid();
const idParams = z.object({ id: uuid });
const actionKeyHeader = z.string({ message: 'Envie o cabeçalho Idempotency-Key com a chave do painel.' }).trim().regex(/^[\w-]{16,64}$/u, 'Idempotency-Key: use a chave do painel.');
const listQuery = z.object({
  cursor: z.string().max(600).optional(), limit: z.coerce.number().int().min(1).max(100).default(50),
  status: z.enum(['open', 'pending', 'assigned', 'resolved']).optional(), channel: z.enum(['meta_whatsapp', 'evolution', 'web_chat']).optional(),
  queueId: uuid.optional(), priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(), assignee: z.string().trim().min(1).max(200).optional(),
}).strict();
const partyBody = z.object({ partyId: uuid }).strict();
const chosenOpportunityBody = z.object({ opportunityId: uuid.nullable() }).strict();
const emptyBody = z.object({}).strict().nullish();
// O servidor põe o cliente (o cadastro ligado), o tipo e a chave: mandar um deles é erro, não é ignorado.
const saleBody = createSalesDocumentBodySchema.omit({ kind: true, idempotencyKey: true, partyId: true });
const opportunityBody = createOpportunityBodySchema.omit({ idempotencyKey: true, partyId: true });
const chargeBody = z.object({ installmentId: uuid, kind: z.enum(['boleto_pix', 'pix', 'cartao_link', 'pix_automatico']), maxInstallments: z.number().int().optional() }).strict();
const previewBody = z.object({ saleId: uuid, type: z.enum(['nfe', 'nfce', 'nfse', 'nfse_nacional']), establishmentId: uuid.optional() }).strict();
const invoiceBody = previewBody.extend({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: 64 caracteres hexadecimais da prévia.') }).strict();
/** Os corpos que as rotas conferem, para as fichas (`function-catalog/entries/fiscal-issue.ts`). */
export { invoiceBody as conversationInvoiceBody, previewBody as conversationInvoicePreviewBody };
const responseTimeBody = z.object({ minutes: z.number().int().min(1).max(10_080).nullable() }).strict();

const docs = (summary: string, description: string, body?: z.ZodType) => ({ tags: ['Atendimento'], security: [{ bearerAuth: [] }], summary, description, ...(body ? documentBody(body) : {}) });
const write = { rateLimit: { max: 60, timeWindow: '1 minute' } };

type Session = { scope: InboxScope; actorId: string };

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: actor.id };
}

export async function registerInboxLinksRoutes(app: FastifyInstance, dependencies: InboxLinksPluginDependencies): Promise<void> {
  const sink = dependencies.audit ?? auditSinkOf(app);
  const { charges, fiscal } = dependencies;
  const now = dependencies.now ? { now: dependencies.now } : {};
  let built: ReturnType<typeof build> | undefined;
  const services = () => (built ??= build());

  function build() {
    const store = dependencies.store ?? (new PostgresLinksStore(app.database) as LinksStore<unknown>);
    const sales: SalesServiceOptions<unknown> = {
      store: dependencies.sales.store ?? (postgresSalesStore(app.database) as SalesStore<unknown>), lookups: dependencies.sales.lookups ?? postgresSalesLookups(app.database),
      receivables: dependencies.sales.receivables, commissions: dependencies.sales.commissions, inventory: dependencies.sales.inventory ?? new NoopInventoryPort(),
      ...(dependencies.sales.today ? { today: dependencies.sales.today } : {}),
    };
    const crm = { store: dependencies.crm?.store ?? (drizzleCrmStore(app.database) as CrmStore<unknown>), lookups: dependencies.crm?.lookups ?? postgresCrmLookups(app.database) };
    const chargeOptions = charges.options();
    const keySecret = app.config.get('JWT_SECRET');
    const links = new LinksService(store, now);
    return {
      links,
      actions: new ConversationActionsService<unknown>({
        store, keySecret, ...now, sales, crm, charges: chargeOptions, installmentParty: dependencies.installmentParty ?? installmentPartyOf(app),
        fiscal: { backend: fiscal.parts.backend, serviceFor: (backend) => createSalesFiscalService(app, { ...fiscal.parts, backend }) },
      }),
      panel: new CustomerPanelService<unknown>({
        store, links, keySecret, ...now, titles: dependencies.titles ?? titlesOf(app), sales: sales.store.repository, invoices: fiscal.parts.backend,
        crm: new CrmService<unknown>({ ...crm, quotes: salesQuoteGateway(new SalesService(sales), sales.store.repository) }), charges: new ChargesService<unknown>(chargeOptions),
      }),
      conversations: dependencies.conversations ?? new PostgresConversationListRepository(app.database, dependencies.now),
    };
  }

  const guard = (target: [AccessResource, AccessAction], options: { parties?: boolean; license?: boolean; also?: [AccessResource, AccessAction] } = {}) => async (request: FastifyRequest): Promise<void> => {
    const writing = target[1] !== 'view';
    const { scope } = sessionOf(request, writing ? 'workspace:data:write' : 'workspace:data:read');
    if (target[0] !== 'settings') await requireAccess(request, { resource: 'inbox', action: 'view' });
    await requireAccess(request, { resource: target[0], action: target[1] });
    if (options.also) await requireAccess(request, { resource: options.also[0], action: options.also[1] });
    if (options.parties) await requireAnyAccess(request, [{ resource: 'customers', action: 'view' }, { resource: 'suppliers', action: 'view' }]);
    if (writing && options.license !== false) await requireValidLicense(app.billing.licenses, scope);
  };

  const linkContext = async (request: FastifyRequest, session: Session): Promise<LinkContext> => {
    const access = await app.access.forRequest(request);
    // Lista vazia = só o que não tem unidade. Só o dono vê todas.
    return { ...session, access, businessUnitIds: access.isOwner === true ? 'all' : request.authContext?.businessUnitIds ?? [] };
  };

  const contexts = async (request: FastifyRequest, action: AccessAction): Promise<ActionContexts> => {
    const session = sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    const links = await linkContext(request, session);
    const { scope, actorId } = session;
    const { access } = links;
    const audited = () => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      return sink;
    };
    const hook = auditHook(request, sink);
    const sales: SalesContext = {
      scope, actorId, canApprove: canApproveSales(actorId, access), financeScopes: salesFinanceScopes(access),
      audit: async (event, tx) => recordAuditMaybeInForeignTransaction(audited(), request, event, tx),
      authorize: (ownerId, wanted) => {
        const decision = decideSalesRecord(actorId, access, ownerId, wanted);
        if (decision.allowed) return;
        if (wanted !== 'create' && !decideSalesRecord(actorId, access, ownerId, 'view').allowed) throw salesDocumentNotFound();
        throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'sales', action: wanted }));
      },
    };
    return {
      links, sales,
      crm: {
        scope, actorId, sales, audit: sales.audit,
        authorize: (ownerId, wanted) => {
          const decision = decideAccess(actorId, access, { resource: 'sales', action: wanted, record: { ownerId } });
          if (decision.allowed) return;
          if (wanted === 'view') throw new CrmApiError('OPPORTUNITY_NOT_FOUND');
          throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'sales', action: wanted }));
        },
      },
      charge: {
        actorId, authorize: charges.authorize(actorId, access),
        audit: async (event, tx) => { audited(); await hook([event], tx as Parameters<typeof hook>[1]); },
      },
      fiscal: {
        ...scope, actorId, actorKind: 'pessoa', requestId: request.id, ownOnly: await fiscal.ownOnly(request, action),
        audit: async (event, tx) => { audited(); await hook([event], tx as Parameters<typeof hook>[1]); },
      },
    };
  };

  const idOf = (request: FastifyRequest) => idParams.parse(request.params).id.toLowerCase();

  app.get('/api/inbox/v2/conversations', { preValidation: guard(['inbox', 'view']), schema: { ...docs('Conversas por página',
    'Da atividade mais nova para a mais antiga. Filtros: status, channel, queueId, priority, assignee (id, "me" ou "none"). limit até 100; nextCursor nulo na última página. Mensagem que chega durante a leitura não repete nem pula conversa. '
    + 'firstResponseLate e resolutionLate são nulos quando a conversa não tem prazo.'), ...documentQuery(listQuery) } }, async (request) => {
    const { scope, actorId } = sessionOf(request, 'workspace:data:read');
    const { cursor, limit, assignee, ...query } = listQuery.parse(request.query ?? {});
    const filter: ConversationListFilter = { ...exact(query), ...(assignee ? { assigneeActorId: assignee === 'none' ? null : assignee === 'me' ? actorId : assignee } : {}) };
    const all = await canViewAllOf(request, 'inbox');
    return successResponse(await services().conversations.page(scope, { filter, limit, ...(all ? {} : { ownerId: actorId }), ...(cursor ? { cursor } : {}) }), request.id);
  });

  app.get('/api/inbox/v2/conversations/:id/panel', { preValidation: guard(['inbox', 'view']), schema: { ...docs('Painel do cliente',
    'Cadastro ligado (ou sugestões), oportunidades, vendas, cobranças, parcelas cobráveis e notas. Bloco sem acesso à fonte vem só { restricted: true }. actions traz, para cada botão permitido, a chave que vai em Idempotency-Key.'), ...semFiltros(), ...documentParams(idParams) } }, async (request) => {
    const id = idOf(request);
    const ctx = await contexts(request, 'view');
    return successResponse(await services().panel.panel(ctx, { charges: chargeVisibility(ctx.links.actorId, ctx.links.access), invoicesOwnOnly: ctx.fiscal.ownOnly }, id), request.id);
  });

  app.get('/api/inbox/v2/conversations/:id/assignees', { preValidation: guard(['inbox', 'view']), schema: { ...docs('Quem pode receber a conversa',
    'Só id e nome de quem trabalha na empresa e pode atender esta conversa agora. Conversa de outra empresa → 404 igual ao da inexistente.'), ...semFiltros(), ...documentParams(idParams) } }, async (request) => {
    const { scope, actorId } = sessionOf(request, 'workspace:data:read');
    const conversation = await app.inbox.findConversation(scope, idOf(request));
    const record = conversation.assigneeActorId ? { ownerId: conversation.assigneeActorId } : {};
    if (!decideAccess(actorId, await app.access.forRequest(request), { resource: 'inbox', action: 'view', record }).allowed)
      throw new InboxError('INBOX_CONVERSATION_NOT_FOUND', 'Conversa não encontrada.', 404);
    return successResponse(await app.inbox.listAssignees(scope, conversation.queueId), request.id);
  });

  // Só lê: assinatura vencida não esconde a lista (a gravação, em PUT /api/inbox/members, continua exigindo).
  app.get('/api/inbox/v2/attendants', { preValidation: guard(['settings', 'edit'], { license: false }), schema: { ...docs('Pessoas que podem atender',
    'Só id e nome de quem trabalha na empresa e pode ver e mexer nas conversas. É quem pode entrar numa fila (PUT /api/inbox/members).'), ...semFiltros() } }, async (request) =>
    successResponse(await app.inbox.listAttendants(sessionOf(request, 'workspace:data:write').scope), request.id));

  for (const [path, summary] of [['confirm', 'Confirma o cadastro sugerido'], ['link', 'Liga o contato a um cadastro']] as const) {
    app.post(`/api/inbox/v2/conversations/:id/contact/${path}`, { preValidation: guard(['inbox', 'edit'], { parties: true }), config: write, schema: docs(summary, 'Corpo { partyId }. Negócio já feito não muda de cliente.', partyBody) }, async (request) => {
      const ctx = await linkContext(request, sessionOf(request, 'workspace:data:write'));
      return successResponse({ contact: await services().actions.setContact(ctx, idOf(request), path, partyBody.parse(request.body).partyId) }, request.id);
    });
  }

  app.post('/api/inbox/v2/conversations/:id/contact/refuse', { preValidation: guard(['inbox', 'edit'], { parties: true }), config: write, schema: docs('Recusa a sugestão ou desliga o cadastro',
    'Sem corpo. O contato não é ligado de novo sozinho. Negócio já feito continua com o cliente dele.') }, async (request) => {
    const ctx = await linkContext(request, sessionOf(request, 'workspace:data:write'));
    emptyBody.parse(request.body);
    return successResponse({ contact: await services().actions.refuseContact(ctx, idOf(request)) }, request.id);
  });

  app.put('/api/inbox/v2/conversations/:id/chosen-opportunity', { preValidation: guard(['inbox', 'edit'], { also: ['sales', 'view'] }), config: write, schema: docs('Escolhe a oportunidade da conversa',
    'Corpo { opportunityId }: uma oportunidade que já existe, ou null para tirar. É uma por conversa: escolher troca. O colega vê no painel.', chosenOpportunityBody) }, async (request) => {
    const ctx = await linkContext(request, sessionOf(request, 'workspace:data:write'));
    return successResponse(await services().links.chooseOpportunity(ctx, { conversationId: idOf(request), ...chosenOpportunityBody.parse(request.body) }), request.id);
  });

  const action = <B extends object, R>(path: string, resource: AccessResource, summary: string, description: string, body: z.ZodType<B>,
    run: (ctx: ActionContexts, input: ActionInput<Exact<B>>) => Promise<ActionResult<R>>, view: (result: R, ctx: ActionContexts) => unknown) => {
    app.post(`/api/inbox/v2/conversations/:id/actions/${path}`, { preValidation: guard([resource, 'create']), config: write, schema: docs(summary,
      `${description} Cabeçalho Idempotency-Key: a chave deste botão no painel. O registro e o vínculo com a conversa são gravados juntos; repetir a chave devolve o mesmo registro (200).`, body) },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const conversationId = idOf(request);
      const key = actionKeyHeader.parse(request.headers['idempotency-key']);
      const input = { conversationId, key, body: exact(body.parse(request.body)) };
      const ctx = await contexts(request, 'create');
      const { result, replayed } = await run(ctx, input);
      return reply.code(replayed ? 200 : 201).send(successResponse({ record: view(result, ctx), replayed }, request.id));
    });
  };
  const withoutHiddenCost = <T extends object>(document: T, ctx: ActionContexts) => salesDocumentForViewer(document, salesCostVisible(ctx.links.access));

  action('opportunity', 'sales', 'Cria a oportunidade', 'O corpo da oportunidade do funil, sem cliente. Pode nascer antes de confirmar o cadastro.', opportunityBody,
    (ctx, input) => services().actions.opportunity(ctx, input), (result) => result);
  action('quote', 'sales', 'Cria o orçamento', 'O corpo do orçamento, sem cliente: vale o cadastro ligado à conversa.', saleBody,
    (ctx, input) => services().actions.quote(ctx, input as Parameters<ConversationActionsService<unknown>['quote']>[1]), withoutHiddenCost);
  action('sale', 'sales', 'Cria a venda', 'O corpo da venda, sem cliente: vale o cadastro ligado à conversa. Contato só sugerido → 409 INBOX_ACTION_NEEDS_CONTACT.', saleBody,
    (ctx, input) => services().actions.sale(ctx, input as Parameters<ConversationActionsService<unknown>['sale']>[1]), withoutHiddenCost);
  action('charge', 'charges', 'Gera a cobrança', 'Corpo { installmentId, kind, maxInstallments? }. Só parcela do cadastro ligado.', chargeBody,
    (ctx, input) => services().actions.charge(ctx, input), (result) => result);
  action('invoice', 'fiscal', 'Emite a nota da venda', 'Corpo { saleId, type, previewHash, establishmentId? }, com o previewHash da prévia. Só venda do cadastro ligado.', invoiceBody,
    (ctx, input) => services().actions.invoice(ctx, input), (result) => result);

  app.post('/api/inbox/v2/conversations/:id/actions/invoice-preview', { preValidation: guard(['fiscal', 'create'], { license: false }), config: write, schema: docs('Prévia da nota da venda',
    'Corpo { saleId, type, establishmentId? }. A mesma prévia da venda; nada é gravado.', previewBody) }, async (request) => {
    const conversationId = idOf(request);
    const body = exact(previewBody.parse(request.body));
    return successResponse(await services().actions.invoicePreview(await contexts(request, 'create'), { conversationId, body }), request.id);
  });

  const queueNotFound = () => new InboxError('INBOX_QUEUE_NOT_FOUND', 'Fila não encontrada.', 404);
  app.get('/api/inbox/queues/:id/response-time', { preValidation: guard(['inbox', 'view']), schema: { ...docs('Tempo de primeira resposta da fila', 'Minutos de atendimento, no fuso da empresa. minutes nulo = a fila não tem prazo.'), ...semFiltros(), ...documentParams(idParams) } }, async (request) => {
    const found = await services().conversations.responseTime(sessionOf(request, 'workspace:data:read').scope, idOf(request));
    if (!found) throw queueNotFound();
    return successResponse(found, request.id);
  });
  app.put('/api/inbox/queues/:id/response-time', { preValidation: guard(['settings', 'edit']), config: write, schema: docs('Define o tempo de primeira resposta da fila',
    'Corpo { minutes } de 1 a 10080, ou { minutes: null } para não ter prazo. Vale para as conversas que começarem ou reabrirem depois.', responseTimeBody) }, async (request) => {
    const { scope, actorId } = sessionOf(request, 'workspace:data:write');
    const saved = await services().conversations.setResponseTime(scope, idOf(request), responseTimeBody.parse(request.body).minutes, actorId);
    if (!saved) throw queueNotFound();
    return successResponse(saved, request.id);
  });
}

/** O cliente do título da parcela, no razão. */
function installmentPartyOf(app: FastifyInstance): ConversationActionsDependencies<unknown>['installmentParty'] {
  return (scope, installmentId) => {
    const { ledger, transaction } = financeReadBackendOf(app);
    return transaction(scope, async (tx) => {
      const [installment] = await ledger.readInstallments(tx, scope, [installmentId]);
      return installment ? (await ledger.findDocument(tx, scope, installment.documentId))?.document.partyId ?? null : null;
    });
  };
}

function titlesOf(app: FastifyInstance): CustomerPanelDependencies<unknown>['titles'] {
  return (who, partyId, limit) => {
    const backend = financeReadBackendOf(app);
    return backend.transaction(who.scope, async (tx) => {
      const read = (status: 'aberta' | 'parcial') => listVisibleTitles(backend, tx, who.scope, { actorId: who.actorId, access: who.access, filter: { partyId, status }, directions: ['receber'], limit });
      const open = await read('aberta');
      return [...open, ...await read('parcial')].sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0)).slice(0, limit);
    });
  };
}

type Exact<T> = { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> } & { [K in keyof T as undefined extends T[K] ? never : K]: T[K] };
/** Sem as chaves `undefined` que o zod deixa. */
function exact<T extends object>(value: T): Exact<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Exact<T>;
}
