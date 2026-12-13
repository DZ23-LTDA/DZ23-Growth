import { afterEach, describe, expect, it, vi } from 'vitest';

import { normalizeError } from '../api/src/core/errors.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { OpenNotasV2Error } from '../api/src/fiscal/providers/open-notas/v2/errors-v2.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { FakeFiscalProvider, calculations, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { EST_A, cargaInput, openNotasEmitterRuntime, syntheticTransportTax, transportBackend, transportSeed } from './helpers/transport-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * FIX-O9 (item 6): o código do provedor (`providerCode`) chega ao HTTP. `OpenNotasV2Error.details` é LISTA (ONB-080 `detalhes`) e o
 * `normalizeError` só devolvia `details` objeto — a tela não sabia que a emissão parou por "remoção do certificado pendente".
 * Agora todo erro com `providerCode` responde `details.providerCode` (e a lista em `details.items`). Dados SINTETICOS.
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

describe('FIX-O9 (6): providerCode na resposta HTTP', () => {
  it('normalizeError: qualquer providerCode vai em details.providerCode; a lista de detalhes vai em details.items', () => {
    const normalized = normalizeError(new OpenNotasV2Error('MUNICIPIO_SEM_DRIVER', { details: [{ campo: 'municipio', valor: '3550308' }] }));
    expect(normalized).toMatchObject({ statusCode: 422, code: 'FISCAL_PROVIDER_REJECTED',
      details: { providerCode: 'MUNICIPIO_SEM_DRIVER', items: [{ campo: 'municipio', valor: '3550308' }] } });
    expect(normalizeError(new OpenNotasV2Error('CODIGO_NOVO_SINTETICO')).details).toEqual({ providerCode: 'CODIGO_NOVO_SINTETICO' });
  });

  it('emissão com a remoção do certificado pendente → 422 FISCAL_PROVIDER_REJECTED com details.providerCode CERTIFICADO_REMOCAO_PENDENTE', async () => {
    const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
    const provider = new FakeFiscalProvider();
    const resolver = fakeResolver(provider);
    const providers = { ...resolver, forIssue: async () => { throw new OpenNotasV2Error('CERTIFICADO_REMOCAO_PENDENTE'); } };
    const seed = transportSeed();
    for (const item of Object.values(seed.establishments!)) Object.assign(item, SCOPE);
    for (const item of Object.values(seed.parties!)) Object.assign(item, SCOPE);
    const context = await buildTestApp({}, {
      ...accessTestMemberData(),
      fiscalDocuments: { backend: inMemoryFiscalIssuanceBackend(), providers, calculations: calculations(), quota: fakeQuota(), clock },
      fiscalTransport: { backend: transportBackend(seed), clock },
      fiscalTransportPreview: { taxes: syntheticTransportTax() },
      fiscalWebhooks: openNotasEmitterRuntime(),
    } as Parameters<typeof buildTestApp>[1]);
    await context.app.ready();
    fixtures.push({ close: () => context.close() });
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
    const created = await sendAs(context.app, 'financeiro-1', { method: 'POST', url: '/api/fiscal/v2/transport-services',
      payload: { idempotencyKey: 'chave-o9-prestacao-SINTETICO-1', ...cargaInput() } });
    expect(created.statusCode, created.body).toBe(201);
    const service = JSON.parse(created.body).data.transportService as { id: string };
    const issued = await sendAs(context.app, 'financeiro-1', { method: 'POST', url: '/api/fiscal/v2/documents', payload: {
      idempotencyKey: 'chave-o9-emissao-cte-SINTETICO-1', previewHash: 'ab'.repeat(32), type: 'cte', establishmentId: EST_A,
      origin: { kind: 'prestacao_transporte', id: service.id },
    } });
    expect(issued.statusCode, issued.body).toBe(422);
    expect(JSON.parse(issued.body).error).toMatchObject({ code: 'FISCAL_PROVIDER_REJECTED', details: { providerCode: 'CERTIFICADO_REMOCAO_PENDENTE' } });
    expect(JSON.parse(issued.body).error.message).toMatch(/remoção do certificado A1/u);
    expect(provider.issued).toHaveLength(0);
  });
});
