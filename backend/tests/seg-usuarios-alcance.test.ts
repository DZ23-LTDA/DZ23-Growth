import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, presetAllows, sendAs } from './helpers/access-members.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { FastifyInstance } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * Editar e excluir usuário: só quem administra a equipe; o registro de outra empresa responde como o inexistente; e a marca "só os
 * seus", que não existe para usuários (a equipe é da empresa inteira), não dá acesso a nada.
 */
const id = randomUUID();
let app: FastifyInstance;
let close: (() => Promise<void>) | undefined;
afterEach(async () => { vi.restoreAllMocks(); await close?.(); close = undefined; });

const WRITES = [
  { action: 'edit', request: (target: string) => ({ method: 'PATCH' as const, url: `/api/users/${target}`, payload: { title: 'Novo nome' } }) },
  { action: 'delete', request: (target: string) => ({ method: 'DELETE' as const, url: `/api/users/${target}` }) },
] as const;

/** Registro guardado só na empresa `company`; a leitura é sempre por empresa, como no banco. */
async function start(company: string) {
  const context = await buildTestApp({}, {
    ...accessTestMemberData(), billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY), moduleAccess: new InMemoryWorkspaceModuleAccessService(),
  });
  app = context.app;
  close = () => context.close();
  const now = new Date().toISOString();
  const record = { id, tenantId: ACCESS_TEST_TENANT, companyId: company, resource: 'users', title: 'Pessoa', status: 'active', data: {}, version: 1, createdBy: 'dono-1', createdAt: now, updatedAt: now };
  const mine = (input: { companyId: string; id: string }) => input.companyId === company && input.id === id;
  vi.spyOn(app.workspaceRecords, 'get').mockImplementation((async (input: { companyId: string; id: string }) => (mine(input) ? record : undefined)) as never);
  const update = vi.spyOn(app.workspaceRecords, 'update').mockImplementation((async (input: { companyId: string; id: string }) => (mine(input) ? record : undefined)) as never);
  const remove = vi.spyOn(app.workspaceRecords, 'delete').mockImplementation((async (input: { companyId: string; id: string }) => mine(input)) as never);
  return { written: () => update.mock.calls.length + remove.mock.calls.length };
}

describe('editar e excluir usuário', () => {
  it('cada perfil pronto: só quem administra a equipe passa; os outros recebem 403 e nada é gravado', async () => {
    const { written } = await start(ACCESS_TEST_COMPANY);
    for (const { action, request } of WRITES) for (const member of ACCESS_TEST_MEMBER_IDS) {
      const before = written();
      const response = await sendAs(app, member, request(id));
      if (presetAllows(member, 'users', action)) {
        expect(response.statusCode, `${member} ${action}: ${response.body}`).toBe(200);
      } else {
        expect(response.statusCode, `${member} ${action}`).toBe(403);
        expect(written()).toBe(before);
      }
    }
    expect(written()).toBeGreaterThan(0);
  });

  it('o de outra empresa responde como o que não existe, e nada é gravado', async () => {
    const { written } = await start('company-2');
    for (const { request } of WRITES) {
      const [foreign, missing] = [await sendAs(app, 'dono-1', request(id)), await sendAs(app, 'dono-1', request(randomUUID()))];
      expect(missing.statusCode, missing.body).toBe(404);
      expect([foreign.statusCode, errorCode(foreign.body)]).toEqual([missing.statusCode, errorCode(missing.body)]);
    }
    expect(written()).toBe(0);
  });

  it('o perfil que só tem a marca "só os seus" em usuários não edita, não exclui nem convida', async () => {
    const { written } = await start(ACCESS_TEST_COMPANY);
    const marked: EffectiveAccess = {
      profileId: 'p', profileName: 'Marcado', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
      grants: [{ resource: 'users', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: true }],
    };
    vi.spyOn(app.access, 'forRequest').mockResolvedValue(marked);
    for (const { request } of WRITES) for (const target of [id, randomUUID()]) {
      const response = await sendAs(app, 'atendente-1', request(target));
      expect([response.statusCode, errorCode(response.body)]).toEqual([403, 'ACCESS_OWN_ONLY']);
      expect(response.body).toContain('empresa inteira');
    }
    expect((await sendAs(app, 'atendente-1', { method: 'POST', url: '/api/users/invitations', payload: { email: 'nova@exemplo.test', role: 'operator' } })).statusCode).toBe(403);
    expect(written()).toBe(0);
  });
});
