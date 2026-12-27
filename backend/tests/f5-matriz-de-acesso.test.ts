import { readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS } from '../api/src/access-control/access.types.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { F5_ANY_ACTION_ROUTES, F5_OWN_SCOPE, F5_VIEW_OWN_SCOPE } from '../api/src/access-control/route-inventory/f5-own-scope.js';
import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { AccessAction, AccessGrant, AccessResource, EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { RouteAccessDecision } from '../api/src/access-control/route-inventory/builders.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * F5-H2 (REQ-F5-101, REQ-F5-103): matriz de acesso da F5, sem banco, DERIVADA do inventário (fragmentos `f5-*`; rota nova
 * com política declarada entra sozinha, nada de lista à mão):
 *   1. toda rota dos fragmentos `f5-*` está registrada, e toda rota registrada nos caminhos da F5 (compras novas, estoque v2,
 *      PDV v2, OS, agenda, conciliação de cartões) tem decisão num fragmento `f5-*`;
 *   2. portão real, 11 perfis prontos × cada rota (it.each): nega (403 ACCESS_*) exatamente o que os `checks` da decisão
 *      negam e deixa passar o resto (sem 5xx); na célula negada, corpo que não é objeto (`[]`) e consulta inválida continuam
 *      recebendo 403 ACCESS_* (403 ANTES do corpo e de qualquer leitura que revele existência — lição m-3);
 *   3. toda rota da F5 declara o escopo de "só os seus" (`F5_OWN_SCOPE`) e, com um perfil "tudo só os seus", a rota da empresa
 *      inteira recusa (403 *_OWN_ONLY, também com corpo `[]`), a do profissional recusa a agenda de outra pessoa e as por dono
 *      não recusam por inteiro;
 *   4. permissões do PDV da ADR-0008 §2.2 nos fragmentos E no inventário herdado (`route-access-inventory.ts`); recortes por
 *      perfil (comprador não aprova, técnico não abre/cancela/fatura OS, caixa não cancela venda nem reabre turno…);
 *   5. leitores determinísticos: todo `ORDER BY` dos repositórios da F5 termina em `id` ou é total por chave única declarada.
 * Com H2_MATRIZ_MD=<arquivo>, grava a matriz perfil × rota × resultado (evidências da H2).
 */
type Observed = { readonly status: number; readonly code: string };
type InventoryRoute = { readonly fragment: string; readonly decision: RouteAccessDecision };

const isAccessDenied = (value: Observed): boolean => value.status === 403 && value.code.startsWith('ACCESS_');
const isOwnRefusal = (value: Observed): boolean => value.status === 403 && value.code.endsWith('_OWN_ONLY');

function f5InventoryRoutes(): Map<string, InventoryRoute> {
  const routes = new Map<string, InventoryRoute>();
  for (const fragment of ROUTE_ACCESS_FRAGMENTS) {
    if (!fragment.name.startsWith('f5-')) continue;
    for (const [route, decision] of Object.entries(fragment.routes)) routes.set(route, { fragment: fragment.name, decision });
  }
  return routes;
}

const inventory = f5InventoryRoutes();
const byPath = (a: string, b: string): number => {
  const [methodA, pathA] = a.split(' ') as [string, string];
  const [methodB, pathB] = b.split(' ') as [string, string];
  return pathA === pathB ? methodA.localeCompare(methodB) : pathA.localeCompare(pathB);
};
const routes = [...inventory.keys()].sort(byPath);
const profileRoutes = routes.filter((route) => inventory.get(route)!.decision.kind === 'profile');
const checksOf = (route: string) => {
  const decision = inventory.get(route)!.decision;
  return decision.kind === 'profile' ? decision.checks : [];
};
const hasBody = (method: string): boolean => method !== 'GET' && method !== 'DELETE';
const SAMPLE_ID = '44444444-4444-4444-8444-444444444444';
const concreteUrl = (path: string): string => path.replace(/:([A-Za-z]+)/gu, SAMPLE_ID);

const PROFILE_LABELS: Readonly<Record<PresetProfileKey, string>> = {
  dono: 'Dono', administrador: 'Administrador', financeiro: 'Financeiro', vendedor: 'Vendedor', comprador: 'Comprador',
  atendente: 'Atendente', contador: 'Contador', somente_leitura: 'Somente leitura', operador_caixa: 'Operador de caixa', tecnico: 'Técnico',
  estoquista: 'Estoquista',
};

function grantsOf(key: PresetProfileKey): AccessGrant[] {
  return PRESET_PROFILES[key].grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly }));
}

function effectiveAccess(key: PresetProfileKey): EffectiveAccess {
  return { profileId: `h2:${key}`, profileName: PROFILE_LABELS[key], isOwner: PRESET_PROFILES[key].isOwner, grants: grantsOf(key),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

/** O que o perfil pronto recebe na rota: `checks` todos exigidos, ou basta um (`F5_ANY_ACTION_ROUTES`). */
function expectedFor(key: PresetProfileKey, route: string): { allowed: boolean; ownOnly: boolean; label: string } {
  if (PRESET_PROFILES[key].isOwner) return { allowed: true, ownOnly: false, label: '200' };
  const grants = grantsOf(key);
  const holds = ([resource, action]: readonly [AccessResource, AccessAction]) => grants.some((grant) => grant.resource === resource && grant.actions.includes(action));
  const checks = checksOf(route);
  const passing = F5_ANY_ACTION_ROUTES.has(route) ? checks.filter(holds) : checks;
  const allowed = F5_ANY_ACTION_ROUTES.has(route) ? passing.length > 0 : checks.every(holds);
  if (!allowed) return { allowed: false, ownOnly: false, label: '403' };
  const ownOnly = F5_ANY_ACTION_ROUTES.has(route)
    ? passing.every(([resource, action]) => grants.filter((grant) => grant.resource === resource && grant.actions.includes(action)).every((grant) => grant.ownOnly))
    : checks.some(([resource, action]) => grants.filter((grant) => grant.resource === resource && grant.actions.includes(action)).every((grant) => grant.ownOnly));
  return { allowed: true, ownOnly, label: ownOnly ? '200 só os seus' : '200' };
}

async function testApp() {
  // O limite por minuto do app de teste não é o que se mede aqui.
  const context = await buildTestApp({ RATE_LIMIT_MAX: '100000' }, {
    billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['trace', 'fiscal'])),
    ...accessTestMemberData(),
  });
  await context.app.ready();
  return context;
}

type Probe = { observed: Map<string, Observed>; strict: Map<string, Observed> };

async function probeProfile(access: EffectiveAccess, wantStrict: (route: string) => boolean): Promise<Probe> {
  const observed = new Map<string, Observed>();
  const strict = new Map<string, Observed>();
  const context = await testApp();
  try {
    vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(access);
    for (const route of profileRoutes) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const url = concreteUrl(path);
      const response = await sendAs(context.app, 'admin-1', { method, url, ...(hasBody(method) ? { payload: {} } : {}) });
      observed.set(route, { status: response.statusCode, code: errorCode(response.body) ?? '' });
      if (wantStrict(route)) {
        const second = await sendAs(context.app, 'admin-1', hasBody(method)
          ? { method, url, payload: [] }
          : { method, url: `${url}?page=-9&pageSize=abc&limit=zz&status=__sonda_h2__&locationId=nao-e-uuid&terminalId=nao-e-uuid&from=ontem` });
        strict.set(route, { status: second.statusCode, code: errorCode(second.body) ?? '' });
      }
    }
  } finally {
    vi.restoreAllMocks();
    await context.close();
  }
  return { observed, strict };
}

const matrix = new Map<PresetProfileKey, Probe>();

describe('F5-H2: inventário das rotas da F5', () => {
  it('os fragmentos f5-* têm as rotas de todas as tarefas da F5 e toda decisão pelo perfil tem recurso/ação', () => {
    for (const route of ['POST /api/pos/v2/sales/:id/cancel', 'POST /api/pos/v2/shifts/:id/reopen', 'GET /api/service-orders/:id',
      'POST /api/purchases/orders/:id/approve', 'GET /api/inventory/v2/locations', 'GET /api/appointments', 'POST /api/card-reconciliation/confirm',
      'POST /api/pos/v2/devices', 'POST /api/service-orders/:id/billing', 'POST /api/purchases/returns']) expect(inventory.has(route), route).toBe(true);
    expect(routes.length).toBeGreaterThanOrEqual(160);
    for (const route of routes) {
      const decision = inventory.get(route)!.decision;
      expect(decision.kind, `${route}: rota da F5 fora do perfil`).toBe('profile');
      expect(decision.kind === 'profile' && decision.checks.length > 0, `${route}: decisão pelo perfil sem recurso/ação`).toBe(true);
    }
    // Basta-uma só onde a decisão tem mais de uma exigência.
    for (const route of F5_ANY_ACTION_ROUTES) expect(checksOf(route).length, route).toBeGreaterThan(1);
  });

  it('toda rota registrada nos caminhos da F5 tem decisão num fragmento f5-* e toda rota dos fragmentos f5-* está registrada', async () => {
    const context = await testApp();
    try {
      const registered = [...new Set(context.app.routePolicyInventory.filter((route) => route.method !== 'HEAD' && route.method !== 'OPTIONS')
        .map((route) => `${route.method} ${route.path}`))];
      expect(routes.filter((route) => !registered.includes(route)), 'rota da F5 do inventário sem registro').toEqual([]);
      const f5Namespace = (route: string): boolean => /^\/api\/(inventory\/v2\/|pos\/v2\/|service-orders(\/|$)|appointments(\/|$)|card-reconciliation\/|purchases\/(orders|quotations|approval-rule|receipts|returns|xml-entries|receipt-note-links|products\/purchase-costs|costs\/|locations))/u
        .test(route.split(' ')[1]!);
      expect(registered.filter((route) => f5Namespace(route) && !inventory.has(route)), 'rota da F5 registrada fora dos fragmentos f5-*').toEqual([]);
    } finally {
      await context.close();
    }
  }, 120_000);
});

describe.each(PRESET_PROFILE_KEYS.map((key) => [key, PROFILE_LABELS[key]] as const))('F5-H2: portão real, perfil %s (%s) × rotas da F5', (key) => {
  beforeAll(async () => {
    matrix.set(key, await probeProfile(effectiveAccess(key), (route) => !expectedFor(key, route).allowed));
  }, 240_000);

  it.each(profileRoutes)('%s', (route) => {
    const expected = expectedFor(key, route);
    const probe = matrix.get(key)!;
    const seen = probe.observed.get(route)!;
    if (expected.allowed) {
      // "Só os seus" sobre dado da empresa inteira: a rota recusa com 403 ACCESS_OWN_ONLY (é o escopo, não o portão).
      const ownRefusal = expected.ownOnly && seen.code === 'ACCESS_OWN_ONLY' && F5_OWN_SCOPE[route] !== 'dono' && F5_OWN_SCOPE[route] !== 'cadastro';
      expect(isAccessDenied(seen) && !ownRefusal, `inventário permite, portão negou ${seen.status} ${seen.code}`).toBe(false);
      // App de teste em memória: 5xx só 503 (dependência ausente, honesto) ou ECONNREFUSED (passou do portão e foi ao banco,
      // que o app de teste não tem — o dono lê as unidades da empresa no Postgres); nunca outro 500.
      expect(seen.status >= 500 && seen.status !== 503 && seen.code !== 'ECONNREFUSED', `${seen.status} ${seen.code}`).toBe(false);
    } else {
      expect(isAccessDenied(seen), `inventário nega, a rota respondeu ${seen.status} ${seen.code}`).toBe(true);
      const second = probe.strict.get(route)!;
      expect(isAccessDenied(second), `com corpo/consulta inválidos respondeu ${second.status} ${second.code} antes do 403`).toBe(true);
    }
  });
});

describe('F5-H2: "só os seus" declarado e cumprido em toda rota da F5', () => {
  it('toda rota da F5 tem escopo (dono, profissional, empresa ou cadastro) e o mapa só tem rotas da F5; F5_VIEW_OWN_SCOPE = as leituras', () => {
    expect(profileRoutes.filter((route) => !(route in F5_OWN_SCOPE)), 'rota da F5 sem escopo de "só os seus"').toEqual([]);
    expect(Object.keys(F5_OWN_SCOPE).filter((route) => !profileRoutes.includes(route)), 'escopo de rota que não é da F5').toEqual([]);
    const views = profileRoutes.filter((route) => checksOf(route).every(([, action]) => action === 'view'));
    expect(Object.keys(F5_VIEW_OWN_SCOPE).sort(byPath)).toEqual(views);
    // Escrita nunca é "cadastro" (o cadastro visível sem filtro é só leitura).
    expect(Object.entries(F5_OWN_SCOPE).filter(([route, scope]) => scope === 'cadastro' && !views.includes(route)).map(([route]) => route)).toEqual([]);
  });

  it('perfil "tudo só os seus": empresa recusa 403 *_OWN_ONLY antes do corpo; profissional recusa a agenda de outra pessoa; dono/cadastro não recusam por inteiro', async () => {
    const allOwn: EffectiveAccess = {
      profileId: 'h2:tudo-so-os-seus', profileName: 'Tudo só os seus', isOwner: false,
      grants: ACCESS_RESOURCES.map((resource) => ({ resource, actions: ['view', 'create', 'edit', 'delete', 'approve'] as AccessAction[], ownOnly: true })),
      scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    };
    const { observed, strict } = await probeProfile(allOwn, (route) => F5_OWN_SCOPE[route] === 'empresa');
    const problems: string[] = [];
    for (const route of profileRoutes) {
      const seen = observed.get(route)!;
      const scope = F5_OWN_SCOPE[route];
      if (scope === 'empresa') {
        if (!isOwnRefusal(seen)) problems.push(`${route} (empresa): respondeu ${seen.status} ${seen.code} — "só os seus" chegou ao dado da empresa inteira`);
        const second = strict.get(route)!;
        if (!isOwnRefusal(second)) problems.push(`${route} (empresa): com corpo/consulta inválidos respondeu ${second.status} ${second.code} antes do 403`);
      } else if (scope === 'profissional') {
        // Quem tem a ação (só nos seus) pode ter o pedido recusado pelo formato (400, sem ler nada) antes de o profissional ser
        // conferido; com pedido válido, outro profissional → 403 ACCESS_OWN_ONLY (provado no Postgres, f5-acesso-cruzado).
        if (!isOwnRefusal(seen) && seen.code !== 'VALIDATION_ERROR') problems.push(`${route} (profissional): agenda de outra pessoa respondeu ${seen.status} ${seen.code}`);
      } else if (isOwnRefusal(seen) || isAccessDenied(seen)) {
        problems.push(`${route} (${scope}): recusou por inteiro (${seen.status} ${seen.code})`);
      }
      if (seen.status >= 500 && seen.status !== 503 && seen.code !== 'ECONNREFUSED') problems.push(`${route}: ${seen.status} ${seen.code}`);
    }
    expect(problems).toEqual([]);
  }, 240_000);
});

describe('F5-H2: permissões do PDV (ADR-0008 §2.2) e recortes por perfil', () => {
  const merged = (route: string) => ROUTE_ACCESS_INVENTORY[route];
  const checks = (route: string) => {
    const decision = merged(route);
    return decision?.kind === 'profile' ? decision.checks.map(([resource, action]) => `${resource}.${action}`) : [];
  };

  it.each([
    // Cancelar venda e estornar pendência offline = pos.delete.
    ['POST /api/pos/v2/sales/:id/cancel', ['pos.delete']], ['GET /api/pos/v2/sales/:id/cancel-preview', ['pos.delete']],
    ['POST /api/pos/v2/offline-sales/:id/reverse', ['pos.delete']], ['POST /api/pos/sales/:id/cancel', ['pos.delete']],
    // Aprovar ou contestar a venda offline abaixo do limite de desconto = sales.approve (SEG-13).
    ['POST /api/pos/v2/offline-sales/:id/approve', ['sales.approve']], ['POST /api/pos/v2/offline-sales/:id/contest', ['sales.approve']],
    // Reabrir, forçar fechamento, aceitar divergência, configurar terminal (e ligar o offline nele), desativar aparelho = pos.approve.
    ['POST /api/pos/v2/shifts/:id/reopen', ['pos.approve']], ['POST /api/pos/v2/shifts/:id/force-close', ['pos.approve']],
    ['POST /api/pos/v2/shifts/:id/accept-divergence', ['pos.approve']], ['POST /api/pos/v2/terminals', ['pos.approve']],
    ['PATCH /api/pos/v2/terminals/:id', ['pos.approve']], ['POST /api/pos/v2/devices/:id/deactivate', ['pos.approve']],
    ['POST /api/pos/registers/:id/reopen', ['pos.approve']],
    // Registrar aparelho, vender, abrir turno = pos.create; fechar o próprio turno = pos.edit.
    ['POST /api/pos/v2/devices', ['pos.create']], ['POST /api/pos/v2/sales', ['pos.create']], ['POST /api/pos/v2/shifts', ['pos.create']],
    ['POST /api/pos/v2/shifts/:id/close', ['pos.edit']], ['POST /api/pos/registers/:id/close', ['pos.edit']],
  ] as const)('%s exige %j (fragmento f5-* ou inventário herdado)', (route, expected) => {
    expect(checks(route)).toEqual(expected);
  });

  it('a configuração e as aprovações do PDV são da empresa inteira (escopo empresa: "só os seus" → 403 ACCESS_OWN_ONLY)', () => {
    for (const route of ['POST /api/pos/v2/terminals', 'PATCH /api/pos/v2/terminals/:id', 'POST /api/pos/v2/shifts/:id/reopen', 'POST /api/pos/v2/shifts/:id/force-close',
      'POST /api/pos/v2/shifts/:id/accept-divergence', 'POST /api/pos/v2/devices/:id/deactivate']) expect(F5_OWN_SCOPE[route], route).toBe('empresa');
    // Venda e turno do PDV: dono = quem abriu o turno (ADR-0008 H13).
    for (const route of ['GET /api/pos/v2/sales', 'GET /api/pos/v2/sales/:id', 'POST /api/pos/v2/sales/:id/cancel', 'GET /api/pos/v2/shifts/:id',
      'GET /api/pos/v2/shifts/current', 'GET /api/pos/v2/offline-sales']) expect(F5_OWN_SCOPE[route], route).toBe('dono');
  });

  it('recortes: quem não deve nunca passa do portão', () => {
    const passes = (key: PresetProfileKey, route: string) => expectedFor(key, route).allowed;
    const approvals = profileRoutes.filter((route) => checksOf(route).some(([resource, action]) => resource === 'purchases' && action === 'approve'));
    expect(approvals).toEqual(expect.arrayContaining(['POST /api/purchases/orders/:id/approve', 'POST /api/purchases/orders/:id/reject', 'POST /api/purchases/returns']));
    for (const key of ['comprador', 'estoquista'] as const) for (const route of approvals) expect(passes(key, route), `${key} ${route}`).toBe(false);
    // Técnico não abre, não cancela nem fatura OS; não mexe em compras nem configura nada.
    for (const route of ['POST /api/service-orders', 'POST /api/service-orders/:id/cancel', 'POST /api/service-orders/:id/billing', 'PUT /api/service-orders/settings',
      'POST /api/purchases/orders', 'POST /api/inventory/v2/movements']) expect(passes('tecnico', route), route).toBe(false);
    // Caixa e vendedor não cancelam venda, não estornam pendência, não reabrem/forçam/aceitam e não configuram o PDV.
    for (const key of ['operador_caixa', 'vendedor'] as const) {
      for (const route of profileRoutes.filter((item) => item.includes('/api/pos/v2/') && checksOf(item).every(([, action]) => action === 'delete' || action === 'approve'))) {
        expect(passes(key, route), `${key} ${route}`).toBe(false);
      }
    }
    // Contador e somente leitura nunca escrevem na F5; a atendente escreve na agenda (marca, remarca e cancela) e, desde a
    // FIX-PEND-89, edita as OS para agendá-las (agendar exige editar a OS e criar na agenda) — sem abrir, cancelar nem faturar.
    const writes = (key: PresetProfileKey) => profileRoutes.filter((route) => passes(key, route) && !checksOf(route).every(([, action]) => action === 'view'));
    expect(writes('contador')).toEqual([]);
    expect(writes('somente_leitura')).toEqual([]);
    const attendantWrites = writes('atendente').filter((route) => !/ \/api\/appointments(\/|$)/u.test(route));
    expect(attendantWrites).toContain('POST /api/service-orders/:id/schedule');
    expect(attendantWrites.filter((route) => !checksOf(route).every(([resource, action]) =>
      (resource === 'service_orders' && (action === 'view' || action === 'edit')) || (resource === 'calendar' && action === 'create')))).toEqual([]);
    for (const route of ['POST /api/service-orders', 'POST /api/service-orders/:id/cancel', 'POST /api/service-orders/:id/billing']) {
      expect(passes('atendente', route), `atendente ${route}`).toBe(false);
    }
    // O financeiro fatura a OS (aprovar) e aprova compra, sem abrir OS nem criar pedido.
    expect(passes('financeiro', 'POST /api/service-orders/:id/billing')).toBe(true);
    expect(passes('financeiro', 'POST /api/purchases/orders/:id/approve')).toBe(true);
    expect(passes('financeiro', 'POST /api/service-orders')).toBe(false);
    expect(passes('financeiro', 'POST /api/purchases/orders')).toBe(false);
  });

  it('gravar a matriz (H2_MATRIZ_MD)', async () => {
    const target = process.env.H2_MATRIZ_MD;
    if (!target) return;
    const header = ['Rota', 'Escopo "só os seus"', ...PRESET_PROFILE_KEYS.map((key) => PROFILE_LABELS[key])];
    const lines = [
      '# F5-H2 — Matriz de acesso da F5 (perfil × rota × resultado)', '',
      'Gerada por `backend/tests/f5-matriz-de-acesso.test.ts` (H2_MATRIZ_MD). Rotas dos fragmentos `f5-*`; esperado pelos `checks` contra os perfis prontos.',
      'Célula: `403` = 403 ACCESS_* antes do corpo (também com corpo `[]` e consulta inválida); `200` = passa do portão; `200 só os seus` = passa e a rota filtra',
      'pelo dono (registro alheio → 404) ou recusa o dado da empresa inteira (403 ACCESS_OWN_ONLY).', '',
      `Rotas: ${profileRoutes.length}. Perfis: ${PRESET_PROFILE_KEYS.length}. Células: ${profileRoutes.length * PRESET_PROFILE_KEYS.length}.`, '',
      `| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`,
    ];
    for (const route of profileRoutes) {
      const cells = PRESET_PROFILE_KEYS.map((key) => {
        const seen = matrix.get(key)?.observed.get(route);
        if (!seen) return 'sem sonda';
        const expected = expectedFor(key, route);
        const ok = expected.allowed ? !isAccessDenied(seen) || (expected.ownOnly && seen.code === 'ACCESS_OWN_ONLY') : isAccessDenied(seen);
        if (ok && expected.allowed && seen.code === 'ACCESS_OWN_ONLY') return '403 ACCESS_OWN_ONLY (empresa inteira)';
        return ok ? expected.label : `**DIVERGE** (esperado ${expected.label}, veio ${seen.status} ${seen.code})`;
      });
      lines.push(`| \`${route}\` | ${F5_OWN_SCOPE[route] ?? '—'} | ${cells.join(' | ')} |`);
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${lines.join('\n')}\n`, 'utf8');
  });
});

/*
 * Leitores determinísticos: todo `ORDER BY` dos repositórios da F5 termina em `id` (ou `<alias>.id`). Os que não terminam são
 * totais por uma chave única e ficam listados aqui com o motivo; um `ORDER BY` novo sem `id` e fora da lista → falha.
 */
const SRC = fileURLToPath(new URL('../api/src/', import.meta.url));
const F5_SOURCE_DIRS = ['inventory', 'purchases', 'pos', 'service-orders', 'appointments', 'card-reconciliation'];

/** `arquivo|cláusula normalizada` → por que a ordem já é total. */
const GROUPED = 'GROUP BY/DISTINCT pela mesma chave: uma linha por chave';
const BALANCE_KEY = 'inventory_location_balances_key UNIQUE NULLS NOT DISTINCT (tenant, empresa, location_id, product_id, lot_id)';
const TOTAL_BY_UNIQUE_KEY: Readonly<Record<string, string>> = {
  'inventory/analytics/analytics.repository.ts|b.product_id': GROUPED,
  'inventory/analytics/analytics.repository.ts|s.product_id': 'uma linha por produto (s = produtos distintos do recorte)',
  'inventory/analytics/analytics.repository.ts|1, 2': `${GROUPED} (product_id, conversion_factor)`,
  'inventory/counts/count.repository.ts|q.key': `${GROUPED} (chave da consulta)`,
  'inventory/counts/count.repository.ts|tm.role': 'subconsulta LIMIT 1 que devolve o próprio papel: empate devolve o mesmo valor',
  'inventory/counts/count.repository.ts|bum.business_unit_id::text': 'string_agg das unidades de um vínculo: unidade única por vínculo',
  'inventory/counts/count.repository.ts|1, 2 NULLS FIRST': 'um vínculo ativo por pessoa e empresa (user_id, papel); UNION só de quem não tem vínculo na empresa',
  'inventory/ledger/stock-ledger.repository.ts|product_id': 'inventory_item_stock: uma linha por (tenant, empresa, product_id)',
  'inventory/ledger/stock-ledger.repository.ts|business_unit_id, product_id': 'inventory_stock_balances: uma linha por (tenant, empresa, business_unit_id, product_id)',
  'inventory/ledger/stock-ledger.repository.ts|b.location_id, b.product_id, b.lot_id NULLS FIRST': BALANCE_KEY,
  'inventory/ledger/stock-ledger.repository.ts|product_name, b.product_id, loc.code, b.location_id, l.expires_on NULLS LAST, b.lot_id NULLS FIRST': BALANCE_KEY,
  'inventory/ledger/stock-reconciliation.job.ts|product_id': 'inventory_item_stock (uma linha por produto) e GROUP BY product_id',
  'inventory/ledger/stock-reconciliation.job.ts|business_unit_id, product_id': 'inventory_stock_balances: uma linha por (unidade, produto)',
  'inventory/ledger/stock-reconciliation.job.ts|b.location_id, b.product_id, b.lot_id NULLS FIRST': BALANCE_KEY,
  'inventory/lots/lot.repository.ts|l.expires_on NULLS LAST, l.code, l.id, loc.code, b.location_id': `lote é de um produto só: (lot_id, location_id) é único pela ${BALANCE_KEY}`,
  'inventory/lots/lot.repository.ts|1': `${GROUPED} (SELECT DISTINCT location_id)`,
  'inventory/reservations/reservation.repository.ts|product_id': 'inventory_item_stock: uma linha por produto (trava em ordem fixa)',
  'inventory/reservations/reservation.repository.ts|b.location_id, b.product_id, b.lot_id NULLS FIRST': BALANCE_KEY,
  'purchases/orders/order.repository.ts|o.status': `${GROUPED} (contadores por situação)`,
  'purchases/quotations/quotation.repository.ts|i.quotation_id, i.line_no': 'purchase_quotation_items_pkey (quotation_id, line_no)',
  'purchases/quotations/quotation.repository.ts|s.quotation_id, s.supplier_party_id': 'purchase_quotation_suppliers_scope_key UNIQUE (tenant, empresa, quotation_id, supplier_party_id)',
  'purchases/quotations/quotation.repository.ts|p.quotation_id, p.supplier_party_id, p.product_id': 'purchase_quotation_proposals_pkey (quotation_id, supplier_party_id, product_id)',
  'purchases/returns/return.repository.ts|l.receipt_line_id': `${GROUPED} (receipt_line_id)`,
  'pos/offline-sync/offline-sync.repository.ts|l.method': 'linhas de UM fechamento (closing_seq máximo do turno): uma por forma',
  'pos/pos.repository.ts|created_at, CASE action WHEN \'espelhar\' THEN 0 ELSE 1 END, sale_id': 'pos_sale_sales_sync_sale_action_key UNIQUE (tenant, empresa, sale_id, action)',
  'pos/shifts/shift.repository.ts|p.method': `${GROUPED} (forma de pagamento)`,
  'pos/shifts/shift.repository.ts|type': `${GROUPED} (tipo de movimento de caixa)`,
  'pos/tef/tef.repository.ts|t.status, t.method, (t.sale_id IS NOT NULL), (t.pending_operation IS NOT DISTINCT FROM \'cancelamento\')': `${GROUPED} (as quatro expressões)`,
  'service-orders/attachments/orphan-photos.job.ts|object_key': 'devolve só o conjunto das chaves (Set): a ordem não chega a quem lê',
  'service-orders/orders/order.repository.ts|1': 'UNION (sem ALL) de user_id: um por pessoa; devolve só o conjunto',
  'service-orders/orders/order.repository.ts|o.status': `${GROUPED} (contadores por situação)`,
  'appointments/appointment.repository.ts|1': 'só confere existência (`.length > 0`)',
  'card-reconciliation/card-reconciliation.repository.ts|s.created_at, s.id, p.payment_index': 'payment_index único por venda (row_number por sale_id, desempate por pay.id)',
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** Cláusulas `ORDER BY` do SQL (fora de comentário), até LIMIT/OFFSET/FOR UPDATE, fim do texto ou o `)` que fecha o nível. */
function orderByClauses(text: string): string[] {
  const code = text.split('\n').filter((line) => !/^\s*(\*|\/\/|\/\*)/u.test(line)).join('\n');
  const clauses: string[] = [];
  const pattern = /ORDER BY\s/gu;
  for (let match = pattern.exec(code); match; match = pattern.exec(code)) {
    let depth = 0;
    let end = match.index + match[0].length;
    for (; end < code.length; end += 1) {
      const char = code[end]!;
      if (char === '(') depth += 1;
      else if (char === ')') { if (depth === 0) break; depth -= 1; }
      // Fim do texto SQL, fim do comando ou interpolação (`${...}`: LIMIT/FOR UPDATE condicional).
      else if (char === '`' || char === ';' || (char === '$' && code[end + 1] === '{')) break;
      if (depth === 0 && /^\s(LIMIT|OFFSET|FOR (UPDATE|SHARE|KEY SHARE|NO KEY UPDATE))\b/u.test(code.slice(end, end + 20))) break;
    }
    clauses.push(code.slice(match.index + match[0].length, end).replace(/\s+/gu, ' ').trim());
  }
  return clauses;
}

describe('F5-H2: leitores determinísticos (ORDER BY total)', () => {
  it('todo ORDER BY dos repositórios da F5 termina em id ou é total por chave única declarada', () => {
    const problems: string[] = [];
    let total = 0;
    for (const dir of F5_SOURCE_DIRS) {
      for (const file of sourceFiles(join(SRC, dir))) {
        const rel = relative(SRC, file).replace(/\\/gu, '/');
        for (const clause of orderByClauses(readFileSync(file, 'utf8'))) {
          total += 1;
          const last = clause.split(',').at(-1)!.trim().replace(/\s+(ASC|DESC)$/iu, '').replace(/\s+NULLS (FIRST|LAST)$/iu, '').trim();
          if (/^([a-z_]+\.)?id$/u.test(last)) continue;
          if (`${rel}|${clause}` in TOTAL_BY_UNIQUE_KEY) continue;
          problems.push(`${rel}|${clause}`);
        }
      }
    }
    expect(total).toBeGreaterThan(100);
    expect(problems).toEqual([]);
    // Nenhuma exceção sobrando (a lista não guarda cláusula que não existe mais).
    const present = new Set<string>();
    for (const dir of F5_SOURCE_DIRS) for (const file of sourceFiles(join(SRC, dir))) {
      const rel = relative(SRC, file).replace(/\\/gu, '/');
      for (const clause of orderByClauses(readFileSync(file, 'utf8'))) present.add(`${rel}|${clause}`);
    }
    expect(Object.keys(TOTAL_BY_UNIQUE_KEY).filter((key) => !present.has(key))).toEqual([]);
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});
