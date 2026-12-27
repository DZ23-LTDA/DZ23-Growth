import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { fiscalModelsRouteAccess } from '../api/src/access-control/route-inventory/f4-modelos.js';
import { ROUTE_ACCESS_FRAGMENTS, mergeRouteAccessFragments } from '../api/src/access-control/route-inventory/index.js';
import { FISCAL_DOCUMENT_MODELS, modelsWithEngine } from '../shared/src/fiscal-document-models.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBERS,
  ACCESS_TEST_TENANT,
  EMPTY_ACCESS,
  accessTestMemberData,
  errorCode,
  presetAllows,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { FiscalModelsPluginDependencies } from '../api/src/plugins/fiscal-models.js';
import type { ProviderCapabilities } from '../api/src/fiscal/providers/index.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F4-M7: GET /api/fiscal/v2/models — os 15 modelos do catálogo, com o emissor lido do registro de provedores e o
 * lugar de cada um no ramo e no subtipo da empresa da sessão. Os quatro sem motor aparecem como "ainda não
 * disponível" e nunca têm rota de emissão. Dados SINTETICOS. Enquanto app.ts não registra o plugin (junção do
 * coordenador), o teste o registra no app de teste.
 */
const URL_MODELS = '/api/fiscal/v2/models';
const SEM_MOTOR = ['nf3e', 'nfag', 'bpe', 'gtve'];

const capabilities: ProviderCapabilities = {
  documentTypes: modelsWithEngine() as ProviderCapabilities['documentTypes'],
  cancel: true, correctionLetter: true, voidNumbers: true, manifest: false, receivedDistribution: false, contingency: 'nenhuma', webhook: true,
  byModel: Object.fromEntries(modelsWithEngine().map((model) => [model, {
    events: ['cancelamento'], voidNumbers: { available: true, until: null }, received: false, contingency: [], pdf: true,
  }])),
};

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

type Branch = { branch: 'comercio' | 'servicos' | 'industria' | 'misto' | null; subtype: string | null };

async function buildFixture(options: { empty?: boolean; branch?: Branch; provider?: 'real' | 'simulador' | 'desligado'; reader?: boolean; issuerSetup?: FiscalModelsPluginDependencies['issuerSetup'] } = {}) {
  const scopes: unknown[] = [];
  const dependencies: FiscalModelsPluginDependencies = {
    providers: {
      get: (id) => (id === 'open_notas_br' && options.provider !== 'desligado' ? { capabilities: () => capabilities } as never : null),
      isSimulator: (id) => id === 'open_notas_br' && options.provider === 'simulador',
    },
    // Sem leitor no teste: o app não vai ao banco (`undefined` cobre o padrão do Postgres).
    issuerSetup: options.issuerSetup,
    ...(options.reader === false ? {} : {
      branch: { current: async (scope) => { scopes.push(scope); return options.branch ?? { branch: null, subtype: null }; } },
    }),
  };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalModels: dependencies } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  return { app: context.app, scopes, get: (actor: AccessTestMember, url = URL_MODELS) => sendAs(context.app, actor, { method: 'GET', url }) };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
type Item = { model: string; engine: string; availability: string; emittable: boolean; placement: string | null; capabilities: unknown; message: string | null; label: string };

describe('F4-M7: inventário de acesso do GET /api/fiscal/v2/models', () => {
  it('a rota do plugin tem decisão no fragmento f4-modelos e vice-versa; só leitura de "fiscal: ver"', async () => {
    const { app } = await buildFixture();
    const declared = Object.keys(fiscalModelsRouteAccess.routes).sort();
    const registered = [...new Set(app.routePolicyInventory
      .filter((route) => route.method !== 'HEAD' && route.path.startsWith('/api/fiscal/v2/models'))
      .map((route) => `${route.method} ${route.path}`))].sort();
    expect(registered).toEqual(declared);
    expect(declared).toEqual(['GET /api/fiscal/v2/models']);
    expect(fiscalModelsRouteAccess.name).toBe('f4-modelos');
    expect(fiscalModelsRouteAccess.routes['GET /api/fiscal/v2/models']).toMatchObject({ kind: 'profile', checks: [['fiscal', 'view']] });
  });

  it('o fragmento não colide com nenhuma rota do inventário (antes ou depois da junção)', () => {
    const joined = ROUTE_ACCESS_FRAGMENTS.some((fragment) => fragment.name === fiscalModelsRouteAccess.name);
    const base = joined
      ? Object.fromEntries(Object.entries(ROUTE_ACCESS_INVENTORY).filter(([route]) => !(route in fiscalModelsRouteAccess.routes)))
      : { ...ROUTE_ACCESS_INVENTORY };
    expect(() => mergeRouteAccessFragments(base, [fiscalModelsRouteAccess])).not.toThrow();
  });

  it('sem sessão → 401; perfil sem "fiscal: ver" → 403 ACCESS_*', async () => {
    const { app, get } = await buildFixture();
    expect((await app.inject({ method: 'GET', url: URL_MODELS })).statusCode).toBe(401);
    const denied = await buildFixture({ empty: true });
    const response = await denied.get('admin-1');
    expect(response.statusCode).toBe(403);
    expect(errorCode(response.body)).toMatch(/^ACCESS_/u);
    expect(typeof get).toBe('function');
  });

  it('cada perfil pronto responde conforme o "fiscal: ver" que tem', async () => {
    const { get } = await buildFixture();
    const problems: string[] = [];
    for (const member of Object.keys(ACCESS_TEST_MEMBERS) as AccessTestMember[]) {
      const allowed = presetAllows(member, 'fiscal', 'view');
      const response = await get(member);
      if (response.statusCode !== (allowed ? 200 : 403)) problems.push(`${member}: ${response.statusCode}`);
    }
    expect(problems).toEqual([]);
  });
});

describe('F4-M7: o que o endpoint devolve', () => {
  it('GET models lista os sem motor com engine sem_motor e sem rota de emissão', async () => {
    const { app, get } = await buildFixture({ branch: { branch: 'comercio', subtype: 'varejo' } });
    const response = await get('admin-1');
    expect(response.statusCode, response.body).toBe(200);
    const items = data(response).items as Item[];
    expect(items.map((item) => item.model)).toEqual([...FISCAL_DOCUMENT_MODELS]);
    for (const model of SEM_MOTOR) {
      expect(items.find((item) => item.model === model), model).toMatchObject({
        engine: 'sem_motor', availability: 'ainda_nao_disponivel', emittable: false, placement: null, capabilities: null,
      });
    }
    expect(items.filter((item) => item.engine === 'open_notas_br')).toHaveLength(11);
    // Nenhuma rota anuncia, recebe ou emite os modelos sem motor (REQ-F4-114).
    const paths = app.routePolicyInventory.map((route) => route.path.toLowerCase());
    for (const model of SEM_MOTOR) expect(paths.filter((path) => path.includes(model)), model).toEqual([]);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      // 404 ou 405: não existe rota que escreva em /models (o app responde 405 quando a rota existe só para GET).
      expect([404, 405], method).toContain((await sendAs(app, 'admin-1', { method, url: URL_MODELS, payload: {} })).statusCode);
    }
    for (const model of SEM_MOTOR) expect((await sendAs(app, 'admin-1', { method: 'GET', url: `${URL_MODELS}/${model}` })).statusCode, model).toBe(404);
  });

  it('a lista de abas vem do ramo e do subtipo da empresa da sessão (transporte, telecom, gás, loja virtual)', async () => {
    const cases: Array<[Branch, string[], string[]]> = [
      [{ branch: 'servicos', subtype: 'transporte_carga' }, ['cte', 'mdfe'], ['cte_simplificado', 'dce']],
      [{ branch: 'servicos', subtype: 'transporte_passageiros' }, ['cteos'], []],
      [{ branch: 'servicos', subtype: 'telecom' }, ['nfcom'], []],
      [{ branch: 'industria', subtype: 'gas_canalizado' }, ['nfgas'], []],
      [{ branch: 'comercio', subtype: 'loja_virtual' }, ['nfe', 'nfce'], ['dce']],
      [{ branch: 'comercio', subtype: 'varejo' }, ['nfe', 'nfce'], []],
      [{ branch: null, subtype: null }, ['nfe', 'nfce', 'nfse', 'nfse_nacional'], []],
    ];
    for (const [branch, primary, more] of cases) {
      const { get, scopes } = await buildFixture({ branch });
      const body = data(await get('dono-1'));
      expect(body, JSON.stringify(branch)).toMatchObject({ branch: branch.branch, subtype: branch.subtype, primary, more });
      const items = body.items as Item[];
      expect(items.filter((item) => item.placement === 'principal').map((item) => item.model).sort(), JSON.stringify(branch)).toEqual([...primary].sort());
      expect(items.filter((item) => item.placement === 'mais').map((item) => item.model).sort(), JSON.stringify(branch)).toEqual([...more].sort());
      // A empresa lida é a da sessão (nunca um parâmetro do pedido).
      expect(scopes).toEqual([{ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY }]);
    }
  });

  it('as capacidades vêm do emissor ligado; o modo (real, simulador, desligado) aparece e simulação é marcada', async () => {
    const real = data(await (await buildFixture({ provider: 'real' })).get('dono-1'));
    expect(real.provider).toEqual({ id: 'open_notas_br', mode: 'real', simulated: false, setup: null });
    expect((real.items as Item[]).find((item) => item.model === 'cte')!.capabilities).toMatchObject({ events: ['cancelamento'], pdf: true });

    const simulator = data(await (await buildFixture({ provider: 'simulador' })).get('dono-1'));
    expect(simulator.provider).toEqual({ id: 'open_notas_br', mode: 'simulador', simulated: true, setup: null });
    expect(simulator.notice).toMatch(/simula/iu);

    const off = data(await (await buildFixture({ provider: 'desligado' })).get('dono-1'));
    expect(off.provider).toEqual({ id: 'open_notas_br', mode: 'desligado', simulated: false, setup: null });
    for (const item of (off.items as Item[]).filter((entry) => entry.engine === 'open_notas_br')) {
      expect(item).toMatchObject({ availability: 'emissor_desligado', emittable: false, capabilities: null });
    }
  });

  it('F7-ON-AUTO: a situação do emissor da empresa vai pronta para a tela, pela empresa da sessão; leitura com erro vira "não deu para conferir"', async () => {
    const setup = { status: 'preparando' as const, production: { status: 'aguardando_liberacao' as const, released: [], missing: [] } };
    const seen: unknown[] = [];
    const ok = await buildFixture({ issuerSetup: async (scope) => { seen.push(Object.keys(scope).sort()); return setup; } });
    expect((data(await ok.get('dono-1')).provider as { setup: unknown }).setup).toEqual(setup);
    expect(seen).toEqual([['companyId', 'tenantId']]);
    const broken = await buildFixture({ issuerSetup: async () => { throw new Error('banco fora do ar SINTETICO'); } });
    const response = await broken.get('dono-1');
    expect(response.statusCode, response.body).toBe(200);
    expect((data(response).provider as { setup: unknown }).setup).toBeNull();
  });

  it('sem leitor de ramo ligado, a empresa fica "sem ramo definido" (todos os modelos de nota comum) e nada quebra', async () => {
    const fixture = await buildFixture({ reader: false });
    const response = await fixture.get('dono-1');
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response)).toMatchObject({ branch: null, subtype: null, primary: ['nfe', 'nfce', 'nfse', 'nfse_nacional'] });
  });

  it('parâmetro de consulta desconhecido → 400 (a empresa e o ramo nunca vêm do pedido)', async () => {
    const { get } = await buildFixture();
    const response = await get('dono-1', `${URL_MODELS}?companyId=outra&branch=servicos`);
    expect(response.statusCode).toBe(400);
  });
});
