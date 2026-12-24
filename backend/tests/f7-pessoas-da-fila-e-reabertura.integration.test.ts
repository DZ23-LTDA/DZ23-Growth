import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { CompanyInboxPeople, DrizzleInboxRepository, InboxService, readActivePeople } from '../api/src/inbox/index.js';
import { DrizzleOmnichannelRepository, OmnichannelService } from '../api/src/omnichannel/index.js';
import { buildTestApp } from './helpers/app.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-F7-W2C: (1) a pessoa da fila é escolhida entre quem pode atender na empresa, e o servidor confere; (2) conversa reaberta segue a
 * mesma regra do assumir, também em fila sem ninguém cadastrado. Postgres real, papel da aplicação, RLS e acesso lido do banco. O app
 * usa só DUAS conexões: uma segunda conexão com a transação aberta travaria as reaberturas simultâneas. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

type Name = 'dona' | 'ana' | 'bia' | 'vendedora' | 'leitora' | 'suspensa' | 'desligada' | 'vizinha';
/** [papel no inquilino, papel na empresa, situação na empresa, situação do usuário] */
const PEOPLE: Record<Name, [string, string, string, string]> = {
  dona: ['tenant_owner', 'company_owner', 'active', 'active'], ana: ['operator', 'manager', 'active', 'active'], bia: ['operator', 'operator', 'active', 'active'],
  vendedora: ['operator', 'sales', 'active', 'active'], leitora: ['operator', 'viewer', 'active', 'active'], suspensa: ['operator', 'manager', 'suspended', 'active'],
  desligada: ['operator', 'manager', 'active', 'disabled'], vizinha: ['tenant_admin', 'company_owner', 'active', 'active'],
};
const LEAVERS: Name[] = ['suspensa', 'desligada', 'vendedora', 'leitora'];

describeWithDatabase('FIX-F7-W2C: pessoas da fila e conversa reaberta no PostgreSQL', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const ids = Object.fromEntries(Object.keys(PEOPLE).map((name) => [name, randomUUID()])) as Record<Name, string>;
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let inbox: InboxService;
  let omnichannel: OmnichannelService;
  let queueId = '';
  let teamId = '';
  let phones = 0;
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
  const call = async (name: Name, method: 'GET' | 'PUT' | 'DELETE', path: string, payload?: object) => {
    const scope = placeOf(name);
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ tenantId: scope.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [scope] } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(ids[name]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    const url = `${path}${path.includes('?') ? '&' : '?'}companyId=${scope.companyId}`;
    const response = await context.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
    const body = response.json() as { data?: unknown; error?: { code: string; message: string } };
    return { status: response.statusCode, data: body.data as never, error: body.error && { code: body.error.code, message: body.error.message } };
  };
  const register = (actorId: string, by: Name = 'dona', place = { queueId, teamId }) => call(by, 'PUT', '/api/inbox/members', { ...place, actorId, capacity: 50, availability: 'online' });
  /** Cadastro como a versão antiga gravava: direto na tabela, sem conferir quem é. */
  const oldRecord = async (actorId: string, availability = 'online') => { const id = randomUUID();
    await rows(A, 'INSERT INTO public.inbox_team_members (id, tenant_id, company_id, team_id, actor_id, capacity, availability) VALUES ($1, $2, $3, $4, $5, 50, $6)', id, A.tenantId, A.companyId, teamId, actorId, availability); return id; };
  const members = async () => ((await call('dona', 'GET', `/api/inbox/members?queueId=${queueId}`)).data as Array<{ actorId: string }>).map((row) => row.actorId).sort();
  /** Conversa resolvida que era da pessoa. */
  const resolvedOf = async (assignee: string) => {
    phones += 1;
    const phone = `55119${String(Date.now()).slice(-5)}${String(phones).padStart(4, '0')}`;
    const { id } = await inbox.create({ ...A, actorId: ids.dona, queueId, customerName: 'Cliente SINTETICO', channel: 'meta_whatsapp', recipient: { externalId: phone, displayName: 'Cliente SINTETICO' } });
    await rows(A, "UPDATE public.inbox_conversations SET assignee_actor_id = $2, status = 'resolved', resolved_at = now() WHERE id = $1", id, assignee);
    return { id, back: () => omnichannel.ingest(A, 'meta_whatsapp', queueId, { providerMessageId: `wamid.${randomUUID()}`, idempotencyKey: `meta:${randomUUID()}`, providerConversationId: phone, sender: { externalId: phone }, kind: 'text', body: 'SINTETICO', occurredAt: new Date() }) };
  };
  const reopened = async (assignee: string) => {
    const { id, back } = await resolvedOf(assignee);
    await back();
    const [row] = await rows(A, "SELECT c.status, c.assignee_actor_id AS quem, a.metadata->>'fromAssigneeActorId' AS saiu FROM public.inbox_conversations AS c JOIN public.inbox_audit_events AS a ON a.conversation_id = c.id AND a.action = 'conversation.reopened' WHERE c.id = $1", id);
    return row;
  };
  const kept = (id: string) => ({ status: 'open', quem: id, saiu: null });
  const released = (id: string) => ({ status: 'open', quem: null, saiu: id });

  beforeAll(async () => {
    await admin.connect();
    [A, B] = (await createTenantWithCompanies(admin, 'f7w2c', 2)).scopes as [EstoqueScope, EstoqueScope];
    for (const [name, [tenantRole, companyRole, status, userStatus]] of Object.entries(PEOPLE) as Array<[Name, typeof PEOPLE[Name]]>) {
      const scope = placeOf(name);
      await admin.query('INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, $3, $4)', [ids[name], `f7w2c-${ids[name]}@exemplo.test`, `${name} SINTETICO`, userStatus]);
      await rows(scope, "INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, $3, 'active')", scope.tenantId, ids[name], tenantRole);
      await rows(scope, 'INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)', scope.tenantId, scope.companyId, ids[name], companyRole, status);
    }
    context = await buildTestApp({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '4000', DATABASE_STATEMENT_TIMEOUT: '20000' });
    const { app, database } = context;
    // Assinatura não é o assunto daqui; a recusa (402) tem teste próprio.
    vi.spyOn(app.billing.licenses, 'validateLicense').mockResolvedValue({ allowed: true } as Awaited<ReturnType<typeof app.billing.licenses.validateLicense>>);
    const channel = new DrizzleOmnichannelRepository(database);
    omnichannel = new OmnichannelService(channel);
    inbox = new InboxService(new DrizzleInboxRepository(database), undefined, channel, new CompanyInboxPeople((scope) => readActivePeople(database, scope), app.access));
    Object.assign(app, { inbox });
  });
  beforeEach(async () => {
    queueId = (await inbox.createQueue({ ...A, actorId: ids.dona, name: `Fila ${randomUUID().slice(0, 8)}`, routingMode: 'manual', maxConcurrentPerAgent: 50, timezone: 'UTC' })).id;
    teamId = (await inbox.createTeam({ ...A, actorId: ids.dona, queueId, name: `Equipe ${randomUUID().slice(0, 8)}` })).id;
  });
  // A trilha é só-inserção; o banco da integração é descartável.
  afterAll(async () => { await context?.close().catch(() => undefined); vi.restoreAllMocks(); await admin.end(); });

  it('a lista traz só quem pode atender, com id e nome, e o cadastro aceita exatamente esses', async () => {
    const list = await call('dona', 'GET', '/api/inbox/v2/attendants');
    expect(list).toMatchObject({ status: 200, data: [{ id: ids.ana, name: 'ana SINTETICO' }, { id: ids.bia, name: 'bia SINTETICO' }, { id: ids.dona, name: 'dona SINTETICO' }] });
    expect(Object.keys((list.data as object[])[0]!).sort()).toEqual(['id', 'name']);
    const accepted: string[] = [];
    for (const id of Object.values(ids)) if ((await register(id)).status === 200) accepted.push(id);
    expect(accepted.sort()).toEqual([ids.ana, ids.bia, ids.dona].sort());
    expect(await members()).toEqual(accepted.sort());
  });

  it('nome digitado, outra empresa, inexistente, suspensa, desligada e sem acesso: mesma recusa, e nada é gravado', async () => {
    const answers = new Set<string>();
    for (const target of ['Maria Digitada', ids.vizinha, randomUUID(), ...LEAVERS.map((name) => ids[name])]) { const { status, error } = await register(target); answers.add(JSON.stringify([status, error])); }
    expect([...answers]).toEqual([JSON.stringify([409, { code: 'INBOX_ASSIGNEE_UNAVAILABLE', message: 'Esta pessoa não pode atender pela empresa. Escolha alguém da lista.' }])]);
    expect(await members()).toEqual([]);
  });

  it('sem Configurar → 403 na lista e no cadastro; outra empresa vê só as pessoas dela e não cadastra nesta fila', async () => {
    for (const name of ['bia', 'vendedora', 'leitora'] as const) {
      expect((await call(name, 'GET', '/api/inbox/v2/attendants')).status).toBe(403);
      expect((await register(ids.ana, name)).status).toBe(403);
    }
    expect(((await call('vizinha', 'GET', '/api/inbox/v2/attendants')).data as Array<{ id: string }>).map((row) => row.id)).toEqual([ids.vizinha]);
    const [foreign, missing] = [await register(ids.vizinha, 'vizinha'), await register(ids.vizinha, 'vizinha', { queueId: randomUUID(), teamId: randomUUID() })];
    expect(foreign).toEqual(missing);
    expect(foreign.status).toBe(404);
  });

  it('cadastro antigo com nome digitado: aparece, não trava a fila e pode ser removido', async () => {
    const id = await oldRecord('Maria Digitada');
    expect(await members()).toEqual(['Maria Digitada']);
    expect((await inbox.listAssignees(A, queueId)).map((row) => row.id).sort()).toEqual([ids.ana, ids.bia, ids.dona].sort());
    expect(await call('dona', 'DELETE', `/api/inbox/members/${id}`)).toMatchObject({ status: 200, data: { deleted: true, changed: true } });
    expect(await members()).toEqual([]);
  });

  it('conversa reaberta, fila sem ninguém cadastrado: quem ainda pode atender fica; quem não pode sai, e a conversa volta para a fila', async () => {
    for (const name of ['ana', 'bia', 'dona'] as const) expect(await reopened(ids[name])).toEqual(kept(ids[name]));
    for (const old of [...LEAVERS.map((name) => ids[name]), ids.vizinha, randomUUID(), 'Você']) expect(await reopened(old)).toEqual(released(old));
  });

  it('conversa reaberta, fila com pessoas: só as cadastradas e presentes; nome digitado não conta como pessoa', async () => {
    await oldRecord('Maria Digitada');
    expect(await reopened(ids.ana)).toEqual(kept(ids.ana));
    await register(ids.bia);
    expect(await reopened(ids.ana)).toEqual(released(ids.ana));
    expect(await reopened(ids.bia)).toEqual(kept(ids.bia));
    await rows(A, "UPDATE public.inbox_team_members SET availability = 'offline' WHERE team_id = $1 AND actor_id = $2", teamId, ids.bia);
    expect(await reopened(ids.bia)).toEqual(released(ids.bia));
  });

  it('equipe desativada não conta, nem para assumir nem na conversa reaberta: valem só as pessoas das equipes ativas', async () => {
    await register(ids.ana);
    const other = (await inbox.createTeam({ ...A, actorId: ids.dona, queueId, name: `Equipe ${randomUUID().slice(0, 8)}` })).id;
    await register(ids.bia, 'dona', { queueId, teamId: other });
    expect(await reopened(ids.ana)).toEqual(kept(ids.ana));
    await inbox.deleteTeam({ ...A, actorId: ids.dona, id: teamId });
    expect((await inbox.listAssignees(A, queueId)).map((row) => row.id)).toEqual([ids.bia]);
    expect(await members()).toEqual([ids.bia]);
    expect(await reopened(ids.ana)).toEqual(released(ids.ana));
    expect(await reopened(ids.bia)).toEqual(kept(ids.bia));
    await inbox.deleteTeam({ ...A, actorId: ids.dona, id: other });
    expect(await reopened(ids.ana)).toEqual(kept(ids.ana));
  });

  it('a reabertura decide igual ao assumir, pessoa por pessoa', async () => {
    await register(ids.ana);
    for (const id of Object.values(ids)) {
      const { id: conversation } = await inbox.create({ ...A, actorId: ids.dona, queueId, customerName: 'Cliente SINTETICO', channel: 'web_chat' });
      const taken = await inbox.update({ ...A, actorId: ids.dona, id: conversation, expectedVersion: 1, assigneeActorId: id }).then(() => true, () => false);
      expect(await reopened(id)).toEqual(taken ? kept(id) : released(id));
    }
  });

  it('oito reaberturas ao mesmo tempo com duas conexões: nenhuma pede uma segunda conexão', async () => {
    const talks = [];
    for (let index = 0; index < 8; index += 1) talks.push(await resolvedOf(ids.ana));
    await Promise.all(talks.map((talk) => talk.back()));
    expect(await rows(A, "SELECT count(*)::int AS total FROM public.inbox_conversations WHERE id = ANY($1::uuid[]) AND status = 'open' AND assignee_actor_id = $2", talks.map((talk) => talk.id), ids.ana)).toEqual([{ total: 8 }]);
  });
});
