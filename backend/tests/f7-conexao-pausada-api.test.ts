import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { buildPublicApiTest } from './helpers/public-api-v1.js';

import type { PublicApiTest } from './helpers/public-api-v1.js';

/* F7-K2: a pausa na API v1, no app inteiro e sem banco. Dados SINTETICOS. */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let t: PublicApiTest;
beforeAll(async () => { t = await buildPublicApiTest(); });
afterAll(async () => { await t.close(); });

const contacts = (token: string) => t.call(token, 'GET', '/api/v1/contacts');

it('chave pausada nem lê (403) e volta com a mesma chave; a chave da vizinha não para', async () => {
  const [key, other] = [await t.key(), await t.key()];
  expect((await contacts(key.token)).status).toBe(200);
  t.oauth.paused.add(key.id);
  expect(await contacts(key.token)).toMatchObject({ status: 403, body: { code: 'OAUTH_CONNECTION_PAUSED', message: expect.stringContaining('pausada') } });
  expect((await contacts(other.token)).status).toBe(200);
  t.oauth.paused.clear();
  expect((await contacts(key.token)).status).toBe(200);
});

it('aplicativo pausado: 403, e não 401, para ele não jogar o token fora', async () => {
  const token = await t.appToken('dono-1', ['contacts:read']);
  expect((await contacts(token)).status).toBe(200);
  t.oauth.paused.add(t.oauth.state.grants.at(-1)!.id);
  expect(await contacts(token)).toMatchObject({ status: 403, body: { code: 'OAUTH_CONNECTION_PAUSED' } });
  t.oauth.paused.clear();
});

it('não conseguir ler a pausa é negar', async () => {
  const { token } = await t.key();
  const read = vi.spyOn(t.oauth, 'connectionPaused').mockRejectedValue(new Error('banco fora SINTETICO'));
  expect((await contacts(token)).status).toBe(503);
  read.mockRestore();
  expect((await contacts(token)).status).toBe(200);
});
