import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import {
  handleCreateWorkspaceRecord,
  handleUpdateWorkspaceRecord,
  isPartyDeleted,
  isPartyNotFound,
} from '../api/src/routes/workspace-records/index.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX19 (parecer Codex da FIX17/18, achados 1 e 7; DeepSeek: código estável): o gatilho
 * finance_party_alive (migração 20261202003500) recusa o título com 23503 + HINT DZ23_FINANCE_PARTY_NOT_FOUND (pessoa que não é desta
 * empresa, inexistente ou fora do formato) e HINT DZ23_FINANCE_PARTY_DELETED (pessoa excluída). Aqui a PROVA HTTP da rota:
 * POST e PATCH em /api/finance devolvem 422 com código claro nos dois casos (a recusa chega direta ou
 * embrulhada pelo drizzle em `cause`). O comportamento do banco está em f2-fix19.integration.test.ts,
 * que também faz o mesmo pela rota com o repositório do Postgres.
 */
const tenant = 'tenant-fix19-route';
const companyA = 'empresa-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const owner = { id: 'user-dono-fix19' };
const config = ConfigService.fromEnv(validEnv());
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

const PARTY_DELETED = '33333333-3333-4333-8333-333333333333';
const PARTY_OTHER_COMPANY = '44444444-4444-4444-8444-444444444444';
const PARTY_OK = '55555555-5555-4555-8555-555555555555';

/** Imita o gatilho do banco: a recusa vem como o drizzle entrega (embrulhada em `cause`) ou direta. */
function triggerRefusal(data: WorkspaceRecordData, wrapped: boolean): Error | undefined {
  const partyId = data.partyId;
  if (partyId === undefined || partyId === PARTY_OK) return undefined;
  const message = partyId === PARTY_DELETED ? 'PARTY_DELETED' : 'PARTY_NOT_FOUND';
  const pg = Object.assign(new Error(message), { code: '23503', hint: `DZ23_FINANCE_${message}` });
  return wrapped ? Object.assign(new Error('Failed query: insert into "workspace_records"'), { cause: pg }) : pg;
}

class RefusingRecords {
  readonly rows: Array<WorkspaceRecordData & { id: string; resource: WorkspaceRecordResource }> = [];
  constructor(private readonly wrapped: boolean) {}

  seed(resource: WorkspaceRecordResource, data: WorkspaceRecordData): string {
    const id = randomUUID();
    this.rows.push({ ...data, id, resource });
    return id;
  }

  async get(input: { resource: WorkspaceRecordResource; id: string }): Promise<WorkspaceRecordData | undefined> {
    const row = this.rows.find((item) => item.resource === input.resource && item.id === input.id);
    return row ? { ...row } : undefined;
  }

  async listAll(): Promise<WorkspaceRecordData[]> {
    return [];
  }

  async create(input: { resource: WorkspaceRecordResource; data: WorkspaceRecordData }): Promise<WorkspaceRecordData> {
    const refusal = triggerRefusal(input.data, this.wrapped);
    if (refusal) throw refusal;
    const id = this.seed(input.resource, input.data);
    return { ...this.rows.find((row) => row.id === id)! };
  }

  async update(input: { resource: WorkspaceRecordResource; id: string; data: WorkspaceRecordData }): Promise<WorkspaceRecordData | undefined> {
    const row = this.rows.find((item) => item.resource === input.resource && item.id === input.id);
    if (!row) return undefined;
    const refusal = triggerRefusal({ ...row, ...input.data }, this.wrapped);
    if (refusal) throw refusal;
    Object.assign(row, input.data);
    return { ...row };
  }
}

async function buildApp(wrapped: boolean): Promise<{ app: FastifyInstance; records: RefusingRecords }> {
  const records = new RefusingRecords(wrapped);
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  access.addMember(scopeA, { userId: owner.id, companyRole: 'company_owner', tenantRole: 'tenant_owner', accessProfileId: presets.dono });

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('workspaceRecords', records as unknown as FastifyInstance['workspaceRecords']);
  app.decorate('workspaceModuleAccess', { assertEnabled: async () => undefined, assertStateTransition: async () => undefined } as unknown as FastifyInstance['workspaceModuleAccess']);
  app.decorate('automation', { executeEvent: async () => undefined } as unknown as FastifyInstance['automation']);
  app.decorate('billing', { features: { requireFeature: async () => ({}) } } as unknown as FastifyInstance['billing']);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    request.authenticated = true;
    request.actor = { id: owner.id, role: 'tenant_owner', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: owner.id,
      tenantId: tenant,
      companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: owner.id, role: 'tenant_owner', status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: owner.id, role: 'company_owner', status: 'active' },
      tenantRole: 'tenant_owner',
      companyRole: 'company_owner',
      status: 'active',
      allowedCompanyIds: [companyA],
      allowedBusinessUnitIds: [],
      roles: ['tenant_owner', 'company_owner'],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  app.post('/api/finance', async (request) => handleCreateWorkspaceRecord(request, app, 'finance'));
  app.patch('/api/finance/:id', async (request) => handleUpdateWorkspaceRecord(request, app, 'finance'));
  await app.ready();
  return { app, records };
}

const title = (partyId?: string): WorkspaceRecordData => ({
  direction: 'receber', description: 'Mensalidade', customer: 'Cliente', amount: 10, amountCents: 1000,
  dueAt: '2026-12-20T12:00:00.000Z', status: 'aberta', ...(partyId ? { partyId } : {}),
});

async function call(app: FastifyInstance, method: 'POST' | 'PATCH', url: string, payload: Record<string, unknown>) {
  const response = await app.inject({ method, url, payload });
  return { status: response.statusCode, body: response.json() as { data: unknown; error: { code: string; message: string } | null } };
}

describe('F2-FIX19: rota do Financeiro traduz a recusa da pessoa do título para 422', () => {
  for (const wrapped of [true, false]) {
    const how = wrapped ? 'embrulhada pelo drizzle' : 'direta do pg';
    it(`POST com pessoa de outra empresa/inexistente → 422 FINANCE_PARTY_NOT_FOUND; pessoa excluída → 422 FINANCE_PARTY_DELETED (${how})`, async () => {
      const { app, records } = await buildApp(wrapped);
      const notFound = await call(app, 'POST', '/api/finance', title(PARTY_OTHER_COMPANY));
      expect(notFound.status).toBe(422);
      expect(notFound.body.error).toMatchObject({ code: 'FINANCE_PARTY_NOT_FOUND', message: 'A pessoa deste título não foi encontrada nesta empresa. Escolha outra pessoa.' });
      const deleted = await call(app, 'POST', '/api/finance', title(PARTY_DELETED));
      expect(deleted.status).toBe(422);
      expect(deleted.body.error).toMatchObject({ code: 'FINANCE_PARTY_DELETED' });
      expect(records.rows).toHaveLength(0);
      const ok = await call(app, 'POST', '/api/finance', title(PARTY_OK));
      expect(ok.status).toBe(200);
      expect(records.rows).toHaveLength(1);
    });

    it(`PATCH trocando a pessoa para outra empresa → 422 FINANCE_PARTY_NOT_FOUND; para excluída → 422 FINANCE_PARTY_DELETED; nada muda (${how})`, async () => {
      const { app, records } = await buildApp(wrapped);
      const id = records.seed('finance', title(PARTY_OK));
      const notFound = await call(app, 'PATCH', `/api/finance/${id}`, { partyId: PARTY_OTHER_COMPANY });
      expect(notFound.status).toBe(422);
      expect(notFound.body.error?.code).toBe('FINANCE_PARTY_NOT_FOUND');
      const deleted = await call(app, 'PATCH', `/api/finance/${id}`, { partyId: PARTY_DELETED });
      expect(deleted.status).toBe(422);
      expect(deleted.body.error?.code).toBe('FINANCE_PARTY_DELETED');
      expect(records.rows[0]!.partyId).toBe(PARTY_OK);
    });
  }

  it('isPartyNotFound/isPartyDeleted reconhecem o código estável (23503 + HINT do gatilho), não o texto da mensagem', () => {
    expect(isPartyNotFound({ code: '23503', message: 'PARTY_NOT_FOUND', hint: 'DZ23_FINANCE_PARTY_NOT_FOUND' })).toBe(true);
    expect(isPartyNotFound({ message: 'Failed query', cause: { code: '23503', message: 'x', hint: 'DZ23_FINANCE_PARTY_NOT_FOUND' } })).toBe(true);
    // Mensagem mudou (tradução, texto novo): o HINT continua valendo.
    expect(isPartyDeleted({ code: '23503', message: 'pessoa excluída', hint: 'DZ23_FINANCE_PARTY_DELETED' })).toBe(true);
    expect(isPartyDeleted({ message: 'Failed query', cause: { code: '23503', message: 'x', hint: 'DZ23_FINANCE_PARTY_DELETED' } })).toBe(true);
    // Só a mensagem, sem o HINT: não é a recusa do gatilho.
    expect(isPartyNotFound({ code: '23503', message: 'PARTY_NOT_FOUND' })).toBe(false);
    expect(isPartyDeleted({ code: '23503', message: 'PARTY_DELETED' })).toBe(false);
    expect(isPartyNotFound({ code: '23503', hint: 'DZ23_FINANCE_PARTY_DELETED' })).toBe(false);
    expect(isPartyDeleted({ code: '23503', hint: 'DZ23_FINANCE_PARTY_NOT_FOUND' })).toBe(false);
    expect(isPartyNotFound({ code: '23505', hint: 'DZ23_FINANCE_PARTY_NOT_FOUND' })).toBe(false);
    expect(isPartyNotFound(Object.assign(new Error('x'), { hint: 'DZ23_FINANCE_PARTY_NOT_FOUND' }))).toBe(false);
    expect(isPartyNotFound(null)).toBe(false);
    expect(isPartyDeleted(undefined)).toBe(false);
  });
});
