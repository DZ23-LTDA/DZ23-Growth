import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { accountChangesFor } from '../api/src/auth/account-changes/account-change.runtime.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

/* SEG-13: a chave de API é criada, trocada e retirada na mesma fila das mudanças de conta da pessoa, com a sessão e a permissão conferidas lá dentro. */
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const [manager, viewer] = ['gerente-1', 'consulta-1'];
let context: Awaited<ReturnType<typeof buildTestApp>>;

beforeEach(async () => {
  const at = '2026-07-02T00:00:00.000Z';
  context = await buildTestApp({}, {
    billing: cobrancaComPlano('business', scope.tenantId, scope.companyId),
    usersFallbackData: { users: [manager, viewer].map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: at, updatedAt: at })) },
    membershipFallbackData: {
      tenantMemberships: [manager, viewer].map((actorId) => ({ actorId, tenantId: scope.tenantId, role: 'operator' as const, status: 'active' as const })),
      companyMemberships: [{ actorId: manager, ...scope, role: 'manager', status: 'active' }, { actorId: viewer, ...scope, role: 'viewer', status: 'active' }],
    },
  });
});
afterEach(async () => { vi.restoreAllMocks(); await context.close(); });

describe('SEG-13: chave de API na vez da pessoa', () => {
  const change = (actorId: string, sessionId?: string) => {
    const work = vi.fn(async () => 'feita');
    return { work, done: accountChangesFor(context.app).changeApiKeys({ ...scope, actorId, sessionId }, work) };
  };

  it('com a permissão de agora, muda; sem ela, ou com a sessão já encerrada, nada nasce', async () => {
    const allowed = change(manager);
    await expect(allowed.done).resolves.toBe('feita');
    const denied = change(viewer);
    await expect(denied.done).rejects.toMatchObject({ code: 'ACCESS_ACTION_DENIED', statusCode: 403 });
    const ended = change(manager, '99999999-9999-4999-8999-999999999999');
    await expect(ended.done).rejects.toMatchObject({ reason: 'session_ended' });
    for (const { work } of [denied, ended]) expect(work).not.toHaveBeenCalled();
  });

  it('se não dá para ler a permissão, a chave não nasce e a pessoa é avisada para tentar de novo', async () => {
    vi.spyOn(context.app.access, 'effectiveFor').mockRejectedValue(new Error('banco fora do ar'));
    const { work, done } = change(manager);
    await expect(done).rejects.toMatchObject({ statusCode: 503 });
    expect(work).not.toHaveBeenCalled();
  });
});
