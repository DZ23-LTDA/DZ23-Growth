import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { HttpMethod } from './helpers/access-members.js';

/*
 * Administração do DZ23, por HTTP: TODA rota /api/platform registrada responde 401 sem entrada e 403 à dona e à administradora de uma empresa,
 * antes de ler o pedido ou o banco. A lista vem do próprio servidor: rota nova entra sozinha.
 */
describe('administração do DZ23: quem é de empresa não entra', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let rotas: Array<{ method: HttpMethod; url: string }>;
  beforeAll(async () => {
    context = await buildTestApp({}, accessTestMemberData());
    rotas = context.app.routePolicyInventory.filter((rota) => rota.path.startsWith('/api/platform') && !['HEAD', 'OPTIONS'].includes(rota.method))
      .map((rota) => ({ method: rota.method as HttpMethod, url: rota.path.replace(':queue', 'relatorios').replace(/:[A-Za-z]+/gu, '5f0c9a52-5b0b-4d1c-9a53-0f3f3c6f2b11') }));
  });
  afterAll(async () => { await context?.close(); });

  it('a lista inclui as rotas do que parou', () => {
    expect(rotas.length).toBeGreaterThan(20);
    expect(rotas.filter((rota) => rota.url.startsWith('/api/platform/stopped')).map((rota) => rota.method).sort()).toEqual(['GET', 'POST']);
  });

  it('401 sem entrada, em toda rota', async () => {
    const saidas = await Promise.all(rotas.map(async (rota) => `${rota.method} ${rota.url} ${(await context.app.inject({ ...rota, ...(rota.method === 'GET' ? {} : { payload: {} }) })).statusCode}`));
    expect(saidas.filter((saida) => !saida.endsWith(' 401'))).toEqual([]);
  });

  it.each(['dono-1', 'admin-1'])('403 para %s de empresa, em toda rota', async (pessoa) => {
    const saidas = await Promise.all(rotas.map(async (rota) => `${rota.method} ${rota.url} ${(await sendAs(context.app, pessoa, { ...rota, ...(rota.method === 'GET' ? {} : { payload: {} }) })).statusCode}`));
    expect(saidas.filter((saida) => !saida.endsWith(' 403'))).toEqual([]);
  });
});
