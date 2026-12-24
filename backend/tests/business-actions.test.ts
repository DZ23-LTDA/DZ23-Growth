import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { AgentToolRegistry, AgentToolService, InMemoryAgentExecutionRepository, InMemoryAgentToolRepository } from '../api/src/agent-executions/index.js';
import { registerBusinessActions } from '../api/src/agent-executions/business-actions.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { inMemoryCrmStore } from '../api/src/crm/crm.service.js';
import { InMemoryLinksStore } from '../api/src/inbox/links/in-memory-links.repository.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryChargesRepository } from '../api/src/payments/charges/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { CHARGES_NOW, CHARGES_SECRET, FakePaymentProvider, chargeInstallment, fakePaymentRouter } from './helpers/charges-fixtures.js';
import { RecordingCommissionsPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { FastifyInstance } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AgentToolContext } from '../api/src/agent-executions/index.js';
import type { BusinessActionPorts } from '../api/src/agent-executions/business-actions.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { MessagingTemplate } from '../api/src/messaging-policy/index.js';
import type { WorkspaceModuleAccess } from '../api/src/workspace-records/index.js';

/*
 * JUNCAO-W3A (F7-C5): as cinco ações novas da Sofia executadas sem banco, para o CI sem Postgres cobrir: pedir, conferir a prévia, aprovar
 * e gravar, pelos mesmos serviços das telas, com as lojas em memória. Trava, RLS e queda no meio estão na integração. Dados SINTETICOS.
 */
const scope = { tenantId: 'inquilino-sintetico', companyId: 'empresa-a' };
const agent = { id: '11111111-1111-4111-8111-111111111111', ...scope, name: 'Sofia', type: 'Operações', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '' };
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const PHONE = '5511987650001';
type Sent = { id: string; key: string; body: string; template: string | undefined; deliveryStatus: 'queued' | 'sent' };

async function setup() {
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const sales = inMemorySalesStore();
  const crm = inMemoryCrmStore();
  const charges = new InMemoryChargesRepository({ now: () => CHARGES_NOW });
  const links = new InMemoryLinksStore();
  const provider = new FakePaymentProvider();
  const trail = new InMemoryAuditTrailStore();
  const tasks: Array<Record<string, unknown>> = [];
  const messages: Sent[] = [];
  const off = new Set<string>();
  const license = { allowed: true };

  const party = await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO', mobile: '11987650001' }, 'ana');
  const product = await catalog.transaction((tx) => catalog.create(tx, scope, { type: 'produto', format: 'simples', name: 'Caneca SINTETICA', sku: 'CANECA', unit: 'UN', salePriceCents: 4_990 }, 'ana'));
  const installment = chargeInstallment({ ownerId: 'ana' });
  charges.seedCompany(scope, 'Empresa SINTETICA');
  charges.seedInstallment(scope, installment);
  const [contactId, conversationId] = [randomUUID(), randomUUID()];
  links.parties.push({ ...scope, id: party.id, name: party.name, roles: ['customer'], ownerId: 'ana', active: true, deleted: false, anonymized: false, phones: [PHONE], document: null } as InMemoryLinksStore['parties'][number]);
  links.contacts.push({ ...scope, id: contactId, channel: 'meta_whatsapp', externalId: PHONE, phone: PHONE, displayName: 'Pessoa SINTETICA', partyId: party.id, partyLinkStatus: 'confirmado', partyLinkedBy: 'ana', partyLinkedAt: CHARGES_NOW, createdAt: CHARGES_NOW, mergedIntoId: null } as unknown as InMemoryLinksStore['contacts'][number]);
  links.conversations.push({ ...scope, id: conversationId, contactId, channel: 'meta_whatsapp', assignedTo: null, unitId: null, providerConversationId: null, updatedAt: CHARGES_NOW } as unknown as InMemoryLinksStore['conversations'][number]);

  // A fila de mensagens: a mesma chave devolve a mesma mensagem, como no banco.
  const inbox = {
    create: async () => ({ id: conversationId }),
    addMessage: async (input: { idempotencyKey: string; body: string; template?: { name: string } }) => {
      const found = messages.find(({ key }) => key === input.idempotencyKey);
      if (found) return { ...found };
      const row: Sent = { id: randomUUID(), key: input.idempotencyKey, body: input.body, template: input.template?.name, deliveryStatus: 'queued' };
      messages.push(row);
      return { ...row };
    },
    listQueues: async () => [{ id: 'fila-1', active: true }], listAttendants: async () => [],
  };
  const decorators: Record<string, unknown> = {
    log: { error: () => undefined, warn: () => undefined, info: () => undefined },
    auditTrail: new AuditTrailService({ repository: trail, nodeEnv: 'test' }),
    billing: { features: { requireFeature: async () => ({}) }, licenses: { validateLicense: async () => ({ allowed: license.allowed, reason: 'license_expired' }) } },
    inbox, omnichannelOutbox: { runOnce: async () => { for (const message of messages) message.deliveryStatus = 'sent'; } },
    whatsappChannels: { choose: async () => 'meta_whatsapp', assertEvolutionAllowed: async () => undefined },
    integrationConnections: { resolveRuntimeCredentialSet: async () => ({ credentials: { phoneNumberId: '100000000000001' } }) },
    companySettings: { get: async () => ({}) },
  };
  const app = { ...decorators, hasDecorator: (name: string) => name in decorators } as unknown as FastifyInstance;
  const template = (status: string): MessagingTemplate => ({ id: randomUUID(), name: 'pedido_saiu', language: 'pt_BR', category: 'utilidade', bodyText: 'Olá {{1}}, seu pedido saiu.', variables: ['1'], supported: true, status, metaTemplateId: 'm1', syncedAt: CHARGES_NOW });
  const ports = {
    sales: { store: sales, lookups: { parties, catalog, pricing }, inventory: new NoopInventoryPort(), receivables: new RecordingReceivablesPort(), commissions: new RecordingCommissionsPort() },
    crm: { store: crm, lookups: { parties, pricing } },
    charges: () => ({
      backend: { repository: charges, publicScope: charges, transaction: (_scope: unknown, work: (tx: unknown) => Promise<unknown>) => charges.atomically(() => work(undefined)) },
      router: fakePaymentRouter(provider), tokenSecret: CHARGES_SECRET, publicBaseUrl: 'https://app.dz23.test', now: () => CHARGES_NOW,
    }),
    links, inbox,
    records: { create: async (input: { data: Record<string, unknown> }) => { const row = { id: randomUUID(), ...input.data }; tasks.push(row); return row; }, update: async () => { throw new Error('não usado'); }, delete: async () => { throw new Error('não usado'); } },
    party: async (_scope: unknown, id: string) => (id === party.id ? party : null),
    template: async (_scope: unknown, name: string) => (name === 'pedido_saiu' ? template('APPROVED') : name === 'em_analise' ? template('PENDING') : null),
    timeZone: async () => 'America/Manaus',
  } as unknown as BusinessActionPorts;
  const registry = new AgentToolRegistry();
  const modules = { assertEnabled: async (_context: unknown, id: string) => { if (off.has(id)) throw Object.assign(new Error('módulo desligado'), { code: 'WORKSPACE_MODULE_NOT_INSTALLED', statusCode: 409 }); } } as unknown as WorkspaceModuleAccess;
  registerBusinessActions(registry, app, {} as DatabaseService, modules, () => ports);
  const service = new AgentToolService(new InMemoryAgentToolRepository(), new InMemoryAgentExecutionRepository([agent]), registry, 'segredo-SINTETICO-das-acoes-0123456789abcdef', () => CHARGES_NOW);
  for (const { name } of registry.list()) await service.setGrant({ ...scope, agentId: agent.id, toolName: name, enabled: true, actorId: 'ana', requestId: 'liga' });

  const ask = (toolName: string, payload: unknown) => service.request({ ...scope, agentId: agent.id, toolName, payload, actorId: 'ana', requestId: 'pedido', idempotencyKey: `idem-${randomUUID()}`, access: OWNER, origin: { channel: 'tela', authKind: 'sessao' } });
  const approve = (operation: { id: string; previewHash?: string }) => service.approve(scope, operation.id, 'ana', 'aprova', OWNER, { authKind: 'sessao', ...(operation.previewHash ? { previewHash: operation.previewHash } : {}) });
  /** A execução pura, como o serviço a chama; duas vezes com o mesmo contexto = a repetição depois de uma queda. */
  const context = (): AgentToolContext => ({ ...scope, agentId: agent.id, actorId: 'ana', requestId: 'r', executionId: randomUUID(), idempotencyKey: `idem-${randomUUID()}`, signal: new AbortController().signal, access: OWNER });
  const documents = async () => (await sales.repository.list(scope, { page: 1, pageSize: 50 })).items;
  const opportunities = () => crm.repository.listOpportunities(scope, { page: 1, pageSize: 50 });
  return { registry, service, ask, approve, context, documents, opportunities, catalog, party, product, installment, conversationId, links, charges, provider, trail, tasks, messages, off, license };
}

describe('JUNCAO-W3A: as ações novas da Sofia gravam o que a pessoa aprovou', () => {
  it('orçamento: a prévia não grava; aprovado, grava uma vez, com o valor da prévia e ligado à conversa', async () => {
    const env = await setup();
    const operation = await env.ask('quotes.create', { conversationId: env.conversationId, items: [{ itemId: env.product.id, quantity: '2' }] });
    expect(operation).toMatchObject({ status: 'pending_approval', preview: { valorCents: 9_980, destinatario: 'Cliente SINTETICO', reversivel: true } });
    expect(await env.documents()).toEqual([]);
    expect(await env.approve(operation)).toMatchObject({ status: 'completed', approvedBy: 'ana' });
    const [document, ...more] = await env.documents();
    expect(more).toEqual([]);
    expect(document).toMatchObject({ kind: 'orcamento', partyId: env.party.id, totals: { totalCents: 9_980 } });
    expect(env.links.storedLinks).toMatchObject([{ conversationId: env.conversationId, kind: 'orcamento', targetId: document!.id, idempotencyKey: `acao:${operation.id}` }]);
    await env.approve(operation);
    expect(await env.documents()).toHaveLength(1);
  });

  it('o preço mudou depois da prévia: nada é gravado, e a prévia nova é que vale', async () => {
    const env = await setup();
    const operation = await env.ask('quotes.create', { partyId: env.party.id, items: [{ itemId: env.product.id, quantity: '1' }] });
    await env.catalog.transaction((tx) => env.catalog.update(tx, scope, env.product.id, { salePriceCents: 5_000 }, 'ana'));
    await expect(env.approve(operation)).rejects.toMatchObject({ code: 'ACTION_PREVIEW_STALE', statusCode: 409 });
    expect(await env.documents()).toEqual([]);
  });

  it('oportunidade: título, valor e cliente da prévia, ligada à conversa', async () => {
    const env = await setup();
    const operation = await env.ask('opportunities.create', { title: 'Reforma SINTETICA', valueCents: 12_345, conversationId: env.conversationId });
    expect(operation.preview).toMatchObject({ resumo: 'Criar a oportunidade "Reforma SINTETICA"', valorCents: 12_345 });
    expect(await env.approve(operation)).toMatchObject({ status: 'completed' });
    expect(await env.opportunities()).toMatchObject({ total: 1, items: [{ title: 'Reforma SINTETICA', valueCents: 12_345, partyId: env.party.id }] });
    expect(env.links.storedLinks).toMatchObject([{ kind: 'oportunidade', conversationId: env.conversationId }]);
  });

  it('lembrete: vira tarefa de quem aprovou, com a data pedida', async () => {
    const env = await setup();
    const operation = await env.ask('reminders.create', { title: 'Ligar para o cliente', dueAt: '2027-01-05T14:00:00.000Z', partyId: env.party.id });
    // 14h em UTC são 10h em Manaus.
    expect(operation.preview!.resumo).toContain('10:00');
    expect(env.tasks).toEqual([]);
    expect(await env.approve(operation)).toMatchObject({ status: 'completed' });
    expect(env.tasks).toMatchObject([{ title: 'Ligar para o cliente', dueAt: '2027-01-05T14:00:00.000Z', kind: 'reminder', partyId: env.party.id, executionId: operation.id }]);
  });

  it('cobrança: o provedor só é chamado depois de aprovada, uma vez, com o valor da prévia', async () => {
    const env = await setup();
    const operation = await env.ask('charges.create', { installmentId: env.installment.installmentId, kind: 'pix' });
    expect(operation.preview).toMatchObject({ valorCents: 40_000, reversivel: false });
    expect([env.provider.calls.length, env.charges.all().length]).toEqual([0, 0]);
    expect(await env.approve(operation)).toMatchObject({ status: 'completed' });
    expect(env.provider.calls.map(({ amountCents }) => amountCents)).toEqual([40_000]);
    expect(env.charges.all()).toMatchObject([{ status: 'ativa', amountCents: 40_000, idempotencyKey: `acao:${operation.id}` }]);
    await env.approve(operation);
    expect(env.provider.calls).toHaveLength(1);
  });

  it('mensagem com modelo: uma mensagem na fila, e só diz "enviada" depois que a fila confirma; modelo não aprovado nem chega à prévia', async () => {
    const env = await setup();
    const input = (name: string) => ({ conversationId: env.conversationId, template: { name, language: 'pt_BR', params: ['Ana'] } });
    await expect(env.ask('messages.send_template', input('em_analise'))).rejects.toMatchObject({ code: 'MESSAGING_TEMPLATE_NOT_APPROVED' });
    const operation = await env.ask('messages.send_template', input('pedido_saiu'));
    expect(operation.preview!.efeitos[0]).toBe('Texto: Olá Ana, seu pedido saiu.');
    expect(env.messages).toEqual([]);
    expect(await env.approve(operation)).toMatchObject({ status: 'completed', delivery: { estado: 'enviada' } });
    expect(env.messages).toMatchObject([{ key: `acao:${operation.id}`, template: 'pedido_saiu' }]);
  });

  it('repetir a mesma execução não grava um segundo registro', async () => {
    const env = await setup();
    for (const [name, input] of [['quotes.create', { partyId: env.party.id, items: [{ itemId: env.product.id, quantity: '1' }] }], ['opportunities.create', { title: 'Uma só SINTETICA', valueCents: 100 }]] as const) {
      const tool = env.registry.get(name);
      const context = env.context();
      const payload = tool.inputSchema.parse(input);
      const first = await tool.execute(context, payload) as { id: string };
      const second = await tool.execute(context, payload) as { id: string };
      expect([name, second.id]).toEqual([name, first.id]);
    }
    expect([(await env.documents()).length, (await env.opportunities()).total]).toEqual([1, 1]);
  });

  it.each([
    ['módulo desligado', (env: Awaited<ReturnType<typeof setup>>) => { env.off.add('crm'); }],
    ['assinatura parada', (env: Awaited<ReturnType<typeof setup>>) => { env.license.allowed = false; }],
  ])('%s entre pedir e aprovar: nada é gravado', async (_name, change) => {
    const env = await setup();
    const operation = await env.ask('quotes.create', { partyId: env.party.id, items: [{ itemId: env.product.id, quantity: '1' }] });
    change(env);
    await expect(env.approve(operation)).rejects.toThrow();
    expect(await env.documents()).toEqual([]);
  });
});
