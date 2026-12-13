import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ACCESS_RESOURCES } from '../api/src/access-control/access.types.js';
import { F4_VIEW_OWN_SCOPE } from '../api/src/access-control/route-inventory/f4-own-scope.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { inMemoryManifestBackend } from '../api/src/fiscal/manifest/index.js';
import { buildTestApp } from './helpers/app.js';
import { CPF_1 } from './helpers/manifest-fixtures.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import {
  F4_PROFILE_KEYS, F4_PROFILE_LABELS, f4ConcreteUrl, f4EffectiveAccess, f4ExpectedFor, f4InventoryRoutes, isAccessDenied,
} from './helpers/f4-access-matrix.js';

import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';
import type { F4Observed } from './helpers/f4-access-matrix.js';

/*
 * F4-H6 (REQ-F4-040, REQ-F4-041): matriz de acesso do fiscal, sem banco. As rotas vêm do inventário (fragmentos `f4-*`):
 *   1. toda rota da F4 do inventário está registrada, e toda rota registrada em /api/fiscal/v2/* e /api/establishments*
 *      tem decisão num fragmento `f4-*` (rota fiscal nova sem política declarada → falha);
 *   2. portão real, 8 perfis prontos × cada rota decidida pelo perfil: nega (403 ACCESS_*) exatamente o que os `checks`
 *      da decisão negam e deixa passar o resto (sem 5xx);
 *   3. falha fechada ANTES do corpo: na célula negada, um corpo que não é objeto (`[]`) e uma consulta inválida continuam
 *      recebendo 403 ACCESS_* (rota que valida o corpo ou a consulta antes do perfil responderia 400);
 *   4. rota por papel (conexão da Focus): só dono e administrador; rotas públicas: sem sessão (nunca 401/403 do perfil);
 *   5. recortes: vendedor só passa nas leituras do fiscal ("só os seus"); contador e somente leitura nunca emitem,
 *      cancelam, inutilizam nem ligam a emissão automática.
 * Com H6_MATRIZ_MD=<arquivo>, grava a matriz perfil × rota × resultado (evidências da H6).
 */
const inventory = f4InventoryRoutes();
const byPath = (a: string, b: string): number => {
  const [methodA, pathA] = a.split(' ') as [string, string];
  const [methodB, pathB] = b.split(' ') as [string, string];
  return pathA === pathB ? methodA.localeCompare(methodB) : pathA.localeCompare(pathB);
};
const routes = [...inventory.keys()].sort(byPath);
const profileRoutes = routes.filter((route) => inventory.get(route)!.decision.kind === 'profile');
const roleRoutes = routes.filter((route) => inventory.get(route)!.decision.kind === 'role');
const publicRoutes = routes.filter((route) => inventory.get(route)!.decision.kind === 'public');
const hasBody = (method: string): boolean => method !== 'GET' && method !== 'DELETE';
const MEMBER_OF: Readonly<Record<string, AccessTestMember>> = Object.fromEntries(
  Object.entries(ACCESS_TEST_MEMBERS).map(([id, member]) => [member.preset, id as AccessTestMember]),
);

type Probe = { observed: Map<string, F4Observed>; strict: Map<string, F4Observed>; registered: string[] };

async function testApp() {
  // O limite por minuto do app de teste (e o das rotas do certificado) não é o que se mede aqui: um app por perfil.
  const context = await buildTestApp({ RATE_LIMIT_MAX: '100000' }, {
    billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['trace', 'fiscal'])),
    ...accessTestMemberData(),
  });
  await context.app.ready();
  return context;
}

async function probeAll(): Promise<Probe> {
  const observed = new Map<string, F4Observed>();
  const strict = new Map<string, F4Observed>();
  let registered: string[] = [];
  for (const key of F4_PROFILE_KEYS) {
    const context = await testApp();
    try {
      registered = [...new Set(context.app.routePolicyInventory.filter((route) => route.method !== 'HEAD' && route.method !== 'OPTIONS')
        .map((route) => `${route.method} ${route.path}`))];
      const forRequest = vi.spyOn(context.app.access, 'forRequest');
      forRequest.mockResolvedValue(f4EffectiveAccess(key));
      for (const route of profileRoutes) {
        const [method, path] = route.split(' ') as [HttpMethod, string];
        const url = f4ConcreteUrl(path);
        const response = await sendAs(context.app, 'admin-1', { method, url, ...(hasBody(method) ? { payload: {} } : {}) });
        const seen = { status: response.statusCode, code: errorCode(response.body) ?? '' };
        observed.set(`${key}|${route}`, seen);
        // Falha fechada antes do corpo e da consulta: na célula negada, corpo que não é objeto e consulta inválida.
        if (!f4ExpectedForRoute(key, route).allowed) {
          const second = await sendAs(context.app, 'admin-1', hasBody(method)
            ? { method, url, payload: [] }
            : { method, url: `${url}?page=-9&pageSize=abc&status=__sonda_h6__&establishmentId=nao-e-uuid` });
          strict.set(`${key}|${route}`, { status: second.statusCode, code: errorCode(second.body) ?? '' });
        }
      }
      forRequest.mockRestore();
      // Rota por papel: o membro de teste do perfil pronto (papel da empresa), com o portão real. O comprador não tem
      // membro de teste com papel próprio (fica de fora só nesta rota).
      const member = MEMBER_OF[key];
      for (const route of member ? roleRoutes : []) {
        const [method, path] = route.split(' ') as [HttpMethod, string];
        const response = await sendAs(context.app, member!, { method, url: f4ConcreteUrl(path), ...(hasBody(method) ? { payload: {} } : {}) });
        observed.set(`${key}|${route}`, { status: response.statusCode, code: errorCode(response.body) ?? '' });
      }
    } finally {
      await context.close();
    }
  }
  // Rotas públicas: sem sessão nenhuma (token falso) — nunca 401 nem 403 do perfil.
  const context = await testApp();
  try {
    for (const route of publicRoutes) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await context.app.inject({ method, url: f4ConcreteUrl(path), ...(hasBody(method) ? { payload: {} } : {}) });
      observed.set(`publico|${route}`, { status: response.statusCode, code: errorCode(response.body) ?? '' });
    }
  } finally {
    await context.close();
  }
  return { observed, strict, registered };
}

let probing: Promise<Probe> | undefined;
/** Uma sonda só para os dois testes que leem o portão. */
const probed = (): Promise<Probe> => (probing ??= probeAll());

function f4ExpectedForRoute(key: (typeof F4_PROFILE_KEYS)[number], route: string): { allowed: boolean; label: string } {
  const expected = f4ExpectedFor(key, inventory.get(route)!.decision);
  return { allowed: expected.kind === 'profile' ? expected.allowed : true, label: expected.label };
}

function markdown(probe: Probe): string {
  const header = ['Rota', ...F4_PROFILE_KEYS.map((key) => F4_PROFILE_LABELS[key])];
  const lines = [
    '# F4-H6 — Matriz de acesso do fiscal (perfil × rota × resultado)',
    '',
    'Gerada por `backend/tests/f4-matriz-acesso.test.ts` (H6_MATRIZ_MD). As rotas são as dos fragmentos `f4-*` do inventário',
    '(`access-control/route-inventory/`) e o esperado sai dos `checks` de cada decisão contra as concessões dos perfis prontos.',
    'Cada célula foi conferida no portão real: `403` = 403 ACCESS_* antes do corpo (também com corpo `[]` e consulta inválida);',
    '`200` = passa do portão (o código final depende do corpo e do registro); `200 só os seus` = depois do portão a rota filtra',
    'pelo dono da operação (registro de outra pessoa → 404; lista e contadores só do que é dela) ou recusa o dado da empresa',
    'inteira. O escopo com registro de verdade (empresa A × B, estabelecimento, "só os seus") está em `matriz-postgres.md`.',
    '',
    `Rotas: ${routes.length} (${profileRoutes.length} pelo perfil, ${roleRoutes.length} por papel, ${publicRoutes.length} públicas). Perfis: ${F4_PROFILE_KEYS.length}. `
      + `Células conferidas no portão: ${(profileRoutes.length + roleRoutes.length) * F4_PROFILE_KEYS.length} `
      + `(+ ${probe.strict.size} sondas de corpo/consulta inválidos nas células negadas).`,
    '',
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
  ];
  for (const route of routes) {
    const decision = inventory.get(route)!.decision;
    const cells = F4_PROFILE_KEYS.map((key) => {
      if (decision.kind === 'public') return 'público';
      const expected = f4ExpectedFor(key, decision);
      const seen = probe.observed.get(`${key}|${route}`);
      if (!seen) return 'sem sonda';
      if (expected.kind === 'role') {
        const ok = expected.label.startsWith('200') ? seen.status !== 403 : seen.status === 403;
        return ok ? expected.label : `**DIVERGE** (esperado ${expected.label}, veio ${seen.status} ${seen.code})`;
      }
      const allowed = expected.kind === 'profile' && expected.allowed;
      const ownRefusal = expected.label === '200 só os seus' && seen.code === 'ACCESS_OWN_ONLY';
      const ok = allowed ? !isAccessDenied(seen) || ownRefusal : isAccessDenied(seen);
      if (ok && ownRefusal) return '403 ACCESS_OWN_ONLY (só os seus: dado da empresa inteira)';
      return ok ? expected.label : `**DIVERGE** (esperado ${expected.label}, veio ${seen.status} ${seen.code})`;
    });
    lines.push(`| \`${route}\` | ${cells.join(' | ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

describe('F4-H6: matriz de acesso do fiscal (derivada do inventário)', () => {
  it('o inventário tem as rotas da F4 de todas as tarefas (inclusive as criadas depois do plano)', () => {
    // Recorte das rotas que entraram depois do plano: a matriz as pega pelo inventário, sem lista à mão.
    for (const route of [
      'POST /api/fiscal/v2/auto-issue/:establishmentId/enable', 'GET /api/fiscal/v2/tax-rules', 'DELETE /api/fiscal/v2/certificates/:establishmentId',
      'GET /api/fiscal/v2/alerts/sales-without-document', 'POST /api/fiscal/v2/received/:id/payable', 'GET /api/fiscal/v2/documents/:id/settlement-links',
      'POST /api/fiscal/v2/documents/:id/returns', 'POST /api/fiscal/v2/documents/:id/complementary', 'POST /api/fiscal/v2/transport-services',
      'POST /api/fiscal/v2/manifests', 'POST /api/fiscal/v2/dce/declarations', 'PUT /api/integration-connections/focus_nfe/credentials',
    ]) expect(inventory.has(route), route).toBe(true);
    expect(routes.length).toBeGreaterThanOrEqual(120);
    for (const route of profileRoutes) {
      const decision = inventory.get(route)!.decision;
      expect(decision.kind === 'profile' && decision.checks.length > 0, `${route}: decisão pelo perfil sem recurso/ação`).toBe(true);
    }
  });

  it('toda rota fiscal registrada (/api/fiscal/v2/*, /api/establishments*) tem decisão num fragmento f4-* e vice-versa', async () => {
    const { registered } = await probed();
    expect(routes.filter((route) => !registered.includes(route)), 'rota da F4 do inventário sem registro').toEqual([]);
    const fiscalNamespace = (route: string): boolean => /^\/api\/(fiscal\/v2\/|establishments(\/|$))/u.test(route.split(' ')[1]!);
    expect(registered.filter((route) => fiscalNamespace(route) && !inventory.has(route)), 'rota fiscal registrada fora dos fragmentos f4-*').toEqual([]);
  }, 240_000);

  it('portão real: 8 perfis × rotas da F4 — nega exatamente o que o inventário nega, antes do corpo; papel e públicas', async () => {
    const probe = await probed();
    const { observed, strict } = probe;

    const problems: string[] = [];
    for (const key of F4_PROFILE_KEYS) {
      for (const route of profileRoutes) {
        const expected = f4ExpectedForRoute(key, route);
        const seen = observed.get(`${key}|${route}`)!;
        // "Só os seus" sobre dado da empresa inteira: a rota recusa com 403 ACCESS_OWN_ONLY (é o escopo, não o portão).
        const ownRefusal = expected.label === '200 só os seus' && seen.status === 403 && seen.code === 'ACCESS_OWN_ONLY';
        if (expected.allowed && isAccessDenied(seen) && !ownRefusal) problems.push(`${key} ${route}: inventário permite, portão negou ${seen.status} ${seen.code}`);
        if (!expected.allowed && !isAccessDenied(seen)) problems.push(`${key} ${route}: inventário nega, a rota respondeu ${seen.status} ${seen.code}`);
        // App de teste sem Postgres nos plugins que o leem por padrão: ECONNREFUSED = passou do portão e foi ao banco.
        if (seen.status >= 500 && seen.status !== 503 && seen.code !== 'ECONNREFUSED') problems.push(`${key} ${route}: ${seen.status} ${seen.code}`);
        const second = strict.get(`${key}|${route}`);
        if (second && !isAccessDenied(second)) problems.push(`${key} ${route}: com corpo/consulta inválidos respondeu ${second.status} ${second.code} antes do 403`);
      }
      for (const route of roleRoutes) {
        const seen = observed.get(`${key}|${route}`);
        if (!seen) continue;
        // Papel da EMPRESA (requireIntegrationScope): dono ou administrador da empresa (company_owner/company_admin).
        const member = MEMBER_OF[key];
        const owner = member !== undefined && ['company_owner', 'company_admin'].includes(ACCESS_TEST_MEMBERS[member].role);
        if (owner && seen.status === 403) problems.push(`${key} ${route}: papel de dono/administrador negado`);
        if (!owner && seen.status !== 403) problems.push(`${key} ${route}: papel sem permissão passou (${seen.status} ${seen.code})`);
      }
    }
    for (const route of publicRoutes) {
      const seen = observed.get(`publico|${route}`)!;
      if (seen.status === 401 || isAccessDenied(seen) || (seen.status >= 500 && seen.status !== 503)) problems.push(`público ${route}: ${seen.status} ${seen.code}`);
    }
    expect(problems).toEqual([]);

    const passes = (key: (typeof F4_PROFILE_KEYS)[number], route: string) => !isAccessDenied(observed.get(`${key}|${route}`)!);
    // Vendedor ("fiscal: ver só os seus"): só leituras do fiscal; nenhuma escrita nem configuração.
    // (POST que só lê, como pedir a exportação ou o ZIP da seleção, decide por `fiscal: ver` no inventário.)
    const onlyView = (route: string) => { const decision = inventory.get(route)!.decision; return decision.kind === 'profile' && decision.checks.every(([, action]) => action === 'view'); };
    expect(profileRoutes.filter((route) => passes('vendedor', route) && !onlyView(route)), 'vendedor escreveu').toEqual([]);
    for (const route of profileRoutes.filter((item) => f4ExpectedForRoute('vendedor', item).allowed)) expect(f4ExpectedForRoute('vendedor', route).label, route).toBe('200 só os seus');
    // Contador e somente leitura nunca emitem, cancelam, inutilizam nem ligam a emissão automática (ação sensível, regra 6).
    const sensitive = ['POST /api/fiscal/v2/documents', 'POST /api/fiscal/v2/documents/:id/cancel', 'POST /api/fiscal/v2/number-voids',
      'POST /api/fiscal/v2/auto-issue/:establishmentId/enable', 'POST /api/sales/:saleId/fiscal-documents', 'POST /api/fiscal/v2/documents/:id/returns'];
    for (const key of ['contador', 'somente_leitura', 'atendente', 'comprador', 'vendedor'] as const) {
      for (const route of sensitive) expect(passes(key, route), `${key} ${route}`).toBe(false);
    }
    expect(passes('financeiro', 'POST /api/fiscal/v2/documents')).toBe(true);
    expect(passes('financeiro', 'POST /api/fiscal/v2/documents/:id/cancel')).toBe(false);

    const target = process.env.H6_MATRIZ_MD;
    if (target) {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, markdown(probe), 'utf8');
    }
  }, 240_000);
});

/*
 * FIX-O9 (item 2): por que a matriz não pegou NFCom/NFGás — o portão deixa passar "só os seus" (é o escopo, não o portão) e a
 * célula do vendedor aceitava "passa OU 403 ACCESS_OWN_ONLY" sem saber se a rota filtra. Agora toda leitura da F4 declara o
 * escopo (`F4_VIEW_OWN_SCOPE`: dono, empresa ou catálogo) e um perfil personalizado "ver tudo só os seus" (todo recurso, só
 * `ver`, ownOnly) passa por todas: rota `empresa` TEM de recusar com 403 *_OWN_ONLY; `dono`/`catalogo` não recusam por inteiro
 * (servem o que é da pessoa). Leitura nova sem escopo declarado → falha.
 */
describe('FIX-O9 (2): toda leitura da F4 declara e cumpre o escopo de "só os seus"', () => {
  const viewOnly = profileRoutes.filter((route) => {
    const decision = inventory.get(route)!.decision;
    return decision.kind === 'profile' && decision.checks.every(([, action]) => action === 'view');
  });

  it('toda leitura da F4 tem escopo declarado (dono, empresa ou catálogo) e o mapa só tem leituras da F4', () => {
    expect(viewOnly.filter((route) => !(route in F4_VIEW_OWN_SCOPE)), 'leitura da F4 sem escopo de "só os seus"').toEqual([]);
    expect(Object.keys(F4_VIEW_OWN_SCOPE).filter((route) => !viewOnly.includes(route)), 'escopo de rota que não é leitura da F4').toEqual([]);
  });

  it('perfil "ver tudo só os seus": rota da empresa inteira recusa (403 *_OWN_ONLY); rota por dono e catálogo não recusam', async () => {
    const context = await testApp();
    const problems: string[] = [];
    try {
      vi.spyOn(context.app.access, 'forRequest').mockResolvedValue({
        profileId: 'fixo9:tudo-so-os-seus', profileName: 'Ver tudo só os seus', isOwner: false,
        grants: ACCESS_RESOURCES.map((resource) => ({ resource, actions: ['view' as const], ownOnly: true })),
        scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
      });
      for (const route of viewOnly) {
        const [method, path] = route.split(' ') as [HttpMethod, string];
        const response = await sendAs(context.app, 'admin-1', { method, url: f4ConcreteUrl(path), ...(hasBody(method) ? { payload: {} } : {}) });
        const code = errorCode(response.body) ?? '';
        const refused = response.statusCode === 403 && code.endsWith('_OWN_ONLY');
        const scope = F4_VIEW_OWN_SCOPE[route];
        if (scope === 'empresa' && !refused) problems.push(`${route} (empresa): respondeu ${response.statusCode} ${code} — "só os seus" leu dado da empresa inteira`);
        if (scope !== 'empresa' && refused) problems.push(`${route} (${scope}): recusou por inteiro (${code})`);
      }
    } finally {
      await context.close();
    }
    expect(problems).toEqual([]);
  }, 240_000);
});

describe('FIX-O13 (item 16): quem só tem notas recebidas não chega nas notas emitidas', () => {
  it('perfil só com fiscal_received (ver, criar, editar): toda rota que exige o recurso fiscal (emitidas) recusa 403 ACCESS_*, antes do corpo', async () => {
    const context = await testApp();
    const problems: string[] = [];
    try {
      vi.spyOn(context.app.access, 'forRequest').mockResolvedValue({
        profileId: 'fixo13:so-recebidas', profileName: 'Só notas recebidas', isOwner: false,
        grants: [{ resource: 'fiscal_received', actions: ['view', 'create', 'edit'], ownOnly: false }],
        scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
      });
      // As rotas decididas por perfil que pedem `fiscal` (notas emitidas: listar, detalhe, emitir, cancelar, inutilizar…).
      const emitted = profileRoutes.filter((route) => {
        const decision = inventory.get(route)!.decision;
        return decision.kind === 'profile' && decision.checks.some(([resource]) => resource === 'fiscal');
      });
      expect(emitted.length).toBeGreaterThan(20);
      for (const must of ['GET /api/fiscal/v2/documents', 'GET /api/fiscal/v2/documents/:id', 'POST /api/fiscal/v2/documents/:id/cancel']) expect(emitted).toContain(must);
      for (const route of emitted) {
        const [method, path] = route.split(' ') as [HttpMethod, string];
        const response = await sendAs(context.app, 'admin-1', { method, url: f4ConcreteUrl(path), ...(hasBody(method) ? { payload: {} } : {}) });
        if (!(response.statusCode === 403 && /^ACCESS_/u.test(errorCode(response.body) ?? ''))) problems.push(`${route}: ${response.statusCode} ${errorCode(response.body) ?? ''}`);
      }
      // E as recebidas continuam abertas para ele (controle).
      expect((await sendAs(context.app, 'admin-1', { method: 'GET', url: '/api/fiscal/v2/received' })).statusCode).toBe(200);
    } finally {
      await context.close();
    }
    expect(problems).toEqual([]);
  }, 240_000);
});

describe('F4-H6: "só os seus" não abre dado da empresa inteira', () => {
  it('frota (condutores com nome e CPF mascarado, veículos): o vendedor ("fiscal: ver só os seus") recebe 403 ACCESS_OWN_ONLY', async () => {
    const manifests = inMemoryManifestBackend();
    const context = await buildTestApp({}, {
      ...accessTestMemberData(),
      fiscalFleet: { backend: { fleet: manifests.fleet, transaction: manifests.transaction }, clock: { now: () => new Date('2026-12-10T15:00:00.000Z') } },
    } as Parameters<typeof buildTestApp>[1]);
    try {
      await context.app.ready();
      vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
        const id = (request.actor?.id ?? '') as AccessTestMember;
        return f4EffectiveAccess(ACCESS_TEST_MEMBERS[id].preset as PresetProfileKey);
      });
      const created = await sendAs(context.app, 'dono-1', { method: 'POST', url: '/api/fiscal/v2/fleet/drivers',
        payload: { idempotencyKey: 'h6-condutor-SINTETICO-0001', name: 'Condutor SINTETICO H6', cpf: CPF_1 } });
      expect(created.statusCode, created.body).toBe(201);
      const driverId = (created.json() as { data: { driver: { id: string } } }).data.driver.id;
      for (const url of ['/api/fiscal/v2/fleet/drivers', `/api/fiscal/v2/fleet/drivers/${driverId}`, '/api/fiscal/v2/fleet/vehicles',
        '/api/fiscal/v2/fleet/vehicles/44444444-4444-4444-8444-444444444444']) {
        const seen = await sendAs(context.app, 'vendedor-1', { method: 'GET', url });
        expect({ url, status: seen.statusCode, code: errorCode(seen.body) }).toEqual({ url, status: 403, code: 'ACCESS_OWN_ONLY' });
        expect(seen.body).not.toContain('Condutor SINTETICO H6');
      }
      // Quem vê o fiscal da empresa inteira continua lendo (contador e somente leitura).
      for (const member of ['contador-1', 'leitura-1'] as const) {
        const seen = await sendAs(context.app, member, { method: 'GET', url: '/api/fiscal/v2/fleet/drivers' });
        expect(seen.statusCode, `${member} ${seen.body}`).toBe(200);
      }
    } finally {
      await context.close();
    }
  });

  it('notas recebidas (fornecedor, valores, contadores "a manifestar"): perfil personalizado "recebidas: só os seus" recebe 403 ACCESS_OWN_ONLY', async () => {
    // A recebida não tem dono na empresa (chega pela distribuição DF-e): "só os seus" não tem o que filtrar — falha fechada.
    const context = await testApp();
    try {
      vi.spyOn(context.app.access, 'forRequest').mockResolvedValue({
        profileId: 'h6:recebidas-so-os-seus', profileName: 'Recebidas só os seus', isOwner: false,
        grants: [{ resource: 'fiscal_received', actions: ['view', 'create', 'edit'], ownOnly: true },
          { resource: 'fiscal', actions: ['view', 'create'], ownOnly: false },
          { resource: 'finance_payables', actions: ['create'], ownOnly: false }],
        scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
      });
      const id = '44444444-4444-4444-8444-444444444444';
      const probes: Array<[HttpMethod, string, unknown?]> = [
        ['GET', '/api/fiscal/v2/received'], ['GET', `/api/fiscal/v2/received/${id}`], ['GET', '/api/fiscal/v2/received/suppliers'],
        ['GET', `/api/fiscal/v2/received/${id}/manifestations`], ['GET', `/api/fiscal/v2/received/${id}/downloads/${id}`], ['GET', '/api/fiscal/v2/received/alerts'],
        ['GET', `/api/fiscal/v2/received/${id}/payable-suggestion`], ['POST', '/api/fiscal/v2/received/capture', {}],
        ['POST', `/api/fiscal/v2/received/${id}/manifestation`, {}], ['POST', `/api/fiscal/v2/received/${id}/payable`, {}],
        ['POST', `/api/fiscal/v2/received/${id}/returns/preview`, {}],
      ];
      const seen: string[] = [];
      for (const [method, url, payload] of probes) {
        const response = await sendAs(context.app, 'admin-1', { method, url, ...(payload === undefined ? {} : { payload }) });
        seen.push(`${method} ${url}: ${response.statusCode} ${errorCode(response.body) ?? ''}`);
      }
      expect(seen.filter((line) => !line.endsWith(': 403 ACCESS_OWN_ONLY'))).toEqual([]);
    } finally {
      await context.close();
    }
  });
});