import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { byRecord, deny, filter, reason } from '../api/src/access-control/route-inventory/builders.js';
import { ROUTE_ACCESS_FRAGMENTS, mergeRouteAccessFragments } from '../api/src/access-control/route-inventory/index.js';

import type { RouteAccessDecision } from '../api/src/access-control/route-inventory/builders.js';
import type { RouteAccessFragment } from '../api/src/access-control/route-inventory/index.js';

/*
 * F2-A1: o inventário de rotas passa a receber as rotas novas por FRAGMENTO
 * (`route-inventory/f2-<area>.ts`), para que várias tarefas da F2 acrescentem rotas sem editar o
 * mesmo arquivo. Este teste prova que:
 *   (a) duas decisões para a mesma rota (fragmento × fragmento ou fragmento × base) lançam erro;
 *   (b) a parte herdada da F1 continua exatamente igual (mesmas 443 chaves, mesmas decisões);
 *   (c) cada fragmento tem nome único e bem formado.
 */
type InventoryBaseline = { count: number; sha256: string; keys: string[] };

async function readBaseline(): Promise<InventoryBaseline> {
  const raw = await readFile(join(process.cwd(), 'tests/fixtures/route-access-inventory-f1.json'), 'utf8');
  return JSON.parse(raw) as InventoryBaseline;
}

function canonicalHash(inventory: Readonly<Record<string, RouteAccessDecision>>, keys: readonly string[]): string {
  const canonical = JSON.stringify([...keys].sort().map((key) => [key, inventory[key]]));
  return createHash('sha256').update(canonical).digest('hex');
}

const fragment = (name: string, routes: Record<string, RouteAccessDecision>): RouteAccessFragment => ({ name, routes });

describe('F2-A1: construtores de decisão compartilhados', () => {
  it('produzem as mesmas formas que o inventário da F1 usava', () => {
    expect(deny([['customers', 'view']])).toEqual({ kind: 'profile', checks: [['customers', 'view']], probe: 'deny' });
    expect('note' in deny([['customers', 'view']])).toBe(false);
    expect(deny([['customers', 'view']], 'nota')).toEqual({ kind: 'profile', checks: [['customers', 'view']], probe: 'deny', note: 'nota' });
    expect(filter([['customers', 'view']], 'filtra')).toEqual({ kind: 'profile', checks: [['customers', 'view']], probe: 'filter', note: 'filtra' });
    expect(byRecord([['customers', 'edit']], 'registro')).toEqual({ kind: 'profile', checks: [['customers', 'edit']], probe: 'record', note: 'registro' });
    expect(reason('public', 'Sem sessão: página pública.')).toEqual({ kind: 'public', reason: 'Sem sessão: página pública.' });
  });
});

describe('F2-A1: mesclagem de fragmentos', () => {
  it('(a) a mesma rota em dois fragmentos lança ROUTE_ACCESS_DUPLICATE com a chave', () => {
    const one = fragment('f2-um', { 'GET /api/x': deny([['customers', 'view']]) });
    const two = fragment('f2-dois', { 'GET /api/x': deny([['customers', 'view']]) });
    expect(() => mergeRouteAccessFragments({}, [one, two])).toThrow('ROUTE_ACCESS_DUPLICATE: GET /api/x');
  });

  it('(a) um fragmento que repete rota da base também lança', () => {
    const base = { 'GET /api/x': deny([['customers', 'view']]) };
    const clash = fragment('f2-um', { 'GET /api/x': filter([['customers', 'view']], 'outra decisão') });
    expect(() => mergeRouteAccessFragments(base, [clash])).toThrow('ROUTE_ACCESS_DUPLICATE: GET /api/x');
  });

  it('(c) dois fragmentos com o mesmo nome lançam, mesmo sem rota repetida', () => {
    const one = fragment('f2-um', { 'GET /api/x': deny([['customers', 'view']]) });
    const two = fragment('f2-um', { 'GET /api/y': deny([['customers', 'view']]) });
    expect(() => mergeRouteAccessFragments({}, [one, two])).toThrow('ROUTE_ACCESS_DUPLICATE_FRAGMENT: f2-um');
  });

  it('acrescenta as rotas dos fragmentos sem alterar a base recebida', () => {
    const base = { 'GET /api/a': deny([['customers', 'view']]) };
    const merged = mergeRouteAccessFragments(base, [
      fragment('f2-um', { 'GET /api/b': filter([['customers', 'view']], 'lista filtrada') }),
      fragment('f2-dois', { 'POST /api/c': reason('member', 'Todo membro ativo: não é dado de negócio.') }),
    ]);
    expect(Object.keys(merged).sort()).toEqual(['GET /api/a', 'GET /api/b', 'POST /api/c']);
    expect(merged['GET /api/b']).toEqual({ kind: 'profile', checks: [['customers', 'view']], probe: 'filter', note: 'lista filtrada' });
    expect(Object.keys(base)).toEqual(['GET /api/a']);
  });
});

describe('F2-A1: inventário final = herança da F1 + fragmentos', () => {
  it('(b) a parte herdada da F1 é idêntica à linha de base (443 chaves, mesmas decisões)', async () => {
    const baseline = await readBaseline();
    expect(baseline.count).toBe(443);
    expect(baseline.keys).toHaveLength(baseline.count);

    const fragmentKeys = new Set(ROUTE_ACCESS_FRAGMENTS.flatMap((item) => Object.keys(item.routes)));
    const inherited = Object.keys(ROUTE_ACCESS_INVENTORY).filter((key) => !fragmentKeys.has(key)).sort();
    expect(inherited).toEqual([...baseline.keys].sort());
    expect(canonicalHash(ROUTE_ACCESS_INVENTORY, inherited)).toBe(baseline.sha256);
  });

  it('(b) toda rota de fragmento está no inventário final com a mesma decisão e nada mais foi acrescentado', async () => {
    const baseline = await readBaseline();
    for (const item of ROUTE_ACCESS_FRAGMENTS) {
      for (const [key, decision] of Object.entries(item.routes)) {
        expect(baseline.keys, `${item.name} redeclara rota herdada`).not.toContain(key);
        expect(ROUTE_ACCESS_INVENTORY[key], `${item.name}: ${key}`).toEqual(decision);
      }
    }
    const expectedCount = baseline.count + ROUTE_ACCESS_FRAGMENTS.reduce((total, item) => total + Object.keys(item.routes).length, 0);
    expect(Object.keys(ROUTE_ACCESS_INVENTORY)).toHaveLength(expectedCount);
    expect(Object.isFrozen(ROUTE_ACCESS_INVENTORY)).toBe(true);
  });

  it('(c) cada fragmento tem nome único no formato f<fase>-<area> e só chaves "MÉTODO /api/..." (e os endereços públicos do OAuth, F7-B3)', () => {
    const names = ROUTE_ACCESS_FRAGMENTS.map((item) => item.name);
    expect(new Set(names).size).toBe(names.length);
    for (const item of ROUTE_ACCESS_FRAGMENTS) {
      expect(item.name).toMatch(/^f\d+-[a-z][a-z0-9-]*$/u);
      for (const key of Object.keys(item.routes)) expect(key, item.name).toMatch(/^(GET|POST|PUT|PATCH|DELETE) \/(?:api|oauth|\.well-known)\//u);
    }
  });
});
