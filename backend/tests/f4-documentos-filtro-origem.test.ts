import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { FakeFiscalProvider, authorizedOutcome, calculations, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { EST_A, cargaInput, openNotasEmitterRuntime, syntheticTransportTax, transportBackend, transportSeed } from './helpers/transport-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * FIX-O9 (item 11): filtro por origem na lista de notas (`GET /api/fiscal/v2/documents?originKind=&originId=`). As telas de
 * transporte, NFCom, NFGás e DC-e procuravam a nota da operação entre as 100 mais recentes; agora o servidor filtra (lista,
 * total e contadores com o mesmo filtro). `originId` exige `originKind`. Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };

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

describe('FIX-O9 (11): GET /api/fiscal/v2/documents?originKind=&originId=', () => {
  it('só as notas da operação pedida; outra operação → nenhuma; originId sem originKind → 400', async () => {
    const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type);
    const seed = transportSeed();
    for (const item of Object.values(seed.establishments!)) Object.assign(item, SCOPE);
    for (const item of Object.values(seed.parties!)) Object.assign(item, SCOPE);
    const context = await buildTestApp({}, {
      ...accessTestMemberData(),
      fiscalDocuments: { backend: inMemoryFiscalIssuanceBackend(), providers: fakeResolver(provider), calculations: calculations(), quota: fakeQuota(), clock },
      fiscalTransport: { backend: transportBackend(seed), clock },
      fiscalTransportPreview: { taxes: syntheticTransportTax() },
      fiscalWebhooks: openNotasEmitterRuntime(),
    } as Parameters<typeof buildTestApp>[1]);
    await context.app.ready();
    fixtures.push({ close: () => context.close() });
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
    const send = (method: 'GET' | 'POST', url: string, payload?: unknown) => sendAs(context.app, 'financeiro-1', { method, url, ...(payload === undefined ? {} : { payload }) });

    const services: string[] = [];
    for (const key of ['1', '2']) {
      const created = await send('POST', '/api/fiscal/v2/transport-services', { idempotencyKey: `chave-o9-filtro-prestacao-${key}-SINT`, ...cargaInput() });
      expect(created.statusCode, created.body).toBe(201);
      const id = JSON.parse(created.body).data.transportService.id as string;
      services.push(id);
      const issued = await send('POST', '/api/fiscal/v2/documents', { idempotencyKey: `chave-o9-filtro-emissao-${key}-SINT`, previewHash: 'ab'.repeat(32), type: 'cte',
        establishmentId: EST_A, origin: { kind: 'prestacao_transporte', id } });
      expect(issued.statusCode, issued.body).toBe(201);
    }

    const filtered = JSON.parse((await send('GET', `/api/fiscal/v2/documents?originKind=prestacao_transporte&originId=${services[0]}`)).body).data;
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0].origin).toEqual({ kind: 'prestacao_transporte', id: services[0] });
    expect(filtered.total).toBe(1);
    expect(JSON.parse((await send('GET', '/api/fiscal/v2/documents?originKind=prestacao_transporte')).body).data.total).toBe(2);
    expect(JSON.parse((await send('GET', `/api/fiscal/v2/documents?originKind=declaracao_conteudo&originId=${services[0]}`)).body).data.total).toBe(0);
    const orphan = await send('GET', `/api/fiscal/v2/documents?originId=${services[0]}`);
    expect(orphan.statusCode).toBe(400);
    expect(errorCode(orphan.body)).toBe('VALIDATION_ERROR');
  });
});
