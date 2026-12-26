import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresCompanyTimeZone, postgresReportReadExecutor, reportRunContextOf, reportScopeOf } from '../api/src/reports/engine/index.js';
import { postgresCustomerHealthReader } from '../api/src/reports/indicators/customer-health.reader.js';
import { HEALTH_SOURCES, customerHealth } from '../api/src/reports/indicators/customer-health.service.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { cleanupTenant } from './helpers/f6-risco-limpeza.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { HealthSource } from '../api/src/reports/indicators/customer-health.service.js';

/*
 * FIX-REV-B, M4 e B4 (REQ-F6-039): a Saúde do cliente lê a caixa de entrada (`inbox_conversations`) e o negócio ganho pela situação.
 * Conversa só é do cliente com telefone idêntico e um cadastro só (a regra da F7, R-F7-03). Sem certeza, o fator fica sem dado (50).
 * Como dz23_app, com RLS, no Postgres real. Dados SINTETICOS; agora = 21/12/2026 12:00 em Brasília.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Scope = { tenantId: string; companyId: string };
const NOW = new Date('2026-12-21T15:00:00.000Z');
const ANA = 'u-ana';
const OTHER = 'u-outro';
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const profile = (grants: Array<[string, boolean]>, isOwner = false): EffectiveAccess => ({
  profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner,
  grants: grants.map(([resource, ownOnly]) => ({ resource, actions: ['view'], ownOnly })) as EffectiveAccess['grants'],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER = profile([], true);

describeWithDatabase('FIX-REV-B M4/B4: saúde do cliente com as conversas da caixa de entrada (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let A: Scope;
  let B: Scope;
  const c: Record<string, string> = {};

  async function insert(scope: Scope, table: string, values: Record<string, unknown>): Promise<string> {
    const row: Record<string, unknown> = { id: randomUUID(), tenant_id: scope.tenantId, company_id: scope.companyId, ...values };
    const keys = Object.keys(row);
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.${table} (${keys.join(', ')}) VALUES (${keys.map((_, index) => `$${index + 1}`).join(', ')})`, Object.values(row));
    return String(row.id);
  }
  const customer = (scope: Scope, name: string, phone: string | null, days: number, extra: Record<string, unknown> = {}) => insert(scope, 'parties', {
    kind: 'pj', roles: ['customer'], name: `${name} SINTETICO`, phone, owner_id: ANA, created_at: daysAgo(days), updated_at: daysAgo(days), created_by: 'teste:revb', updated_by: 'teste:revb', ...extra });
  const queues = new Map<Scope, string>();
  async function talk(scope: Scope, channel: string, externalId: string, days: number, values: Record<string, unknown> = {}, phone: string | null = null): Promise<string> {
    const contact = await insert(scope, 'inbox_contacts', { channel, external_id: externalId, phone });
    return insert(scope, 'inbox_conversations', { contact_id: contact, queue_id: queues.get(scope), channel, provider_conversation_id: externalId, customer_name: 'Contato SINTETICO', status: 'resolved',
      assignee_actor_id: OTHER, created_at: daysAgo(days), updated_at: daysAgo(days), ...values });
  }
  const oldThread = (scope: Scope, data: Record<string, unknown>, days: number) => insert(scope, 'workspace_records', { resource: 'whatsapp',
    data: JSON.stringify({ recordType: 'inbox_thread', ...data }), created_by: 'teste:revb', updated_by: 'teste:revb', created_at: daysAgo(days), updated_at: daysAgo(days) });
  async function deal(partyId: string, stageName: string, kind: 'ganha' | 'perdida'): Promise<void> {
    const pipeline = await insert(A, 'crm_pipelines', { name: `Funil ${stageName}`, created_by: 'teste:revb' });
    const stage = await insert(A, 'crm_stages', { pipeline_id: pipeline, name: stageName, position: 0, kind, created_by: 'teste:revb' });
    await insert(A, 'crm_opportunities', { pipeline_id: pipeline, stage_id: stage, party_id: partyId, title: 'Oportunidade SINTETICO', value: 100, owner_id: ANA, status: kind,
      [kind === 'ganha' ? 'won_at' : 'lost_at']: daysAgo(5), ...(kind === 'perdida' ? { lost_reason: 'Preço SINTETICO' } : {}), created_by: 'teste:revb' });
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    [A, B] = (await createTenantWithCompanies(admin, 'revb-m4', 2)).scopes as [Scope, Scope];
    for (const scope of [A, B]) queues.set(scope, await insert(scope, 'inbox_queues', { name: 'Fila SINTETICO' }));

    c.maria = await customer(A, 'Maria', '(11) 98765-4321', 300);
    // A mesma conversa espelhada no registro antigo (mesmo telefone) e uma antiga de verdade, de outro número.
    await talk(A, 'meta_whatsapp', '5511987654321', 2, { status: 'open', first_response_due_at: daysAgo(1), assignee_actor_id: ANA });
    await oldThread(A, { clientId: c.maria, contactWaId: '5511987654321', status: 'Aberta', slaDueAt: daysAgo(1), ownerId: ANA }, 2);
    await oldThread(A, { clientId: c.maria, contactWaId: '5511911112222', status: 'Resolvida', ownerId: ANA }, 40);
    // Telefone só no contato da empresa; endereço do outro provedor.
    c.contato = await customer(A, 'Contato da empresa', null, 300);
    await insert(A, 'party_contacts', { party_id: c.contato, name: 'Compras SINTETICO', phone: '+55 31 97777-0001', created_by: 'teste:revb', updated_by: 'teste:revb' });
    await talk(A, 'evolution', '5531977770001@s.whatsapp.net', 10);
    // Dois cadastros com o mesmo telefone: não dá para saber de quem é.
    c.gemeoUm = await customer(A, 'Gêmeo um', '11 96666-0001', 300);
    c.gemeoDois = await customer(A, 'Gêmeo dois', null, 300, { mobile: '11966660001' });
    await talk(A, 'meta_whatsapp', '5511966660001', 1);
    // Só bate sem o nono dígito, ou o telefone foi digitado no chat do site: sugestão, não certeza.
    c.nono = await customer(A, 'Nono dígito', '(21) 8555-0001', 300);
    await talk(A, 'meta_whatsapp', '5521985550001', 1);
    c.site = await customer(A, 'Chat do site', '(41) 98444-0001', 300);
    await talk(A, 'web_chat', 'visitante-SINTETICO', 1, {}, '(41) 98444-0001');
    // Sem telefone no cadastro, com conversa de número desconhecido na caixa.
    c.semTelefone = await customer(A, 'Sem telefone', null, 300);
    await talk(A, 'meta_whatsapp', '5551983330001', 1);
    // Telefone próprio e nenhuma conversa: a regra do cadastro continua (90 − 0,5 × 100).
    c.quieto = await customer(A, 'Quieto', '(61) 98222-0001', 100);
    c.perdeu = await customer(A, 'Perdeu', '(61) 98222-0002', 0);
    await deal(c.perdeu, 'Fechado perdido', 'perdida');
    c.ganhou = await customer(A, 'Ganhou', '(61) 98222-0003', 0);
    await deal(c.ganhou, 'Contrato assinado', 'ganha');
    // Empresa B com o mesmo telefone da Maria: nunca conta na A.
    c.mariaB = await customer(B, 'Maria da B', '(11) 98765-4321', 20);
    await talk(B, 'meta_whatsapp', '5511987654321', 5);
  }, 60_000);

  afterAll(async () => {
    if (A) await cleanupTenant(admin, A.tenantId, [A.companyId, B.companyId], ['inbox_conversations', 'inbox_contacts', 'inbox_queues', 'crm_opportunities', 'crm_stages', 'crm_pipelines', 'workspace_records', 'party_contacts']);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  async function healthOf(scope: Scope, access: EffectiveAccess) {
    const timeZone = await postgresCompanyTimeZone(database)(scope);
    const reportScope = reportScopeOf({ ...scope, actorId: ANA, access, memberBusinessUnitIds: [], timeZone, now: NOW });
    const result = await postgresReportReadExecutor(database).run({ ...scope, businessUnitIds: reportScope.businessUnitIds, statementTimeoutMs: 15_000 }, (snapshot) =>
      customerHealth({ ctx: reportRunContextOf(reportScope, snapshot, NOW), query: { page: 1, pageSize: 50 }, enabledSources: new Set<HealthSource>(HEALTH_SOURCES), reader: postgresCustomerHealthReader }));
    return { result, factor: (id: string, key: string) => result.items.find((item) => item.customerId === id)?.factors.find((item) => item.key === key) };
  }

  it('telefone idêntico de um cadastro só: a conversa da caixa conta, uma vez, e a antiga de outro número continua', async () => {
    const { factor } = await healthOf(A, OWNER);
    // 40 + 25; duas conversas (a da caixa e a antiga), a espelhada não conta de novo.
    expect(factor(c.maria!, 'engajamento')).toMatchObject({ value: 65, detail: '0 negócios, 2 conversas' });
    // 85 − 30 por UMA conversa fora do prazo; 100 − 2 × 2 dias.
    expect(factor(c.maria!, 'atendimento')).toMatchObject({ value: 55 });
    expect(factor(c.maria!, 'recencia')).toMatchObject({ value: 96 });
    expect(factor(c.contato!, 'recencia')).toMatchObject({ value: 80, neutral: false });
  });

  it.each([['gemeoUm', 'telefone repetido'], ['gemeoDois', 'telefone repetido'], ['nono', 'nono dígito'], ['site', 'telefone digitado no site'], ['semTelefone', 'cadastro sem telefone']])(
    '%s (%s): sem ligação certa, o fator fica sem dado e não tira ponto', async (id) => {
      const { factor } = await healthOf(A, OWNER);
      expect(factor(c[id]!, 'atendimento')).toMatchObject({ value: 50, neutral: true });
      expect(factor(c[id]!, 'recencia')).toMatchObject({ value: 50, neutral: true, detail: expect.stringContaining('sem ligação certa') as string });
    });

  it('cliente com telefone próprio e nenhuma conversa: conta desde o cadastro, como antes', async () => {
    expect((await healthOf(A, OWNER)).factor(c.quieto!, 'recencia')).toMatchObject({ value: 40, neutral: false });
  });

  it('"só as suas" conversas: a da colega não conta para quem não pode vê-la; sem acesso à caixa, nenhuma conta', async () => {
    const own = await healthOf(A, profile([['customers', false], ['reports', false], ['inbox', true]]));
    expect(own.factor(c.maria!, 'recencia')).toMatchObject({ value: 96 });
    expect(own.factor(c.contato!, 'atendimento')).toMatchObject({ neutral: true });
    expect(own.result.partial).toBe(true);
    const none = await healthOf(A, profile([['customers', false], ['reports', false]]));
    expect(none.result.restricted).toContain('conversas');
    expect(none.factor(c.maria!, 'atendimento')).toMatchObject({ neutral: true, restricted: true });
  });

  it('empresa B: só a conversa dela', async () => {
    const { result, factor } = await healthOf(B, OWNER);
    expect(result.items.map((item) => item.customerId)).toEqual([c.mariaB]);
    expect(factor(c.mariaB!, 'recencia')).toMatchObject({ value: 90 });
  });

  it('B4: "Fechado perdido" não é negócio ganho; etapa ganha com outro nome é', async () => {
    const { factor } = await healthOf(A, OWNER);
    expect(factor(c.perdeu!, 'engajamento')).toMatchObject({ value: 60 });
    expect(factor(c.ganhou!, 'engajamento')).toMatchObject({ value: 75 });
  });
});
