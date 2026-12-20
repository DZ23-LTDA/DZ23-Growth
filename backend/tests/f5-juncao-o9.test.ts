import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { F5_OWN_SCOPE } from '../api/src/access-control/route-inventory/f5-own-scope.js';
import { buildTestApp } from './helpers/app.js';

/*
 * Junção da onda 9 da F5 (L1 corte do legado, H3 início, busca, missões, atalhos e alertas), sem banco:
 *   - H3: a visão do caixa (`GET /api/pos/v2/overview`) registrada pelo app real depois da venda offline (D6), com o fragmento
 *     f5-pdv-visao no fim de ROUTE_ACCESS_FRAGMENTS, "só os seus" pelo dono do turno, a opção do app de teste com leitor falso
 *     neutro, o teste da rota sem registro à mão e o caminho no OpenAPI guardado;
 *   - L1: a migração 20261213001200 na linha de base depois da H1; as missões contam a agenda tipada e o pedido de compra (não o
 *     JSON antigo `calendar`/`purchases`);
 *   - as integrações novas (L1 e H3) no job postgres-integration do ci.yml, uma vez cada.
 * As provas no Postgres real estão em f5-corte-legado, f5-h3 e onboarding-missions (integração).
 */
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
const src = (path: string) => read(new URL(`../api/src/${path}`, import.meta.url));
const test = (path: string) => read(new URL(`./${path}`, import.meta.url));

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

describe('junção F5 onda 9: visão do caixa (H3) no app real', () => {
  it('o fragmento f5-pdv-visao vem logo depois do da onda 6, com 1 rota negada pelo perfil antes do corpo', () => {
    // F5-R1: o fragmento f5-pdv-relatorio passou a fechar a lista; aqui vale a posição relativa da onda 9.
    const names = ROUTE_ACCESS_FRAGMENTS.map((fragment) => fragment.name);
    expect(names.indexOf('f5-pdv-visao')).toBe(names.indexOf('f5-os-faturamento') + 1);
    const fragment = ROUTE_ACCESS_FRAGMENTS.find((entry) => entry.name === 'f5-pdv-visao')!;
    expect(Object.keys(fragment.routes)).toEqual(['GET /api/pos/v2/overview']);
    const decision = fragment.routes['GET /api/pos/v2/overview']!;
    expect(decision.kind === 'profile' ? decision.probe : decision.kind).toBe('deny');
    expect(F5_OWN_SCOPE['GET /api/pos/v2/overview']).toBe('dono');
  });

  it('o app de teste (app.ts real) registra GET e HEAD /api/pos/v2/overview, e o leitor falso neutro responde zero', async () => {
    const context = await buildTestApp();
    closers.push(() => context.close());
    expect(context.app.hasRoute({ method: 'GET', url: '/api/pos/v2/overview' })).toBe(true);
    expect(context.app.hasRoute({ method: 'HEAD', url: '/api/pos/v2/overview' })).toBe(true);
  });

  it('app.ts: posOverview vem logo depois de serviceOrdersBilling em buildApp e o registro vem logo depois da venda offline (D6)', () => {
    const app = src('app.ts');
    const signature = app.slice(app.indexOf('export async function buildApp('), app.indexOf('): Promise<FastifyInstance> {'));
    const params = [...signature.matchAll(/^ {2}(\w+): \w+PluginDependencies = \{\},$/gmu)].map((match) => match[1]);
    // F5-R1: posReports passou a ser o último parâmetro; aqui vale a posição relativa da onda 9.
    expect(params.indexOf('posOverview')).toBe(params.indexOf('serviceOrdersBilling') + 1);
    expect(params.indexOf('serviceOrdersBilling')).toBeGreaterThan(-1);
    const at = (text: string) => {
      const index = app.indexOf(text);
      expect(index, text).toBeGreaterThan(-1);
      return index;
    };
    expect(at('await registerPosOverviewRoutes(app, posOverview);')).toBeGreaterThan(at('await registerPosSyncRoutes(app, posSync);'));
    expect(at('await registerPosOverviewRoutes(app, posOverview);')).toBeLessThan(at('await registerCardReconciliationRoutes(app, cardReconciliation);'));
  });

  it('app de teste: a opção posOverview com leitor falso neutro; o teste da rota usa a opção (sem registro à mão)', () => {
    const helper = test('helpers/app.ts');
    expect(helper).toContain('posOverview?: PosOverviewPluginDependencies;');
    expect(helper).toContain("reader: { read: async () => ({ openCount: 0, longOpenCount: 0, longOpen: [], offlinePendingCount: 0 }) },");
    expect(helper).toContain('...(options.posOverview ?? {}),');
    const endpoint = test('pos-overview.test.ts');
    expect(endpoint).not.toContain('registerPosOverviewRoutes');
    expect(endpoint).toContain('posOverview: {');
  });

  it('OpenAPI guardado com o caminho novo', () => {
    const openapi = JSON.parse(read(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url))) as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(openapi.paths['/api/pos/v2/overview'] ?? {})).toContain('get');
  });
});

describe('junção F5 onda 9: corte do legado (L1)', () => {
  it('a migração 20261213001200 na linha de base, logo depois da 001100 (H1)', () => {
    const baseline = test('baseline-schema.test.ts');
    const positions = ['20261213001100_f5_evento_contabil_estoque.sql', '20261213001200_f5_corte_legado.sql'].map((name) => baseline.indexOf(`'${name}'`));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect(positions[1]).toBeGreaterThan(positions[0]!);
  });

  it('missões: compromisso pela agenda tipada e compra pelo pedido de compra; o JSON antigo não conta mais', () => {
    const repository = src('onboarding-missions/missions.repository.ts');
    expect(repository).toContain('EXISTS (SELECT 1 FROM public.appointments ap');
    expect(repository).toContain('EXISTS (SELECT 1 FROM public.purchase_orders po');
    expect(repository).not.toContain("resource IN ('calendar', 'purchases')");
    expect(repository).not.toContain('real_records');
  });

  it('as integrações novas (L1 e H3) no job postgres-integration do ci.yml, uma vez cada', () => {
    const ci = read(new URL('../../.github/workflows/ci.yml', import.meta.url));
    const job = ci.slice(ci.indexOf('  postgres-integration:'));
    const run = job.split('\n').find((line) => line.includes('run: npm test -- --run'))!;
    for (const file of ['tests/f5-corte-legado.integration.test.ts', 'tests/f5-h3.integration.test.ts']) {
      expect(run.split(' ').filter((word) => word === file), file).toHaveLength(1);
    }
  });
});
