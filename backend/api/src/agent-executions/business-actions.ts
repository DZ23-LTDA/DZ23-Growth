import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import { formatBRL } from '../../../shared/src/money.js';
import { decideAccess } from '../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../access-control/require-access.js';
import { AuditWriteError, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { auditedRecordWrites } from '../audit-trail/workspace-record-audit.js';
import { requireValidLicense } from '../billing/index.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { CrmService, drizzleCrmStore, postgresCrmLookups } from '../crm/crm.service.js';
import { CrmApiError } from '../crm/crm.types.js';
import { normalizeBrazilPhone } from '../dunning/channels/channel.port.js';
import { DrizzleDunningRepository } from '../dunning/dunning.repository.js';
import { dunningOutboundPolicy } from '../dunning/whatsapp-queue.js';
import { DrizzleInboxRepository } from '../inbox/drizzle-inbox.repository.js';
import { InboxService } from '../inbox/inbox.service.js';
import { InboxError } from '../inbox/inbox.types.js';
import { openConversationToView, reviewContactLink, usableParty } from '../inbox/links/conversation-actions.service.js';
import { PostgresLinksStore } from '../inbox/links/links.repository.js';
import { DrizzleMessagingPolicyRepository } from '../messaging-policy/index.js';
import { DrizzleOmnichannelRepository } from '../omnichannel/drizzle-omnichannel.repository.js';
import { renderTemplate } from '../omnichannel/outbound-policy.js';
import { deliveryLabel, outboundReason } from '../omnichannel/provider-reasons.js';
import { DrizzlePartiesRepository } from '../parties/parties.repository.js';
import { ChargeError, ChargesService, DrizzleChargesRepository } from '../payments/charges/index.js';
import { authorizer, chargesServiceOptions } from '../plugins/payments-charges.js';
import { createOpportunityBodySchema } from '../routes/crm/crm.schemas.js';
import { createSalesDocumentBodySchema } from '../routes/sales/sales.schemas.js';
import { prepareQueuedWhatsApp, runQueueBriefly } from '../routes/whatsapp/whatsapp-outbound.handlers.js';
import { NoopInventoryPort } from '../sales/noop-inventory.port.js';
import { canApproveSales, decideSalesRecord, salesFinanceScopes } from '../sales/sales-access.js';
import { computeTotals } from '../sales/sales-totals.js';
import { SalesService, postgresSalesLookups, postgresSalesStore, salesDocumentNotFound } from '../sales/sales.service.js';
import { WorkspaceRecordsRepository } from '../workspace-records/workspace-records.repository.js';
import { canonicalJson, sha256 } from './action-preview.js';
import { AgentExecutionError } from './agent-execution.errors.js';

import type { FastifyInstance } from 'fastify';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { AuditEvent } from '../audit-trail/audit-trail.service.js';
import type { CrmContext, CrmLookups, CrmQuoteGateway, CrmStore } from '../crm/crm.service.js';
import type { NewCrmOpportunity } from '../crm/crm.types.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { InboxPerson } from '../inbox/inbox-people.js';
import type { AddMessageInput } from '../inbox/inbox.service.js';
import type { LinkedConversation, LinksStore } from '../inbox/links/links.repository.js';
import type { LinkContext } from '../inbox/links/links.service.js';
import type { MessagingTemplate } from '../messaging-policy/index.js';
import type { Party } from '../parties/parties.types.js';
import type { ChargeContext, ChargesBackend, NewCharge } from '../payments/charges/index.js';
import type { PaymentProviderRouter } from '../payments/payment-router.js';
import type { SalesContext, SalesServiceOptions, SalesStore } from '../sales/sales.service.js';
import type { WorkspaceModuleAccess } from '../workspace-records/workspace-module-access.service.js';
import type { ActionPreview } from './action-preview.js';
import type { AgentToolRegistry } from './agent-tool.registry.js';
import type { AgentToolContext, AgentToolDelivery, AgentToolScope } from './agent-tool.types.js';

/**
 * F7-C5 (REQ-F7-025, ADR-0010 §4.2): as ações novas da Sofia. Cada uma usa o serviço que a tela já usa (vendas, funil, cobranças,
 * atendimento); nenhuma regra deles se repete aqui.
 *
 * A prévia é um ENSAIO do próprio serviço: ele calcula tudo (preço do catálogo, desconto, encargos) e, na hora de gravar, o ensaio
 * guarda o que ia ser gravado e desfaz. Assim o valor que a pessoa aprova sai da mesma conta que grava.
 *
 * Pagar, transferir, emitir ou cancelar nota, mudar acesso e apagar NÃO estão aqui e não podem entrar: `f7-acoes-proibidas.test.ts` olha
 * o que este código chama. Quem pede uma delas recebe o link da tela (`propose-action.service.ts`).
 */
export type BusinessActionPorts = {
  sales: SalesServiceOptions<unknown>;
  crm: { store: CrmStore<unknown>; lookups: CrmLookups };
  charges(): ConstructorParameters<typeof ChargesService<unknown>>[0];
  links: LinksStore<unknown>;
  inbox: Pick<InboxService, 'create' | 'addMessage'>;
  records: Pick<WorkspaceRecordsRepository, 'create' | 'update' | 'delete'>;
  party(scope: AgentToolScope, id: string): Promise<Pick<Party, 'id' | 'name' | 'mobile' | 'phone' | 'active'> | null>;
  template(scope: AgentToolScope, name: string, language: string): Promise<MessagingTemplate | null>;
  timeZone(scope: AgentToolScope): Promise<string>;
};
export type BusinessActionPortsFactory = (context: AgentToolContext) => BusinessActionPorts;

const ID = z.string().uuid().transform((value) => value.toLowerCase());
const opportunityInput = createOpportunityBodySchema.omit({ idempotencyKey: true }).extend({ conversationId: ID.optional() }).strict();
const quoteInput = createSalesDocumentBodySchema.omit({ kind: true, idempotencyKey: true, partyId: true }).extend({ partyId: ID.optional(), conversationId: ID.optional() }).strict()
  .refine((input) => input.partyId || input.conversationId, 'Informe o cliente ou a conversa.');
const reminderInput = z.object({ title: z.string().trim().min(1).max(200), description: z.string().trim().max(2_000).optional(), dueAt: z.string().datetime({ offset: true }), partyId: ID.optional(), conversationId: ID.optional() }).strict();
const chargeInput = z.object({ installmentId: ID, kind: z.enum(['boleto_pix', 'pix', 'cartao_link']), maxInstallments: z.number().int().min(1).max(12).optional() }).strict();
const templateInput = z.object({
  partyId: ID.optional(), conversationId: ID.optional(),
  template: z.object({ name: z.string().trim().min(1).max(512), language: z.string().trim().min(2).max(16), params: z.array(z.string().trim().min(1).max(1_000)).max(20) }).strict(),
}).strict().refine((input) => Boolean(input.partyId) !== Boolean(input.conversationId), 'Informe o cliente ou a conversa, um dos dois.');

const DELIVERY = { accepted: 'na_fila', queued: 'na_fila', sent: 'enviada', delivered: 'entregue', read: 'entregue', uncertain: 'incerta', failed: 'falhou' } as const;
export const queuedMessageOutput = z.object({ provider: z.enum(['meta_whatsapp', 'evolution']), messageId: z.string(), conversationId: z.string(), estado: z.enum(['na_fila', 'enviada', 'entregue', 'incerta', 'falhou']) }).strict();
export type QueuedMessage = z.infer<typeof queuedMessageOutput>;

/** A chave de tudo o que a operação grava: repetir a operação nunca grava um segundo registro. */
export const operationKey = (context: AgentToolContext): string => `acao:${context.executionId}`;
const scopeOf = (context: AgentToolScope): AgentToolScope => ({ tenantId: context.tenantId, companyId: context.companyId });
const stale = () => new AgentExecutionError('ACTION_PREVIEW_STALE', 'Os dados desta ação mudaram desde a prévia. Confira a prévia nova e aprove de novo.', 409);

/** O que foi gravado tem de valer o que a pessoa aprovou; se um preço mudou neste instante, desfaz tudo. */
export function assertApprovedAmount(context: AgentToolContext, cents: number): void {
  if (context.approvedPreview && context.approvedPreview.valorCents !== cents) throw stale();
}

export function registerBusinessActions(registry: AgentToolRegistry, app: FastifyInstance, database: DatabaseService, modules: WorkspaceModuleAccess, injected?: BusinessActionPortsFactory): void {
  const ports = injected ?? ((context) => postgresPorts(app, context.database ?? database, context));
  const ready = async (context: AgentToolContext, moduleId: string): Promise<void> => {
    await requireValidLicense(app.billing.licenses, scopeOf(context));
    await modules.assertEnabled(context, moduleId);
  };

  registry.register({
    name: 'opportunities.create',
    title: 'Criar oportunidade no funil',
    description: 'Cria uma oportunidade de venda no funil da empresa, ligada ao cliente ou à conversa.',
    reversible: true, externalEffect: false, requiresApproval: true, fromConversation: true, prepareOnRequest: true, riskLevel: 'medium',
    impact: 'Cria uma oportunidade no funil. Não cobra nem envia nada ao cliente.',
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'sales', action: 'create' },
    inputSchema: opportunityInput,
    outputSchema: z.object({ id: z.string().uuid(), created: z.literal(true) }).strict(),
    explain: () => 'Criar uma oportunidade no funil; exige aprovação humana. Os dados estão na prévia.',
    prepare: (context) => ready(context, 'crm'),
    preview: async (context, input) => {
      const at = ports(context);
      const opened = await openTarget(at, context, input);
      const draft = await rehearse<NewCrmOpportunity>((capture) => opportunityService(at, { insertOpportunity: async (_tx, _scope, row) => capture(row) })
        .createOpportunity(crmContext(app, context), opportunityOf(context, input, opened)));
      return {
        resumo: `Criar a oportunidade "${draft.title}"`,
        valorCents: draft.valueCents,
        destinatario: opened.name ?? draft.contactName ?? null,
        efeitos: ['Entra no funil de vendas.', ownerEffect(input.salespersonId), ...(draft.expectedCloseDate ? [`Previsão de fechamento: ${dateBr(draft.expectedCloseDate)}.`] : []), ...linkEffect(opened)],
        reversivel: true,
        registros: records(opened),
      };
    },
    execute: async (context, input) => {
      const at = ports(context);
      const opened = await openTarget(at, context, input);
      const created = await opportunityService(at, {
        insertOpportunity: async (...args) => {
          const row = await at.crm.store.repository.insertOpportunity(...args);
          await bindConversation(at, args[0], context, opened, { kind: 'oportunidade', targetId: row.id, input });
          return row;
        },
      }).createOpportunity(crmContext(app, context), opportunityOf(context, input, opened));
      assertApprovedAmount(context, created.valueCents);
      return { id: created.id, created: true as const };
    },
  });

  registry.register({
    name: 'quotes.create',
    title: 'Criar orçamento',
    description: 'Cria um orçamento com os preços do catálogo, para o cliente ou para o cadastro ligado à conversa.',
    reversible: true, externalEffect: false, requiresApproval: true, fromConversation: true, prepareOnRequest: true, riskLevel: 'medium',
    impact: 'Cria um orçamento na empresa. Não envia ao cliente, não vira venda e não gera cobrança.',
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'sales', action: 'create' },
    inputSchema: quoteInput,
    outputSchema: z.object({ id: z.string().uuid(), number: z.number().int(), totalCents: z.number().int(), created: z.literal(true) }).strict(),
    explain: (input) => `Criar um orçamento com ${input.items.length} ${input.items.length === 1 ? 'item' : 'itens'}; exige aprovação humana. Os dados estão na prévia.`,
    prepare: (context) => ready(context, 'crm'),
    preview: async (context, input) => {
      const at = ports(context);
      const opened = await openTarget(at, context, input, true);
      const { store } = at.sales;
      type Draft = Parameters<typeof store.repository.create>[2];
      const draft = await rehearse<Draft>((capture) => new SalesService<unknown>({ ...at.sales, store: overriding(store, {
        nextNumber: async () => 0,
        repository: overriding(store.repository, { create: async (_tx, _scope, row) => capture(row) }),
        // A alçada é conferida em quem aprova, ao gravar; aqui a prévia precisa sair igual para as duas pessoas.
      }) }).create(salesContext(app, context, true), { ...quoteOf(input, opened), kind: 'orcamento', idempotencyKey: `previa:${randomUUID()}` }));
      // A mesma conta que o repositório faz ao gravar.
      const { items, totals } = computeTotals({ items: draft.items, ...(draft.discount ? { discount: draft.discount } : {}), freightCents: draft.freightCents ?? 0, otherCostsCents: draft.otherCostsCents ?? 0 });
      return {
        resumo: `Criar um orçamento para ${opened.name}`,
        valorCents: totals.totalCents,
        destinatario: opened.name,
        efeitos: [
          ...draft.items.map((item, index) => `${item.quantity} x ${item.description}: ${formatBRL(items[index]!.lineTotalCents)}`),
          ...(totals.discountCents > 0 ? [`Desconto: ${formatBRL(totals.discountCents)}.`] : []),
          ...(totals.freightCents + totals.otherCostsCents > 0 ? [`Frete e outros custos: ${formatBRL(totals.freightCents + totals.otherCostsCents)}.`] : []),
          'Fica como orçamento em aberto. Nada é enviado ao cliente.', ownerEffect(input.salespersonId), ...linkEffect(opened),
        ],
        reversivel: true,
        registros: [...records(opened), ...draft.items.map((item) => ({ tipo: 'item', id: item.itemId, nome: item.description }))],
      };
    },
    execute: async (context, input) => {
      const at = ports(context);
      const opened = await openTarget(at, context, input, true);
      const { store } = at.sales;
      const created = await new SalesService<unknown>({ ...at.sales, store: overriding(store, {
        repository: overriding(store.repository, {
          create: async (...args) => {
            const row = await store.repository.create(...args);
            await bindConversation(at, args[0], context, opened, { kind: 'orcamento', targetId: row.id, input });
            return row;
          },
        }),
      }) }).create(salesContext(app, context), { ...quoteOf(input, opened), kind: 'orcamento', idempotencyKey: operationKey(context) });
      assertApprovedAmount(context, created.totals.totalCents);
      return { id: created.id, number: created.number, totalCents: created.totals.totalCents, created: true as const };
    },
  });

  registry.register({
    name: 'reminders.create',
    title: 'Criar lembrete',
    description: 'Cria um lembrete com data para a equipe, ligado ao cliente ou à conversa.',
    reversible: true, externalEffect: false, requiresApproval: true, fromConversation: true, prepareOnRequest: true, riskLevel: 'low',
    impact: 'Cria uma tarefa com data na empresa. Não envia nada ao cliente.',
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'tasks', action: 'create' },
    inputSchema: reminderInput,
    outputSchema: z.object({ id: z.string().uuid(), created: z.literal(true) }).strict(),
    explain: () => 'Criar um lembrete interno; exige aprovação humana. Os dados estão na prévia.',
    prepare: (context) => ready(context, 'tasks'),
    preview: async (context, input) => {
      const at = ports(context);
      const opened = await openTarget(at, context, input);
      const when = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: await at.timeZone(scopeOf(context)) }).format(new Date(input.dueAt));
      return {
        resumo: `Criar o lembrete "${input.title}" para ${when}`, valorCents: null, destinatario: opened.name,
        efeitos: ['Vira uma tarefa de quem aprovar.', ...(input.description ? [`Anotação: ${input.description}`] : []), ...linkEffect(opened)],
        reversivel: true, registros: records(opened),
      };
    },
    execute: async (context, input) => {
      const at = ports(context);
      const opened = await openTarget(at, context, input);
      const created = await auditedRecordWrites(at.records, async ([event], tx) => { await auditAs(app, context)(event!, tx); }).create({
        ...scopeOf(context), resource: 'tasks', actorId: context.actorId,
        data: {
          title: input.title, description: input.description ?? '', dueAt: input.dueAt, status: 'pending', source: 'agent_tool', kind: 'reminder', agentId: context.agentId, executionId: context.executionId,
          ...(opened.partyId ? { partyId: opened.partyId } : {}), ...(opened.conversation ? { conversationId: opened.conversation.id } : {}),
        },
      });
      return { id: String(created.id), created: true as const };
    },
  });

  registry.register({
    name: 'charges.create',
    title: 'Gerar cobrança de um título',
    description: 'Gera boleto com Pix, Pix ou link de cartão para uma parcela que já existe no contas a receber.',
    reversible: false, externalEffect: true, onlyFromScreen: true, prepareOnRequest: true, execution: 'reserva', riskLevel: 'high',
    impact: 'Registra a cobrança no sistema de pagamento da empresa. O cliente passa a poder pagar.',
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'charges', action: 'create' },
    inputSchema: chargeInput,
    outputSchema: z.object({ id: z.string().uuid(), status: z.string(), amountCents: z.number().int(), publicUrl: z.string() }).strict(),
    explain: () => 'Gerar uma cobrança para um título existente; exige aprovação humana. Os dados estão na prévia.',
    prepare: (context) => ready(context, 'finance'),
    preview: async (context, input) => {
      const options = ports(context).charges();
      const { repository } = options.backend;
      const row = await rehearse<NewCharge>((capture) => new ChargesService<unknown>({
        ...options, router: NO_PROVIDER,
        backend: overriding(options.backend, { repository: overriding(repository, {
          findByIdempotency: async () => null,
          uncertainForInstallment: async () => [],
          liveForInstallment: async (...args) => {
            const live = await repository.liveForInstallment(...args);
            if (live?.status === 'ativa') throw new ChargeError('CHARGE_ALREADY_ACTIVE', { chargeId: live.id });
            return null;
          },
          insert: async (_tx, _scope, charge) => capture(charge),
        }) }),
      }).create(chargeContext(app, context), scopeOf(context), { ...exact(input), idempotencyKey: `previa:${randomUUID()}` }));
      return {
        resumo: `Gerar ${CHARGE_NAME[input.kind]} de ${formatBRL(row.amountCents)}`,
        valorCents: row.amountCents,
        destinatario: row.payer.name,
        efeitos: [`Título: ${row.description}`, ...(row.dueDate ? [`Vencimento: ${dateBr(row.dueDate)}.`] : []), ...(row.maxInstallments ? [`Em até ${row.maxInstallments}x no cartão.`] : []),
          'A cobrança é registrada no sistema de pagamento da empresa. Nenhuma mensagem é enviada ao cliente.'],
        reversivel: false,
        registros: [{ tipo: 'parcela', id: row.installmentId, nome: row.description }],
      };
    },
    execute: async (context, input) => {
      const options = ports(context).charges();
      const { repository } = options.backend;
      const { charge } = await new ChargesService<unknown>({
        ...options,
        backend: overriding(options.backend, { repository: overriding(repository, {
          // Na transação da cobrança: a prévia é refeita, a operação fica travada e passa a `running` junto com a linha da cobrança.
          insert: async (tx, scope, row) => {
            if (!context.reserve) throw new Error('ACTION_RESERVE_REQUIRED');
            const confirm = await context.reserve(tx, row.amountCents);
            const outcome = await repository.insert(tx, scope, row);
            if (outcome === 'inserted') await confirm();
            return outcome;
          },
        }) }),
      }).create(chargeContext(app, context), scopeOf(context), { ...exact(input), idempotencyKey: operationKey(context) });
      if (charge.outcomeUncertain || charge.status === 'criando') {
        throw new AgentExecutionError('AGENT_TOOL_CHARGE_UNCERTAIN', 'Não houve confirmação de que a cobrança foi registrada. Ela não será repetida; confira a situação em Cobranças.', 409);
      }
      if (charge.status === 'falhou') throw new AgentExecutionError(charge.failureCode ?? 'CHARGE_PROVIDER_ERROR', charge.failureMessage ?? 'O sistema de pagamento recusou a cobrança.', 409);
      return { id: charge.id, status: charge.status, amountCents: charge.amountCents, publicUrl: charge.publicUrl };
    },
  });

  registry.register({
    name: 'messages.send_template',
    title: 'Enviar mensagem com modelo',
    description: 'Envia pelo WhatsApp oficial um modelo aprovado pela Meta, para um cliente ou numa conversa.',
    reversible: false, externalEffect: true, onlyFromScreen: true, prepareOnRequest: true, riskLevel: 'high',
    impact: 'Põe a mensagem na fila do atendimento. A autorização do cliente e a situação do modelo são conferidas antes de sair.',
    requiredPermission: 'workspace:data:write',
    accessTarget: { resource: 'inbox', action: 'create' },
    inputSchema: templateInput,
    outputSchema: queuedMessageOutput,
    explain: () => 'Enviar uma mensagem com modelo aprovado; exige aprovação humana. Os dados estão na prévia.',
    prepare: async (context, input): Promise<MessagePrepared> => {
      await ready(context, 'whatsapp');
      const recipient = await templateRecipient(ports(context), context, input);
      return prepareMessage(app, context, { to: recipient.address, provider: 'meta_whatsapp', ...(recipient.name ? { displayName: recipient.name } : {}) });
    },
    preview: async (context, input) => {
      const at = ports(context);
      const { text } = await approvedTemplate(at, context, input.template);
      const recipient = await templateRecipient(at, context, input);
      return {
        resumo: `Enviar o modelo "${input.template.name}" pelo WhatsApp`, valorCents: null, destinatario: [recipient.name, recipient.address].filter(Boolean).join(' - '),
        efeitos: [`Texto: ${text}`, 'Sai pelo WhatsApp oficial da empresa, pela fila do atendimento. Não dá para desfazer.'],
        reversivel: false, registros: recipient.records,
      };
    },
    execute: async (context, input) => {
      const at = ports(context);
      const { template } = await approvedTemplate(at, context, input.template);
      return enqueue(at, context, { ...templateMessage(input), category: template.category });
    },
    afterCommit: (context, output, input) => deliveryOf(app, context, output, templateMessage(input)),
  });
}

/* ------------------------------------------------------------------------------------------------
 * Mensagem pela fila única (também usada por `whatsapp.send_text`)
 * ---------------------------------------------------------------------------------------------- */

type QueuedText = Pick<AddMessageInput, 'body' | 'template' | 'category' | 'initiative'> & { conversationId?: string };
const templateMessage = (input: z.output<typeof templateInput>): QueuedText => ({ ...(input.conversationId ? { conversationId: input.conversationId } : {}), body: '', template: input.template, initiative: 'empresa' });

type MessagePrepared = { provider: 'meta_whatsapp' | 'evolution'; queueId?: string; conversation: Omit<Parameters<InboxService['create']>[0], 'tenantId' | 'companyId' | 'actorId' | 'queueId'>; people: InboxPerson[] };

export async function prepareMessage(app: FastifyInstance, context: AgentToolContext, input: { to: string; provider?: 'meta_whatsapp' | 'evolution'; channelKey?: string; displayName?: string }): Promise<MessagePrepared> {
  const prepared = await prepareQueuedWhatsApp(app, { ...scopeOf(context), ...input });
  if ('skipped' in prepared) {
    const reason = outboundReason(prepared.skipped)!;
    throw new AgentExecutionError(reason.code, `${reason.message} ${reason.nextStep}`, 409);
  }
  return { provider: prepared.provider, conversation: prepared.conversation, queueId: await prepared.queueId(), people: await app.inbox.listAttendants(scopeOf(context)) };
}

/** Na transação de quem aprova: abre (ou acha) a conversa e põe a mensagem na fila. A política responde aqui e de novo antes de sair. */
export async function enqueue(at: Pick<BusinessActionPorts, 'inbox'>, context: AgentToolContext, message: QueuedText): Promise<QueuedMessage> {
  const prepared = context.prepared as MessagePrepared | undefined;
  if (!prepared) throw new Error('ACTION_PREPARE_REQUIRED');
  const actor = { ...scopeOf(context), actorId: context.actorId };
  const conversationId = message.conversationId ?? (await at.inbox.create({ ...actor, queueId: prepared.queueId!, ...prepared.conversation })).id;
  const queued = await at.inbox.addMessage({ ...actor, ...message, conversationId, direction: 'outbound', idempotencyKey: operationKey(context) });
  return { provider: prepared.provider, messageId: queued.id, conversationId, estado: DELIVERY[queued.deliveryStatus] };
}

/** Depois de gravada: dá uma volta na fila e diz em que pé a mensagem está. Nunca diz "enviada" sem o provedor confirmar. */
export async function deliveryOf(app: FastifyInstance, context: AgentToolContext, output: QueuedMessage, sent: QueuedText): Promise<AgentToolDelivery | undefined> {
  await runQueueBriefly(app, scopeOf(context));
  // A mesma chave devolve a mensagem como ela está agora; nada é criado de novo.
  const message = await app.inbox.addMessage({ ...scopeOf(context), actorId: context.actorId, ...sent, conversationId: output.conversationId, direction: 'outbound', idempotencyKey: operationKey(context) });
  const motivo = message.deliveryStatus === 'failed' || message.deliveryStatus === 'uncertain' || message.deliveryStatus === 'queued' ? outboundReason(message.reasonCode) : undefined;
  return { estado: DELIVERY[message.deliveryStatus], rotulo: deliveryLabel(message.deliveryStatus), ...(motivo ? { motivo } : {}) };
}

async function approvedTemplate(at: BusinessActionPorts, context: AgentToolContext, input: { name: string; language: string; params: string[] }): Promise<{ template: MessagingTemplate; text: string }> {
  const template = await at.template(scopeOf(context), input.name, input.language);
  const refuse = (code: string, status: number) => { const reason = outboundReason(code)!; return new AgentExecutionError(code, `${reason.message} ${reason.nextStep}`, status); };
  if (template?.status !== 'APPROVED' || !template.supported) throw refuse('MESSAGING_TEMPLATE_NOT_APPROVED', 409);
  if (template.variables.length !== input.params.length) throw refuse('MESSAGING_TEMPLATE_PARAMS_INVALID', 422);
  return { template, text: renderTemplate(template, input.params) };
}

async function templateRecipient(at: BusinessActionPorts, context: AgentToolContext, input: { partyId?: string | undefined; conversationId?: string | undefined }): Promise<{ address: string; name: string | null; records: ActionPreview['registros'] }> {
  const opened = await openTarget(at, context, input);
  if (opened.conversation) {
    if (opened.channel !== 'meta_whatsapp' || !opened.address) throw new AgentExecutionError('MESSAGING_TEMPLATE_NOT_APPROVED', 'Modelo de mensagem só sai pelo WhatsApp oficial.', 409);
    return { address: opened.address, name: opened.name, records: records(opened) };
  }
  const party = opened.partyId ? await at.party(scopeOf(context), opened.partyId) : null;
  const address = normalizeBrazilPhone(party?.mobile) ?? normalizeBrazilPhone(party?.phone);
  if (!party || !address) throw new AgentExecutionError('MESSAGING_PHONE_REQUIRED', 'O cadastro não tem telefone válido para receber mensagem.', 422);
  return { address, name: party.name, records: records(opened) };
}

/* ------------------------------------------------------------------------------------------------
 * Cliente e conversa
 * ---------------------------------------------------------------------------------------------- */

type Opened = { conversation: LinkedConversation | null; contactId: string | null; channel: string | null; address: string | null; partyId: string | null; name: string | null };

/**
 * O cliente da ação. Com conversa, vale o contato DELA: a pessoa precisa poder ver a conversa, e pedir outro cliente é recusado. É o que
 * impede um texto do canal de abrir negócio em nome de outra pessoa (R-F7-64).
 */
async function openTarget(at: BusinessActionPorts, context: AgentToolContext, input: { partyId?: string | undefined; conversationId?: string | undefined }, needsParty = false): Promise<Opened> {
  const scope = scopeOf(context);
  const asked = input.partyId?.toLowerCase() ?? null;
  let opened: Opened = { conversation: null, contactId: null, channel: null, address: null, partyId: asked, name: null };
  if (input.conversationId) {
    const links = linkContext(context);
    opened = await at.links.transaction(scope, async (tx) => {
      const conversation = await openConversationToView(at.links, tx, links, input.conversationId!);
      const contact = conversation.contactId ? await reviewContactLink(at.links, tx, scope, conversation.contactId, new Date()) : undefined;
      return { conversation, contactId: contact?.id ?? null, channel: contact?.channel ?? null, address: contact ? contact.phone ?? contact.externalId : null, partyId: await usableParty(at.links, tx, links, contact), name: contact?.displayName ?? null };
    });
    if (asked && asked !== opened.partyId) throw new AgentExecutionError('ACTION_CONTACT_MISMATCH', 'O cliente pedido não é o desta conversa.', 409);
    if (needsParty && !opened.partyId) throw new InboxError('INBOX_ACTION_NEEDS_CONTACT', 'Confirme o cadastro deste contato antes de continuar.', 409);
  }
  if (!opened.partyId) return opened;
  const party = await at.party(scope, opened.partyId);
  if (!party) throw new AgentExecutionError('AGENT_TOOL_CUSTOMER_NOT_FOUND', 'O cliente não foi encontrado nesta empresa.', 404);
  return { ...opened, name: party.name };
}

/** O vínculo com a conversa, na transação do registro e no formato do painel (F7-B2). */
async function bindConversation(at: BusinessActionPorts, tx: unknown, context: AgentToolContext, opened: Opened, record: { kind: 'oportunidade' | 'orcamento'; targetId: string; input: unknown }): Promise<void> {
  if (!opened.conversation) return;
  const scope = scopeOf(context);
  const contact = opened.contactId ? await at.links.contact(tx, scope, opened.contactId) : undefined;
  if (opened.partyId && contact?.partyId !== opened.partyId) throw stale();
  const now = new Date();
  const link = await at.links.insertLink(tx, scope, { id: randomUUID(), conversationId: opened.conversation.id, kind: record.kind, targetId: record.targetId, idempotencyKey: operationKey(context), createdAt: now, createdBy: context.actorId, unlinkedAt: null, unlinkedBy: null });
  if (!link) throw stale();
  await at.links.audit(tx, { ...scope, id: randomUUID(), conversationId: opened.conversation.id, actorId: context.actorId, action: 'conversation.link_created',
    metadata: { linkId: link.id, kind: record.kind, targetId: record.targetId, requestHash: sha256(canonicalJson(record.input)) }, createdAt: now });
}

const records = (opened: Opened): ActionPreview['registros'] => [
  ...(opened.partyId ? [{ tipo: 'cliente', id: opened.partyId, nome: opened.name }] : []),
  ...(opened.conversation ? [{ tipo: 'conversa', id: opened.conversation.id, nome: opened.name }] : []),
];
const linkEffect = (opened: Opened): string[] => (opened.conversation ? ['Fica ligado à conversa do cliente.'] : []);
/** O dono não vai na prévia pelo nome: ela tem de sair igual para quem pede e para quem aprova. */
const ownerEffect = (salespersonId: string | undefined): string => (salespersonId ? 'Fica com o vendedor informado.' : 'Fica no nome de quem aprovar.');
const dateBr = (value: string): string => value.slice(0, 10).split('-').reverse().join('/');
const CHARGE_NAME = { boleto_pix: 'um boleto com Pix', pix: 'um Pix', cartao_link: 'um link de cartão' } as const;

/* ------------------------------------------------------------------------------------------------
 * Serviços reaproveitados
 * ---------------------------------------------------------------------------------------------- */

const NO_QUOTES: CrmQuoteGateway = {
  createQuote: async () => { throw new Error('AGENT_TOOL_QUOTE_UNSUPPORTED'); },
  getDocument: async () => null,
  wonSale: async () => null,
};
const unavailable = async (): Promise<never> => { throw new Error('ACTION_PORT_UNAVAILABLE'); };
/** O ensaio da cobrança não fala com provedor nenhum. */
const NO_PROVIDER: PaymentProviderRouter = {
  forKind: unavailable, byId: unavailable, pixAutomatico: unavailable, partner: unavailable, resolveByKey: unavailable,
  resolve: async () => ({ key: 'parceiro_previa', simulated: true, release: async () => undefined, provider: { id: 'pix_bcb', supports: [], createCharge: unavailable, getCharge: unavailable, cancelCharge: unavailable, verifyWebhook: () => [], healthCheck: unavailable } }),
};

function opportunityService(at: BusinessActionPorts, patch: Partial<CrmStore<unknown>['repository']>): CrmService<unknown> {
  const { store, lookups } = at.crm;
  return new CrmService<unknown>({ store: overriding(store, { repository: overriding(store.repository, patch) }), lookups, quotes: NO_QUOTES });
}

function opportunityOf(context: AgentToolContext, input: z.output<typeof opportunityInput>, opened: Opened) {
  const { conversationId: _conversationId, partyId: _partyId, ...body } = input;
  const contactName = body.contactName ?? (opened.conversation ? opened.name?.slice(0, 200) : undefined);
  return exact({ ...body, contactName, partyId: opened.partyId ?? undefined, idempotencyKey: operationKey(context) });
}

function quoteOf(input: z.output<typeof quoteInput>, opened: Opened) {
  const { conversationId: _conversationId, partyId: _partyId, ...body } = input;
  return { ...(exact(body) as Omit<Parameters<SalesService['create']>[1], 'kind' | 'idempotencyKey' | 'partyId'>), partyId: opened.partyId! };
}

function accessOf(context: AgentToolContext): EffectiveAccess {
  if (!context.access) throw new AgentExecutionError('ACCESS_CONTEXT_REQUIRED', 'Não foi possível conferir o seu perfil de acesso para esta ação.', 403);
  return context.access;
}

function linkContext(context: AgentToolContext): LinkContext {
  const access = accessOf(context);
  return { scope: scopeOf(context), actorId: context.actorId, access, businessUnitIds: access.isOwner === true ? 'all' : [] };
}

/** A trilha do registro sai como o agente, na transação do registro; quem aprovou está na trilha da operação. */
function auditAs(app: FastifyInstance, context: AgentToolContext): (event: AuditEvent, tx: unknown) => Promise<void> {
  return async (event, tx) => {
    const sink = auditSinkOf(app);
    if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
    await recordAuditMaybeInForeignTransaction(sink, { id: context.requestId, ip: undefined, authenticated: false }, { ...event, actorKind: 'agent', actorId: context.agentId, scope: scopeOf(context) }, tx as DatabaseTransaction | undefined);
  };
}

function salesContext(app: FastifyInstance, context: AgentToolContext, rehearsal = false): SalesContext {
  const access = accessOf(context);
  const { actorId } = context;
  return {
    scope: scopeOf(context), actorId, canApprove: rehearsal || canApproveSales(actorId, access), financeScopes: salesFinanceScopes(access), audit: auditAs(app, context),
    authorize: (ownerId, wanted) => {
      const decision = decideSalesRecord(actorId, access, ownerId, wanted);
      if (decision.allowed) return;
      if (wanted !== 'create' && !decideSalesRecord(actorId, access, ownerId, 'view').allowed) throw salesDocumentNotFound();
      throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'sales', action: wanted }));
    },
  };
}

function crmContext(app: FastifyInstance, context: AgentToolContext): CrmContext {
  const access = accessOf(context);
  const { actorId } = context;
  return {
    scope: scopeOf(context), actorId, audit: auditAs(app, context),
    authorize: (ownerId, wanted) => {
      const decision = decideAccess(actorId, access, { resource: 'sales', action: wanted, record: { ownerId } });
      if (decision.allowed) return;
      if (wanted === 'view') throw new CrmApiError('OPPORTUNITY_NOT_FOUND');
      throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'sales', action: wanted }));
    },
  };
}

function chargeContext(app: FastifyInstance, context: AgentToolContext): ChargeContext {
  return { actorId: context.actorId, authorize: authorizer(context.actorId, accessOf(context)), audit: auditAs(app, context) };
}

/** Em produção: tudo no Postgres, sobre `database` (o do aplicativo ou o preso à transação de quem aprova). */
export function postgresPorts(app: FastifyInstance, database: DatabaseService, context: AgentToolContext): BusinessActionPorts {
  const parties = new DrizzlePartiesRepository(database);
  const templates = new DrizzleMessagingPolicyRepository();
  const people = (context.prepared as MessagePrepared | undefined)?.people ?? [];
  return {
    sales: {
      store: postgresSalesStore(database) as SalesStore<unknown>, lookups: postgresSalesLookups(database), inventory: new NoopInventoryPort(),
      // Orçamento não gera conta a receber nem comissão.
      receivables: { createForSale: unavailable, cancelForSale: unavailable, statusForSale: unavailable, openAmountForParty: unavailable, transferOwner: unavailable },
      commissions: { onSaleConfirmed: unavailable, onSaleCancelled: unavailable },
    },
    crm: { store: drizzleCrmStore(database) as CrmStore<unknown>, lookups: postgresCrmLookups(database) },
    charges: () => {
      if (!context.database) return chargesServiceOptions(app);
      const repository = new DrizzleChargesRepository(database);
      return chargesServiceOptions(app, { backend: { repository, publicScope: repository, transaction: (scope, work) => database.withTenantScope(scope, work) } as ChargesBackend<unknown> });
    },
    links: new PostgresLinksStore(database) as LinksStore<unknown>,
    inbox: new InboxService(new DrizzleInboxRepository(database), undefined, new DrizzleOmnichannelRepository(database, undefined, dunningOutboundPolicy(new DrizzleDunningRepository(database))),
      // Lido antes da transação: dentro dela não se abre outra conexão.
      { attendants: async (_scope, ids) => (ids ? people.filter((person) => ids.includes(person.id)) : people) }),
    records: new WorkspaceRecordsRepository(database),
    party: (scope, id) => parties.get(scope, id),
    template: (scope, name, language) => database.withTenantScope(scope, (tx) => templates.findTemplate(tx, scope, name, language)),
    timeZone: (scope) => database.withTenantScope(scope, (tx) => readCompanyTimeZone(tx, scope)),
  };
}

/** Roda o serviço até a hora de gravar, guarda o que ia ser gravado e desfaz. */
async function rehearse<T>(work: (capture: (value: T) => never) => Promise<unknown>): Promise<T> {
  const captured: T[] = [];
  try {
    await work((value) => {
      captured.push(value);
      throw new Error('ACTION_REHEARSAL');
    });
  } catch (error) {
    if (captured.length === 0) throw error;
  }
  if (captured.length === 0) throw new Error('ACTION_PREVIEW_UNAVAILABLE');
  return captured[0]!;
}

/** O mesmo objeto com alguns membros trocados; os demais continuam ligados ao original. */
function overriding<T extends object>(target: T, patch: Partial<T>): T {
  return new Proxy({} as T, {
    get: (_empty, name) => {
      if (Object.hasOwn(patch, name)) return Reflect.get(patch, name);
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    has: (_empty, name) => name in target,
  });
}

type Exact<T> = { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> } & { [K in keyof T as undefined extends T[K] ? never : K]: T[K] };
/** Sem as chaves `undefined` que o zod deixa. */
function exact<T extends object>(value: T): Exact<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Exact<T>;
}