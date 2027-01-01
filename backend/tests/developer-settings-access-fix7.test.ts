import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { confirmedToken, needsIdentityConfirmation } from './helpers/identity-confirmation.js';

import type { FastifyInstance } from 'fastify';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';

/*
 * F1-FIX7 item 5 (ALTO, auditoria DeepSeek das ondas 5-6): as mutações da área de desenvolvedor só
 * pediam `workspace:data:write`, que vendedor, financeiro e contador têm. Com isso criavam um webhook
 * para fora (`invoice.paid`, `sale.created`) e liam registros por esse caminho. Agora toda mutação de
 * `/api/developer/*` exige `settings.edit` (dono e administrador).
 */
const tenant = 'tenant_1';
const company = 'company-1';

const members = {
  'dono-1': 'company_owner',
  'admin-1': 'manager',
  'vendedor-1': 'sales',
  'financeiro-1': 'financial',
  'contador-1': 'accountant',
} as const;
type Member = keyof typeof members;

const webhookId = randomUUID();
const apiKeyId = randomUUID();

const mutations: Array<{ method: 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: unknown }> = [
  { method: 'POST', url: '/api/developer/api-keys', payload: { name: 'Chave ERP', environment: 'sandbox', permissions: ['contacts:read'] } },
  { method: 'PATCH', url: `/api/developer/api-keys/${apiKeyId}`, payload: { name: 'Chave nova' } },
  { method: 'POST', url: `/api/developer/api-keys/${apiKeyId}/toggle` },
  { method: 'POST', url: `/api/developer/api-keys/${apiKeyId}/rotate` },
  { method: 'DELETE', url: `/api/developer/api-keys/${apiKeyId}` },
  { method: 'POST', url: '/api/developer/webhooks', payload: { name: 'Webhook fora', url: 'https://93.184.216.34/hook', events: ['invoice.paid'], environment: 'sandbox' } },
  { method: 'PATCH', url: `/api/developer/webhooks/${webhookId}`, payload: { name: 'Outro nome' } },
  { method: 'POST', url: `/api/developer/webhooks/${webhookId}/toggle` },
  { method: 'POST', url: `/api/developer/webhooks/${webhookId}/test`, payload: {} },
  { method: 'DELETE', url: `/api/developer/webhooks/${webhookId}` },
  { method: 'DELETE', url: '/api/developer/logs' },
  { method: 'POST', url: '/api/developer/events/dispatch', payload: { event: 'sale.created', environment: 'sandbox' } },
];

async function token(actorId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

async function appWithMembers() {
  const ids = Object.keys(members) as Member[];
  const context = await buildTestApp({}, {
    billing: cobrancaComPlano('business', tenant, company),
    usersFallbackData: {
      users: ids.map((id) => ({
        id, email: `${id}@dz23.com.br`, status: 'active' as const, profile: { displayName: id },
        createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z',
      })),
    },
    membershipFallbackData: {
      tenantMemberships: ids.map((id) => ({ actorId: id, tenantId: tenant, role: 'operator', status: 'active' as const })),
      companyMemberships: ids.map((id) => ({ actorId: id, tenantId: tenant, companyId: company, role: members[id], status: 'active' as const })),
    },
  });
  const stored: WorkspaceRecordData[] = [];
  context.app.workspaceRecords.list = vi.fn(async (input) => {
    const items = stored.filter((item) => item.resource === input.resource);
    return { items, total: items.length, page: input.page, pageSize: input.pageSize };
  });
  context.app.workspaceRecords.listAll = vi.fn(async () => stored);
  // F1-FIX8 item 2: repositório em memória (o app de teste não tem banco); sem ele a criação do
  // webhook dava 500 ECONNREFUSED e o teste antigo ("não 403") passava assim mesmo.
  const sameRecord = (item: WorkspaceRecordData, input: { id: string; tenantId: string; companyId: string; resource: string }) =>
    item.id === input.id && item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource;
  context.app.workspaceRecords.create = vi.fn(async (input) => {
    const record = { ...input.data, id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: input.resource };
    stored.push(record);
    return record;
  });
  context.app.workspaceRecords.get = vi.fn(async (input) => stored.find((item) => sameRecord(item, input)));
  context.app.workspaceRecords.update = vi.fn(async (input) => {
    const record = stored.find((item) => sameRecord(item, input));
    if (!record) return undefined;
    Object.assign(record, input.data);
    return record;
  });
  context.app.workspaceRecords.delete = vi.fn(async (input) => {
    const index = stored.findIndex((item) => sameRecord(item, input));
    if (index < 0) return false;
    stored.splice(index, 1);
    return true;
  });
  return Object.assign(context, { stored });
}

async function send(app: FastifyInstance, actorId: Member, mutation: (typeof mutations)[number]) {
  const plain = await token(actorId);
  return app.inject({
    method: mutation.method,
    url: mutation.url,
    headers: { authorization: `Bearer ${needsIdentityConfirmation(mutation.method, mutation.url) ? await confirmedToken(app, plain) : plain}` },
    ...(mutation.payload === undefined ? {} : { payload: mutation.payload as Record<string, unknown> }),
  });
}

describe('F1-FIX7 item 5: mutações da API de desenvolvedor exigem settings.edit', () => {
  it.each(['vendedor-1', 'financeiro-1', 'contador-1'] as const)('%s recebe 403 em toda mutação', async (actor) => {
    const context = await appWithMembers();
    const createKey = vi.spyOn(context.app.developerApiKeys, 'create');
    try {
      for (const mutation of mutations) {
        const response = await send(context.app, actor, mutation);
        expect(response.statusCode, `${mutation.method} ${mutation.url}: ${response.body}`).toBe(403);
      }
      expect(createKey).not.toHaveBeenCalled();
      // F1-FIX9 item 7: negado não grava nada (nem chave, nem webhook, nem alteração, nem exclusão).
      expect(context.stored).toEqual([]);
      expect(context.app.workspaceRecords.create).not.toHaveBeenCalled();
      expect(context.app.workspaceRecords.update).not.toHaveBeenCalled();
      expect(context.app.workspaceRecords.delete).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it.each(['dono-1', 'admin-1'] as const)('%s passa pela checagem de acesso e cria chave e webhook', async (actor) => {
    const context = await appWithMembers();
    try {
      const statuses: string[] = [];
      for (const mutation of mutations) {
        const response = await send(context.app, actor, mutation);
        statuses.push(`${mutation.method} ${mutation.url.replace(apiKeyId, ':key').replace(webhookId, ':hook')} ${response.statusCode}`);
      }
      // F1-FIX9 item 7: "não 403" aceitava qualquer coisa. Cada mutação tem o status certo: as que
      // pedem um id que não existe dão 404 (passaram pela checagem de acesso e procuraram o registro).
      expect(statuses).toEqual([
        'POST /api/developer/api-keys 200',
        'PATCH /api/developer/api-keys/:key 404',
        'POST /api/developer/api-keys/:key/toggle 404',
        'POST /api/developer/api-keys/:key/rotate 404',
        'DELETE /api/developer/api-keys/:key 200',
        'POST /api/developer/webhooks 200',
        'PATCH /api/developer/webhooks/:hook 404',
        'POST /api/developer/webhooks/:hook/toggle 404',
        'POST /api/developer/webhooks/:hook/test 404',
        'DELETE /api/developer/webhooks/:hook 404',
        'DELETE /api/developer/logs 200',
        'POST /api/developer/events/dispatch 200',
      ]);
      const key = await send(context.app, actor, mutations[0]!);
      expect(key.statusCode, key.body).toBe(200);
      // F1-FIX8 item 2: "não 403" aceitava 500. O webhook tem de ser criado de fato.
      const webhookMutation = mutations.find((item) => item.method === 'POST' && item.url === '/api/developer/webhooks')!;
      const webhook = await send(context.app, actor, webhookMutation);
      expect([200, 201], webhook.body).toContain(webhook.statusCode);
      expect(webhook.json().data.webhook).toMatchObject({ name: 'Webhook fora', events: ['invoice.paid'] });
    } finally {
      await context.close();
    }
  });
});
