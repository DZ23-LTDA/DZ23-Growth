import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalRulesRouteAccess } from '../api/src/access-control/route-inventory/f4-regras-fiscais.js';
import { inMemoryCompanyTaxRulesBackend } from '../api/src/fiscal/tax-rules/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { TaxRule } from '../api/src/fiscal/tax-rules/index.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F4-C1 + I5 (lacuna de servidor da tela de Configurações fiscais): regras tributárias da empresa com a fonte e quem validou, a
 * lista `pendente_fonte` com a explicação e a validação pelo contador (versão nova). Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const RULE_ID = '0c5a0000-0000-4000-8000-0000000000aa';
const OTHER_RULE = '0c5a0000-0000-4000-8000-0000000000ab';

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

function rule(overrides: Partial<TaxRule> & Pick<TaxRule, 'id'>): TaxRule {
  return {
    version: 1, taxKind: 'icms', scope: { kind: 'empresa', companyId: SCOPE.companyId }, match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180000,
    baseReductionPpm: 0, mvaPpm: null, cst: '00', csosn: null, cstIbsCbs: null, validFrom: '2026-01-01', validTo: null, recordedAt: '2026-12-01T10:00:00.000000Z',
    supersededAt: null, scenarios: ['venda-interna-SINTETICO'], notes: null,
    source: { act: 'Configuração SINTETICA da empresa de teste', url: '', article: null, publishedOn: null, capturedOn: '2026-12-01', documentSha256: '',
      status: 'configurada_empresa', validatedBy: null },
    ...overrides,
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture() {
  const backend = inMemoryCompanyTaxRulesBackend({ now: () => new Date('2026-12-11T12:00:00.000Z') });
  backend.rows.push({ owner: { ...SCOPE }, rule: rule({ id: RULE_ID }) });
  backend.rows.push({ owner: { ...SCOPE }, rule: rule({ id: OTHER_RULE, taxKind: 'iss', source: { ...rule({ id: OTHER_RULE }).source, status: 'pendente_fonte' },
    notes: 'Alíquota municipal SINTETICA sem lei capturada.' }) });
  backend.rows.push({ owner: null, rule: rule({ id: 'nacional.ibs.SINTETICO', taxKind: 'ibs_uf', scope: { kind: 'nacional' },
    source: { act: 'LC 214/2025 SINTETICO', url: '', article: null, publishedOn: null, capturedOn: '2026-12-01', documentSha256: '', status: 'pendente_fonte', validatedBy: null } }) });
  backend.rows.push({ owner: { tenantId: SCOPE.tenantId, companyId: 'company-2' }, rule: rule({ id: '0c5a0000-0000-4000-8000-0000000000ac' }) });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalRules: { backend, audit } } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) =>
    sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, backend, events, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F4-I5: regras tributárias da empresa (servidor)', () => {
  it('toda rota tem decisão no fragmento f4-regras-fiscais', async () => {
    const { app } = await buildFixture();
    const registered = [...new Set(app.routePolicyInventory.filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/fiscal/v2/tax-rules'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(Object.keys(fiscalRulesRouteAccess.routes).sort());
  });

  it('lista as regras da empresa com fonte, quem validou e a explicação; pendente_fonte inclui o catálogo; outra empresa não aparece', async () => {
    const { send } = await buildFixture();
    const response = await send('financeiro-1', 'GET', '/api/fiscal/v2/tax-rules');
    expect(response.statusCode, response.body).toBe(200);
    const body = data(response) as { companyRules: Array<Record<string, unknown>>; pendingSource: Array<Record<string, unknown>> };
    expect(body.companyRules.map((item) => item.id).sort()).toEqual([RULE_ID, OTHER_RULE].sort());
    expect(body.companyRules.find((item) => item.id === RULE_ID)).toMatchObject({ origin: 'empresa', awaitingValidation: true, source: { validatedBy: null } });
    expect(body.pendingSource.map((item) => item.id).sort()).toEqual(['nacional.ibs.SINTETICO', OTHER_RULE].sort());
    expect(String(body.pendingSource[0]!.explanation)).toMatch(/Aguardando ato oficial/u);
    expect((await send('vendedor-1', 'GET', '/api/fiscal/v2/tax-rules')).statusCode).toBe(403);
  });

  it('contador valida (201, versão nova com quem validou); repetir devolve 200; versão velha → 409; pendente_fonte não vira válida', async () => {
    const { send, events, backend } = await buildFixture();
    const validated = await send('contador-1', 'POST', `/api/fiscal/v2/tax-rules/${RULE_ID}/validate`, { expectedVersion: 1 });
    expect(validated.statusCode, validated.body).toBe(201);
    expect(data(validated).rule).toMatchObject({ id: RULE_ID, version: 2, source: { validatedBy: 'contador-1' }, awaitingValidation: false });
    expect(backend.rows.filter((row) => row.rule.id === RULE_ID).map((row) => [row.rule.version, row.rule.supersededAt !== null])).toEqual([[1, true], [2, false]]);
    expect((await send('contador-1', 'POST', `/api/fiscal/v2/tax-rules/${RULE_ID}/validate`, { expectedVersion: 1 })).statusCode).toBe(200);
    const stale = await send('dono-1', 'POST', `/api/fiscal/v2/tax-rules/${RULE_ID}/validate`, { expectedVersion: 1 });
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale.body)).toBe('TAX_RULE_VERSION_CONFLICT');
    const pending = await send('contador-1', 'POST', `/api/fiscal/v2/tax-rules/${OTHER_RULE}/validate`, { expectedVersion: 1 });
    expect(pending.statusCode).toBe(422);
    expect(JSON.parse(pending.body).error.message).toMatch(/sem ato oficial/u);
    expect((await send('financeiro-1', 'POST', `/api/fiscal/v2/tax-rules/${RULE_ID}/validate`, { expectedVersion: 2 })).statusCode).toBe(403);
    expect(events.map((event) => event.action)).toEqual(['fiscal_rule.version.validate']);
  });

  it('tributo extinto: a regra da empresa que passa do fim do tributo não é validada (422, com o que fazer) nem gravada de novo', async () => {
    const { send, backend, events } = await buildFixture();
    const VIVA = '0c5a0000-0000-4000-8000-0000000000ad';
    const ENCERRADA = '0c5a0000-0000-4000-8000-0000000000ae';
    backend.rows.push({ owner: null, rule: rule({ id: 'nacional.cofins-retida.SINTETICO', taxKind: 'cofins_retido', scope: { kind: 'nacional' }, match: { documentType: 'nfse' }, ratePpm: null,
      validFrom: '2027-01-01', scenarios: ['efeito:tributo-extinto'], source: { ...rule({ id: VIVA }).source, status: 'oficial' } }) });
    backend.rows.push({ owner: { ...SCOPE }, rule: rule({ id: VIVA, taxKind: 'cofins_retido', match: {}, ratePpm: 30_000 }) });
    backend.rows.push({ owner: { ...SCOPE }, rule: rule({ id: ENCERRADA, taxKind: 'cofins_retido', match: { regime: 'lucro_real' }, ratePpm: 30_000, validTo: '2027-01-01' }) });
    const refused = await send('contador-1', 'POST', `/api/fiscal/v2/tax-rules/${VIVA}/validate`, { expectedVersion: 1 });
    expect(refused.statusCode, refused.body).toBe(422);
    expect(errorCode(refused.body)).toBe('TAX_RULE_INVALID');
    expect(JSON.parse(refused.body).error.message).toMatch(/COFINS retida acabou em 01\/01\/2027/u);
    expect(backend.rows.filter((row) => row.rule.id === VIVA).map((row) => [row.rule.version, row.rule.supersededAt])).toEqual([[1, null]]);
    expect(events).toEqual([]);
    expect((await send('contador-1', 'POST', `/api/fiscal/v2/tax-rules/${ENCERRADA}/validate`, { expectedVersion: 1 })).statusCode).toBe(201);
  });

  it('base do ICMS: a escolha da empresa só é validada com o estado e o motivo, e não onde o estado já publicou a resposta', async () => {
    const { send, backend } = await buildFixture();
    const CRITERIO = 'base-do-icms:cbs-ibs';
    const oficial = { ...rule({ id: RULE_ID }).source, status: 'oficial' as const };
    backend.rows.push({ owner: null, rule: rule({ id: 'uf.pr.SINTETICO', taxKind: 'icms', scope: { kind: 'uf', uf: 'PR' }, match: { operationId: CRITERIO }, ratePpm: null, validFrom: '2027-01-01', validTo: '2033-01-01',
      scenarios: ['efeito:cbs-ibs-na-base-do-icms'], source: oficial }) });
    const casos: Array<[string, Partial<TaxRule>, RegExp | null]> = [
      ['b1', { match: { operationId: CRITERIO, ufOrigin: 'PR' }, notes: 'Motivo SINTETICO' }, /PR já respondeu por ato oficial/u],
      ['b2', { match: { operationId: CRITERIO }, notes: 'Motivo SINTETICO' }, /um estado/u],
      ['b3', { match: { operationId: CRITERIO, ufOrigin: 'MG' }, notes: null }, /motivo/u],
      ['b4', { match: { operationId: CRITERIO, ufOrigin: 'MG' }, notes: 'Motivo SINTETICO', scenarios: [] }, /dentro ou fora/u],
      ['b5', { match: { operationId: CRITERIO, ufOrigin: 'MG' }, notes: 'Motivo SINTETICO' }, null],
      ['b6', { match: { operationId: CRITERIO, ufOrigin: 'PR' }, notes: 'Motivo SINTETICO', validFrom: '2033-01-01' }, null],
    ];
    for (const [sufixo, patch, recusa] of casos) {
      const id = `0c5a0000-0000-4000-8000-0000000000${sufixo}`;
      backend.rows.push({ owner: { ...SCOPE }, rule: rule({ id, taxKind: 'icms', ratePpm: null, scenarios: ['efeito:cbs-ibs-fora-da-base-do-icms'], ...patch }) });
      const response = await send('contador-1', 'POST', `/api/fiscal/v2/tax-rules/${id}/validate`, { expectedVersion: 1 });
      expect(response.statusCode, `${sufixo}: ${response.body}`).toBe(recusa ? 422 : 201);
      if (recusa) expect(JSON.parse(response.body).error.message).toMatch(recusa);
    }
  });

  it('FIX-O8 (item 15): devolve validatedByName (nome de exibição, nunca e-mail; sem validação → null) sem depender de GET /api/users', async () => {
    const { send } = await buildFixture();
    const before = data(await send('contador-1', 'GET', '/api/fiscal/v2/tax-rules')) as { companyRules: Array<Record<string, unknown>> };
    expect(before.companyRules.find((item) => item.id === RULE_ID)).toMatchObject({ validatedByName: null });
    const validated = await send('contador-1', 'POST', `/api/fiscal/v2/tax-rules/${RULE_ID}/validate`, { expectedVersion: 1 });
    expect(data(validated).rule).toMatchObject({ source: { validatedBy: 'contador-1' }, validatedByName: 'contador-1' });
    const after = data(await send('dono-1', 'GET', '/api/fiscal/v2/tax-rules')) as { companyRules: Array<Record<string, unknown>> };
    expect(after.companyRules.find((item) => item.id === RULE_ID)).toMatchObject({ validatedByName: 'contador-1' });
    expect(JSON.stringify(after)).not.toContain('@');
  });
});
