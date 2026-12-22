import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inventoryLocationsRouteAccess } from '../api/src/access-control/route-inventory/f5-depositos.js';
import { F5_OWN_SCOPE } from '../api/src/access-control/route-inventory/f5-own-scope.js';
import { inMemoryInventoryLocationBackend } from '../api/src/inventory/locations/index.js';
import { inMemoryInventorySettingsBackend } from '../api/src/inventory/settings/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * FIX-O7 lote A (P-e, servidor): configurações do estoque da empresa (`inventory_settings`, tabela da F5-B1).
 *   GET /api/inventory/v2/settings   estoque: ver      { reserveOnSalesOrder, expiryAlertDays, version } (sem linha: padrão, versão 0)
 *   PUT /api/inventory/v2/settings   estoque: editar   { reserveOnSalesOrder?, expiryAlertDays?, expectedVersion }
 * Dado da empresa inteira: "só os seus" → 403 ACCESS_OWN_ONLY (antes do corpo); versão velha → 409; trilha na mesma transação.
 * Sem banco (memória); o Postgres real está em f5-acesso-cruzado.integration.test.ts. Dados SINTETICOS.
 */
const URL = '/api/inventory/v2/settings';
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const preset = (key: 'administrador' | 'somente_leitura' | 'vendedor'): EffectiveAccess => ({
  profileId: `preset:${key}`, profileName: PRESET_PROFILES[key].name, isOwner: false,
  grants: PRESET_PROFILES[key].grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWN_ONLY_STOCK: EffectiveAccess = {
  profileId: 'so-os-seus', profileName: 'Só os seus SINTETICO', isOwner: false,
  grants: [{ resource: 'inventory', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};
const ACCESS: Record<string, EffectiveAccess> = {
  'dono-1': OWNER, 'admin-1': preset('administrador'), 'leitura-1': preset('somente_leitura'), 'vendedor-1': OWN_ONLY_STOCK, 'atendente-1': EMPTY_ACCESS,
};

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture() {
  const settingsBackend = inMemoryInventorySettingsBackend();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, { ...accessTestMemberData(), inventoryLocations: { backend: inMemoryInventoryLocationBackend(), audit, settingsBackend } });
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    const access = ACCESS[request.actor?.id ?? ''];
    if (!access) throw new Error(`perfil de teste ausente para ${request.actor?.id ?? ''}`);
    return access;
  });
  const transaction = vi.spyOn(settingsBackend, 'transaction');
  fixtures.push({ close: () => context.close() });
  const send = (actor: string, method: HttpMethod, payload?: unknown) => sendAs(context.app, actor, { method, url: URL, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, settingsBackend, events, send, transaction };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('FIX-O7 (P-e): configurações do estoque — rotas e acesso', { timeout: 60_000 }, () => {
  it('as duas rotas estão registradas, no fragmento f5-depositos e no escopo "empresa"', async () => {
    const { app } = await buildFixture();
    const registered = [...new Set(app.routePolicyInventory.filter((route) => route.method !== 'HEAD' && route.path === URL).map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual([`GET ${URL}`, `PUT ${URL}`]);
    expect(inventoryLocationsRouteAccess.routes[`GET ${URL}`]).toMatchObject({ kind: 'profile', checks: [['inventory', 'view']], probe: 'deny' });
    expect(inventoryLocationsRouteAccess.routes[`PUT ${URL}`]).toMatchObject({ kind: 'profile', checks: [['inventory', 'edit']], probe: 'deny' });
    expect([F5_OWN_SCOPE[`GET ${URL}`], F5_OWN_SCOPE[`PUT ${URL}`]]).toEqual(['empresa', 'empresa']);
  });

  it('403 antes do corpo e de qualquer leitura: sem estoque (ACCESS_ACTION_DENIED) e "só os seus" (ACCESS_OWN_ONLY)', async () => {
    const { send, transaction } = await buildFixture();
    for (const [actor, code] of [['atendente-1', 'ACCESS_ACTION_DENIED'], ['vendedor-1', 'ACCESS_OWN_ONLY']] as const) {
      const read = await send(actor, 'GET');
      expect([read.statusCode, errorCode(read.body)], `${actor} GET`).toEqual([403, code]);
      for (const body of [{ lixo: true }, [], { expectedVersion: 'x' }]) {
        const write = await send(actor, 'PUT', body);
        expect([write.statusCode, errorCode(write.body)], `${actor} PUT ${JSON.stringify(body)}`).toEqual([403, code]);
      }
    }
    // Somente leitura vê, mas não muda (403 antes do corpo, mesmo com corpo inválido).
    const denied = await send('leitura-1', 'PUT', { lixo: true });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toMatch(/^(ACCESS_\w+|AUTH_PERMISSION_DENIED)$/u);
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe('FIX-O7 (P-e): configurações do estoque — leitura e gravação', { timeout: 60_000 }, () => {
  it('sem linha gravada: o padrão (não reserva, 30 dias, versão 0); só três campos na resposta', async () => {
    const { send } = await buildFixture();
    const read = await send('leitura-1', 'GET');
    expect(read.statusCode).toBe(200);
    expect(data(read)).toEqual({ settings: { reserveOnSalesOrder: false, expiryAlertDays: 30, version: 0 } });
  });

  it('grava com expectedVersion, devolve a versão nova, grava a trilha e a leitura seguinte mostra o gravado', async () => {
    const { send, events } = await buildFixture();
    const saved = await send('admin-1', 'PUT', { reserveOnSalesOrder: true, expiryAlertDays: 45, expectedVersion: 0 });
    expect(saved.statusCode).toBe(200);
    const first = data(saved).settings;
    expect(first).toMatchObject({ reserveOnSalesOrder: true, expiryAlertDays: 45 });
    expect(first.version).toBeGreaterThan(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'inventory.settings.update', resource: 'inventory_settings' });
    expect(events[0]!.before).toMatchObject({ reserveOnSalesOrder: false, expiryAlertDays: 30 });
    expect(events[0]!.after).toMatchObject({ reserveOnSalesOrder: true, expiryAlertDays: 45 });
    expect(data(await send('leitura-1', 'GET')).settings).toEqual(first);
    // Só um campo: o outro fica como estava.
    const second = data(await send('dono-1', 'PUT', { expiryAlertDays: 7, expectedVersion: first.version })).settings;
    expect(second).toMatchObject({ reserveOnSalesOrder: true, expiryAlertDays: 7 });
    expect(second.version).not.toBe(first.version);
  });

  it('versão velha → 409 INVENTORY_SETTINGS_CONCURRENT_UPDATE e nada muda (nem a trilha)', async () => {
    const { send, events } = await buildFixture();
    const first = data(await send('admin-1', 'PUT', { expiryAlertDays: 10, expectedVersion: 0 })).settings;
    const stale = await send('admin-1', 'PUT', { expiryAlertDays: 20, expectedVersion: 0 });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'INVENTORY_SETTINGS_CONCURRENT_UPDATE']);
    expect(JSON.parse(stale.body).error.message).toMatch(/Atualize/u);
    expect(data(await send('leitura-1', 'GET')).settings).toEqual(first);
    expect(events).toHaveLength(1);
  });

  it('validação: dias de 1 a 365, booleano, versão inteira, ao menos um campo e nada desconhecido (400)', async () => {
    const { send } = await buildFixture();
    for (const body of [{ expiryAlertDays: 0, expectedVersion: 0 }, { expiryAlertDays: 366, expectedVersion: 0 }, { expiryAlertDays: 1.5, expectedVersion: 0 },
      { reserveOnSalesOrder: 'sim', expectedVersion: 0 }, { expectedVersion: 0 }, { expiryAlertDays: 5 }, { expiryAlertDays: 5, expectedVersion: -1 },
      { expiryAlertDays: 5, expectedVersion: 0, tenantId: 'outro' }]) {
      const response = await send('admin-1', 'PUT', body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('cada empresa tem a sua: a gravação de uma não aparece na outra', async () => {
    const { send, settingsBackend } = await buildFixture();
    await send('admin-1', 'PUT', { reserveOnSalesOrder: true, expectedVersion: 0 });
    const other = await settingsBackend.transaction({ ...SCOPE, companyId: 'company-2' }, (tx) => settingsBackend.repository.find(tx, { ...SCOPE, companyId: 'company-2' }));
    expect(other).toBeNull();
  });
});
