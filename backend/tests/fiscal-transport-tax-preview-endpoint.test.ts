import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { fiscalTransportPreviewRouteAccess } from '../api/src/access-control/route-inventory/f4-transporte-previa.js';
import { FiscalProfileError } from '../api/src/fiscal/profile/fiscal-profile.types.js';
import { defaultOperationRuleId } from '../api/src/fiscal/profile/operation-rule.service.js';
import { TransportTaxPreviewService } from '../api/src/fiscal/tax-engine/transport/index.js';
import { createTaxRuleResolver } from '../api/src/fiscal/tax-rules/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { CATALOG_RECORDED_AT, SOURCE_SINTETICO, catalogRepository, officialCodeLookup, profileFor } from './helpers/fiscal-cenarios.js';
import { EST_A, cargaInput, transportBackend, transportSeed } from './helpers/transport-fixtures.js';
import { transportOperation } from './helpers/transport-tax-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F4-M2: a rota da prévia de impostos da prestação de transporte, registrada pelo `app.ts` (junção O5) com o serviço e o
 * relógio injetados pela opção `fiscalTransportPreview` do helper. Pipeline: sessão → empresa → RBAC → perfil (403 ANTES do
 * corpo) → zod (400) → prestação (404, "só os seus") → cálculo (422 com o que falta). Dados SINTETICOS.
 */
const OWNER = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const UNKNOWN_ID = '44444444-4444-4444-8444-444444444444';

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

function seed() {
  const data = transportSeed();
  for (const item of Object.values(data.establishments!)) Object.assign(item, OWNER);
  for (const item of Object.values(data.parties!)) Object.assign(item, OWNER);
  return data;
}

function previewService(withInternalRule: boolean) {
  const repository = catalogRepository();
  if (withInternalRule) {
    repository.record('empresa.icms.interna.go.SINTETICO', {
      taxKind: 'icms', scope: { kind: 'empresa', companyId: ACCESS_TEST_COMPANY }, match: { ufOrigin: 'GO', ufDestination: 'GO' }, ratePpm: 170_000,
      baseReductionPpm: 0, mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null, validFrom: '2026-01-01', validTo: null, source: SOURCE_SINTETICO, scenarios: ['SINTETICO-m2'],
    }, CATALOG_RECORDED_AT, OWNER);
  }
  const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
  return new TransportTaxPreviewService({
    context: {
      async establishment(_scope, id) { return id === EST_A ? { id: EST_A, uf: 'GO', cityIbge: '5208707', active: true } : null; },
      async profileAt(_scope, id) { return profileFor(id); },
      async operationRuleAt(scope, ruleId) {
        if (ruleId !== defaultOperationRuleId(scope, 'prestacao_transporte')) throw new FiscalProfileError('FISCAL_OPERATION_RULE_NOT_FOUND');
        return transportOperation({ id: ruleId });
      },
    },
    resolver: createTaxRuleResolver({ repository, clock }),
    codes: () => officialCodeLookup(),
    clock,
  });
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean; withInternalRule?: boolean; ownOnly?: AccessTestMember } = {}) {
  const backend = transportBackend(seed());
  const clock = { now: () => new Date('2026-12-10T15:00:00.000Z') };
  const context = await buildTestApp({}, {
    ...accessTestMemberData(),
    fiscalTransport: { backend, clock },
    fiscalTransportPreview: { service: previewService(options.withInternalRule ?? true), clock },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    const access = preset(id as AccessTestMember);
    return id === options.ownOnly ? { ...access, isOwner: false, grants: access.grants.map((grant) => ({ ...grant, ownOnly: true })) } : access;
  });
  fixtures.push({ close: () => context.close() });
  const createAs = async (actor: AccessTestMember) => {
    const response = await sendAs(context.app, actor, { method: 'POST', url: '/api/fiscal/v2/transport-services',
      payload: { idempotencyKey: `chave-m2-endpoint-${actor}-${Math.random().toString(36).slice(2)}`, ...cargaInput() } });
    return JSON.parse(response.body).data.transportService.id as string;
  };
  const preview = (actor: AccessTestMember, id: string, payload?: unknown) =>
    sendAs(context.app, actor, { method: 'POST', url: `/api/fiscal/v2/transport-services/${id}/tax-preview`, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, createAs, preview };
}

describe('F4-M2: rota da prévia de impostos do transporte', () => {
  it('a rota do plugin tem decisão no fragmento f4-transporte-previa', async () => {
    const { app } = await buildFixture();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.path.endsWith('/tax-preview'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(Object.keys(fiscalTransportPreviewRouteAccess.routes).sort());
  });

  it('quem emite recebe a prévia (ICMS, IBS/CBS, fontes e previewHash); nada é gravado', async () => {
    const { createAs, preview } = await buildFixture();
    const id = await createAs('financeiro-1');
    const response = await preview('financeiro-1', id, {});
    expect(response.statusCode).toBe(200);
    const data = JSON.parse(response.body).data.preview;
    expect(data.model).toBe('cte');
    expect(data.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(data.icms.xml).toEqual({ ICMS00: { CST: '00', vBC_cents: 120_000, pICMS_ppm: 170_000, vICMS_cents: 20_400 } });
    expect(data.ibsCbs.parts[0].xml.cClassTrib).toBe('000001');
    expect(data.rules.some((rule: { source: { kind: string } }) => rule.source.kind === 'catalogo')).toBe(true);
    expect(data.input).toBeUndefined();
  });

  it('sem perfil de acesso → 403 antes do corpo; corpo com campo desconhecido → 400; prestação inexistente → 404', async () => {
    const denied = await buildFixture({ empty: true });
    const forbidden = await denied.preview('financeiro-1', UNKNOWN_ID, { qualquer: 1 });
    expect(forbidden.statusCode).toBe(403);
    const { preview, createAs } = await buildFixture();
    const id = await createAs('financeiro-1');
    expect((await preview('financeiro-1', id, { knownAt: '2026-01-01T00:00:00Z' })).statusCode).toBe(400);
    const missing = await preview('financeiro-1', UNKNOWN_ID, {});
    expect(missing.statusCode).toBe(404);
  });

  it('"só os seus": o vendedor não vê a prévia da prestação de outra pessoa (403 sem a ação ou 404 só dos seus)', async () => {
    const { createAs, preview } = await buildFixture();
    const id = await createAs('financeiro-1');
    const response = await preview('vendedor-1', id, {});
    expect([403, 404]).toContain(response.statusCode);
    expect(response.body).not.toContain('previewHash');
  });

  it('"só os seus": a prestação de um colega responde igual a uma inexistente', async () => {
    const { createAs, preview } = await buildFixture({ ownOnly: 'financeiro-1' });
    const id = await createAs('dono-1');
    const answers = [await preview('financeiro-1', id, {}), await preview('financeiro-1', UNKNOWN_ID, {})].map((response) => [response.statusCode, JSON.parse(response.body).error]);
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]![0]).toBe(404);
  });

  it('sem a alíquota interna da empresa → 422 TAX_CALCULATION_GAPS com o que cadastrar', async () => {
    const { createAs, preview } = await buildFixture({ withInternalRule: false });
    const id = await createAs('financeiro-1');
    const response = await preview('financeiro-1', id, {});
    expect(response.statusCode).toBe(422);
    expect(errorCode(response.body)).toBe('TAX_CALCULATION_GAPS');
    expect(response.body).toContain('Cadastre a alíquota interna de ICMS de GO');
  });
});
