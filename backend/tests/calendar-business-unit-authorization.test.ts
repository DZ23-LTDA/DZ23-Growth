import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import type { EffectiveAccess } from '../shared/src/access-control.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';

const allowedUnitId = '22222222-2222-4222-8222-222222222222';
const deniedUnitId = '33333333-3333-4333-8333-333333333333';
const allowedEventId = '20000000-0000-4000-8000-000000000001';
const legacyEventId = '20000000-0000-4000-8000-000000000002';
const deniedEventId = '20000000-0000-4000-8000-000000000003';

const records: Record<string, WorkspaceRecordData> = {
  [allowedEventId]: event(allowedEventId, 'Allowed', allowedUnitId),
  [legacyEventId]: event(legacyEventId, 'Legacy'),
  [deniedEventId]: event(deniedEventId, 'Denied', deniedUnitId),
};

describe('/api/calendar business-unit authorization', () => {
  const closeCallbacks: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (closeCallbacks.length) await closeCallbacks.pop()?.();
  });

  // F5-L1: a agenda antiga (JSON) não grava mais — criar, editar e excluir respondem 410 com /api/appointments, depois do perfil e
  // antes do corpo e do banco (nada é lido: nem a unidade do registro). A unidade da escrita é conferida na agenda nova
  // (appointments-endpoint.test.ts, f5-agenda.integration.test.ts). A LEITURA continua com o recorte de unidade abaixo.
  it('F5-L1: criar na agenda antiga → 410 com /api/appointments em qualquer unidade, sem gravar', async () => {
    const context = await unitScopedApp();
    vi.spyOn(context.app.workspaceRecords, 'listAll').mockResolvedValue([]);
    const create = vi.spyOn(context.app.workspaceRecords, 'create').mockImplementation(async (input) => ({ id: allowedEventId, ...input.data }));
    const headers = { authorization: `Bearer ${await managerToken()}` };

    const allowed = await context.app.inject({ method: 'POST', url: '/api/calendar', headers, payload: eventPayload('Allowed', allowedUnitId) });
    const legacy = await context.app.inject({ method: 'POST', url: '/api/calendar', headers, payload: eventPayload('Legacy') });
    const denied = await context.app.inject({ method: 'POST', url: '/api/calendar', headers, payload: eventPayload('Denied', deniedUnitId) });

    // H-01 (O9): o corte vem logo depois do perfil e não lê a unidade — permitida, sem unidade e negada respondem o mesmo 410.
    for (const response of [allowed, legacy, denied]) {
      expect(response.statusCode, response.body).toBe(410);
      expect(response.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/appointments' } });
    }
    expect(create).not.toHaveBeenCalled();
  });

  it('F5-L1: perfil sem permissão de criar na agenda → 403 antes do corte (o 410 não vaza para quem não pode gravar)', async () => {
    const context = await unitScopedApp();
    vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(readOnlyAccess());
    const create = vi.spyOn(context.app.workspaceRecords, 'create').mockImplementation(async (input) => ({ id: allowedEventId, ...input.data }));
    const headers = { authorization: `Bearer ${await managerToken()}` };

    const response = await context.app.inject({ method: 'POST', url: '/api/calendar', headers, payload: eventPayload('Sem permissão', allowedUnitId) });
    expect(response.statusCode, response.body).toBe(403);
    expect(response.json().error.code).toBe('ACCESS_ACTION_DENIED');
    expect(create).not.toHaveBeenCalled();
  });

  it('lists only legacy and active-unit events through the repository scope contract', async () => {
    const context = await unitScopedApp();
    const list = vi.spyOn(context.app.workspaceRecords, 'list').mockImplementation(async (input) => {
      const visible = Object.values(records).filter((record) => !record.businessUnitId || input.businessUnitIds?.includes(String(record.businessUnitId)));
      return { items: visible, page: input.page, pageSize: input.pageSize, total: visible.length };
    });

    const response = await context.app.inject({ method: 'GET', url: '/api/calendar', headers: { authorization: `Bearer ${await managerToken()}` } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data.items.map((item: WorkspaceRecordData) => item.id)).toEqual([allowedEventId, legacyEventId]);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ businessUnitIds: [allowedUnitId] }));
  });

  it('leitura com o recorte de unidade continua; F5-L1: editar e excluir → 410 sem ler o registro', async () => {
    const context = await unitScopedApp();
    vi.spyOn(context.app.workspaceRecords, 'get').mockImplementation(async (input) => records[input.id]);
    vi.spyOn(context.app.workspaceRecords, 'listAll').mockResolvedValue([]);
    const update = vi.spyOn(context.app.workspaceRecords, 'update').mockImplementation(async (input) => ({ ...records[input.id], ...input.data }));
    const remove = vi.spyOn(context.app.workspaceRecords, 'delete').mockResolvedValue(true);
    const headers = { authorization: `Bearer ${await managerToken()}` };

    expect((await context.app.inject({ method: 'GET', url: `/api/calendar/${allowedEventId}`, headers })).statusCode).toBe(200);
    expect((await context.app.inject({ method: 'GET', url: `/api/calendar/${legacyEventId}`, headers })).statusCode).toBe(200);
    expect((await context.app.inject({ method: 'GET', url: `/api/calendar/${deniedEventId}`, headers })).statusCode).toBe(403);
    expect((await context.app.inject({ method: 'PATCH', url: `/api/calendar/${allowedEventId}`, headers, payload: { title: 'Updated' } })).statusCode).toBe(410);
    const reassigned = await context.app.inject({ method: 'PATCH', url: `/api/calendar/${allowedEventId}`, headers, payload: { businessUnitId: deniedUnitId } });
    expect(reassigned.statusCode).toBe(410);
    expect(reassigned.json().error.code).toBe('RESOURCE_MOVED');
    expect((await context.app.inject({ method: 'DELETE', url: `/api/calendar/${deniedEventId}`, headers })).statusCode).toBe(410);
    expect((await context.app.inject({ method: 'DELETE', url: `/api/calendar/${legacyEventId}`, headers })).statusCode).toBe(410);
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('F5-L1: sem gravação na agenda antiga, não há conferência de disponibilidade nela (nada é lido)', async () => {
    const context = await unitScopedApp();
    const listAll = vi.spyOn(context.app.workspaceRecords, 'listAll').mockResolvedValue([]);
    vi.spyOn(context.app.workspaceRecords, 'create').mockImplementation(async (input) => ({ id: allowedEventId, ...input.data }));

    const response = await context.app.inject({ method: 'POST', url: '/api/calendar', headers: { authorization: `Bearer ${await managerToken()}` }, payload: eventPayload('Scoped availability', allowedUnitId) });
    expect(response.statusCode, response.body).toBe(410);
    expect(listAll).not.toHaveBeenCalled();
  });

  it('registers explicit Route Policy for every calendar method', async () => {
    const context = await unitScopedApp();
    const policies = context.app.routePolicyRegistry.list().filter((item) => item.path.startsWith('/api/calendar'));
    expect(policies.map(({ method, path }) => `${method} ${path}`).sort()).toEqual([
      'DELETE /api/calendar/:id', 'GET /api/calendar', 'GET /api/calendar/:id',
      'HEAD /api/calendar', 'HEAD /api/calendar/:id', 'PATCH /api/calendar/:id', 'POST /api/calendar',
    ]);
  });

  async function unitScopedApp() {
    const context = await buildTestApp({}, {
      membershipFallbackData: {
        tenantMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', role: 'manager', status: 'active' }],
        companyMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' }],
        businessUnitMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', businessUnitId: allowedUnitId, status: 'ACTIVE' }],
      },
    });
    closeCallbacks.push(context.close);
    return context;
  }
});

function event(id: string, title: string, businessUnitId?: string): WorkspaceRecordData {
  return { id, ...eventPayload(title, businessUnitId) };
}

function eventPayload(title: string, businessUnitId?: string): WorkspaceRecordData {
  return {
    title,
    startAt: '2026-09-08T14:00:00.000Z',
    durationMin: 30,
    professionalId: `professional-${title.toLowerCase()}`,
    professional: `Professional ${title}`,
    status: 'confirmado',
    ...(businessUnitId ? { businessUnitId } : {}),
  };
}

/** Perfil "Somente leitura" (presets.ts): vê a agenda, mas não cria. */
function readOnlyAccess(): EffectiveAccess {
  const preset = PRESET_PROFILES.somente_leitura;
  return {
    profileId: 'perfil-somente-leitura', profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

async function managerToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: 'tenant_1', role: 'manager', allowedRoles: ['manager'], allowedBusinessUnitIds: [allowedUnitId],
    allowedCompanyIds: [{ tenantId: 'tenant_1', companyId: 'company-1' }],
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject('manager-1').setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
