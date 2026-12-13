import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { FISCAL_ENGINE_VERSION, FISCAL_ROUNDING_RULE, InMemoryTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { FakeFiscalProvider, SINTETICO_EST, calculations, fakeComposer, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { FiscalDocumentCounters, FiscalDocumentRow } from '../api/src/fiscal/issuance/index.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F4-SRV-TELAS (A1–A4): a lista de notas emitidas entrega o que a tela pediu, tudo somado NO SERVIDOR com os mesmos filtros
 * e o mesmo "só os seus" da lista — valores por grupo (centavos inteiros), vários modelos de uma vez, busca pelo nome do
 * cliente (nunca de pessoa anonimizada ou excluída, nunca pelo CPF) e IBS/CBS destacados por nota (do snapshot do cálculo)
 * com o total do período. Repositório em memória; dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: '99999999-9999-4999-8999-999999999999' };
const BASE = '/api/fiscal/v2/documents';
const PARTY_MARIA = 'aaaaaaaa-0000-4000-8000-000000000001';
const PARTY_ANON = 'aaaaaaaa-0000-4000-8000-000000000002';
const PARTY_GONE = 'aaaaaaaa-0000-4000-8000-000000000003';

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

let seq = 0;
function docRow(overrides: Partial<FiscalDocumentRow> = {}): FiscalDocumentRow {
  seq += 1;
  const n = String(seq).padStart(12, '0');
  return {
    id: `dddddddd-0000-4000-8000-${n}`, tenantId: SCOPE.tenantId, companyId: SCOPE.companyId, establishmentId: SINTETICO_EST,
    providerId: 'open_notas_br', environment: 'simulacao', authority: 'simulador', type: 'nfe', purpose: 'normal',
    origin: { kind: 'manual', id: `origem-sintetico-${seq}` }, originOwnerId: 'admin-1', attempt: 1, reference: `REFSINTETICO${n}`,
    replacesReference: null, replacesDocumentId: null, status: 'autorizada', providerStatus: 'autorizado', providerHttpStatus: 200, providerResponse: {},
    accessKey: null, number: String(seq), series: '1', verificationCode: null, protocol: null, authorizedAt: null, processedAt: null,
    authorityStatusCode: null, authorityEnvironment: null, factDate: '2026-12-05', calculationId: `cccccccc-0000-4000-8000-${n}`, previewHash: 'a'.repeat(64),
    totals: { documentCents: 1_000, withheldCents: 0, expectedNetCents: 1_000 }, recipientPartyId: null, referencedDocumentId: null, standingApprovalId: null,
    rejection: null, recheck: { pendingSince: null, nextCheckAt: null, checkCount: 0, alertAt: null, lastCheckedAt: null },
    issueIdempotencyKeyHash: `k${n}`, issueRequestHash: `r${n}`, rowVersion: 0, createdBy: 'admin-1', createdAt: '2026-12-05T12:00:00.000Z',
    updatedAt: '2026-12-05T12:00:00.000Z', ...overrides,
  } as FiscalDocumentRow;
}

/** Snapshot SINTETICO com CBS e IBS (UF + município) destacados; devolve o id gravado. */
async function reformCalculation(store: InMemoryTaxCalculationRepository, cents: { cbs: number; ibsUf: number; ibsMun: number }, scope = SCOPE): Promise<string> {
  seq += 1;
  const line = (taxKind: 'cbs' | 'ibs_uf' | 'ibs_mun', amountCents: number) => ({
    taxKind, cst: '000', baseCents: 10_000, ratePpm: 9_000, amountCents, ruleId: `regra-${taxKind}-sintetico`, ruleVersion: 1, informative: true, withheld: false,
  });
  const { id } = await store.insert(undefined, {
    ...scope, establishmentId: SINTETICO_EST, input: { marca: 'SINTETICO', n: seq }, factDate: '2026-12-05', knownAt: new Date('2026-12-05T12:00:00.000Z'),
    engineVersion: FISCAL_ENGINE_VERSION, roundingRule: FISCAL_ROUNDING_RULE,
    rules: [{ id: 'regra-cbs-sintetico', version: 1 }, { id: 'regra-ibs_uf-sintetico', version: 1 }, { id: 'regra-ibs_mun-sintetico', version: 1 }],
    result: {
      items: [{ itemId: '1', taxes: [line('cbs', cents.cbs), line('ibs_uf', cents.ibsUf), line('ibs_mun', cents.ibsMun)] }],
      totals: { cbs: { amountCents: cents.cbs }, ibs_uf: { amountCents: cents.ibsUf }, ibs_mun: { amountCents: cents.ibsMun } },
    },
    totalCents: cents.cbs + cents.ibsUf + cents.ibsMun, createdBy: 'admin-1',
  });
  return id;
}

/** O que a lista devolve (só o que os testes leem). */
type ListData = { items: Array<{ id: string; type: string; reformTaxes: unknown }>; total: number; counters: FiscalDocumentCounters };

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture() {
  const store = new InMemoryTaxCalculationRepository();
  const backend = inMemoryFiscalIssuanceBackend({ calculations: store });
  const audit: AuditSink = { record: async () => undefined };
  const deps = {
    backend, composer: fakeComposer(), calculations: calculations(), providers: fakeResolver(new FakeFiscalProvider()), quota: fakeQuota(),
    clock: { now: () => new Date('2026-12-10T15:00:00.000Z') }, audit,
  };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalDocuments: deps } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const list = async (actor: AccessTestMember, query = '') => {
    const response = await sendAs(context.app, actor, { method: 'GET', url: `${BASE}${query}` });
    return { status: response.statusCode, body: JSON.parse(response.body) as { data: ListData; error?: { code: string } } };
  };
  return { backend, store, list };
}

describe('F4-SRV-TELAS A1: valores por grupo nos totalizadores', () => {
  it('soma totals.documentCents por grupo com os mesmos filtros da lista (menos o estado), em centavos inteiros', async () => {
    const { backend, list } = await buildFixture();
    backend.memory.put(docRow({ status: 'autorizada', totals: { documentCents: 12_345, withheldCents: 0, expectedNetCents: 12_345 } }));
    backend.memory.put(docRow({ status: 'autorizada', totals: { documentCents: 655, withheldCents: 0, expectedNetCents: 655 } }));
    backend.memory.put(docRow({ status: 'processando', totals: { documentCents: 1_000, withheldCents: 0, expectedNetCents: 1_000 } }));
    backend.memory.put(docRow({ status: 'cancelada', totals: { documentCents: 2_000, withheldCents: 0, expectedNetCents: 2_000 } }));
    backend.memory.put(docRow({ status: 'rejeitada', totals: { documentCents: 3_000, withheldCents: 0, expectedNetCents: 3_000 } }));
    // Fora do período e de outra empresa: não entram.
    backend.memory.put(docRow({ status: 'autorizada', factDate: '2026-11-30', totals: { documentCents: 99_999, withheldCents: 0, expectedNetCents: 99_999 } }));
    backend.memory.put(docRow({ ...OTHER, status: 'autorizada', totals: { documentCents: 77_777, withheldCents: 0, expectedNetCents: 77_777 } }));

    const { status, body } = await list('admin-1', '?from=2026-12-01&to=2026-12-31&status=autorizada');
    expect(status).toBe(200);
    expect(body.data.total).toBe(2);
    expect(body.data.counters).toMatchObject({ pendentes: 1, autorizadas: 2, canceladas: 1, rejeitadas: 1 });
    expect(body.data.counters.amountsCents).toEqual({ pendentes: 1_000, autorizadas: 13_000, canceladas: 2_000, rejeitadas: 3_000, total: 19_000 });
    for (const value of Object.values(body.data.counters.amountsCents as Record<string, number>)) expect(Number.isSafeInteger(value)).toBe(true);
  });

  it('"só os seus" vale também para os valores: o vendedor soma só as notas das operações dele', async () => {
    const { backend, list } = await buildFixture();
    backend.memory.put(docRow({ originOwnerId: 'vendedor-1', totals: { documentCents: 500, withheldCents: 0, expectedNetCents: 500 } }));
    backend.memory.put(docRow({ originOwnerId: 'admin-1', totals: { documentCents: 9_000, withheldCents: 0, expectedNetCents: 9_000 } }));
    const seller = await list('vendedor-1');
    expect(seller.status).toBe(200);
    expect(seller.body.data.counters.amountsCents).toEqual({ pendentes: 0, autorizadas: 500, canceladas: 0, rejeitadas: 0, total: 500 });
    const owner = await list('admin-1');
    expect(owner.body.data.counters.amountsCents.total).toBe(9_500);
  });
});

describe('F4-SRV-TELAS A2: vários modelos de uma vez', () => {
  it('types=nfse,nfse_nacional traz as duas NFS-e e deixa a NF-e de fora; type continua valendo', async () => {
    const { backend, list } = await buildFixture();
    backend.memory.put(docRow({ type: 'nfse' }));
    backend.memory.put(docRow({ type: 'nfse_nacional' }));
    backend.memory.put(docRow({ type: 'nfe' }));
    const both = await list('admin-1', '?types=nfse,nfse_nacional');
    expect(both.status).toBe(200);
    expect(both.body.data.items.map((item) => item.type).sort()).toEqual(['nfse', 'nfse_nacional']);
    expect(both.body.data.counters.autorizadas).toBe(2);
    const one = await list('admin-1', '?type=nfe');
    expect(one.body.data.items.map((item) => item.type)).toEqual(['nfe']);
  });

  it('modelo desconhecido em types → 400 VALIDATION_ERROR', async () => {
    const { list } = await buildFixture();
    const response = await list('admin-1', '?types=nfse,nao_existe');
    expect(response.status).toBe(400);
    expect(response.body.error?.code).toBe('VALIDATION_ERROR');
  });
});

describe('F4-SRV-TELAS A3: busca pelo nome do cliente', () => {
  it('casa o nome (sem acento, sem caixa), nunca o de pessoa anonimizada ou excluída nem o CPF', async () => {
    const { backend, list } = await buildFixture();
    backend.memory.putParty({ ...SCOPE, id: PARTY_MARIA, name: 'Maria Conceição SINTETICO', tradeName: null, documentValue: '12345678909', anonymized: false, deleted: false });
    backend.memory.putParty({ ...SCOPE, id: PARTY_ANON, name: 'Maria Anonimizada SINTETICO', tradeName: null, documentValue: null, anonymized: true, deleted: false });
    backend.memory.putParty({ ...SCOPE, id: PARTY_GONE, name: 'Maria Excluída SINTETICO', tradeName: null, documentValue: null, anonymized: false, deleted: true });
    const maria = docRow({ recipientPartyId: PARTY_MARIA });
    backend.memory.put(maria);
    backend.memory.put(docRow({ recipientPartyId: PARTY_ANON }));
    backend.memory.put(docRow({ recipientPartyId: PARTY_GONE }));

    const found = await list('admin-1', `?search=${encodeURIComponent('maria conceicao')}`);
    expect(found.status).toBe(200);
    expect(found.body.data.items.map((item) => item.id)).toEqual([maria.id]);
    expect(found.body.data.total).toBe(1);
    expect((await list('admin-1', '?search=Anonimizada')).body.data.total).toBe(0);
    expect((await list('admin-1', `?search=${encodeURIComponent('Excluída')}`)).body.data.total).toBe(0);
    expect((await list('admin-1', '?search=12345678909')).body.data.total).toBe(0);
  });
});

describe('F4-SRV-TELAS A4: IBS e CBS destacados por nota e no período', () => {
  it('cada nota traz o IBS (UF + município) e a CBS do snapshot; o total soma as notas de TODOS os filtros', async () => {
    const { backend, store, list } = await buildFixture();
    const first = docRow({ status: 'autorizada', calculationId: await reformCalculation(store, { cbs: 90, ibsUf: 10, ibsMun: 0 }) });
    const second = docRow({ status: 'autorizada', calculationId: await reformCalculation(store, { cbs: 180, ibsUf: 15, ibsMun: 5 }) });
    const cancelled = docRow({ status: 'cancelada', calculationId: await reformCalculation(store, { cbs: 1_000, ibsUf: 1_000, ibsMun: 0 }) });
    const withoutReform = docRow({ status: 'autorizada' });
    for (const row of [first, second, cancelled, withoutReform]) backend.memory.put(row);

    const { status, body } = await list('admin-1', '?status=autorizada');
    expect(status).toBe(200);
    const byId = new Map(body.data.items.map((item) => [item.id, item.reformTaxes]));
    expect(byId.get(first.id)).toEqual({ ibsCents: 10, cbsCents: 90 });
    expect(byId.get(second.id)).toEqual({ ibsCents: 20, cbsCents: 180 });
    expect(byId.get(withoutReform.id)).toBeNull();
    expect(body.data.counters.reformTaxesCents).toEqual({ ibsCents: 30, cbsCents: 270 });
  });
});

/** Snapshot SINTETICO só com ICMS nos itens, mas com os totais de TODOS os tributos zerados (como o motor inicializa). */
async function icmsOnlyCalculation(store: InMemoryTaxCalculationRepository): Promise<string> {
  seq += 1;
  const { id } = await store.insert(undefined, {
    ...SCOPE, establishmentId: SINTETICO_EST, input: { marca: 'SINTETICO', n: seq }, factDate: '2026-12-05', knownAt: new Date('2026-12-05T12:00:00.000Z'),
    engineVersion: FISCAL_ENGINE_VERSION, roundingRule: FISCAL_ROUNDING_RULE, rules: [{ id: 'regra-icms-sintetico', version: 1 }],
    result: {
      items: [{ itemId: '1', taxes: [{ taxKind: 'icms', cst: '00', baseCents: 10_000, ratePpm: 180_000, amountCents: 1_800, ruleId: 'regra-icms-sintetico', ruleVersion: 1, informative: false, withheld: false }] }],
      totals: { icms: { amountCents: 1_800 }, cbs: { amountCents: 0 }, ibs_uf: { amountCents: 0 }, ibs_mun: { amountCents: 0 } },
    },
    totalCents: 1_800, createdBy: 'admin-1',
  });
  return id;
}

describe('FIX-CODEX-O6 C12: destaque de IBS/CBS só com linha desses tributos', () => {
  it('totais zerados SEM linha de IBS/CBS → null (nada destacado); linha calculada em zero → { 0, 0 }', async () => {
    const { backend, store, list } = await buildFixture();
    const icmsOnly = docRow({ calculationId: await icmsOnlyCalculation(store) });
    const zeroLine = docRow({ calculationId: await reformCalculation(store, { cbs: 0, ibsUf: 0, ibsMun: 0 }) });
    backend.memory.put(icmsOnly);
    backend.memory.put(zeroLine);
    const { status, body } = await list('admin-1');
    expect(status).toBe(200);
    const byId = new Map(body.data.items.map((item) => [item.id, item.reformTaxes]));
    expect(byId.get(icmsOnly.id)).toBeNull();
    expect(byId.get(zeroLine.id)).toEqual({ ibsCents: 0, cbsCents: 0 });
  });
});

describe('FIX-CODEX-O6 D2: totais da lista nunca misturam ambientes', () => {
  it('sem ambiente pedido: os contadores somam só o ambiente mais real presente e dizem qual; os outros vêm listados', async () => {
    const { backend, store, list } = await buildFixture();
    backend.memory.put(docRow({ environment: 'producao', authority: 'sefaz', totals: { documentCents: 5_000, withheldCents: 0, expectedNetCents: 5_000 },
      calculationId: await reformCalculation(store, { cbs: 90, ibsUf: 10, ibsMun: 0 }) }));
    backend.memory.put(docRow({ environment: 'homologacao', authority: 'sefaz', totals: { documentCents: 70_000, withheldCents: 0, expectedNetCents: 70_000 },
      calculationId: await reformCalculation(store, { cbs: 700, ibsUf: 70, ibsMun: 0 }) }));
    backend.memory.put(docRow({ environment: 'simulacao', totals: { documentCents: 900_000, withheldCents: 0, expectedNetCents: 900_000 },
      calculationId: await reformCalculation(store, { cbs: 9_000, ibsUf: 900, ibsMun: 0 }) }));

    const { status, body } = await list('admin-1');
    expect(status).toBe(200);
    expect(body.data.total).toBe(3);
    const counters = body.data.counters as FiscalDocumentCounters & { environment: string | null; otherEnvironments: string[] };
    expect(counters.environment).toBe('producao');
    expect(counters.otherEnvironments).toEqual(['homologacao', 'simulacao']);
    expect(counters.autorizadas).toBe(1);
    expect(counters.amountsCents.total).toBe(5_000);
    expect(counters.reformTaxesCents).toEqual({ ibsCents: 10, cbsCents: 90 });
  });

  it('ambiente pedido: lista e contadores só dele; ambiente inválido → 400', async () => {
    const { backend, list } = await buildFixture();
    const sim = docRow({ environment: 'simulacao', totals: { documentCents: 300, withheldCents: 0, expectedNetCents: 300 } });
    backend.memory.put(sim);
    backend.memory.put(docRow({ environment: 'producao', authority: 'sefaz', totals: { documentCents: 5_000, withheldCents: 0, expectedNetCents: 5_000 } }));
    const { status, body } = await list('admin-1', '?environment=simulacao');
    expect(status).toBe(200);
    expect(body.data.items.map((item) => item.id)).toEqual([sim.id]);
    const counters = body.data.counters as FiscalDocumentCounters & { environment: string | null; otherEnvironments: string[] };
    expect(counters.environment).toBe('simulacao');
    expect(counters.amountsCents.total).toBe(300);
    expect(counters.otherEnvironments).toEqual(['producao']);
    expect((await list('admin-1', '?environment=teste')).status).toBe(400);
  });

  it('sem nota nenhuma: ambiente null e totais zerados', async () => {
    const { list } = await buildFixture();
    const { body } = await list('admin-1');
    const counters = body.data.counters as FiscalDocumentCounters & { environment: string | null; otherEnvironments: string[] };
    expect(counters.environment).toBeNull();
    expect(counters.otherEnvironments).toEqual([]);
    expect(counters.amountsCents.total).toBe(0);
  });
});
