import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalGasRouteAccess } from '../api/src/access-control/route-inventory/f4-gas.js';
import { fiscalTelecomRouteAccess } from '../api/src/access-control/route-inventory/f4-telecom.js';
import { InMemoryGasRepository } from '../api/src/fiscal/gas/index.js';
import { InMemoryNfcomRepository } from '../api/src/fiscal/telecom/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-M5/M6: API dos cadastros da NFCom (perfil por serviço, assinante por contrato) e da NFGas (unidade consumidora e
 * leituras) no app de teste sem banco (repositórios em memória). Pipeline: sessão → empresa → RBAC → perfil (403 ANTES do
 * corpo) → zod (400) → serviço com a trilha na mesma transação → resposta. Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const PRODUCT = '0c5a0000-0000-4000-8000-0000000d0001';
const CONTRACT = '0c5a0000-0000-4000-8000-0000000d0002';
const SERVICE = '0c5a0000-0000-4000-8000-0000000d0003';
const UNKNOWN = '44444444-4444-4444-8444-444444444444';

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

async function buildFixture(options: { empty?: boolean } = {}) {
  const telecom = new InMemoryNfcomRepository({ products: { [PRODUCT]: SCOPE }, contracts: { [CONTRACT]: SCOPE } });
  const gas = new InMemoryGasRepository({ products: { [PRODUCT]: SCOPE, [SERVICE]: { ...SCOPE, type: 'servico' } }, contracts: { [CONTRACT]: SCOPE } });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const transaction = <T>(_scope: unknown, work: (tx: unknown) => Promise<T>) => work(undefined);
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    fiscalTelecom: { backend: { repository: telecom, transaction }, audit },
    fiscalGas: { backend: { repository: gas, transaction }, audit },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, events, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F4-M5/M6: inventário de acesso', () => {
  it('toda rota dos plugins tem decisão nos fragmentos f4-telecom e f4-gas e vice-versa', async () => {
    const { app } = await buildFixture();
    for (const [fragment, prefix] of [[fiscalTelecomRouteAccess, '/api/fiscal/v2/telecom'], [fiscalGasRouteAccess, '/api/fiscal/v2/gas']] as const) {
      const declared = Object.keys(fragment.routes).sort();
      const registered = [...new Set(app.routePolicyInventory.filter((route) => route.method !== 'HEAD' && route.path.startsWith(prefix))
        .map((route) => `${route.method} ${route.path}`))].sort();
      expect(registered).toEqual(declared);
    }
  });

  it('perfil vazio recebe 403 ACCESS_* antes de ler o corpo, em toda rota', async () => {
    const { send } = await buildFixture({ empty: true });
    const problems: string[] = [];
    for (const route of [...Object.keys(fiscalTelecomRouteAccess.routes), ...Object.keys(fiscalGasRouteAccess.routes)]) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = path.replace(/:[A-Za-z]+/gu, UNKNOWN);
      const response = await send('admin-1', method, url, method === 'GET' ? undefined : { campoQueNaoExiste: true });
      const code = errorCode(response.body) ?? '';
      if (response.statusCode !== 403 || !code.startsWith('ACCESS_')) problems.push(`${route} → ${response.statusCode} ${code}`);
    }
    expect(problems).toEqual([]);
  });
});

describe('F4-M5/M6: cadastros', () => {
  it('perfil da NFCom e assinante: grava (versão), lista e recusa forma errada (400) e versão velha (409)', async () => {
    const { send, events } = await buildFixture();
    const created = await send('admin-1', 'PUT', `/api/fiscal/v2/telecom/product-profiles/${PRODUCT}`, { cClass: '0801201', prepaid: false, unit: '4', fustFunttel: false });
    expect(created.statusCode, created.body).toBe(200);
    expect(data(created).profile).toMatchObject({ productId: PRODUCT, cClass: '0801201', rowVersion: 1 });
    expect((await send('admin-1', 'PUT', `/api/fiscal/v2/telecom/product-profiles/${PRODUCT}`, { cClass: '801201', prepaid: false, unit: '4', fustFunttel: false })).statusCode).toBe(400);
    expect((await send('admin-1', 'PUT', `/api/fiscal/v2/telecom/product-profiles/${PRODUCT}`,
      { cClass: '0801101', prepaid: false, unit: '4', fustFunttel: false, expectedRowVersion: 9 })).statusCode).toBe(409);
    const subscriber = await send('admin-1', 'PUT', `/api/fiscal/v2/telecom/subscribers/${CONTRACT}`,
      { subscriberCode: 'ASS-001', subscriberType: '3', serviceType: '4', serviceAddressCityIbge: '3550308' });
    expect(subscriber.statusCode, subscriber.body).toBe(200);
    const list = await send('contador-1', 'GET', '/api/fiscal/v2/telecom/subscribers');
    expect(list.statusCode, list.body).toBe(200);
    expect(data(list).items).toHaveLength(1);
    expect(events.map((event) => event.action)).toEqual(['fiscal.telecom.profile_upsert', 'fiscal.telecom.subscriber_upsert']);
  });

  it('FIX-O9 (20): a lista de perfis não aceita contractId (filtro que ela não tem) — 400 em vez de descartar calado', async () => {
    const { send } = await buildFixture();
    const refused = await send('admin-1', 'GET', `/api/fiscal/v2/telecom/product-profiles?contractId=${CONTRACT}`);
    expect(refused.statusCode, refused.body).toBe(400);
    expect((await send('admin-1', 'GET', '/api/fiscal/v2/telecom/product-profiles?limit=10')).statusCode).toBe(200);
    // A dos assinantes continua filtrando por contrato.
    expect((await send('admin-1', 'GET', `/api/fiscal/v2/telecom/subscribers?contractId=${CONTRACT}`)).statusCode).toBe(200);
  });

  it('unidade consumidora e leitura: grava, lista as leituras e recusa leitura para trás (422)', async () => {
    const { send } = await buildFixture();
    const unit = await send('admin-1', 'PUT', `/api/fiscal/v2/gas/contracts/${CONTRACT}/unit`, {
      productId: PRODUCT, unitCode: 'INST-0001', installationType: '1', consumptionClass: '03', classDescription: null, serviceAddressCityIbge: '3550308',
      cClass: '0100101', meter: { equipmentType: '1', meterType: '3', serial: 'MED-SINT-1' },
    });
    expect(unit.statusCode, unit.body).toBe(200);
    const id = data(unit).unit.id as string;
    const reading = await send('admin-1', 'POST', `/api/fiscal/v2/gas/units/${id}/readings`, { previousReadOn: '2026-11-01', previousDec: '1200.0000',
      readOn: '2026-12-01', currentDec: '1250.5000', correctionFactorDec: null, nextReadOn: '2027-01-02', idempotencyKey: 'leitura-endpoint-SINTETICA-0001' });
    expect(reading.statusCode, reading.body).toBe(201);
    expect(data(reading).reading.consumptionDec).toBe('50.5000');
    const backwards = await send('admin-1', 'POST', `/api/fiscal/v2/gas/units/${id}/readings`, { previousReadOn: '2026-12-01', previousDec: '1250.5000',
      readOn: '2027-01-02', currentDec: '1200.0000', correctionFactorDec: null, nextReadOn: '2027-02-01', idempotencyKey: 'leitura-endpoint-SINTETICA-0002' });
    expect(backwards.statusCode).toBe(422);
    expect(errorCode(backwards.body)).toBe('GAS_READING_BACKWARDS');
    const list = await send('contador-1', 'GET', `/api/fiscal/v2/gas/units/${id}/readings`);
    expect(data(list).items).toHaveLength(1);
  });

  it('FIX-O15 (7): unidade consumidora com SERVIÇO → 422 GAS_PRODUCT_NOT_GOODS em português, nada gravado', async () => {
    const { send, events } = await buildFixture();
    const refused = await send('admin-1', 'PUT', `/api/fiscal/v2/gas/contracts/${CONTRACT}/unit`, {
      productId: SERVICE, unitCode: 'INST-SERV', installationType: '1', consumptionClass: '03', classDescription: null, serviceAddressCityIbge: '3550308',
      cClass: '0100101', meter: { equipmentType: '1', meterType: '3', serial: 'MED-SINT-SERV' },
    });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(errorCode(refused.body)).toBe('GAS_PRODUCT_NOT_GOODS');
    expect(JSON.parse(refused.body).error.message).toContain('Escolha o produto do gás.');
    expect(data(await send('contador-1', 'GET', '/api/fiscal/v2/gas/units')).items).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});

describe('FIX-O9 (2): perfis, assinantes, unidades e leituras são da empresa inteira — "só os seus" não lê', () => {
  it('vendedor ("fiscal: ver só os seus") recebe 403 ACCESS_OWN_ONLY sem nenhum dado; contador continua lendo', async () => {
    const { send } = await buildFixture();
    expect((await send('admin-1', 'PUT', `/api/fiscal/v2/telecom/product-profiles/${PRODUCT}`, { cClass: '0801201', prepaid: false, unit: '4', fustFunttel: false })).statusCode).toBe(200);
    expect((await send('admin-1', 'PUT', `/api/fiscal/v2/telecom/subscribers/${CONTRACT}`,
      { subscriberCode: 'ASS-SINT-OWN', subscriberType: '3', serviceType: '4', serviceAddressCityIbge: '3550308' })).statusCode).toBe(200);
    const unit = await send('admin-1', 'PUT', `/api/fiscal/v2/gas/contracts/${CONTRACT}/unit`, {
      productId: PRODUCT, unitCode: 'INST-SINT-OWN', installationType: '1', consumptionClass: '03', classDescription: null, serviceAddressCityIbge: '3550308',
      cClass: '0100101', meter: { equipmentType: '1', meterType: '3', serial: 'MED-SINT-OWN' },
    });
    const id = data(unit).unit.id as string;
    const urls = ['/api/fiscal/v2/telecom/product-profiles', '/api/fiscal/v2/telecom/subscribers', '/api/fiscal/v2/gas/units',
      `/api/fiscal/v2/gas/units/${id}`, `/api/fiscal/v2/gas/units/${id}/readings`];
    for (const url of urls) {
      const seen = await send('vendedor-1', 'GET', url);
      expect({ url, status: seen.statusCode, code: errorCode(seen.body) }).toEqual({ url, status: 403, code: 'ACCESS_OWN_ONLY' });
      expect(seen.body).not.toMatch(/ASS-SINT-OWN|INST-SINT-OWN|MED-SINT-OWN|0801201/u);
      expect((await send('contador-1', 'GET', url)).statusCode, url).toBe(200);
    }
  });
});
