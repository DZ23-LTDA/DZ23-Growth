import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalManifestRouteAccess } from '../api/src/access-control/route-inventory/f4-manifestos.js';
import { DriverService } from '../api/src/fiscal/fleet/index.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { inMemoryManifestBackend } from '../api/src/fiscal/manifest/index.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, presetAllows, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { CPF_1 } from './helpers/manifest-fixtures.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { ManifestRow } from '../api/src/fiscal/manifest/manifest.types.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-M3: rotas do manifesto, dos eventos do MDF-e e da frota, no app de teste sem banco (o app.ts registra os plugins;
 * o teste passa os backends em memória pelas opções do app de teste). Sessão → empresa → RBAC → perfil (403 ANTES do corpo) → zod (400) →
 * serviço. A resposta nunca traz o CPF inteiro; a trilha também não.
 */
function presetAccess(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture() {
  const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
  const manifests = inMemoryManifestBackend();
  const documents = inMemoryFiscalIssuanceBackend();
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    fiscalManifests: { backend: manifests, documents, clock, audit },
    fiscalFleet: { backend: { fleet: manifests.fleet, transaction: manifests.transaction }, clock, audit },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return presetAccess(ACCESS_TEST_MEMBERS[id as AccessTestMember].preset);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, send, events, manifests };
}

describe('F4-M3: rotas do manifesto e da frota', () => {
  it('o fragmento do inventário cobre todas as rotas registradas pelos dois plugins', async () => {
    const { app } = await buildFixture();
    const printed = app.printRoutes({ commonPrefix: false });
    for (const key of Object.keys(fiscalManifestRouteAccess.routes)) {
      const [, url] = key.split(' ');
      expect(printed, key).toContain(url!.split('/').at(-1)!);
    }
    expect(Object.keys(fiscalManifestRouteAccess.routes)).toHaveLength(21);
  });

  it('cadastrar condutor: perfil decide ANTES do corpo; resposta e trilha sem o CPF inteiro', async () => {
    const { send, events } = await buildFixture();
    for (const member of ACCESS_TEST_MEMBER_IDS) {
      // Corpo inválido de propósito: quem não pode recebe 403 (antes do zod); quem pode recebe 400.
      const denied = await send(member, 'POST', '/api/fiscal/v2/fleet/drivers', { campoDesconhecido: true });
      expect(denied.statusCode, member).toBe(presetAllows(member, 'fiscal_setup', 'edit') ? 400 : 403);
    }
    const created = await send('dono-1', 'POST', '/api/fiscal/v2/fleet/drivers', { idempotencyKey: 'rota-condutor-1-SINTETICO', name: 'Condutor SINTETICO', cpf: CPF_1 });
    expect(created.statusCode).toBe(201);
    expect(created.body).toContain('***.982.247-**');
    expect(created.body).not.toContain(CPF_1);
    const listed = await send('dono-1', 'GET', '/api/fiscal/v2/fleet/drivers');
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(CPF_1);
    expect(JSON.stringify(events)).not.toContain(CPF_1);
    expect(events.map((event) => event.action)).toContain('fiscal.fleet.driver_create');
  });

  it('manifesto: 403 para quem não tem fiscal, 422 MDFE_DRIVER_REQUIRED sem condutor, lista e alertas vazios', async () => {
    const { send } = await buildFixture();
    for (const member of ACCESS_TEST_MEMBER_IDS) {
      const response = await send(member, 'GET', '/api/fiscal/v2/manifests');
      expect(response.statusCode, member).toBe(presetAllows(member, 'fiscal', 'view') ? 200 : 403);
    }
    const body = {
      idempotencyKey: 'rota-manifesto-sem-condutor-SINTETICO', establishmentId: '0a000000-0000-4000-8000-0000000003a1', emitterType: 'carga_propria',
      startUf: 'GO', endUf: 'GO', loadingCities: ['5208707'], unloading: [{ cityIbge: '5201405', nfeKeys: [], cteKeys: [] }],
      vehicleId: '0a000000-0000-4000-8000-0000000003a9', driverIds: [], cargo: { valueCents: 1, quantityDec: '1', unit: 'KG' }, factDate: '2026-12-10',
    };
    const noDriver = await send('dono-1', 'POST', '/api/fiscal/v2/manifests', body);
    expect(noDriver.statusCode).toBe(422);
    expect(errorCode(noDriver.body)).toBe('MDFE_DRIVER_REQUIRED');
    const alerts = await send('dono-1', 'GET', '/api/fiscal/v2/manifests/open-alerts');
    expect(alerts.statusCode).toBe(200);
    expect(JSON.parse(alerts.body).data).toEqual({ items: [], total: 0 });
  });

  it('F4-FIX-DS-D (11): PATCH de condutor e veículo exige a versão lida — sem ela, 400; reenvio de edição velha, 409', async () => {
    const { send, manifests } = await buildFixture();
    const created = await send('dono-1', 'POST', '/api/fiscal/v2/fleet/drivers', { idempotencyKey: 'rota-condutor-versao-SINTETICO', name: 'Condutor SINTETICO', cpf: CPF_1 });
    const driver = JSON.parse(created.body).data.driver as { id: string; rowVersion: number };
    const url = `/api/fiscal/v2/fleet/drivers/${driver.id}`;
    const blind = await send('dono-1', 'PATCH', url, { idempotencyKey: 'rota-condutor-edita-A-SINTETICO', name: 'Nome A SINTETICO' });
    expect(blind.statusCode).toBe(400);
    const a = await send('dono-1', 'PATCH', url, { idempotencyKey: 'rota-condutor-edita-A-SINTETICO', name: 'Nome A SINTETICO', expectedRowVersion: driver.rowVersion });
    expect(a.statusCode).toBe(200);
    const b = await send('dono-1', 'PATCH', url, { idempotencyKey: 'rota-condutor-edita-B-SINTETICO', name: 'Nome B SINTETICO', expectedRowVersion: driver.rowVersion + 1 });
    expect(b.statusCode).toBe(200);
    // A de novo (outra chave, a versão que A tinha lido): não grava por cima de B.
    const stale = await send('dono-1', 'PATCH', url, { idempotencyKey: 'rota-condutor-edita-A2-SINTETICO', name: 'Nome A SINTETICO', expectedRowVersion: driver.rowVersion });
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale.body)).toBe('FLEET_CONCURRENT_UPDATE');
    expect(JSON.parse((await send('dono-1', 'GET', url)).body).data.driver.name).toBe('Nome B SINTETICO');

    const vehicleUrl = '/api/fiscal/v2/fleet/vehicles/44444444-4444-4444-8444-444444444444';
    expect((await send('dono-1', 'PATCH', vehicleUrl, { idempotencyKey: 'rota-veiculo-edita-SINTETICO', tareKg: 1 })).statusCode).toBe(400);
    const versioned = await send('dono-1', 'PATCH', vehicleUrl, { idempotencyKey: 'rota-veiculo-edita-SINTETICO', tareKg: 1, expectedRowVersion: 1 });
    expect(errorCode(versioned.body)).toBe('FLEET_VEHICLE_NOT_FOUND');
    // O serviço também recusa sem a versão (quem chama sem passar pela rota).
    const service = new DriverService({ backend: { fleet: manifests.fleet, transaction: manifests.transaction }, clock: { now: () => new Date('2026-12-10T15:00:00.000Z') } });
    const ctx = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, actorId: 'dono-1', audit: async () => undefined };
    await expect(service.update(ctx, driver.id, { name: 'Sem versao SINTETICO' } as never, 'servico-condutor-sem-versao-SINTETICO'))
      .rejects.toMatchObject({ code: 'FLEET_INVALID' });
  });

  it('F4-FIX-DS-D (A7): alertas de manifesto aberto respeitam "só os seus" (vendedor só vê o do próprio manifesto)', async () => {
    const { send, manifests } = await buildFixture();
    const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
    const mine = '5a000000-0000-4000-8000-0000000000a7';
    const other = '5b000000-0000-4000-8000-0000000000a7';
    manifests.repository.rows.set(mine, { ...scope, id: mine, ownerId: 'vendedor-1' } as unknown as ManifestRow);
    manifests.repository.rows.set(other, { ...scope, id: other, ownerId: 'dono-1' } as unknown as ManifestRow);
    const alert = (manifestId: string, documentId: string) => ({
      ...scope, manifestId, documentId, alertDate: '2026-12-10', openDays: 3, authorizedAt: '2026-12-07T12:00:00.000Z', accessKey: null,
    });
    manifests.repository.alerts.push(alert(mine, '6a000000-0000-4000-8000-0000000000a7'), alert(other, '6b000000-0000-4000-8000-0000000000a7'));

    expect(presetAllows('vendedor-1', 'fiscal', 'view')).toBe(true);
    const own = await send('vendedor-1', 'GET', '/api/fiscal/v2/manifests/open-alerts');
    expect(own.statusCode).toBe(200);
    expect(JSON.parse(own.body).data.items.map((item: { manifestId: string }) => item.manifestId)).toEqual([mine]);
    const all = await send('dono-1', 'GET', '/api/fiscal/v2/manifests/open-alerts');
    expect(JSON.parse(all.body).data.total).toBe(2);
  });

  it('F4-FIX-DS-C (C-04): PATCH do manifesto exige a versão lida (expectedRowVersion) — sem ela, 400 antes do serviço', async () => {
    const { send } = await buildFixture();
    const id = '44444444-4444-4444-8444-444444444444';
    const blind = await send('dono-1', 'PATCH', `/api/fiscal/v2/manifests/${id}`, { idempotencyKey: 'rota-manifesto-edita-SINTETICO', factDate: '2026-12-11' });
    expect(blind.statusCode).toBe(400);
    const versioned = await send('dono-1', 'PATCH', `/api/fiscal/v2/manifests/${id}`, { idempotencyKey: 'rota-manifesto-edita-SINTETICO', factDate: '2026-12-11', expectedRowVersion: 1 });
    expect(versioned.statusCode).toBe(404);
    expect(errorCode(versioned.body)).toBe('MDFE_MANIFEST_NOT_FOUND');
  });

  it('eventos do MDF-e: 404 para nota inexistente e 400 para corpo fora do formato', async () => {
    const { send } = await buildFixture();
    const id = '44444444-4444-4444-8444-444444444444';
    const missing = await send('dono-1', 'POST', `/api/fiscal/v2/documents/${id}/mdfe/close/preview`, { uf: 'GO', cityIbge: '5201405', closedOn: '2026-12-10' });
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing.body)).toBe('FISCAL_DOCUMENT_NOT_FOUND');
    const dfe = await send('dono-1', 'POST', `/api/fiscal/v2/documents/${id}/mdfe/documents/preview`, { loadingCityIbge: '5208707', cityIbge: '5208707', keys: ['1'.repeat(44)] });
    expect(dfe.statusCode).toBe(404);
    expect((await send('leitura-1', 'POST', `/api/fiscal/v2/documents/${id}/mdfe/documents`, { campo: 1 })).statusCode).toBe(presetAllows('leitura-1', 'fiscal', 'edit') ? 400 : 403);
    const bad = await send('dono-1', 'POST', `/api/fiscal/v2/documents/${id}/mdfe/close`, { uf: 'GO' });
    expect(bad.statusCode).toBe(400);
  });
});
