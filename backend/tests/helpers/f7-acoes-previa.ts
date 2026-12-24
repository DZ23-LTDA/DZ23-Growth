import { randomUUID } from 'node:crypto';

import { AgentToolService, DrizzleAgentToolRepository, InMemoryAgentExecutionRepository } from '../../api/src/agent-executions/index.js';
import { createBuiltinAgentToolRegistry } from '../../api/src/agent-executions/builtin-agent-tools.js';
import { postgresPorts } from '../../api/src/agent-executions/business-actions.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../../api/src/audit-trail/index.js';
import { DrizzleCatalogRepository } from '../../api/src/catalog/catalog.repository.js';
import { ConfigService } from '../../api/src/config/config.service.js';
import { DatabaseService } from '../../api/src/database/index.js';
import { DrizzleDunningRepository } from '../../api/src/dunning/dunning.repository.js';
import { dunningOutboundPolicy } from '../../api/src/dunning/whatsapp-queue.js';
import { provisionFinanceDefaults } from '../../api/src/finance/setup/index.js';
import { DrizzleInboxRepository } from '../../api/src/inbox/drizzle-inbox.repository.js';
import { InboxService } from '../../api/src/inbox/inbox.service.js';
import { CallbackChannelProvider, ChannelProviderRegistry, createOmnichannelOutboxProcessor, DrizzleOmnichannelRepository, OmnichannelOutboxWorker } from '../../api/src/omnichannel/index.js';
import { DrizzlePartiesRepository } from '../../api/src/parties/parties.repository.js';
import { DrizzleChargesRepository } from '../../api/src/payments/charges/index.js';
import { CHARGES_SECRET, FakePaymentProvider, fakePaymentRouter } from './charges-fixtures.js';
import { validEnv } from './env.js';

import type { Client } from 'pg';
import type { FastifyInstance } from 'fastify';
import type { EffectiveAccess } from '../../api/src/access-control/access.types.js';
import type { BusinessActionPorts } from '../../api/src/agent-executions/business-actions.js';
import type { ChargesBackend } from '../../api/src/payments/charges/index.js';

/*
 * F7-C5: as ferramentas da Sofia montadas sobre o Postgres de verdade (papel da aplicação, RLS forçado). Só o que fala com o mundo é
 * falso: o provedor de pagamento e o de WhatsApp, que contam as chamadas. Usado pela integração e pelo processo que ela derruba.
 */
export type Scope = { tenantId: string; companyId: string };
export const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
export const TOOLS = ['whatsapp.send_text', 'deals.apply_discount', 'finance.create_receivable', 'opportunities.create', 'quotes.create', 'reminders.create', 'charges.create', 'messages.send_template'] as const;

export const connect = (url: string | undefined): DatabaseService =>
  new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: url, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' })));

export function buildActions(database: DatabaseService, scope: Scope, agentId: string, options: { provider?: FakePaymentProvider; onAudit?: (resource: string) => Promise<void> } = {}) {
  const provider = options.provider ?? new FakePaymentProvider();
  const sent: Array<{ to: string; text: string; template: string | undefined }> = [];
  const repository = new DrizzleOmnichannelRepository(database, undefined, dunningOutboundPolicy(new DrizzleDunningRepository(database)));
  const providers = new ChannelProviderRegistry();
  providers.register(new CallbackChannelProvider('meta_whatsapp', async () => ({ state: 'healthy' }), async (input) => {
    await input.confirm?.();
    sent.push({ to: input.recipient.phone ?? input.recipient.externalId, text: input.body, template: input.template?.name });
    return { providerMessageId: `wamid.${randomUUID()}`, status: 'accepted' };
  }));
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
  const auditTrail = { record: trail.record.bind(trail), recordInTransaction: async (...args: Parameters<typeof trail.recordInTransaction>) => { await trail.recordInTransaction(...args); await options.onAudit?.(args[1].resource); } };
  const log = { error: () => undefined, warn: () => undefined, info: () => undefined };
  const decorators: Record<string, unknown> = {
    log, database, auditTrail,
    billing: { features: { requireFeature: async () => ({}) }, licenses: { validateLicense: async () => ({ allowed: true }) } },
    inbox: new InboxService(new DrizzleInboxRepository(database), undefined, repository, { attendants: async () => [] }),
    omnichannelOutbox: new OmnichannelOutboxWorker(repository, createOmnichannelOutboxProcessor(repository, providers), { workerId: `c5-${process.pid}-${randomUUID().slice(0, 8)}` }),
    whatsappChannels: { choose: async () => 'meta_whatsapp', assertEvolutionAllowed: async () => undefined },
    integrationConnections: { resolveRuntimeCredentialSet: async () => ({ credentials: { phoneNumberId: '100000000000001' } }) },
    companySettings: { get: async () => ({}) },
  };
  const app = { ...decorators, hasDecorator: (name: string) => name in decorators } as unknown as FastifyInstance;
  const registry = createBuiltinAgentToolRegistry(app, database, {
    business: (context) => {
      const bound = context.database ?? database;
      const charges = new DrizzleChargesRepository(bound);
      return { ...postgresPorts(app, bound, context), charges: (): ReturnType<BusinessActionPorts['charges']> => ({
        backend: { repository: charges, publicScope: charges, transaction: (target, work) => bound.withTenantScope(target, work) } as ChargesBackend<unknown>,
        router: fakePaymentRouter(provider), tokenSecret: CHARGES_SECRET, publicBaseUrl: 'https://app.dz23.test',
      }) };
    },
  });
  const agent = { id: agentId, ...scope, name: 'Sofia', type: 'Operações', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '' };
  const service = new AgentToolService(new DrizzleAgentToolRepository(database), new InMemoryAgentExecutionRepository([agent]), registry, 'segredo-SINTETICO-das-acoes-0123456789abcdef');
  return { service, app, provider, sent };
}
export type Actions = ReturnType<typeof buildActions>;

/** Tudo com o escopo da empresa, pelo dono das tabelas. */
export async function inScope<T>(admin: Client, scope: Scope, work: () => Promise<T>): Promise<T> {
  await admin.query('BEGIN');
  try {
    await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
    const result = await work();
    await admin.query('COMMIT');
    return result;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}

/** Empresa SINTETICA com fila, financeiro, um produto de R$ 49,90, um cliente e a conversa dele, com a janela de 24 horas aberta. */
export async function seedCompany(admin: Client, database: DatabaseService, scope: Scope, agentId: string, digits: { cnpj: string; clientCnpj: string; phone: string }) {
  const queueId = randomUUID();
  const contactId = randomUUID();
  const conversationId = randomUUID();
  await inScope(admin, scope, async () => {
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1::uuid, $1::text, 'SINTETICO', 'active') ON CONFLICT DO NOTHING", [scope.tenantId]);
    await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status, timezone) VALUES ($1::uuid, $2, $1::text, 'SINTETICO', 'active', 'America/Manaus')", [scope.companyId, scope.tenantId]);
    await admin.query(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
      VALUES ($1, $2, true, 'Matriz SINTETICA', $3, 'America/Manaus', 'teste:f7c5', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')`, [scope.tenantId, scope.companyId, digits.cnpj]);
    await admin.query("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name, routing_mode, max_concurrent_per_agent, timezone, active) VALUES ($1, $2, $3, 'Fila SINTETICO', 'manual', 5, 'UTC', true)", [queueId, scope.tenantId, scope.companyId]);
    await admin.query("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data) VALUES ($1, $2, $3, 'agents', '{\"name\":\"Sofia SINTETICA\",\"active\":true}'::jsonb)", [agentId, scope.tenantId, scope.companyId]);
  });
  await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
  const product = await database.withTenantScope(scope, (tx) => new DrizzleCatalogRepository(database).create(tx, scope, {
    type: 'produto', format: 'simples', name: 'Caneca SINTETICA', sku: `CAN-${scope.companyId.slice(0, 8)}`, unit: 'UN', salePriceCents: 4990, fiscal: { ncm: '69120000', origin: 0 } }, 'ana'));
  const party = await database.withTenantScope(scope, (tx) => new DrizzlePartiesRepository(database).create(tx, scope, {
    kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO', mobile: digits.phone, document: { kind: 'cnpj', value: digits.clientCnpj }, taxpayerIndicator: 'nao_contribuinte',
    addresses: [{ kind: 'principal', street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', cityIbge: '3550308', state: 'SP', postalCode: '01001000' }] }, 'ana'));
  const address = `55${digits.phone}`;
  await inScope(admin, scope, async () => {
    await admin.query(`INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, phone, display_name, party_id, party_link_status, party_linked_by, party_linked_at, created_at, updated_at)
      VALUES ($1, $2, $3, 'meta_whatsapp', $4, $4, 'Pessoa SINTETICA', $5, 'confirmado', 'ana', now(), now(), now())`, [contactId, scope.tenantId, scope.companyId, address, party.id]);
    await admin.query(`INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, customer_name, channel, status, priority, version, unread_count, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'SINTETICO', 'meta_whatsapp', 'open', 'normal', 1, 0, now(), now())`, [conversationId, scope.tenantId, scope.companyId, contactId, queueId]);
    await admin.query(`INSERT INTO public.inbox_messages (id, tenant_id, company_id, conversation_id, direction, body, idempotency_key, created_at)
      VALUES ($1::uuid, $2, $3, $4, 'inbound', 'SINTETICO', $1::text, now())`, [randomUUID(), scope.tenantId, scope.companyId, conversationId]);
  });
  return { queueId, contactId, conversationId, partyId: party.id, productId: product.id, address };
}
