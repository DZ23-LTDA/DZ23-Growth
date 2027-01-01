import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { AccessGrant, EffectiveAccess } from '../api/src/access-control/access.types.js';

/** SEG-13: quem pode dizer que o número mudou de dono, e quem vê o nome dos cadastros que ainda trazem o número. */
const tenant = 'tenant_1';
const company = 'company-1';
const actor = 'gerente-1';
const conversationId = '11111111-1111-4111-8111-111111111111';
const undoUntil = '2027-01-26T00:00:00.000Z';
const parties = [{ id: '22222222-2222-4222-8222-222222222222', name: 'Marina Souza' }];

type App = Awaited<ReturnType<typeof buildTestApp>>;
let context: App;

beforeEach(async () => {
  context = await buildTestApp({}, {
    billing: cobrancaComPlano('business', tenant, company),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['inbox'])),
    usersFallbackData: { users: [{ id: actor, email: `${actor}@exemplo.test`, status: 'active', profile: { displayName: actor }, createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z' }] },
    membershipFallbackData: {
      tenantMemberships: [{ actorId: actor, tenantId: tenant, role: 'operator', status: 'active' }],
      companyMemberships: [{ actorId: actor, tenantId: tenant, companyId: company, role: 'manager', status: 'active' }],
    },
  });
});
afterEach(async () => { vi.restoreAllMocks(); await context.close(); });

const inbox = (ownOnly: boolean): AccessGrant => ({ resource: 'inbox', actions: ['view', 'create', 'edit'], ownOnly });
const customers = (ownOnly: boolean): AccessGrant => ({ resource: 'customers', actions: ['view'], ownOnly });
const suppliers: AccessGrant = { resource: 'suppliers', actions: ['view'], ownOnly: false };

/** Pede a mudança com o perfil dado; a conversa está com a própria pessoa. */
async function change(grants: AccessGrant[]) {
  const numberChanged = vi.spyOn(context.app.omnichannel, 'numberChanged').mockResolvedValue({ conversations: 2, unsentMessages: 1, partiesWithNumber: parties, undoUntil });
  return { response: await call(grants, 'POST', `/api/inbox/conversations/${conversationId}/number-changed`), numberChanged };
}
async function call(grants: AccessGrant[], method: 'GET' | 'POST', url: string) {
  const access = { profileId: 'p', profileName: 'Perfil', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess;
  vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(access);
  vi.spyOn(context.app.inbox, 'findConversation').mockResolvedValue({ id: conversationId, assigneeActorId: actor } as Awaited<ReturnType<typeof context.app.inbox.findConversation>>);
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ tenantId: tenant, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] })
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(actor).setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  return context.app.inject({ method, url, headers: { authorization: `Bearer ${token}`, ...(method === 'POST' ? { 'idempotency-key': `numero-${randomUUID()}` } : {}) } });
}

describe('SEG-13: rota do número que mudou de dono', () => {
  it('quem vê todas as conversas separa o histórico; quem só vê as suas pede a outra pessoa', async () => {
    const own = await change([inbox(true), customers(false), suppliers]);
    expect(own.response.statusCode, own.response.body).toBe(403);
    expect(own.response.body).toContain('INBOX_ALL_CONVERSATIONS_REQUIRED');
    expect(own.numberChanged).not.toHaveBeenCalled();

    const all = await change([inbox(false), customers(false), suppliers]);
    expect(all.response.statusCode, all.response.body).toBe(200);
    expect(all.numberChanged).toHaveBeenCalledWith({ tenantId: tenant, companyId: company }, conversationId, actor);
    expect(all.response.json().data).toEqual({ conversations: 2, unsentMessages: 1, partiesWithNumber: 1, parties, undoUntil });
  });

  it('desfaz quem vê todas as conversas; o aviso das trocas é de quem também aprova', async () => {
    const undone = vi.spyOn(context.app.omnichannel, 'undoNumberChange').mockResolvedValue({ conversations: 2 });
    const listed = vi.spyOn(context.app.omnichannel, 'listNumberChanges').mockResolvedValue({ recent: 1, items: [] });
    const undo = `/api/inbox/conversations/${conversationId}/number-changed/undo`;
    expect((await call([inbox(true)], 'POST', undo)).json()).toMatchObject({ error: { code: 'INBOX_ALL_CONVERSATIONS_REQUIRED' } });
    expect((await call([{ ...inbox(false), actions: ['view', 'approve'] }], 'POST', undo)).statusCode).toBe(403);
    expect(undone).not.toHaveBeenCalled();
    expect((await call([inbox(false)], 'POST', undo)).json()).toMatchObject({ data: { conversations: 2 } });
    expect(undone).toHaveBeenCalledWith({ tenantId: tenant, companyId: company }, conversationId, actor);

    const approver = (ownOnly: boolean): AccessGrant => ({ ...inbox(ownOnly), actions: ['view', 'approve'] });
    expect((await call([inbox(false)], 'GET', '/api/inbox/number-changes')).statusCode).toBe(403);
    expect((await call([approver(true)], 'GET', '/api/inbox/number-changes')).statusCode).toBe(403);
    expect(listed).not.toHaveBeenCalled();
    expect((await call([approver(false)], 'GET', '/api/inbox/number-changes')).json()).toMatchObject({ data: { recent: 1 } });
  });

  it.each([
    ['só os seus clientes', [inbox(false), customers(true), suppliers]],
    ['nenhum fornecedor', [inbox(false), customers(false)]],
    ['nenhum cadastro', [inbox(false)]],
  ] as const)('quem vê %s recebe só a quantidade de cadastros, sem nome', async (_name, grants) => {
    const { response } = await change([...grants]);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data).toEqual({ conversations: 2, unsentMessages: 1, partiesWithNumber: 1, undoUntil });
    expect(response.body).not.toContain('Marina');
  });
});
