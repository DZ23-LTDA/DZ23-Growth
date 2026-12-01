import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import {
  handleCreateWorkspaceRecord,
  handleDeleteWorkspaceRecord,
  handleUpdateWorkspaceRecord,
} from '../api/src/routes/workspace-records/index.js';
import { assertFinanceRecordChange } from '../api/src/workspace-records/index.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-C5: título a receber que veio da venda (`origin: 'venda'`) fica travado no Financeiro: valor,
 * cliente, pessoa, venda, origem e parcela não mudam e o título não é excluído
 * (409 RECEIVABLE_FROM_SALE_LOCKED, "Altere pela venda"); a baixa (situação, data e valor pago) e o
 * novo vencimento continuam. Título que não veio da venda não ganha a origem `venda` pela API.
 */
const tenant = 'tenant-c5-lock';
const companyA = 'empresa-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const owner = { id: 'user-dono-c5' };
const config = ConfigService.fromEnv(validEnv());
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

class MemoryRecords {
  readonly rows: Array<WorkspaceRecordData & { id: string; resource: WorkspaceRecordResource }> = [];

  seed(resource: WorkspaceRecordResource, data: WorkspaceRecordData): string {
    const id = randomUUID();
    this.rows.push({ ...data, id, resource });
    return id;
  }

  find(id: string) {
    return this.rows.find((row) => row.id === id);
  }

  async get(input: { resource: WorkspaceRecordResource; id: string }): Promise<WorkspaceRecordData | undefined> {
    const row = this.rows.find((item) => item.resource === input.resource && item.id === input.id);
    return row ? { ...row } : undefined;
  }

  async create(input: { resource: WorkspaceRecordResource; data: WorkspaceRecordData }): Promise<WorkspaceRecordData> {
    const id = this.seed(input.resource, input.data);
    return { ...this.find(id)! };
  }

  async update(input: { resource: WorkspaceRecordResource; id: string; data: WorkspaceRecordData }): Promise<WorkspaceRecordData | undefined> {
    const row = this.rows.find((item) => item.resource === input.resource && item.id === input.id);
    if (!row) return undefined;
    Object.assign(row, input.data);
    return { ...row };
  }

  async delete(input: { resource: WorkspaceRecordResource; id: string }): Promise<boolean> {
    const index = this.rows.findIndex((row) => row.resource === input.resource && row.id === input.id);
    if (index < 0) return false;
    this.rows.splice(index, 1);
    return true;
  }
}

async function buildApp(): Promise<{ app: FastifyInstance; records: MemoryRecords }> {
  const records = new MemoryRecords();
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
  app.delete('/api/finance/:id', async (request) => handleDeleteWorkspaceRecord(request, app, 'finance'));
  await app.ready();
  return { app, records };
}

async function call(app: FastifyInstance, method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) {
  const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
  return { status: response.statusCode, body: response.json() as { data: any; error: { code: string; message: string } | null } };
}

const SALE_ID = '11111111-1111-4111-8111-111111111111';
const PARTY_ID = '22222222-2222-4222-8222-222222222222';

function saleReceivable(extra: WorkspaceRecordData = {}): WorkspaceRecordData {
  return {
    direction: 'receber',
    customer: 'João da Silva Comércio',
    partyId: PARTY_ID,
    description: 'Venda nº 123 · parcela 1/3',
    amount: 33.34,
    amountCents: 3334,
    dueAt: '2026-12-01T12:00:00.000Z',
    status: 'aberta',
    origin: 'venda',
    saleId: SALE_ID,
    saleNumber: 123,
    installment: 1,
    installments: 3,
    paymentMethod: 'boleto',
    ownerId: owner.id,
    effectKey: `sale:${SALE_ID}:receivables`,
    ...extra,
  };
}

describe('F2-C5: título da venda travado no Financeiro', () => {
  it('PATCH /api/finance/:id mudando `amount` de título da venda → 409 RECEIVABLE_FROM_SALE_LOCKED e nada muda', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', saleReceivable());
    const response = await call(app, 'PATCH', `/api/finance/${id}`, { amount: 50 });
    expect(response.status).toBe(409);
    expect(response.body.error).toMatchObject({
      code: 'RECEIVABLE_FROM_SALE_LOCKED',
      message: 'Este título veio da Venda nº 123. Altere pela venda.',
    });
    expect(records.find(id)!.amount).toBe(33.34);
  });

  it('cada campo travado recusa a mudança: centavos, cliente, pessoa, venda, origem e parcela', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', saleReceivable());
    for (const patch of [{ amountCents: 1 }, { customer: 'Outro' }, { partyId: 'outra-pessoa' }, { saleId: 'outra-venda' }, { origin: 'manual' }, { installment: 2 }]) {
      const response = await call(app, 'PATCH', `/api/finance/${id}`, patch);
      expect(response.status, JSON.stringify(patch)).toBe(409);
      expect(response.body.error?.code).toBe('RECEIVABLE_FROM_SALE_LOCKED');
    }
    expect(records.find(id)).toMatchObject(saleReceivable());
  });

  it('PATCH mudando `status` para `paga` (baixa) → 200; novo vencimento e valor pago também passam', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', saleReceivable());
    const paid = await call(app, 'PATCH', `/api/finance/${id}`, { status: 'paga', paidAt: '2026-12-02T12:00:00.000Z', paidAmount: 33.34 });
    expect(paid.status).toBe(200);
    expect(records.find(id)).toMatchObject({ status: 'paga', paidAt: '2026-12-02T12:00:00.000Z', paidAmount: 33.34 });

    const due = await call(app, 'PATCH', `/api/finance/${id}`, { dueAt: '2026-12-20T12:00:00.000Z' });
    expect(due.status).toBe(200);
    expect(records.find(id)!.dueAt).toBe('2026-12-20T12:00:00.000Z');
  });

  it('formulário que reenvia o título inteiro sem mudar o travado (inclusive valor como texto igual) → 200', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', saleReceivable());
    const { ownerId: _ownerId, ...form } = saleReceivable({ status: 'paga', amount: '33.34', installment: '1' });
    const response = await call(app, 'PATCH', `/api/finance/${id}`, form);
    expect(response.status).toBe(200);
    expect(records.find(id)!.status).toBe('paga');
  });

  it('DELETE de título da venda → 409 RECEIVABLE_FROM_SALE_LOCKED e o título continua', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', saleReceivable());
    const response = await call(app, 'DELETE', `/api/finance/${id}`);
    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('RECEIVABLE_FROM_SALE_LOCKED');
    expect(records.find(id)).toBeDefined();
  });

  it('título comum continua livre; mas não nasce nem vira `origin: venda` pela API (só a venda cria)', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', { direction: 'receber', customer: 'Maria', amount: 80, status: 'aberta' });
    expect((await call(app, 'PATCH', `/api/finance/${id}`, { amount: 90, customer: 'Maria Souza' })).status).toBe(200);

    const forged = await call(app, 'PATCH', `/api/finance/${id}`, { origin: 'venda', saleId: SALE_ID });
    expect(forged.status).toBe(422);
    expect(forged.body.error?.code).toBe('RECEIVABLE_SALE_ORIGIN_RESERVED');

    const created = await call(app, 'POST', '/api/finance', saleReceivable());
    expect(created.status).toBe(422);
    expect(created.body.error?.code).toBe('RECEIVABLE_SALE_ORIGIN_RESERVED');
    expect(records.rows).toHaveLength(1);

    expect((await call(app, 'DELETE', `/api/finance/${id}`)).status).toBe(200);
  });

  it('assertFinanceRecordChange só olha o recurso `finance` e usa mensagem genérica sem número da venda', () => {
    expect(() => assertFinanceRecordChange('contacts', { origin: 'venda' }, null)).not.toThrow();
    expect(() => assertFinanceRecordChange('finance', { origin: 'venda', amount: 10 }, { amount: 10 })).not.toThrow();
    expect(() => assertFinanceRecordChange('finance', { origin: 'venda', amount: 10 }, { amount: 11 }))
      .toThrow('Este título veio de uma venda. Altere pela venda.');
  });
});
