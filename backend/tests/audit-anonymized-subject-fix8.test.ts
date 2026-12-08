import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import {
  AUDIT_ANONYMIZED,
  anonymizedAuditSummary,
  InMemoryAuditTrailStore,
  inMemoryAnonymizedSubjects,
  redactAnonymizedAuditEvent,
} from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { inMemoryPartiesStore } from '../api/src/parties/index.js';
import { registerAuditTrailRoutes } from '../api/src/plugins/audit-trail.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerPartiesRoutes } from '../api/src/plugins/parties.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditTrailInsertRow } from '../api/src/audit-trail/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX8 (LGPD): depois da anonimização (H3, `parties.anonymized_at`) a trilha continua imutável,
 * mas a LEITURA não devolve mais os dados pessoais da pessoa:
 *   - eventos do próprio cadastro (`parties`, inclusive `credit.check`) e eventos de outros recursos
 *     ligados a ela (`partyId` em `changes`; venda, oportunidade, contrato e título pelo registro)
 *     saem com o resumo genérico e os valores pessoais de `changes` como "[anonimizado LGPD]";
 *   - vale para `GET /api/audit`, o histórico do registro e o CSV;
 *   - os eventos de outra pessoa e os de pedido LGPD (sem dado pessoal, prova da anonimização) ficam.
 */

const tenant = 'tenant-fix8';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const owner = { id: 'user-dono', tenantRole: 'tenant_owner', companyRole: 'company_owner' };

const config = ConfigService.fromEnv(validEnv());
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

function event(overrides: Partial<AuditTrailInsertRow>): AuditTrailInsertRow {
  return {
    tenantId: tenant, companyId: companyA, actorId: owner.id, actorKind: 'user', action: 'party.update',
    resource: 'parties', recordId: null, summary: 'Cadastro alterado', changes: null, requestId: null, ipHash: null,
    ...overrides,
  };
}

async function buildFixture() {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  access.addMember(scopeA, { userId: owner.id, companyRole: owner.companyRole, tenantRole: owner.tenantRole, accessProfileId: presets.dono });
  const store = new InMemoryAuditTrailStore();
  const parties = inMemoryPartiesStore();

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('workspaceModuleAccess', { assertEnabled: async () => undefined } as unknown as FastifyInstance['workspaceModuleAccess']);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    request.authenticated = true;
    request.actor = { id: owner.id, role: 'tenant_owner', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: owner.id, tenantId: tenant, companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: owner.id, role: owner.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: owner.id, role: owner.companyRole, status: 'active' },
      tenantRole: owner.tenantRole, companyRole: owner.companyRole, status: 'active',
      allowedCompanyIds: [companyA], allowedBusinessUnitIds: [], roles: [owner.tenantRole, owner.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerAuditTrailRoutes(app, config, {
    repository: store,
    queryRepository: store,
    anonymizedSubjects: inMemoryAnonymizedSubjects(async (scope, partyId) => (await parties.repository.get(scope, partyId))?.anonymizedAt !== undefined),
  });
  await registerPartiesRoutes(app, { store: parties });
  await app.ready();

  const maria = await parties.repository.create(undefined, scopeA, { kind: 'pf', roles: ['customer'], name: 'Maria Titular Souza' }, owner.id);
  const outra = await parties.repository.create(undefined, scopeA, { kind: 'pf', roles: ['customer'], name: 'Outra Pessoa Lima' }, owner.id);
  return { app, store, parties, maria, outra };
}

async function seedEvents(f: Awaited<ReturnType<typeof buildFixture>>) {
  const saleId = randomUUID();
  await f.store.insert(event({
    recordId: f.maria.id, action: 'party.create', summary: 'Cadastro criado (cliente): Maria Titular Souza',
    changes: {
      name: [null, 'Maria Titular Souza'], tradeName: [null, 'Ateliê da Maria'], stateRegistration: [null, '123456789'],
      tags: [null, ['vip']], roles: [null, ['customer']], ownerId: [null, owner.id], email: [null, '[dado pessoal]'],
    },
  }));
  await f.store.insert(event({ recordId: f.maria.id, action: 'credit.check', summary: 'Consulta de crédito feita (simulador) para Maria Titular Souza', changes: { provider: [null, 'simulador'] } }));
  await f.store.insert(event({
    resource: 'sales_documents', recordId: saleId, action: 'sales.sale.confirm', summary: 'Venda nº 7 confirmada para Maria Titular Souza',
    changes: { partyId: [null, f.maria.id], number: [null, 7], status: [null, 'confirmada'] },
  }));
  await f.store.insert(event({ recordId: f.outra.id, action: 'party.create', summary: 'Cadastro criado (cliente): Outra Pessoa Lima', changes: { name: [null, 'Outra Pessoa Lima'] } }));
  await f.store.insert(event({
    resource: 'privacy_requests', recordId: randomUUID(), action: 'privacy.subject.anonymize', summary: 'Titular anonimizado pelo pedido LGPD-2026-000001',
    changes: { partyId: [null, f.maria.id] },
  }));
  return { saleId };
}

async function get(app: FastifyInstance, url: string) {
  const response = await app.inject({ method: 'GET', url });
  return { status: response.statusCode, text: response.body, body: (response.headers['content-type'] ?? '').includes('json') ? response.json() : null };
}

describe('F2-FIX8: redação de evento de pessoa anonimizada (função pura)', () => {
  it('resumo genérico com a marca; valores pessoais de changes viram "[anonimizado LGPD]"; ids, papéis e nulos ficam', () => {
    const redacted = redactAnonymizedAuditEvent({
      resource: 'parties', action: 'party.update', summary: 'Cadastro alterado: Maria Titular Souza',
      changes: {
        name: ['Maria Souza', 'Maria Titular Souza'], tradeName: [null, 'Ateliê'], ownerId: ['u1', 'u2'], roles: [['customer'], ['customer', 'supplier']],
        creditLimit: [1000, 2000], notes: ['[dado pessoal]', '[dado pessoal]'],
      },
      recordId: 'abc',
    });
    expect(redacted.summary).toContain(AUDIT_ANONYMIZED);
    expect(redacted.summary).not.toMatch(/Maria/u);
    expect(redacted.changes).toEqual({
      name: [AUDIT_ANONYMIZED, AUDIT_ANONYMIZED], tradeName: [null, AUDIT_ANONYMIZED], ownerId: ['u1', 'u2'],
      roles: [['customer'], ['customer', 'supplier']], creditLimit: [AUDIT_ANONYMIZED, AUDIT_ANONYMIZED], notes: [AUDIT_ANONYMIZED, AUDIT_ANONYMIZED],
    });
    expect(redacted.recordId).toBe('abc');
  });
});

describe('F2-FIX8: leitura da trilha depois da anonimização', () => {
  it('antes da anonimização tudo sai como gravado; depois, GET /api/audit redige só os eventos da pessoa', async () => {
    const f = await buildFixture();
    await seedEvents(f);
    const before = await get(f.app, '/api/audit');
    expect(before.status, before.text).toBe(200);
    expect(before.text).toContain('Maria Titular Souza');

    f.parties.repository.markAnonymized(scopeA, f.maria.id);
    const after = await get(f.app, '/api/audit');
    expect(after.status, after.text).toBe(200);
    expect(after.text).not.toMatch(/Maria Titular|Ateliê|123456789|vip/u);
    expect(after.text).toContain(AUDIT_ANONYMIZED);
    // Outra pessoa e o pedido LGPD intactos.
    expect(after.text).toContain('Outra Pessoa Lima');
    expect(after.text).toContain('Titular anonimizado pelo pedido LGPD-2026-000001');
    // Venda: o número da venda some do resumo junto, mas o evento (ação, registro, partyId) continua.
    const items = (after.body as { data: { items: Array<{ action: string; summary: string; changes: Record<string, unknown> | null; recordId: string | null }> } }).data.items;
    const sale = items.find((item) => item.action === 'sales.sale.confirm')!;
    expect(sale.changes).toMatchObject({ partyId: [null, f.maria.id], status: [null, 'confirmada'] });
    expect(sale.summary).toContain(AUDIT_ANONYMIZED);
    const created = items.find((item) => item.action === 'party.create' && item.recordId === f.maria.id)!;
    expect(created.changes).toMatchObject({ name: [null, AUDIT_ANONYMIZED], roles: [null, ['customer']], ownerId: [null, owner.id] });
  });

  it('histórico do registro e CSV também saem redigidos', async () => {
    const f = await buildFixture();
    await seedEvents(f);
    f.parties.repository.markAnonymized(scopeA, f.maria.id);

    const history = await get(f.app, `/api/audit/records/parties/${f.maria.id}`);
    expect(history.status, history.text).toBe(200);
    expect((history.body as { data: { items: unknown[] } }).data.items).toHaveLength(2);
    expect(history.text).not.toMatch(/Maria Titular|Ateliê|123456789/u);
    expect(history.text).toContain(AUDIT_ANONYMIZED);

    const csv = await get(f.app, '/api/audit/export.csv');
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).not.toMatch(/Maria Titular/u);
    expect(csv.text).toContain(AUDIT_ANONYMIZED);
    expect(csv.text).toContain('Outra Pessoa Lima');
  });
});

describe('F3-FIX5: rótulo legível dos títulos do financeiro novo na trilha do titular anonimizado', () => {
  it('fin_documents → "título financeiro"; fin_installments → "parcela"', () => {
    expect(anonymizedAuditSummary('fin_documents')).toBe(`Evento de título financeiro de titular anonimizado: ${AUDIT_ANONYMIZED}`);
    expect(anonymizedAuditSummary('fin_installments')).toBe(`Evento de parcela de titular anonimizado: ${AUDIT_ANONYMIZED}`);
  });
});
