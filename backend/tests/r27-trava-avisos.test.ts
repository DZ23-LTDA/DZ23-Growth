import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { staticDceRoleCapabilities } from '../api/src/fiscal/dce/dce-capabilities.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { issueDayMatters, issueDayOf, issueTimeZones, releaseNotices } from '../api/src/fiscal/issuance/issue-day.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { dceHarness, declarationInput } from './helpers/dce-harness.js';
import { catalogRepository, fakePreviewContext, MATRIZ, officialCodeLookup, OPERATION_ID, profileFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { COMPANY_A, TENANT, cargaPropriaInput, manifestCtx, mdfeHarness, seedFleet } from './helpers/manifest-fixtures.js';
import { EST_A, cargaInput, transportBackend, transportSeed } from './helpers/transport-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AccessTestMember } from './helpers/access-members.js';

// O aviso é o da trava sem linha de nota tardia, diga o arquivo entregue o que disser.
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => (await import('./helpers/r27-nota-tardia.js')).comNotaTardia(await original(), []));

/*
 * FIX-R27-W1 (R-27-25): toda prévia do servidor avisa quando a nota não vai sair, com o motivo e o que fazer. Operação de dezembro de 2026
 * vista em dezembro: sem aviso. A mesma operação vista em janeiro de 2027: aviso. Dados SINTETICOS, sem banco e sem rede.
 */
const DECEMBER = '2026-12-31T15:00:00.000Z';
const JANUARY = '2027-01-04T15:00:00.000Z';
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const LATE = /a data da operação é \d{2}\/12\/2026, a nota sairia em 04\/01\/2027.*Fale com o seu contador\./u;
const ID = '55555555-5555-4555-8555-555555555555';

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

async function app(options: Record<string, unknown>) {
  const context = await buildTestApp({}, { ...accessTestMemberData(), ...options } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  // Sem banco: o fuso não pode ser lido, e o aviso usa o padrão (Brasília).
  vi.spyOn(context.app.database, 'withTenantScope').mockRejectedValue(new Error('sem banco SINTETICO'));
  fixtures.push({ close: () => context.close() });
  return async (url: string, payload: unknown = {}) => {
    const response = await sendAs(context.app, 'dono-1', { method: 'POST', url, payload: payload as Record<string, unknown> });
    expect(response.statusCode, response.body).toBeLessThan(300);
    return JSON.parse(response.body).data;
  };
}

type Notice = { warnings: string[]; blocked?: true };

/** Cada caso devolve a prévia (avisos e o sinal de que a trava vai recusar), com o relógio da ROTA em `now` (o cálculo fica no mesmo instante nos dois casos). */
const ROUTES: Record<string, (now: string) => Promise<Notice>> = {
  'NF-e, NFC-e e NFS-e (/api/fiscal/preview)': async (now) => {
    const repository = catalogRepository();
    recordScenarioRules(repository, [{ id: 'empresa.icms.interna.sp.SINTETICO', sintetico: true, taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180000 }], SCOPE);
    const service = new FiscalPreviewService({ context: fakePreviewContext({}, ACCESS_TEST_COMPANY), resolver: resolverOf(repository, '2026-12-31T23:00:00.000Z'),
      codes: () => officialCodeLookup(), clock: { now: () => new Date('2026-12-20T12:00:00.000Z') } });
    const post = await app({ fiscalPreview: { service, clock: { now: () => new Date(now) } } });
    return (await post('/api/fiscal/preview', { establishmentId: MATRIZ, type: 'nfe', purpose: 'normal', factDate: '2026-12-10', draft: {
      operationRuleId: OPERATION_ID, recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false },
      items: [{ itemId: 'mesa', description: 'Mesa de madeira SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: null, indOp: null,
        quantity: '1', unitCents: 100000, selectiveTaxTrigger: false }] } })).preview;
  },
  'CT-e e CT-e OS (/tax-preview)': async (now) => {
    const seed = transportSeed();
    for (const item of [...Object.values(seed.establishments!), ...Object.values(seed.parties!)]) Object.assign(item, SCOPE);
    const clock = { now: () => new Date(now) };
    const service = { preview: async () => ({ previewHash: 'a'.repeat(64), establishmentId: EST_A, model: 'cte', factDate: '2026-12-10', knownAt: now, result: {}, rules: [], warnings: [],
      input: { establishment: { profile: profileFor(EST_A) } } }) };
    const post = await app({ fiscalTransport: { backend: transportBackend(seed), clock }, fiscalTransportPreview: { service, clock } });
    const created = await post('/api/fiscal/v2/transport-services', { idempotencyKey: 'chave-aviso-transporte-sintetica', ...cargaInput() });
    return (await post(`/api/fiscal/v2/transport-services/${created.transportService.id}/tax-preview`)).preview;
  },
  'NFCom': async (now) => (await app({ fiscalTelecom: { preview: utility('nfcom'), clock: { now: () => new Date(now) } } }))(
    '/api/fiscal/v2/telecom/nfcom/preview', { contractId: ID, cycleId: ID, establishmentId: ID }),
  'NFGas': async (now) => (await app({ fiscalGas: { preview: utility('nfgas'), clock: { now: () => new Date(now) } } }))(
    '/api/fiscal/v2/gas/nfgas/preview', { contractId: ID, cycleId: ID, establishmentId: ID }),
  'MDF-e': async (now) => {
    const harness = mdfeHarness();
    const fleet = await seedFleet(harness.manifests);
    const { manifest } = await harness.service.create(manifestCtx(), { ...cargaPropriaInput({ tractor: fleet.tractor.id, driver: fleet.driver1.id }), idempotencyKey: 'manifesto-aviso-SINTETICO' });
    const post = await app({ fiscalManifests: { backend: asCompanyOf(harness.manifests), documents: inMemoryFiscalIssuanceBackend(), clock: { now: () => new Date(now) } } });
    return post(`/api/fiscal/v2/manifests/${manifest.id}/preview`);
  },
  'DC-e': dce,
};

const utility = (model: 'nfcom' | 'nfgas') => ({
  preview: async () => ({ origin: { kind: 'contrato_ciclo', id: ID, ownerUserId: 'dono-1' }, composition: { model, factDate: '2026-12-10', knownAt: DECEMBER, previewHash: 'a'.repeat(64),
    taxes: { items: [] }, totals: {}, rules: [], warnings: [], calculation: { establishmentId: ID, input: { establishment: { profile: profileFor(ID) } } } } }),
});

/** O arnês do MDF-e usa outra empresa: troca o escopo da sessão de teste pelo dele em toda chamada. */
function asCompanyOf<T extends object>(target: T): T {
  const swap = (value: unknown) => (typeof value === 'object' && value !== null && (value as { companyId?: string }).companyId === ACCESS_TEST_COMPANY
    ? { ...value, tenantId: TENANT, companyId: COMPANY_A } : value);
  return new Proxy(target, { get(object, key) {
    const value = Reflect.get(object, key) as unknown;
    if (typeof value === 'function') return (...args: unknown[]) => value.apply(object, args.map(swap));
    return typeof value === 'object' && value !== null ? asCompanyOf(value) : value;
  } });
}

async function dce(now: string): Promise<Notice & { canEmit: boolean }> {
  const harness = dceHarness({ scope: SCOPE });
  const post = await app({ fiscalDce: { backend: harness.backend, capabilities: staticDceRoleCapabilities(['marketplace', 'transportadora', 'proprio']), clock: { now: () => new Date(now) } } });
  const created = await post('/api/fiscal/v2/dce/declarations', { ...declarationInput() });
  return (await post(`/api/fiscal/v2/dce/declarations/${(created.declaration ?? created).id}/preview`)).preview;
}

describe('R-27-25: a prévia avisa que a nota não vai sair', () => {
  it.each(Object.keys(ROUTES))('%s: operação de 2026 vista em janeiro avisa; vista em dezembro, não', async (name) => {
    const [january, december] = [await ROUTES[name]!(JANUARY), await ROUTES[name]!(DECEMBER)];
    expect(january.warnings.filter((text) => LATE.test(text))).toHaveLength(1);
    expect(december.warnings.filter((text) => text.includes('não vai sair'))).toEqual([]);
    // FIX-R27-JAN: a tela usa este sinal para não oferecer o botão de emitir; sem trava, a resposta não muda.
    expect(january.blocked).toBe(true);
    expect(december).not.toHaveProperty('blocked');
  });

  it('DC-e travada não é oferecida para emitir', async () => {
    expect((await dce(DECEMBER)).canEmit).toBe(true);
    expect((await dce(JANUARY)).canEmit).toBe(false);
  });
});

describe('R-27-25: o dia da emissão', () => {
  const question = { establishmentId: MATRIZ, model: 'nfe' as const, purpose: 'normal' as const, factDate: '2026-12-31' };

  it('em 2026 nenhuma consulta a mais: o fuso só é lido quando pode mudar a resposta', async () => {
    expect(issueDayMatters('2027-01-01', new Date('2026-12-31T09:59:59.999Z'))).toBe(false);
    expect(issueDayMatters('2027-01-01', new Date('2026-12-31T10:00:00.000Z'))).toBe(true);
    const withTenantScope = vi.fn(async () => 'America/Sao_Paulo');
    expect(await releaseNotices({ withTenantScope } as never, { now: () => new Date('2026-12-22T12:00:00.000Z') })(SCOPE, question)).toEqual([]);
    expect(withTenantScope).not.toHaveBeenCalled();
  });

  it('o aviso segue o fuso do estabelecimento: 03:30 UTC de 01/01 já é 2027 em Brasília e ainda é 2026 em Manaus', async () => {
    const clock = { now: () => new Date('2027-01-01T03:30:00.000Z') };
    const notices = (zone: string) => releaseNotices({ withTenantScope: async () => zone } as never, clock)(SCOPE, question);
    expect(await notices('America/Sao_Paulo')).toHaveLength(1);
    expect(await notices('America/Manaus')).toEqual([]);
    expect(issueDayOf(clock.now(), 'America/Manaus')).toBe('2026-12-31');
  });

  it('na emissão, falha ao ler o fuso não vira "fuso padrão": sobe', async () => {
    const down = { execute: async () => { throw new Error('banco fora SINTETICO'); } };
    await expect(issueTimeZones.of(down, SCOPE, MATRIZ)).rejects.toThrow('banco fora SINTETICO');
  });
});
