import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { inMemoryFinanceSetupBackend } from '../api/src/finance/setup/setup.service.js';
import { InMemoryFinanceAttachmentStore, inMemoryFinanceTitlesBackend, registerFinanceTitlesRoutes } from '../api/src/plugins/finance-titles.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { FinanceParty, FinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { FinanceTitlesPluginDependencies } from '../api/src/plugins/finance-titles.js';

/*
 * F3-FIX14 (pendência da F3-FIX13): a ROTA do razão POST /api/finance/documents com pessoa recusada. Pessoa EXCLUÍDA
 * (existe nesta empresa, com exclusão lógica) e pessoa de OUTRA empresa do mesmo inquilino → 422
 * FINANCE_REF_NOT_FOUND, sem título, sem trilha. Controle: a pessoa viva desta empresa → 201.
 * O leitor de pessoa aqui segue a regra do PostgresFinancePartyReader (mesma empresa e deleted_at nulo); no Postgres
 * real a recusa do serviço está em f2-fix19.integration.test.ts e a do banco (gatilho da 001901, PARTY_DELETED →
 * FINANCE_REF_NOT_FOUND) em f3-fix14.integration.test.ts.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: `${ACCESS_TEST_COMPANY}-b` };
const NOW = new Date('2026-12-10T15:00:00.000Z');
const TODAY = '2026-12-10';
const VIVA = '11111111-1111-4111-8111-111111111111';
const EXCLUIDA = '22222222-2222-4222-8222-222222222222';
const DA_OUTRA_EMPRESA = '33333333-3333-4333-8333-333333333333';

/** Pessoas com empresa e exclusão lógica: `find` só devolve pessoa desta empresa e não excluída (como no Postgres). */
class PartiesWithDeletion implements FinancePartyReader<unknown> {
  private readonly rows: Array<{ scope: FinanceScope; party: FinanceParty; deleted: boolean }> = [];

  add(scope: FinanceScope, party: FinanceParty, deleted = false): void {
    this.rows.push({ scope, party, deleted });
  }

  async find(_tx: unknown, scope: FinanceScope, partyId: string): Promise<FinanceParty | null> {
    const row = this.rows.find((item) => item.scope.tenantId === scope.tenantId && item.scope.companyId === scope.companyId
      && item.party.id === partyId.toLowerCase() && !item.deleted);
    return row ? { ...row.party } : null;
  }
}

const fixtures: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!();
});

async function buildFixture() {
  const setupBackend = inMemoryFinanceSetupBackend({ now: () => NOW });
  await setupBackend.memory.repository.provisionDefaults(SCOPE);
  const parties = new PartiesWithDeletion();
  parties.add(SCOPE, { id: VIVA, kind: 'pj', documentKind: 'cnpj' });
  parties.add(SCOPE, { id: EXCLUIDA, kind: 'pj', documentKind: 'cnpj' }, true);
  parties.add(OTHER, { id: DA_OUTRA_EMPRESA, kind: 'pj', documentKind: 'cnpj' });
  const backend = inMemoryFinanceTitlesBackend({ setup: setupBackend.memory.repository, parties, now: () => NOW });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const financeTitles: FinanceTitlesPluginDependencies = { backend, audit, charges: null, attachments: new InMemoryFinanceAttachmentStore(), now: () => NOW };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(), financeSetup: { backend: setupBackend, audit, today: () => TODAY }, financeTitles,
  } as Parameters<typeof buildTestApp>[1]);
  if (!context.app.hasRoute({ method: 'GET', url: '/api/finance/titles' })) await registerFinanceTitlesRoutes(context.app, financeTitles);
  await context.app.ready();
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS['dono-1'].preset];
  const dono: EffectiveAccess = {
    profileId: 'preset:dono', profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async () => dono);
  fixtures.push(() => context.close());
  return { app: context.app, backend, events };
}

let seq = 0;
const body = (partyId: string) => ({
  idempotencyKey: `chave-fix14-${++seq}-${Date.now()}`, direction: 'receber', partyId, description: 'Venda FIX14', competenceDate: TODAY,
  allocations: [{ categoryId: defaultCategoryId(SCOPE, 'vendas_produtos'), amountCents: 10_000 }], installments: [{ dueDate: '2026-12-20', amountCents: 10_000 }],
});

describe('F3-FIX14: POST /api/finance/documents com pessoa recusada', { timeout: 90_000 }, () => {
  it('pessoa excluída e pessoa de outra empresa → 422 FINANCE_REF_NOT_FOUND, sem título nem trilha; pessoa viva → 201', async () => {
    const f = await buildFixture();
    for (const partyId of [EXCLUIDA, DA_OUTRA_EMPRESA]) {
      const refused = await sendAs(f.app, 'dono-1', { method: 'POST', url: '/api/finance/documents', payload: body(partyId) });
      expect(refused.statusCode, `${partyId}: ${refused.body}`).toBe(422);
      expect(errorCode(refused.body), partyId).toBe('FINANCE_REF_NOT_FOUND');
    }
    const empty = await sendAs(f.app, 'dono-1', { method: 'GET', url: '/api/finance/titles?direction=receber' });
    expect(empty.statusCode, empty.body).toBe(200);
    expect(JSON.stringify(JSON.parse(empty.body).data)).not.toMatch(new RegExp(`${EXCLUIDA}|${DA_OUTRA_EMPRESA}`, 'u'));
    expect(f.events.filter((event) => String(event.action).startsWith('finance.'))).toEqual([]);

    const created = await sendAs(f.app, 'dono-1', { method: 'POST', url: '/api/finance/documents', payload: body(VIVA) });
    expect(created.statusCode, created.body).toBe(201);
    expect(JSON.parse(created.body).data.document.document.partyId).toBe(VIVA);
  });
});
