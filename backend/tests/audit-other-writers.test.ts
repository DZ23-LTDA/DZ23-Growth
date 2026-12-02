import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { SofiaEnterpriseActionsService } from '../api/src/ai/sofia/enterprise/sofia-enterprise.actions.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import {
  handleCreateCommissionRule,
  handleCreateOperator,
  handleDeleteAdvanced,
} from '../api/src/routes/pos/pos-advanced.handlers.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessStore } from './helpers/in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditTrailInsertRow } from '../api/src/audit-trail/index.js';
import type { SofiaChannelRoute } from '../api/src/ai/sofia/orchestrator/sofia-orchestrator.types.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import '../api/src/plugins/auth.js';

/*
 * F1-FIX5 item 2.7: escritas em workspace_records fora dos handlers de cadastro também entram na
 * trilha (padrão da D3: `afterWrite` na transação da escrita; se a trilha falhar, nada é gravado).
 *   - API de desenvolvedor (webhooks);
 *   - PDV avançado (regras de comissão, operadores com PIN, exclusões);
 *   - ações da Sofia (ator "agent", sem requisição de usuário).
 */

class FailableStore extends InMemoryAuditTrailStore {
  fail = false;
  override async insert(row: AuditTrailInsertRow): Promise<void> {
    if (this.fail) throw new Error('AUDIT_STORE_DOWN');
    await super.insert(row);
  }
}

type Row = WorkspaceRecordData & { id: string; tenantId: string; companyId: string; resource: WorkspaceRecordResource };

/** Como o repositório em memória do app: chama o gancho ANTES de aplicar a mudança (tudo ou nada). */
class HookedMemoryRecords {
  readonly rows: Row[] = [];

  async list(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; page?: number; pageSize?: number; recordTypes?: string[] }) {
    const items = this.rows.filter((row) => row.tenantId === input.tenantId && row.companyId === input.companyId && row.resource === input.resource
      && (!input.recordTypes?.length || input.recordTypes.includes(String(row.recordType))));
    return { items: items.map((row) => ({ ...row })), total: items.length, page: input.page ?? 1, pageSize: input.pageSize ?? 100 };
  }

  async listAll(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource }) {
    return (await this.list(input)).items;
  }

  async get(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string }) {
    const row = this.rows.find((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    return row ? { ...row } : undefined;
  }

  async create(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; data: WorkspaceRecordData; afterWrite?: (record: WorkspaceRecordData) => Promise<void> }) {
    const record: Row = { ...input.data, id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: input.resource };
    await input.afterWrite?.({ ...record });
    this.rows.push(record);
    return { ...record };
  }

  async update(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string; data: WorkspaceRecordData; afterWrite?: (record: WorkspaceRecordData, previous: WorkspaceRecordData) => Promise<void> }) {
    const row = this.rows.find((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    if (!row) return undefined;
    const next = { ...row, ...input.data };
    await input.afterWrite?.({ ...next }, { ...row });
    Object.assign(row, next);
    return { ...row };
  }

  async delete(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string; afterWrite?: (previous: WorkspaceRecordData) => Promise<void> }) {
    const row = this.rows.find((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    if (!row) return false;
    await input.afterWrite?.({ ...row });
    this.rows.splice(this.rows.indexOf(row), 1);
    return true;
  }
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
  vi.unstubAllGlobals();
});

// ------------------------------------------------------------------------------------------
// API de desenvolvedor
// ------------------------------------------------------------------------------------------

async function developerToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = { tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject('manager-1')
    .setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

describe('F1-FIX5 item 2.7: API de desenvolvedor na trilha', () => {
  it('criar, alternar e excluir webhook gravam record.* (sem o segredo) e a falha da trilha desfaz', async () => {
    const context = await buildTestApp({}, { billing: cobrancaComPlano('business') });
    apps.push(context.app);
    const records = new HookedMemoryRecords();
    Object.assign(context.app.workspaceRecords, {
      create: records.create.bind(records), update: records.update.bind(records), delete: records.delete.bind(records),
      get: records.get.bind(records), list: records.list.bind(records), listAll: records.listAll.bind(records),
    });
    const headers = { authorization: `Bearer ${await developerToken()}` };
    const created = await context.app.inject({ method: 'POST', url: '/api/developer/webhooks', headers, payload: { name: 'Webhook A', url: 'https://93.184.216.34/hook-a', events: ['contact.created'], active: true, environment: 'sandbox', retryPolicy: 'none', timeoutMs: 2000, headers: {} } });
    expect(created.statusCode, created.body).toBe(200);
    const webhookId = created.json().data.webhook.id as string;
    const oneTimeSecret = created.json().data.oneTimeSecret as string;

    const rows = () => context.auditTrail.rows as AuditTrailInsertRow[];
    const webhookCreate = rows().find((row) => row.action === 'record.create' && row.recordId === webhookId);
    expect(webhookCreate).toMatchObject({ tenantId: 'tenant_1', companyId: 'company-1', actorId: 'manager-1', resource: 'modules' });
    expect(JSON.stringify(rows())).not.toContain(oneTimeSecret);
    expect(JSON.stringify(rows())).not.toContain(oneTimeSecret.slice(6, 20));

    expect((await context.app.inject({ method: 'POST', url: `/api/developer/webhooks/${webhookId}/toggle`, headers })).statusCode).toBe(200);
    expect(rows().find((row) => row.action === 'record.update' && row.recordId === webhookId)?.changes).toMatchObject({ active: [true, false] });

    (context.auditTrail as unknown as { insert: (row: AuditTrailInsertRow) => Promise<void> }).insert = async () => { throw new Error('AUDIT_STORE_DOWN'); };
    const deleted = await context.app.inject({ method: 'DELETE', url: `/api/developer/webhooks/${webhookId}`, headers });
    expect(deleted.statusCode).toBeGreaterThanOrEqual(500);
    expect(records.rows.some((row) => row.id === webhookId)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------
// PDV avançado
// ------------------------------------------------------------------------------------------

const tenant = 'tenant-pdv';
const company = 'company-pdv';

async function buildPosApp() {
  const records = new HookedMemoryRecords();
  const store = new FailableStore();
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('workspaceRecords', records as unknown as FastifyInstance['workspaceRecords']);
  app.decorate('config', ConfigService.fromEnv(validEnv()));
  app.decorate('auditTrail', new AuditTrailService({ repository: store, nodeEnv: 'test' }));
  // F1-FIX13: as gravações do PDV decidem pelo perfil de acesso (dono do inquilino → perfil Dono).
  app.decorate('access', new AccessService(new InMemoryAccessStore()));
  // F1-FIX16: o PDV confere o módulo ligado (e a licença) logo depois do perfil.
  app.decorate('workspaceModuleAccess', new InMemoryWorkspaceModuleAccessService());
  app.addHook('onRequest', async (request) => {
    request.authenticated = true;
    request.actor = { id: 'user-caixa', role: 'tenant_owner', tenantId: tenant, companyId: company, companyIds: [company] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: 'user-caixa', tenantId: tenant, companyId: company,
      tenantMembership: { tenantId: tenant, actorId: 'user-caixa', role: 'tenant_owner', status: 'active' },
      tenantRole: 'tenant_owner', companyRole: 'company_owner', status: 'active', allowedCompanyIds: [company], allowedBusinessUnitIds: [], roles: ['tenant_owner', 'company_owner'],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  app.post('/api/pos/advanced/commission-rules', async (request) => handleCreateCommissionRule(request, app));
  app.post('/api/pos/advanced/operators', async (request) => handleCreateOperator(request, app));
  app.delete('/api/pos/advanced/commission-rules/:id', async (request) => handleDeleteAdvanced(request, app, 'pos-commission-rules'));
  await app.ready();
  return { app, records, store };
}

describe('F1-FIX5 item 2.7: PDV na trilha', () => {
  // F2-I3: a regra antiga do PDV saiu (410 com o destino); nada vai para o registro nem para a trilha.
  it('regra de comissão antiga: criar e excluir respondem 410 e nada é gravado nem auditado', async () => {
    const { app, records, store } = await buildPosApp();
    const created = await app.inject({ method: 'POST', url: '/api/pos/advanced/commission-rules', payload: { vendor: 'Ana', percent: 5, scope: 'geral' } });
    expect(created.statusCode, created.body).toBe(410);
    expect(created.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { movedTo: '/api/commission-rules' } });
    expect((await app.inject({ method: 'DELETE', url: '/api/pos/advanced/commission-rules/44444444-4444-4444-8444-444444444444' })).statusCode).toBe(410);
    expect(records.rows).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
  });

  it('operador: o PIN (hash) nunca vai para a trilha', async () => {
    const { app, store } = await buildPosApp();
    const created = await app.inject({ method: 'POST', url: '/api/pos/advanced/operators', payload: { name: 'Bia', pin: '482913', role: 'operador' } });
    expect(created.statusCode, created.body).toBe(200);
    const event = store.rows.find((row) => row.action === 'record.create' && row.resource === 'pos-operators');
    expect(event?.changes).toMatchObject({ name: [null, 'Bia'], pinHash: ['[oculto]', '[oculto]'] });
    expect(JSON.stringify(store.rows)).not.toMatch(/argon2/u);
  });

  // F2-I3: a mesma prova com o operador (a regra de comissão antiga não grava mais nada).
  it('se a trilha falhar, o operador não é gravado', async () => {
    const { app, records, store } = await buildPosApp();
    store.fail = true;
    const created = await app.inject({ method: 'POST', url: '/api/pos/advanced/operators', payload: { name: 'Bia', pin: '482913', role: 'operador' } });
    expect(created.statusCode).toBeGreaterThanOrEqual(500);
    expect(records.rows).toHaveLength(0);
  });
});

// ------------------------------------------------------------------------------------------
// Sofia
// ------------------------------------------------------------------------------------------

const route = { id: 'route-1', provider: 'meta', channelKey: 'canal-1', tenantId: 'tenant-sofia', companyId: 'company-sofia' } as unknown as SofiaChannelRoute;

describe('F1-FIX5 item 2.7: ações da Sofia na trilha, como ator "agent"', () => {
  it('tarefa de atendimento humano: record.create com actorKind agent, na empresa da rota', async () => {
    const records = new HookedMemoryRecords();
    const store = new FailableStore();
    const audit = new AuditTrailService({ repository: store, nodeEnv: 'test' });
    const sofia = new SofiaEnterpriseActionsService(records as never, undefined, undefined, () => audit);
    const task = await sofia.createHumanHandoffTask({ route, messageId: 'msg-1', contactWaId: '5581999990000', intent: 'support', reason: 'pediu humano' } as never);
    expect(task?.id).toBeTruthy();
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({
      tenantId: 'tenant-sofia', companyId: 'company-sofia', actorKind: 'agent', actorId: 'sofia-enterprise',
      action: 'record.create', resource: 'tasks', recordId: task!.id,
    });
  });

  it('conversa do WhatsApp: criar e atualizar o fio também entram; o número do contato sai como dado pessoal', async () => {
    const records = new HookedMemoryRecords();
    const store = new FailableStore();
    const audit = new AuditTrailService({ repository: store, nodeEnv: 'test' });
    const sofia = new SofiaEnterpriseActionsService(records as never, undefined, undefined, () => audit);
    const base = { route, contactWaId: '5581988887777', contactName: 'Carlos', direction: 'in', text: 'oi' };
    await sofia.syncInboxThread({ ...base, messageId: 'm-1' } as never);
    await sofia.syncInboxThread({ ...base, messageId: 'm-2' } as never);
    expect(store.rows.map((row) => row.action)).toEqual(['record.create', 'record.update']);
    expect(store.rows.every((row) => row.actorKind === 'agent')).toBe(true);
    expect(store.rows[0]!.changes).toMatchObject({ contactWaId: ['[dado pessoal]', '[dado pessoal]'] });
  });

  it('se a trilha falhar, a Sofia não grava a tarefa', async () => {
    const records = new HookedMemoryRecords();
    const store = new FailableStore();
    store.fail = true;
    const audit = new AuditTrailService({ repository: store, nodeEnv: 'test' });
    const sofia = new SofiaEnterpriseActionsService(records as never, undefined, undefined, () => audit);
    const task = await sofia.createHumanHandoffTask({ route, messageId: 'msg-1', contactWaId: '5581999990000', intent: 'support', reason: 'pediu humano' } as never);
    expect(task).toBeUndefined();
    expect(records.rows).toHaveLength(0);
  });
});
