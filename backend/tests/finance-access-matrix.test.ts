import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import {
  FINANCE_ACCESS_MATRIX, F3_ROUTES_OUTSIDE_FRAGMENTS, MATRIX_PROFILE_KEYS, PROFILE_LABELS, READ_LIKE_WRITES,
  effectiveAccessFor, expectedFor, inventoryF3Routes, ruleChecks,
} from './finance-access-matrix.rules.js';

import type { HttpMethod } from './helpers/access-members.js';
import type { MatrixProfileKey } from './finance-access-matrix.rules.js';

/*
 * F3-H2 (REQ-F3-047): matriz de acesso do financeiro, sem banco.
 *   1. Toda rota F3 do inventário (fragmentos `f3-*`) e toda rota registrada em /api/finance/* tem linha na matriz
 *      (rota F3 nova sem linha → falha); nenhuma linha sobra sem rota.
 *   2. A linha cita exatamente os recursos/ações do inventário (a matriz não diverge da documentação da rota).
 *   3. Portão real: para os 8 perfis prontos e os 3 personalizados (só conta X, só centro Comercial, financeiro sem
 *      aprovar), cada rota que a matriz nega responde 403 ACCESS_* e cada uma que ela permite NÃO responde 403
 *      ACCESS_* (passa para validação/registro). As rotas públicas não pedem sessão.
 *   4. Recortes do plano: contador lê e não escreve; somente leitura não vê lotes; financeiro sem aprovar não
 *      aprova lote nem renegocia; vendedor só os seus.
 * Com H2_MATRIZ_MD=<arquivo>, grava a matriz perfil × rota × resultado (evidencias/F03/H2/matriz.md).
 * Os escopos (conta, centro, "só os seus") com registro de verdade estão em finance-access-matrix.integration.test.ts.
 */
const uuid = '44444444-4444-4444-8444-444444444444';
const PARAM_VALUES: Record<string, string> = { provider: 'asaas', kind: 'pix', line: '1' };
const concreteUrl = (path: string): string => path.replace(/:([A-Za-z]+)/gu, (_match, name: string) => PARAM_VALUES[name] ?? uuid);

/** Por caminho e depois por método (a tabela agrupa as ações de cada recurso). */
const byPath = (a: string, b: string): number => {
  const [methodA, pathA] = a.split(' ') as [string, string];
  const [methodB, pathB] = b.split(' ') as [string, string];
  return pathA === pathB ? methodA.localeCompare(methodB) : pathA.localeCompare(pathB);
};
const matrixRoutes = Object.keys(FINANCE_ACCESS_MATRIX).sort(byPath);
const profileRoutes = matrixRoutes.filter((route) => FINANCE_ACCESS_MATRIX[route]!.rule !== 'public');
const publicRoutes = matrixRoutes.filter((route) => FINANCE_ACCESS_MATRIX[route]!.rule === 'public');

type Observed = { status: number; code: string };

async function probeAll() {
  // ~1.500 chamadas do mesmo membro: o limite por minuto do app de teste (300) não é o que se mede aqui.
  const context = await buildTestApp({ RATE_LIMIT_MAX: '100000' }, {
    billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(),
    ...accessTestMemberData(),
  });
  const observed = new Map<string, Observed>();
  let registered: string[];
  try {
    await context.app.ready();
    registered = [...new Set(context.app.routePolicyInventory.filter((route) => route.method !== 'HEAD' && route.method !== 'OPTIONS')
      .map((route) => `${route.method} ${route.path}`))];
    const forRequest = vi.spyOn(context.app.access, 'forRequest');
    for (const key of MATRIX_PROFILE_KEYS) {
      forRequest.mockResolvedValue(effectiveAccessFor(key));
      for (const route of profileRoutes) {
        const [method, path] = route.split(' ') as [HttpMethod, string];
        const response = await sendAs(context.app, 'admin-1', { method, url: concreteUrl(path), ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }) });
        observed.set(`${key}|${route}`, { status: response.statusCode, code: errorCode(response.body) ?? '' });
      }
    }
    // Lote 16 (DeepSeek BAIXO): o perfil falso sai antes das rotas públicas (elas rodam com o portão real).
    forRequest.mockRestore();
    // Rotas públicas: sem sessão nenhuma (token/assinatura falsos) — nunca 401 nem 403 do perfil.
    for (const route of publicRoutes) {
      const [method, path] = route.split(' ') as [HttpMethod, string];
      const response = await context.app.inject({ method, url: concreteUrl(path), ...(method === 'GET' ? {} : { payload: {} }) });
      observed.set(`publico|${route}`, { status: response.statusCode, code: errorCode(response.body) ?? '' });
    }
  } finally {
    await context.close();
  }
  return { observed, registered };
}

const isAccessDenied = (value: Observed): boolean => value.status === 403 && value.code.startsWith('ACCESS_');

function markdown(observed: Map<string, Observed>): string {
  const header = ['Rota', ...MATRIX_PROFILE_KEYS.map((key) => PROFILE_LABELS[key])];
  const lines = [
    '# F3-H2 — Matriz de acesso do financeiro (perfil × rota × resultado)',
    '',
    'Gerada por `backend/tests/finance-access-matrix.test.ts` (H2_MATRIZ_MD). Cada célula é o resultado esperado pela',
    'matriz (`finance-access-matrix.rules.ts`, tabela da A1 + visibilidade da B5) **e conferido no portão real**: `403` =',
    'o perfil recebe 403 ACCESS_* antes do corpo; `200` = passa do portão (o código final depende do corpo e do registro);',
    '"só os seus", "só conta X" e "só centro Comercial" = depois do portão o registro fora do escopo responde 404 (como',
    'inexistente) e a lista/total soma só o visível (`partial: true`). Os escopos com registro de verdade estão provados',
    'no Postgres em `matriz-postgres.md`.',
    '',
    `Rotas: ${matrixRoutes.length} (${profileRoutes.length} pelo perfil + ${publicRoutes.length} públicas). Perfis: ${MATRIX_PROFILE_KEYS.length}. `
      + `Células conferidas no portão: ${profileRoutes.length * MATRIX_PROFILE_KEYS.length}.`,
    '',
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
  ];
  for (const route of matrixRoutes) {
    const cells = MATRIX_PROFILE_KEYS.map((key) => {
      const expected = expectedFor(key, route);
      if (FINANCE_ACCESS_MATRIX[route]!.rule === 'public') return 'público';
      const seen = observed.get(`${key}|${route}`);
      const ok = seen && (expected.allowed ? !isAccessDenied(seen) : isAccessDenied(seen));
      return ok ? expected.label : `**DIVERGE** (esperado ${expected.label}, veio ${seen?.status} ${seen?.code})`;
    });
    lines.push(`| \`${route}\` | ${cells.join(' | ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

describe('F3-H2: matriz de acesso do financeiro', () => {
  it('toda rota F3 do inventário tem linha na matriz, nenhuma linha sobra, e a linha cita os mesmos recursos/ações', () => {
    const inventory = inventoryF3Routes();
    expect([...inventory.keys()].filter((route) => !FINANCE_ACCESS_MATRIX[route]), 'rota F3 sem linha na matriz').toEqual([]);
    const known = new Set([...inventory.keys(), ...F3_ROUTES_OUTSIDE_FRAGMENTS]);
    expect(matrixRoutes.filter((route) => !known.has(route)), 'linha da matriz sem rota F3 no inventário').toEqual([]);
    for (const route of F3_ROUTES_OUTSIDE_FRAGMENTS) expect(ROUTE_ACCESS_INVENTORY[route], route).toBeDefined();
    const problems: string[] = [];
    for (const route of matrixRoutes) {
      const decision = inventory.get(route)?.decision ?? ROUTE_ACCESS_INVENTORY[route]!;
      const row = FINANCE_ACCESS_MATRIX[route]!;
      if (row.rule === 'public') {
        if (decision.kind !== 'public') problems.push(`${route}: matriz diz pública, inventário diz ${decision.kind}`);
        continue;
      }
      if (decision.kind !== 'profile') {
        problems.push(`${route}: matriz pede perfil, inventário diz ${decision.kind}`);
        continue;
      }
      const documented = [...new Set(decision.checks.map(([resource, action]) => `${resource}.${action}`))].sort();
      if (JSON.stringify(documented) !== JSON.stringify(ruleChecks(row.rule))) problems.push(`${route}: inventário ${documented.join(',')} × matriz ${ruleChecks(row.rule).join(',')}`);
    }
    expect(problems).toEqual([]);
    expect(matrixRoutes.length).toBeGreaterThanOrEqual(120);
  });

  it('portão real: 11 perfis × rotas F3 — nega exatamente o que a matriz nega; públicas sem sessão; recortes do plano', async () => {
    const { observed, registered } = await probeAll();

    // Rota registrada em /api/finance/* sem linha na matriz (ex.: entrou num fragmento que não é f3-*) → falha. Fora: a rota
    // genérica de registro de workspace `/api/finance/:id` (F1, inventário herdado; o financeiro da F3 é o razão).
    const legacyWorkspace = new Set(['GET /api/finance/:id', 'PATCH /api/finance/:id', 'DELETE /api/finance/:id']);
    expect(registered.filter((route) => route.split(' ')[1]!.startsWith('/api/finance/') && !legacyWorkspace.has(route) && !FINANCE_ACCESS_MATRIX[route]), 'rota /api/finance sem linha').toEqual([]);
    expect(matrixRoutes.filter((route) => !registered.includes(route)), 'linha da matriz sem rota registrada').toEqual([]);

    const problems: string[] = [];
    // F7-B1: sem versão em memória; aqui não há banco, e a LEITURA que chega a ele prova que passou do portão (o resultado é da integração).
    // Só vale para o perfil que a matriz permite. A escrita não entra: o corpo vazio daqui tem de parar em 400, antes do banco.
    const databaseReads = new Set([...inventoryF3Routes()].filter(([route, entry]) => entry.fragment === 'f7-saida-mensagens' && route.startsWith('GET ')).map(([route]) => route));
    for (const key of MATRIX_PROFILE_KEYS) {
      for (const route of profileRoutes) {
        const expected = expectedFor(key, route);
        const seen = observed.get(`${key}|${route}`)!;
        if (expected.allowed && isAccessDenied(seen)) problems.push(`${key} ${route}: matriz permite, portão negou ${seen.status} ${seen.code}`);
        if (!expected.allowed && !isAccessDenied(seen)) problems.push(`${key} ${route}: matriz nega, portão deixou passar ${seen.status} ${seen.code}`);
        const reachedDatabase = expected.allowed && databaseReads.has(route) && seen.code === 'ECONNREFUSED';
        if (seen.status >= 500 && seen.status !== 503 && !reachedDatabase) problems.push(`${key} ${route}: ${seen.status} ${seen.code}`);
      }
    }
    for (const route of publicRoutes) {
      const seen = observed.get(`publico|${route}`)!;
      if (seen.status === 401 || isAccessDenied(seen) || (seen.status >= 500 && seen.status !== 503)) problems.push(`público ${route}: ${seen.status} ${seen.code}`);
    }
    expect(problems).toEqual([]);

    const denied = (key: MatrixProfileKey, route: string) => isAccessDenied(observed.get(`${key}|${route}`)!);
    // Contador lê e não escreve (a reconsulta da cobrança é leitura na A1).
    const contadorWrites = profileRoutes.filter((route) => !route.startsWith('GET ') && !READ_LIKE_WRITES.includes(route));
    expect(contadorWrites.filter((route) => !denied('contador', route)), 'contador escreveu').toEqual([]);
    for (const route of ['GET /api/finance/titles', 'GET /api/finance/balances', 'GET /api/finance/cash-flow', 'GET /api/finance/dre', 'GET /api/finance/reconciliation',
      'GET /api/finance/payment-batches', 'GET /api/finance/charges', 'GET /api/finance/bank-transactions', 'GET /api/finance/dunning/messages']) {
      expect(denied('contador', route), `contador lê ${route}`).toBe(false);
    }
    // Somente leitura não vê lotes (nem DDA, nem alçadas) e não escreve.
    const batches = profileRoutes.filter((route) => route.includes('/payment-batches') || route.includes('/dda') || route.includes('/approval-policies'));
    expect(batches.filter((route) => !denied('somente_leitura', route)), 'somente leitura viu lote').toEqual([]);
    expect(profileRoutes.filter((route) => !route.startsWith('GET ') && !READ_LIKE_WRITES.includes(route) && !denied('somente_leitura', route)), 'somente leitura escreveu').toEqual([]);
    // Financeiro sem aprovar: não aprova/recusa lote, não renegocia, não estorna baixa nem transferência, não desfaz conciliação.
    for (const route of ['POST /api/finance/payment-batches/:id/approve', 'POST /api/finance/payment-batches/:id/reject', 'POST /api/finance/renegotiations',
      'POST /api/finance/settlements/:id/reverse', 'POST /api/finance/transfers/:id/reverse', 'POST /api/finance/reconciliations/:id/undo']) {
      expect(denied('financeiro_sem_approve', route), route).toBe(true);
      expect(denied('financeiro', route), route).toBe(false);
    }
    // Vendedor: passa do portão só para ver os próprios títulos/cobranças; DRE, fluxo, saldo, conciliação e lote → 403.
    expect(expectedFor('vendedor', 'GET /api/finance/titles').label).toBe('200 só os seus');
    expect(expectedFor('vendedor', 'GET /api/finance/charges').label).toBe('200 só os seus');
    for (const route of ['GET /api/finance/dre', 'GET /api/finance/balances', 'GET /api/finance/cash-flow', 'GET /api/finance/reconciliation', 'GET /api/finance/payment-batches',
      'POST /api/finance/installments/:id/settle', 'POST /api/finance/settlements/:id/reverse']) {
      expect(denied('vendedor', route), `vendedor ${route}`).toBe(true);
    }

    const target = process.env.H2_MATRIZ_MD;
    if (target) {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, markdown(observed), 'utf8');
    }
  }, 180_000);
});
