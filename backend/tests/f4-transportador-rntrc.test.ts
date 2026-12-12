import { existsSync, readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { createFiscalProviderRouter } from '../api/src/fiscal/providers/router.js';
import { inMemoryCarrierSettingsStore } from '../api/src/fiscal/transport/carrier-settings.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { FiscalProviderClientV2 } from '../api/src/fiscal/providers/fiscal-provider.port.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * FIX-O9 (item 10): RNTRC do transportador POR ESTABELECIMENTO (registro da ANTT, 8 dígitos — o mesmo TRNTRC do leiaute que o
 * MDF-e/CT-e já confere, `RNTRC_PATTERN`). Rota para ler (configurações fiscais: ver) e gravar (configurações fiscais: editar),
 * com a trilha de auditoria. A leitura da Focus passa a vir do cadastro do estabelecimento; sem ele, continua a da conexão da
 * Focus (compatibilidade). Migração 20261210001440. Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const MATRIZ = '0c5a0000-0000-4000-8000-0000000000a1';
const OUTRA = '0c5a0000-0000-4000-8000-0000000000a2';
const URL = (id: string) => `/api/fiscal/v2/carrier-settings/${id}`;

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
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
  const store = inMemoryCarrierSettingsStore();
  store.seedEstablishment(SCOPE, MATRIZ);
  store.seedEstablishment({ tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' }, OUTRA);
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    fiscalCarrier: { store, audit, actorNames: async (ids: readonly string[]) => new Map(ids.map((id) => [id, id === 'dono-1' ? 'Dona SINTETICA' : null])) },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { send, events, store };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('FIX-O9 (10): RNTRC do transportador por estabelecimento', () => {
  it('lê vazio, grava (8 dígitos) com trilha, lê de novo com quem mudou; limpar volta a nulo', async () => {
    const { send, events } = await buildFixture();
    expect(data(await send('dono-1', 'GET', URL(MATRIZ))).settings).toMatchObject({ establishmentId: MATRIZ, rntrc: null, rntrcConfiguredAtEmitter: false });
    const saved = await send('dono-1', 'PUT', URL(MATRIZ), { rntrc: '12345678' });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(data(saved)).toMatchObject({ changed: true, settings: { rntrc: '12345678', updatedByName: 'Dona SINTETICA' } });
    expect(events).toEqual([expect.objectContaining({ action: 'fiscal_setup.carrier.rntrc', recordId: MATRIZ, before: { rntrc: null }, after: { rntrc: '12345678' } })]);
    // Mesmo valor de novo: nada muda, nada na trilha.
    expect(data(await send('dono-1', 'PUT', URL(MATRIZ), { rntrc: '12345678' }))).toMatchObject({ changed: false });
    expect(events).toHaveLength(1);
    expect(data(await send('contador-1', 'GET', URL(MATRIZ))).settings.rntrc).toBe('12345678');
    expect(data(await send('dono-1', 'PUT', URL(MATRIZ), { rntrc: null })).settings.rntrc).toBeNull();
  });

  it('formato fora do TRNTRC (8 dígitos) → 422 FISCAL_CARRIER_RNTRC_INVALID; corpo estranho → 400; nada gravado', async () => {
    const { send, events } = await buildFixture();
    for (const rntrc of ['1234567', '123456789', '1234567A', ' 12345678']) {
      const response = await send('dono-1', 'PUT', URL(MATRIZ), { rntrc });
      expect({ rntrc, status: response.statusCode, code: errorCode(response.body) }).toEqual({ rntrc, status: 422, code: 'FISCAL_CARRIER_RNTRC_INVALID' });
    }
    expect((await send('dono-1', 'PUT', URL(MATRIZ), { rntrc: '12345678', extra: true })).statusCode).toBe(400);
    expect(events).toEqual([]);
  });

  it('acesso: financeiro lê e não grava; vendedor não lê; estabelecimento de outra empresa → 404', async () => {
    const { send } = await buildFixture();
    expect((await send('financeiro-1', 'GET', URL(MATRIZ))).statusCode).toBe(200);
    expect((await send('financeiro-1', 'PUT', URL(MATRIZ), { rntrc: '12345678' })).statusCode).toBe(403);
    expect((await send('vendedor-1', 'GET', URL(MATRIZ))).statusCode).toBe(403);
    const foreign = await send('dono-1', 'GET', URL(OUTRA));
    expect(foreign.statusCode).toBe(404);
    expect(errorCode(foreign.body)).toBe('FISCAL_ESTABLISHMENT_NOT_FOUND');
  });
});

describe('FIX-O9 (10): a Focus lê o RNTRC do cadastro do estabelecimento (compatível com o da conexão)', () => {
  const client = { capabilities: () => ({ documentTypes: ['cte', 'mdfe'] }) } as unknown as FiscalProviderClientV2;
  const router = (rntrcOf: (id: string) => string | null, connectionRntrc?: string) => createFiscalProviderRouter({
    providers: { get: () => client, isSimulator: () => false },
    connections: { credential: async () => ({ apiKey: 'k-SINTETICA', ...(connectionRntrc ? { registrations: { rntrc: connectionRntrc } } : {}) }) },
    establishments: { find: async (_scope, id) => ({ id, cnpj: '11222333000181', active: true }) },
    profiles: { current: async () => ({ fiscalProviderOverride: 'focus_nfe', fiscalProviderModels: null, emissionEnvironment: 'homologacao' }) },
    carrier: { rntrc: async (_scope, id) => rntrcOf(id) },
  });

  it('cadastro do estabelecimento vence a conexão; sem cadastro, vale o da conexão; sem nenhum, nenhum', async () => {
    const issue = (r: ReturnType<typeof router>) => r.forIssue(SCOPE, { type: 'cte', establishmentId: MATRIZ, cityIbge: null });
    expect((await issue(router(() => '87654321', '11112222'))).context.credential.registrations).toEqual({ rntrc: '87654321' });
    expect((await issue(router(() => null, '11112222'))).context.credential.registrations).toEqual({ rntrc: '11112222' });
    expect((await issue(router(() => null))).context.credential.registrations).toBeUndefined();
    const doc = await router(() => '87654321', '11112222').forDocument(SCOPE, { providerId: 'focus_nfe', environment: 'homologacao', establishmentId: MATRIZ, type: 'mdfe' });
    expect(doc.context.credential.registrations).toEqual({ rntrc: '87654321' });
  });
});

describe('FIX-O9 (10): migração 20261210001440', () => {
  const scripts = new globalThis.URL('../api/src/database/migration/scripts/', import.meta.url);
  const name = '20261210001440_f4_rntrc_por_estabelecimento.sql';

  it('coluna rntrc com CHECK do TRNTRC (8 dígitos), GRANT UPDATE só da coluna nova e reversão em down/', () => {
    expect(existsSync(new globalThis.URL(name, scripts))).toBe(true);
    expect(existsSync(new globalThis.URL(`down/${name}`, scripts))).toBe(true);
    const sql = readFileSync(new globalThis.URL(name, scripts), 'utf8');
    expect(sql).toMatch(/ADD COLUMN rntrc text/u);
    expect(sql).toMatch(/CHECK \(\(rntrc IS NULL\) OR \(rntrc ~ '\^\[0-9\]\{8\}\$'::text\)\)/u);
    expect(sql).toMatch(/GRANT UPDATE \(rntrc\) ON TABLE public\.transport_carrier_settings TO dz23_app/u);
    const down = readFileSync(new globalThis.URL(`down/${name}`, scripts), 'utf8');
    expect(down).toMatch(/DROP COLUMN rntrc/u);
  });
});
