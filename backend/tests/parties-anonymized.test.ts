import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inMemoryPartiesStore } from '../api/src/parties/index.js';
import { registerPartiesRoutes } from '../api/src/plugins/parties.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';

/*
 * F2-FIX7 item 3 (H3: parties.anonymized_at): pessoa anonimizada (LGPD) não é mais alterada.
 * PATCH, troca de papéis e exclusão respondem 409 PARTY_ANONYMIZED com mensagem em pt-BR, sem gravar
 * nada nem gerar evento na trilha; a leitura (detalhe e lista) continua.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OWNER: EffectiveAccess = {
  profileId: 'preset:dono', profileName: 'Dono', isOwner: true,
  grants: PRESET_PROFILES.dono.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};

const contexts: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (contexts.length) await contexts.pop()!.close();
});

async function buildFixture() {
  const store = inMemoryPartiesStore();
  const parties = { store };
  const context = await buildTestApp({}, { ...accessTestMemberData(), parties } as Parameters<typeof buildTestApp>[1]);
  if (!context.app.hasRoute({ method: 'GET', url: '/api/parties' })) await registerPartiesRoutes(context.app, parties);
  await context.app.ready();
  contexts.push(context);
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async () => OWNER);
  const party = await store.repository.create(undefined, SCOPE, { kind: 'pf', roles: ['customer'], name: 'Titular Anonimizado' }, 'dono-1');
  store.repository.markAnonymized(SCOPE, party.id, '2026-12-02T09:00:00.000Z');
  return { context, store, app: context.app, party };
}

function auditCount(fixture: Awaited<ReturnType<typeof buildFixture>>): number {
  return (fixture.context.auditTrail as InMemoryAuditTrailStore).rows.filter((row) => row.resource === 'parties').length;
}

describe('F2-FIX7 item 3: pessoa anonimizada não é alterada (409 PARTY_ANONYMIZED)', () => {
  it('PATCH, papéis e DELETE → 409 com mensagem em pt-BR; nada muda e nada vai para a trilha', async () => {
    const f = await buildFixture();
    const before = auditCount(f);
    const attempts = [
      { method: 'PATCH' as const, url: `/api/parties/${f.party.id}`, payload: { name: 'Nome Novo' } },
      { method: 'POST' as const, url: `/api/parties/${f.party.id}/roles`, payload: { add: ['supplier'] } },
      { method: 'DELETE' as const, url: `/api/parties/${f.party.id}` },
    ];
    for (const attempt of attempts) {
      const response = await sendAs(f.app, 'dono-1', attempt);
      expect(response.statusCode, `${attempt.method} ${attempt.url}: ${response.body}`).toBe(409);
      expect(errorCode(response.body)).toBe('PARTY_ANONYMIZED');
      const message = (JSON.parse(response.body) as { error: { message: string } }).error.message;
      expect(message).toMatch(/anonimizad/iu);
    }
    const stored = await f.store.repository.get(SCOPE, f.party.id);
    expect(stored).toMatchObject({ name: 'Titular Anonimizado', roles: ['customer'], anonymizedAt: '2026-12-02T09:00:00.000Z' });
    expect(auditCount(f)).toBe(before);
  });

  it('leitura continua: detalhe e lista', async () => {
    const f = await buildFixture();
    const detail = await sendAs(f.app, 'dono-1', { method: 'GET', url: `/api/parties/${f.party.id}` });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(JSON.parse(detail.body).data).toMatchObject({ id: f.party.id, anonymizedAt: '2026-12-02T09:00:00.000Z' });
    const list = await sendAs(f.app, 'dono-1', { method: 'GET', url: '/api/parties?role=customer' });
    expect(list.statusCode).toBe(200);
    expect(JSON.parse(list.body).data.items.map((item: { id: string }) => item.id)).toContain(f.party.id);
  });

  it('pessoa não anonimizada segue alterável (a recusa é só para a anonimizada)', async () => {
    const f = await buildFixture();
    const other = await f.store.repository.create(undefined, SCOPE, { kind: 'pj', roles: ['customer'], name: 'Cliente Comum' }, 'dono-1');
    const response = await sendAs(f.app, 'dono-1', { method: 'PATCH', url: `/api/parties/${other.id}`, payload: { name: 'Cliente Comum Ltda' } });
    expect(response.statusCode, response.body).toBe(200);
  });
});
