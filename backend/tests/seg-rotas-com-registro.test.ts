import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { buildTestApp } from './helpers/app.js';
import { RECORDS, WITHOUT_RECORD, recordPrefix } from './helpers/rotas-com-registro.js';

/** Toda rota registrada com identificador no caminho diz de que tabela ele sai (e entra no teste com banco) ou por que não é registro. */
let context: Awaited<ReturnType<typeof buildTestApp>>;
let routes: string[] = [];
beforeAll(async () => {
  context = await buildTestApp();
  routes = context.app.routePolicyInventory.filter((route) => route.path.startsWith('/api/') && route.path.includes(':') && !['HEAD', 'OPTIONS'].includes(route.method)).map((route) => `${route.method} ${route.path}`);
});
afterAll(async () => { await context.close(); });

/** Quem entra por outra porta que não o perfil da empresa: a decisão da rota já diz o motivo. */
const byProfile = (route: string) => ['profile', 'member', 'role'].includes(ROUTE_ACCESS_INVENTORY[route]?.kind ?? 'profile');

describe('rotas com identificador', () => {
  it('a lista sai do registro do servidor e nenhuma fica sem tabela ou sem motivo', () => {
    expect(routes.length).toBeGreaterThan(500);
    const unknown = routes.filter(byProfile).filter((route) => {
      const prefix = recordPrefix(route.split(' ')[1]!);
      return !(prefix in RECORDS) && !(prefix in WITHOUT_RECORD) && !/recurso movido/u.test(JSON.stringify(ROUTE_ACCESS_INVENTORY[route]));
    });
    expect(unknown, 'rota com identificador: diga a tabela em RECORDS ou o motivo em WITHOUT_RECORD').toEqual([]);
  });

  it('nenhuma linha do mapa sobra, e toda exceção tem motivo escrito', () => {
    const used = new Set(routes.map((route) => recordPrefix(route.split(' ')[1]!)));
    expect([...Object.keys(RECORDS), ...Object.keys(WITHOUT_RECORD)].filter((prefix) => !used.has(prefix))).toEqual([]);
    for (const [prefix, reason] of Object.entries(WITHOUT_RECORD)) expect(reason.length, prefix).toBeGreaterThan(8);
  });
});
