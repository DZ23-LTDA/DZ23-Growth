import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { CompanyInboxPeople, DrizzleInboxRepository, InboxService, readActivePeople } from '../api/src/inbox/index.js';
import { DrizzleOmnichannelRepository } from '../api/src/omnichannel/index.js';
import { buildTestApp } from './helpers/app.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-F7-W2B (defeito 2): quem pode ser responsável pela conversa, pela rota HTTP, no Postgres real, com o papel da aplicação, RLS e o
 * acesso de cada pessoa lido do banco (nada liberado por mock). O app de teste usa memória no atendimento; aqui recebe os
 * repositórios de produção. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

type Name = 'dona' | 'ana' | 'bia' | 'vendedora' | 'leitora' | 'suspensa' | 'desligada' | 'vizinha';
/** [papel no inquilino, papel na empresa, situação na empresa, situação do usuário] */
const PEOPLE: Record<Name, [string, string, string, string]> = {
  dona: ['tenant_owner', 'company_owner', 'active', 'active'], ana: ['operator', 'manager', 'active', 'active'], bia: ['operator', 'manager', 'active', 'active'],
  vendedora: ['operator', 'sales', 'active', 'active'], leitora: ['operator', 'viewer', 'active', 'active'], suspensa: ['operator', 'manager', 'suspended', 'active'],
  desligada: ['operator', 'manager', 'active', 'disabled'], vizinha: ['operator', 'manager', 'active', 'active'],
};

describeWithDatabase('FIX-F7-W2B: responsável pela conversa no PostgreSQL', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const ids = Object.fromEntries(Object.keys(PEOPLE).map((name) => [name, randomUUID()])) as Record<Name, string>;
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let inbox: InboxService;
  let queueId = '';
  const placeOf = (name: Name) => (name === 'vizinha' ? B : A);

  const rows = async (scope: EstoqueScope, text: string, ...values: unknown[]) => {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      const result = await admin.query<Record<string, unknown>>(text, values);
      await admin.query('COMMIT');
      return result.rows;
    } catch (error) { await admin.query('ROLLBACK'); throw error; }
  };
  const call = async (name: Name, method: 'GET' | 'PATCH', url: string, payload?: object) => {
    const scope = placeOf(name);
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ tenantId: scope.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [scope] } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(ids[name]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    const response = await context.app.inject({ method, url: `${url}${url.includes('?') ? '&' : '?'}companyId=${scope.companyId}`, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    const body = response.json() as { data?: unknown; error?: { code: string; message: string } };
    return { status: response.statusCode, data: body.data as never, error: body.error && { code: body.error.code, message: body.error.message } };
  };
  const open = async (assignee: string | null = null) => {
    const { id } = await inbox.create({ ...A, actorId: ids.dona, queueId, customerName: 'Cliente SINTETICO', channel: 'web_chat' });
    if (assignee) await rows(A, "UPDATE public.inbox_conversations SET assignee_actor_id = $2, status = 'assigned' WHERE id = $1", id, assignee);
    return id;
  };
  const give = (who: Name, id: string, assigneeActorId: string, expectedVersion = 1) => call(who, 'PATCH', `/api/inbox/conversations/${id}`, { expectedVersion, assigneeActorId, status: 'assigned' });
  const assigneeOf = async (id: string) => (await rows(A, 'SELECT assignee_actor_id, version::int AS version FROM public.inbox_conversations WHERE id = $1', id))[0];

  beforeAll(async () => {
    await admin.connect();
    [A, B] = (await createTenantWithCompanies(admin, 'f7w2b', 2)).scopes as [EstoqueScope, EstoqueScope];
    for (const [name, [tenantRole, companyRole, status, userStatus]] of Object.entries(PEOPLE) as Array<[Name, typeof PEOPLE[Name]]>) {
      const scope = placeOf(name);
      await admin.query('INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, $4)', [ids[name], `f7w2b-${ids[name]}@exemplo.test`, `${name} SINTETICO`, userStatus]);
      await rows(scope, "INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, $3, 'active')", scope.tenantId, ids[name], tenantRole);
      await rows(scope, 'INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)', scope.tenantId, scope.companyId, ids[name], companyRole, status);
    }
    context = await buildTestApp({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' });
    const { app, database } = context;
    // Assinatura não é o assunto daqui; a recusa (402) tem teste próprio.
    vi.spyOn(app.billing.licenses, 'validateLicense').mockResolvedValue({ allowed: true } as Awaited<ReturnType<typeof app.billing.licenses.validateLicense>>);
    inbox = new InboxService(new DrizzleInboxRepository(database), undefined, new DrizzleOmnichannelRepository(database), new CompanyInboxPeople((scope) => readActivePeople(database, scope), app.access));
    Object.assign(app, { inbox });
  });
  beforeEach(async () => {
    queueId = (await inbox.createQueue({ ...A, actorId: ids.dona, name: `Fila ${randomUUID().slice(0, 8)}`, routingMode: 'manual', maxConcurrentPerAgent: 50, timezone: 'UTC' })).id;
  });
  // A trilha é só-inserção; o banco da integração é descartável.
  afterAll(async () => { await context?.close().catch(() => undefined); vi.restoreAllMocks(); await admin.end(); });

  it('assumir grava o id; o colega recebe o id e acha o nome na lista', async () => {
    const id = await open();
    expect(await give('ana', id, ids.ana)).toMatchObject({ status: 200, data: { assigneeActorId: ids.ana, version: 2 } });
    const seen = (await call('bia', 'GET', '/api/inbox/conversations')).data as Array<{ id: string; assigneeActorId?: string }>;
    expect(seen.find((row) => row.id === id)?.assigneeActorId).toBe(ids.ana);
    const people = (await call('bia', 'GET', '/api/users')).data as { items: Array<{ id: string; name: string }> };
    expect(people.items.find((row) => row.id === ids.ana)?.name).toBe('ana SINTETICO');
  });

  it('transferir: a lista traz quem pode atender, e o servidor aceita exatamente esses', async () => {
    const id = await open();
    const list = (await call('ana', 'GET', `/api/inbox/v2/conversations/${id}/assignees`)).data as Array<{ id: string }>;
    expect(list.map((row) => row.id).sort()).toEqual([ids.dona, ids.ana, ids.bia].sort());
    const accepted: string[] = [];
    for (const name of Object.keys(PEOPLE) as Name[]) if ((await give('ana', await open(), ids[name])).status === 200) accepted.push(ids[name]);
    expect(accepted.sort()).toEqual(list.map((row) => row.id).sort());
  });

  it('outra empresa, inexistente, suspensa, desligada, sem Editar e só leitura: mesma recusa, e nada muda', async () => {
    const answers = new Set<string>();
    for (const target of [ids.vizinha, randomUUID(), 'Você', ids.suspensa, ids.desligada, ids.vendedora, ids.leitora]) {
      const id = await open();
      const answer = await give('ana', id, target);
      answers.add(JSON.stringify([answer.status, answer.error]));
      expect(await assigneeOf(id)).toEqual({ assignee_actor_id: null, version: 1 });
    }
    expect([...answers]).toEqual([JSON.stringify([409, { code: 'INBOX_ASSIGNEE_UNAVAILABLE', message: 'Esta pessoa não pode atender esta conversa.' }])]);
  });

  it('conversa de outra empresa → 404 igual ao da inexistente, na lista e na troca', async () => {
    const id = await open();
    for (const [method, url, body] of [['GET', (value: string) => `/api/inbox/v2/conversations/${value}/assignees`, undefined], ['PATCH', (value: string) => `/api/inbox/conversations/${value}`, { expectedVersion: 1, assigneeActorId: ids.vizinha }]] as const) {
      const [foreign, missing] = [await call('vizinha', method, url(id), body), await call('vizinha', method, url(randomUUID()), body)];
      expect(foreign).toEqual(missing);
      expect(foreign.status).toBe(404);
    }
  });

  it('quem não edita o atendimento não assume nem para si', async () => {
    const id = await open();
    expect((await give('vendedora', id, ids.vendedora)).status).toBe(403);
    expect((await give('leitora', id, ids.leitora)).status).toBe(403);
    expect(await assigneeOf(id)).toMatchObject({ assignee_actor_id: null });
  });

  it('responsável antigo ("Você" ou id desconhecido): a conversa abre, muda de situação e pode ser assumida', async () => {
    for (const old of ['Você', randomUUID()]) {
      const id = await open(old);
      expect(await call('ana', 'PATCH', `/api/inbox/conversations/${id}`, { expectedVersion: 1, status: 'resolved', assigneeActorId: old })).toMatchObject({ status: 200, data: { status: 'resolved', assigneeActorId: old } });
      expect(await give('ana', id, ids.ana, 2)).toMatchObject({ status: 200, data: { assigneeActorId: ids.ana } });
    }
  });

  it('disputa, 25 vezes: duas pessoas assumem ao mesmo tempo; uma fica, a outra recebe o aviso, e fica uma troca na trilha', async () => {
    for (let round = 0; round < 25; round += 1) {
      const id = await open();
      const [ana, bia] = await Promise.all([give('ana', id, ids.ana), give('bia', id, ids.bia)]);
      const [winner, loser] = ana.status === 200 ? [ids.ana, bia] : [ids.bia, ana];
      expect([ana.status, bia.status].sort()).toEqual([200, 409]);
      expect(loser.error?.code).toBe('INBOX_VERSION_CONFLICT');
      expect(await assigneeOf(id)).toEqual({ assignee_actor_id: winner, version: 2 });
      expect(await rows(A, "SELECT metadata->>'toAssigneeActorId' AS para FROM public.inbox_audit_events WHERE conversation_id = $1 AND action = 'conversation.updated'", id)).toEqual([{ para: winner }]);
    }
  });
});
