import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { buildRealPublicApi, companyRows, realIdentities, seedPeopleAndPlan } from './helpers/f7-api-v1-real.js';
import { TOOLS, buildActions, connect, seedCompany } from './helpers/f7-acoes-previa.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseService } from '../api/src/database/index.js';
import type { Actions, Scope } from './helpers/f7-acoes-previa.js';

/*
 * JUNCAO-W3A da F7 no Postgres real (dz23_app, RLS forçado): as ações da Sofia pela ROTA, com sessão, token de aplicativo e chave de API de
 * verdade. Propor, aprovar e executar no mesmo caminho da tela; quem não é pessoa com sessão é recusado sem mudar nada. Só o provedor de
 * pagamento e o de WhatsApp são falsos, e contam as chamadas. Dados SINTETICOS; banco descartável (as trilhas são só-inserção).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const redisUrl = process.env.REDIS_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL', 'REDIS_INTEGRATION_URL']);
const DECISIONS = ['approve', 'cancel', 'resume'] as const;
type Operation = { id: string; status: string; previewHash: string; preview: { valorCents: number | null } };
type Answer = { status: number; code: string | undefined; data: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

describeWithDatabase('JUNCAO-W3A da F7: ações da Sofia pela rota no Postgres', () => {
  const tenantId = randomUUID();
  const A: Scope = { tenantId, companyId: randomUUID() };
  const B: Scope = { tenantId, companyId: randomUUID() };
  const agentId = randomUUID();
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let actions: Actions;
  let real: Awaited<ReturnType<typeof buildRealPublicApi>>;
  let people: Awaited<ReturnType<typeof seedPeopleAndPlan>>;
  let seeded: Awaited<ReturnType<typeof seedCompany>>;
  let ana: string;

  const rows = (text: string, ...values: unknown[]) => companyRows(admin, A, text, ...values);
  const count = async (table: string) => Number((await rows(`SELECT count(*)::int AS total FROM public.${table} WHERE tenant_id::text = $1 AND company_id::text = $2`, A.tenantId, A.companyId))[0]!.total);
  /** Tudo o que uma ação poderia mudar, dentro e fora do banco. */
  const world = async () => ({
    documents: await count('sales_documents'), opportunities: await count('crm_opportunities'), charges: await count('fin_charges'), messages: await count('inbox_messages'), records: await count('workspace_records'),
    operations: await rows('SELECT id::text AS id, status, approved_by, completed_at, error_code FROM public.agent_tool_operations WHERE tenant_id::text = $1 AND company_id::text = $2 ORDER BY id', A.tenantId, A.companyId), provider: actions.provider.calls.length, sent: actions.sent.length,
  });
  const call = async (token: string, method: 'POST' | 'PUT' | 'GET', url: string, payload?: object): Promise<Answer> => {
    const answer = await real.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    const body = answer.json() as { code?: string; error?: { code?: string }; data?: unknown };
    return { status: answer.statusCode, code: body.code ?? body.error?.code, data: body.data };
  };
  const propose = async (toolName: string, payload: object, token = ana): Promise<Operation> => {
    const answer = await call(token, 'POST', `/api/agents/${agentId}/tools/${toolName}/execute`, { payload, idempotencyKey: `rota-${randomUUID()}` });
    expect([toolName, answer.status], JSON.stringify(answer)).toEqual([toolName, 200]);
    return answer.data as Operation;
  };
  const decide = (token: string, operation: Operation, action: typeof DECISIONS[number], previewHash = operation.previewHash) => call(token, 'POST', `/api/agent-tool-operations/${operation.id}/${action}`, action === 'approve' ? { previewHash } : undefined);
  const quote = () => propose('quotes.create', { conversationId: seeded.conversationId, items: [{ itemId: seeded.productId, quantity: '2' }] });

  beforeAll(async () => {
    await admin.connect();
    database = connect(appUrl);
    seeded = await seedCompany(admin, database, A, agentId, { cnpj: '12345678000195', clientCnpj: '11222333000181', phone: '11987650001' });
    await seedCompany(admin, database, B, randomUUID(), { cnpj: '11444777000161', clientCnpj: '19131243000197', phone: '11987650002' });
    people = await seedPeopleAndPlan(admin, A, B);
    actions = buildActions(database, A, agentId);
    real = await buildRealPublicApi({ database: appUrl!, redis: redisUrl! }, {}, { agentTools: actions.service });
    ana = await realIdentities(real).session(people.ana, A);
    for (const toolName of [...TOOLS, 'tasks.create']) expect((await call(ana, 'PUT', `/api/agents/${agentId}/tools/${toolName}`, { enabled: true })).status, toolName).toBe(200);
    for (const agent of [{}, { agentId }]) expect((await call(ana, 'PUT', '/api/agent-tool-limits', { ...agent, executionsPerHour: 10_000, costUnitsPerHour: 10_000, concurrentTools: 100 })).status).toBe(200);
    await rows(`INSERT INTO public.messaging_templates (tenant_id, company_id, meta_template_id, name, language, category, status, body_text, variables, supported, synced_at)
      VALUES ($1, $2, 'pedido_saiu', 'pedido_saiu', 'pt_BR', 'utilidade', 'APPROVED', 'Olá {{1}}, seu pedido saiu.', '["1"]'::jsonb, true, now())`, A.tenantId, A.companyId);
  });
  afterAll(async () => {
    await real?.close();
    await Promise.allSettled([admin.end(), database?.shutdown()]);
  });

  it('propor, aprovar e executar pela rota: a proposta não grava nada; aprovada, grava uma vez com o valor da prévia', async () => {
    const title = await propose('finance.create_receivable', { customerId: seeded.partyId, customerName: 'x', amount: 10.1, dueDate: '2027-12-20', description: 'Mensalidade SINTETICA' });
    expect((await decide(ana, title, 'approve')).data).toMatchObject({ status: 'completed' });
    const [{ id: installmentId }] = await rows('SELECT id::text AS id FROM public.fin_installments WHERE tenant_id::text = $1 AND company_id::text = $2', A.tenantId, A.companyId) as [{ id: string }];
    const cases: Array<[tool: string, payload: object, table: string, cents: number | null]> = [
      ['quotes.create', { conversationId: seeded.conversationId, items: [{ itemId: seeded.productId, quantity: '2' }] }, 'sales_documents', 9_980],
      ['opportunities.create', { title: 'Reforma SINTETICA', valueCents: 12_345, conversationId: seeded.conversationId }, 'crm_opportunities', 12_345],
      ['reminders.create', { title: 'Ligar SINTETICO', dueAt: '2027-12-20T14:00:00.000Z', partyId: seeded.partyId }, 'workspace_records', null],
      ['charges.create', { installmentId, kind: 'pix' }, 'fin_charges', 1_010],
    ];
    for (const [tool, payload, table, cents] of cases) {
      const before = await count(table);
      const calls = actions.provider.calls.length;
      const operation = await propose(tool, payload);
      expect([tool, operation.status, operation.preview.valorCents, await count(table), actions.provider.calls.length]).toEqual([tool, 'pending_approval', cents, before, calls]);
      const listed = await call(ana, 'GET', '/api/agent-tool-operations?status=pending_approval');
      expect((listed.data as Operation[]).find(({ id }) => id === operation.id)?.previewHash).toBe(operation.previewHash);
      // Sem o resumo da prévia, ou com o de outra, ninguém aprova.
      expect((await decide(ana, operation, 'approve', 'f'.repeat(64))).status).toBe(409);
      expect((await call(ana, 'POST', `/api/agent-tool-operations/${operation.id}/approve`, {})).status).toBeGreaterThanOrEqual(400);
      expect([tool, await count(table)]).toEqual([tool, before]);
      const done = await decide(ana, operation, 'approve');
      expect([tool, done.status, done.data?.status], JSON.stringify(done)).toEqual([tool, 200, 'completed']);
      expect([tool, await count(table)]).toEqual([tool, before + 1]);
      await decide(ana, operation, 'approve');
      expect([tool, await count(table)]).toEqual([tool, before + 1]);
      expect(await rows('SELECT status, approved_by FROM public.agent_tool_operations WHERE id = $1', operation.id)).toEqual([{ status: 'completed', approved_by: people.ana }]);
    }
    expect(actions.provider.calls.map(({ amountCents }) => amountCents)).toEqual([1_010]);
    expect(await rows('SELECT total::text AS total FROM public.sales_documents WHERE tenant_id::text = $1 AND company_id::text = $2', A.tenantId, A.companyId)).toEqual([{ total: '99.80' }]);
  });

  it('token de aplicativo e chave de API de verdade, da própria dona, não aprovam, não cancelam e não retomam: nada muda, e a sessão dela ainda decide', async () => {
    const identities = realIdentities(real);
    const { oneTimeToken: key } = await real.app.developerApiKeys.create({ ...A, actorId: people.ana, requestId: 'semente', name: 'Chave SINTETICA', environment: 'production', permissions: ['contacts:read', 'contacts:write', 'sales:read', 'sales:write'], ipAllowlist: [] });
    const app = await identities.appToken(people.ana, A, ['contacts:read', 'contacts:write', 'sales:read', 'sales:write']);
    // As duas credenciais são boas: abrem a API.
    for (const token of [key, app]) expect((await call(token, 'GET', '/api/v1/contacts')).status).toBe(200);

    const pending = [
      await quote(),
      await propose('opportunities.create', { title: 'Token SINTETICO', valueCents: 100 }),
      await propose('reminders.create', { title: 'Token SINTETICO', dueAt: '2027-12-20T14:00:00.000Z' }),
      await propose('messages.send_template', { partyId: seeded.partyId, template: { name: 'pedido_saiu', language: 'pt_BR', params: ['Ana SINTETICA'] } }),
    ];
    // Uma tarefa que falhou é a única que se retoma: executa na hora, então o token também não pode.
    const failed = await propose('tasks.create', { title: 'Retomar SINTETICO' });
    await rows("UPDATE public.agent_tool_operations SET status = 'failed', error_code = 'AGENT_TOOL_FAILED' WHERE id = $1", failed.id);

    const before = await world();
    for (const token of [key, app]) for (const operation of [...pending, failed]) for (const action of DECISIONS) {
      const answer = await decide(token, operation, action, operation.previewHash ?? 'f'.repeat(64));
      expect([401, 403], `${action}: ${JSON.stringify(answer)}`).toContain(answer.status);
      expect(answer.data ?? null).toBeNull();
    }
    expect(await world()).toEqual(before);

    const records = await count('workspace_records');
    expect((await decide(ana, failed, 'resume')).data).toMatchObject({ status: 'completed' });
    expect(await count('workspace_records')).toBe(records + 1);
    expect((await decide(ana, pending[0]!, 'approve')).data).toMatchObject({ status: 'completed' });
    expect((await decide(ana, pending[1]!, 'cancel')).data).toMatchObject({ status: 'cancelled' });
    expect((await decide(ana, pending[1]!, 'approve')).status).toBe(409);
  });

  it('pessoa sem o perfil de aprovar é recusada, e a outra empresa responde como se a ação não existisse', async () => {
    const operation = await quote();
    const before = await world();
    const identities = realIdentities(real);
    const profile = randomUUID();
    await rows('INSERT INTO public.access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', profile, A.tenantId, A.companyId, 'Só vê SINTETICO');
    for (const [resource, granted] of [['sofia', ['view', 'create']], ['sales', ['view', 'create']]] as const) await rows('INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, $4, $5)', profile, A.tenantId, A.companyId, resource, granted);
    await rows('UPDATE public.company_memberships SET access_profile_id = $1 WHERE user_id = $2 AND company_id = $3', profile, people.beto, A.companyId);
    expect((await decide(await identities.session(people.beto, A), operation, 'approve')).status).toBe(403);
    expect((await decide(await identities.session(people.ana, B), operation, 'approve')).status).toBe(404);
    expect(await world()).toEqual(before);
  });
});
