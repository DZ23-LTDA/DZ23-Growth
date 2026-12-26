import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { MemoryRateWindowStore, SharedRateLimiter } from '../api/src/public-api/v1/rate-limit.js';
import { callOf, logPublicApiCall } from '../api/src/public-api/v1/request-log.js';
import { COMPANY_A, COMPANY_B, buildPublicApiTest, presetAccess } from './helpers/public-api-v1.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { InMemoryDeveloperApiKeyRepository } from '../api/src/developer/in-memory-developer-api-key.repository.js';
import type { PublicApiTest } from './helpers/public-api-v1.js';

/*
 * F7-C2 (REQ-F7-030, 032, 033, 034 e 038; R-F7-02, 13, 44, 60 e 63): quem entra na API v1, no app inteiro e sem banco. O mesmo caminho com
 * Postgres, RLS e Redis de verdade está em f7-api-v1.integration.test.ts. Dados SINTETICOS.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let t: PublicApiTest;
beforeAll(async () => { t = await buildPublicApiTest({ limits: { perCredential: 1_000, perCompany: 100_000, writesPerCredential: 1_000, failuresPerAddress: 1_000 } }); });
afterAll(async () => { await t.close(); });
afterEach(() => {
  t.people['vendedor-1'] = presetAccess('vendedor-1');
  t.oauth.situation = () => ({ company: 'active', account: 'active' });
  t.modules.enable({ ...COMPANY_A, actorId: 'x' } as never, 'inventory');
});

const contacts = '/api/v1/contacts';
const get = (token: string | null, url = contacts, headers?: Record<string, string>) => t.call(token, 'GET', url, undefined, headers);
const auditOf = async (keyId: string) => {
  const repository = await (t.app.developerApiKeys as unknown as { repo(): Promise<InMemoryDeveloperApiKeyRepository> }).repo();
  return repository.audit.filter((event) => event.apiKeyId === keyId).map(({ action, reasonCode }) => (reasonCode ? `${action} ${reasonCode}` : action));
};

describe('F7-C2: credencial', () => {
  it('sem credencial, inventada, revogada e vencida: 401 com o motivo e o que fazer', async () => {
    expect(await get(null)).toMatchObject({ status: 401, body: { code: 'PUBLIC_API_CREDENTIAL_REQUIRED' } });
    expect(await get('dz23_live_SINTETICA-que-nao-existe')).toMatchObject({ status: 401, body: { code: 'PUBLIC_API_KEY_INVALID' } });
    const revoked = await t.key();
    await t.app.developerApiKeys.revoke({ ...COMPANY_A, id: revoked.id, actorId: 'dono-1', requestId: 'r' });
    expect(await get(revoked.token)).toMatchObject({ status: 401, body: { code: 'PUBLIC_API_KEY_REVOKED' } });
    const expired = await t.key('dono-1', { expiresAt: new Date(Date.now() - 1_000) });
    expect(await get(expired.token)).toMatchObject({ status: 401, body: { code: 'PUBLIC_API_KEY_EXPIRED' } });
    const elsewhere = await t.key('dono-1', { ipAllowlist: ['203.0.113.7'] });
    expect(await get(elsewhere.token)).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_KEY_ADDRESS_DENIED' } });
  });

  it('o erro tem sempre code, message e request_id, e mais nada', async () => {
    const { token } = await t.key();
    for (const answer of [await get(null), await get(token, '/api/v1/nao-existe'), await get(null, '/api/v1/nao-existe'), await get(token, `${contacts}?inventado=1`), await t.call(token, 'DELETE', contacts), await get(token, `${contacts}/nao-e-uuid`)]) {
      expect(Object.keys(answer.body).sort(), answer.text).toEqual(['code', 'message', 'request_id']);
      expect(answer.body.code).toMatch(/^PUBLIC_API_/u);
      expect(answer.body.message).not.toMatch(/\b(?:invalid|required|not|the)\b/iu);
    }
    expect((await get(token, '/api/v1/nao-existe')).body.code).toBe('PUBLIC_API_ROUTE_NOT_FOUND');
  });

  it('a chave não serve na tela, e na API não é sessão: nada que peça uma pessoa aceita a chave nem o token', async () => {
    const { token } = await t.key();
    const app = await t.appToken('dono-1', ['contacts:read']);
    for (const credential of [token, app]) {
      expect((await get(credential, '/api/parties')).status).toBe(401);
      expect((await t.call(credential, 'POST', '/api/developer/test-company', { confirm: 'empresa de teste' })).status).toBe(401);
    }
  });

  it('a permissão que a chave não tem é 403, mesmo para o dono; escrever exige também a de ler', async () => {
    const { token } = await t.key('dono-1', { permissions: ['products:read', 'contacts:write'] });
    expect(await get(token)).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_PERMISSION_MISSING' } });
    expect((await get(token, '/api/v1/products')).status).toBe(200);
    expect(await t.call(token, 'POST', contacts, { kind: 'pf', name: 'Ana SINTETICA' })).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_PERMISSION_MISSING' } });
  });

  it('token de aplicativo: o que foi autorizado entra; o resto é 403', async () => {
    const app = await t.appToken('dono-1', ['contacts:read']);
    expect((await get(app)).status).toBe(200);
    expect(await get(app, '/api/v1/products')).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_PERMISSION_MISSING' } });
    expect((await get('dz23_oat_SINTETICO-que-nao-existe')).status).toBe(401);
  });
});

describe('F7-C2: a chave vale pela pessoa que a criou, lida a cada chamada (R-F7-63)', () => {
  it('quem perdeu "vendas: ver" → 403 na chamada seguinte; devolvido, volta', async () => {
    const { token } = await t.key('vendedor-1');
    expect((await get(token, '/api/v1/sales')).status).toBe(200);
    const access = presetAccess('vendedor-1');
    t.people['vendedor-1'] = { ...access, grants: access.grants.filter(({ resource }) => resource !== 'sales') };
    expect(await get(token, '/api/v1/sales')).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_ACCESS_DENIED' } });
    t.people['vendedor-1'] = access;
    expect((await get(token, '/api/v1/sales')).status).toBe(200);
  });

  it('chave com todas as permissões não dá à pessoa o que o perfil não dá', async () => {
    const { token } = await t.key('contador-1');
    expect(await get(token, '/api/v1/sales')).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_ACCESS_DENIED' } });
    const reader = await t.key('leitura-1');
    expect((await get(reader.token)).status).toBe(200);
    expect((await t.call(reader.token, 'POST', contacts, { kind: 'pf', name: 'Ana SINTETICA' })).status).toBe(403);
  });

  it('sem criador gravado, ou com o criador fora da empresa: 403 que manda criar outra', async () => {
    const orphan = await t.key('alguem-que-saiu');
    const left = await get(orphan.token);
    expect(left).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_KEY_OWNER_LEFT' } });
    expect(left.body.message).toMatch(/criar uma chave nova/iu);
    const old = await t.key();
    const identify = t.app.developerApiKeys.identify.bind(t.app.developerApiKeys);
    const spy = vi.spyOn(t.app.developerApiKeys, 'identify').mockImplementation(async (token) => {
      const { createdBy: _none, ...record } = (await identify(token))!;
      return record;
    });
    const without = await get(old.token);
    spy.mockRestore();
    expect(without).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_KEY_WITHOUT_OWNER' } });
    expect(without.body.message).toMatch(/cri(?:e|ar) (?:outra|uma nova)/iu);
  });

  it('a consulta que a tela da D6 vai usar: quantas chaves ativas dependem da pessoa', async () => {
    const before = await t.app.developerApiKeys.countActiveByCreator(COMPANY_A, 'admin-1');
    const one = await t.key('admin-1');
    await t.key('admin-1');
    await t.key('admin-1', { expiresAt: new Date(Date.now() - 1) });
    await t.app.developerApiKeys.create({ ...COMPANY_B, actorId: 'admin-1', requestId: 'r', name: 'B', environment: 'production', permissions: ['contacts:read'], ipAllowlist: [] });
    expect(await t.app.developerApiKeys.countActiveByCreator(COMPANY_A, 'admin-1')).toBe(before + 2);
    await t.app.developerApiKeys.revoke({ ...COMPANY_A, id: one.id, actorId: 'dono-1', requestId: 'r' });
    expect(await t.app.developerApiKeys.countActiveByCreator(COMPANY_A, 'admin-1')).toBe(before + 1);
  });

  it('empresa ou conta suspensa bloqueia e a MESMA chave volta na reativação; encerrada bloqueia com outro código', async () => {
    const { token } = await t.key();
    for (const [situation, code] of [
      [{ company: 'suspended', account: 'active' }, 'PUBLIC_API_COMPANY_SUSPENDED'], [{ company: 'active', account: 'suspended' }, 'PUBLIC_API_COMPANY_SUSPENDED'],
    ] as const) {
      t.oauth.situation = () => situation as never;
      expect(await get(token), code).toMatchObject({ status: 403, body: { code } });
      t.oauth.situation = () => ({ company: 'active', account: 'active' });
      expect((await get(token)).status).toBe(200);
    }
  });

  it('não conseguir ler a pessoa é 503, nunca acesso', async () => {
    const { token } = await t.key();
    const spy = vi.spyOn(t.app.oauthServer.principals, 'personNow').mockRejectedValueOnce(new Error('banco fora'));
    const answer = await get(token);
    spy.mockRestore();
    expect(answer).toMatchObject({ status: 503, body: { code: 'PUBLIC_API_TEMPORARILY_UNAVAILABLE' } });
    expect(answer.headers['retry-after']).toBe('5');
    expect(answer.text).not.toContain('banco');
  });

  it('identificador de outra empresa no pedido: 404 igual ao inexistente', async () => {
    const { token } = await t.key();
    expect(await get(token, contacts, { 'x-company-id': COMPANY_B.companyId })).toMatchObject({ status: 404, body: { code: 'PUBLIC_API_NOT_FOUND' } });
  });
});

/*
 * As duas regras valem juntas:
 *   R-F7-67  quem gira a chave passa a responder por ela, e ela age com o acesso dessa pessoa;
 *   R-F7-75  só quem tem o segredo muda o que a chave pode. Outra pessoa recebe 409 e gira antes: aí o segredo novo e a responsabilidade são dela.
 */
describe('R-F7-67 e R-F7-75: quem gira a chave passa a responder por ela, e só quem tem o segredo muda o que ela pode', () => {
  /** Mexe nas configurações e vê contatos; não vê vendas nem cria contato. */
  const settingsOnly = () => {
    t.people['vendedor-1'] = { ...presetAccess('vendedor-1'), grants: [{ resource: 'settings', actions: ['view', 'edit'], ownOnly: false }, { resource: 'customers', actions: ['view'], ownOnly: false }] };
  };
  const createdByOf = async (id: string) => (await t.app.developerApiKeys.list(COMPANY_A)).find((record) => record.id === id)!.createdBy;
  const trail = () => {
    const seen: AuditEvent[] = [];
    const record = t.app.auditTrail.record.bind(t.app.auditTrail);
    const spy = vi.spyOn(t.app.auditTrail, 'record').mockImplementation(async (request, event) => { seen.push(event); await record(request, event); });
    return { spy, events: () => seen.filter(({ resource }) => resource === 'developer_api_keys') };
  };

  it('quem só mexe nas configurações gira a chave do dono: o segredo novo age com o acesso DELA, o antigo morre, e a trilha guarda quem respondia', async () => {
    const owner = await t.key('dono-1');
    expect((await get(owner.token, '/api/v1/sales')).status).toBe(200);
    settingsOnly();
    const { spy, events } = trail();
    const rotated = await t.session('vendedor-1', 'POST', `/api/developer/api-keys/${owner.id}/rotate`);
    spy.mockRestore();
    expect(rotated.status).toBe(200);
    expect(rotated.body.data).toMatchObject({ responsibleChanged: true, notice: expect.stringMatching(/você passou a ser responsável/iu) });
    const token = rotated.body.data.oneTimeToken as string;
    expect((await get(token)).status).toBe(200);
    expect(await get(token, '/api/v1/sales')).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_ACCESS_DENIED' } });
    expect((await t.call(token, 'POST', contacts, { kind: 'pf', name: 'Ana SINTETICA' })).status).toBe(403);
    expect(await get(owner.token)).toMatchObject({ status: 401, body: { code: 'PUBLIC_API_KEY_INVALID' } });
    expect(await createdByOf(owner.id)).toBe('vendedor-1');
    expect(events()).toEqual([expect.objectContaining({ action: 'api_key.responsible_changed', recordId: owner.id, before: { createdBy: 'dono-1' }, after: { createdBy: 'vendedor-1' } })]);
  });

  it('outra pessoa não muda as permissões sem girar a chave; reenviar a mesma lista, o nome, a validade ou ligar e desligar não troca o responsável', async () => {
    const owner = await t.key('dono-1', { permissions: ['contacts:read', 'sales:read'] });
    settingsOnly();
    const { spy, events } = trail();
    const url = `/api/developer/api-keys/${owner.id}`;
    for (const patch of [{ name: 'Outro nome SINTETICO' }, { ipAllowlist: [] }, { permissions: ['sales:read', 'contacts:read', 'sales:read'] }]) {
      const same = await t.session('vendedor-1', 'PATCH', url, patch);
      expect([same.status, same.body.data.responsibleChanged, same.body.data.notice], JSON.stringify(patch)).toEqual([200, false, undefined]);
    }
    for (let index = 0; index < 2; index += 1) expect((await t.session('vendedor-1', 'POST', `${url}/toggle`)).status).toBe(200);
    expect(await createdByOf(owner.id)).toBe('dono-1');
    expect((await get(owner.token, '/api/v1/sales')).status).toBe(200);
    const wider = { permissions: ['contacts:read', 'contacts:write', 'sales:read'] };
    const permissionsOf = async () => [...new Set((await t.app.developerApiKeys.list(COMPANY_A)).find((record) => record.id === owner.id)!.permissions)].sort();
    // Sem o segredo: recusa, e a chave do dono segue como estava.
    expect(await t.session('vendedor-1', 'PATCH', url, wider)).toMatchObject({ status: 409, body: { error: { code: 'DEVELOPER_API_KEY_ROTATE_REQUIRED' } } });
    expect([await createdByOf(owner.id), await permissionsOf(), events()]).toEqual(['dono-1', ['contacts:read', 'sales:read'], []]);
    expect((await get(owner.token, '/api/v1/sales')).status).toBe(200);
    // Gira: passa a responder pela chave, o segredo antigo morre, e aí muda o que ela pode, sem nova troca de responsável.
    const rotated = await t.session('vendedor-1', 'POST', `${url}/rotate`);
    expect(rotated.body.data).toMatchObject({ responsibleChanged: true, notice: expect.stringMatching(/acesso/iu) });
    const changed = await t.session('vendedor-1', 'PATCH', url, wider);
    spy.mockRestore();
    expect([changed.status, changed.body.data.responsibleChanged]).toEqual([200, false]);
    expect([await createdByOf(owner.id), await permissionsOf()]).toEqual(['vendedor-1', wider.permissions]);
    expect((await get(owner.token)).status).toBe(401);
    expect(await get(rotated.body.data.oneTimeToken as string, '/api/v1/sales')).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_ACCESS_DENIED' } });
    expect(events()).toHaveLength(1);
  });

  it('o próprio responsável gira sem aviso nem linha de troca; sem conseguir gravar a trilha, nada muda e nenhum segredo sai', async () => {
    const owner = await t.key('dono-1');
    const own = trail();
    const rotated = await t.session('dono-1', 'POST', `/api/developer/api-keys/${owner.id}/rotate`);
    own.spy.mockRestore();
    expect([rotated.body.data.responsibleChanged, rotated.body.data.notice, own.events()]).toEqual([false, undefined, []]);
    settingsOnly();
    const broken = vi.spyOn(t.app.auditTrail, 'record').mockRejectedValue(new Error('trilha fora'));
    const refused = await t.session('vendedor-1', 'POST', `/api/developer/api-keys/${owner.id}/rotate`);
    broken.mockRestore();
    expect([refused.status, JSON.stringify(refused.body).includes('dz23_live_')]).toEqual([503, false]);
    expect(await createdByOf(owner.id)).toBe('dono-1');
    expect((await get(rotated.body.data.oneTimeToken as string, '/api/v1/sales')).status).toBe(200);
  });

  it('sem quem grave a trilha, o serviço recusa trocar o responsável', async () => {
    const owner = await t.key('dono-1');
    await expect(t.app.developerApiKeys.rotate({ ...COMPANY_A, id: owner.id, actorId: 'admin-1', requestId: 'r' })).rejects.toThrow('DEVELOPER_API_KEY_RESPONSIBLE_AUDIT_REQUIRED');
    expect(await createdByOf(owner.id)).toBe('dono-1');
  });
});

describe('F7-C2: módulo e plano (R-F7-44)', () => {
  it('módulo desligado pela tela vale na chamada seguinte do mesmo processo; sem aviso, em até 15 s', async () => {
    const { token } = await t.key();
    expect((await get(token, '/api/v1/inventory/balances')).status).toBe(200);
    t.modules.disable({ ...COMPANY_A, actorId: 'x' } as never, 'inventory');
    // Mudou em outro processo: a memória curta ainda responde.
    expect((await get(token, '/api/v1/inventory/balances')).status).toBe(200);
    // Qualquer escrita de uma pessoa nesta empresa, neste processo, apaga a memória.
    expect((await t.session('dono-1', 'POST', '/api/finance/documents', t.titleBody('Título SINTETICO'))).status).toBe(201);
    expect(await get(token, '/api/v1/inventory/balances')).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_MODULE_DISABLED' } });
  });
});

describe('F7-C2: trilha da chave', () => {
  it('uso e recusa entram uma vez por minuto, com o código, sem endereço de rede', async () => {
    const { id, token } = await t.key('dono-1', { permissions: ['contacts:read'] });
    for (let index = 0; index < 3; index += 1) {
      await get(token);
      await get(token, '/api/v1/products');
    }
    const events = await auditOf(id);
    expect(events.filter((event) => event === 'key.authenticated')).toHaveLength(1);
    expect(events.filter((event) => event === 'key.denied PUBLIC_API_PERMISSION_MISSING')).toHaveLength(1);
  });
});

describe('F7-C2: limites no app', () => {
  it('a chamada devolve o saldo; a que passa do limite é 429 com a espera', async () => {
    const small = await buildPublicApiTest({ limits: { perCredential: 3, perCompany: 5, writesPerCredential: 1, failuresPerAddress: 2 } });
    try {
      const [one, two] = [await small.key(), await small.key()];
      const ask = (token: string, url = contacts) => small.call(token, 'GET', url);
      expect((await ask(one.token)).headers).toMatchObject({ 'ratelimit-limit': '3', 'ratelimit-remaining': '2' });
      // Pedido inválido também gasta: a conta é por chamada.
      expect((await ask(one.token, `${contacts}?inventado=1`)).status).toBe(400);
      expect((await ask(one.token)).status).toBe(200);
      const fourth = await ask(one.token);
      expect(fourth).toMatchObject({ status: 429, body: { code: 'PUBLIC_API_RATE_LIMITED' } });
      expect(Number(fourth.headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(fourth.headers['retry-after'])).toBeLessThanOrEqual(60);
      expect(fourth.headers['x-ratelimit-limit']).toBeUndefined();
      // A empresa (5) soma as chaves: 3 + 2.
      expect([(await ask(two.token)).status, (await ask(two.token)).status, (await ask(two.token)).status]).toEqual([200, 200, 429]);
      // Credencial inventada: 2 por endereço, depois 429. A boa, no mesmo endereço, segue a própria conta.
      expect([(await ask('dz23_live_a')).status, (await ask('dz23_live_b')).status, (await ask('dz23_live_c')).status]).toEqual([401, 401, 429]);
      expect((await ask(two.token)).body.code).toBe('PUBLIC_API_RATE_LIMITED');
    } finally {
      await small.close();
    }
  });

  it('a escrita tem o próprio limite, e a chave revogada não gasta a janela da empresa', async () => {
    const small = await buildPublicApiTest({ limits: { perCredential: 50, perCompany: 4, writesPerCredential: 1, failuresPerAddress: 1_000 } });
    try {
      const [good, bad] = [await small.key(), await small.key()];
      await small.app.developerApiKeys.revoke({ ...COMPANY_A, id: bad.id, actorId: 'dono-1', requestId: 'r' });
      for (let index = 0; index < 10; index += 1) expect((await small.call(bad.token, 'GET', contacts)).status).toBe(401);
      const create = () => small.call(good.token, 'POST', contacts, { kind: 'pf', name: 'Ana SINTETICA' });
      expect([(await create()).status, (await create()).status]).toEqual([201, 429]);
      expect((await small.call(good.token, 'GET', contacts)).status).toBe(200);
    } finally {
      await small.close();
    }
  });

  it('com o Redis fora, o app continua limitado (um terço, por processo)', async () => {
    const limiter = new SharedRateLimiter({ consume: async () => { throw new Error('redis fora'); } });
    const small = await buildPublicApiTest({ limiter, limits: { perCredential: 6 } });
    try {
      const { token } = await small.key();
      const statuses = [];
      for (let index = 0; index < 4; index += 1) statuses.push((await small.call(token, 'GET', contacts)).status);
      expect(statuses).toEqual([200, 200, 429, 429]);
    } finally {
      await small.close();
    }
  });
});

describe('F7-C2: empresa de teste (REQ-F7-038)', () => {
  it('chave de teste em empresa real → 403; marcada, a de teste entra e a de produção não', async () => {
    const own = await buildPublicApiTest({ limiter: new SharedRateLimiter(new MemoryRateWindowStore()) });
    try {
      const [test, live] = [await own.key('dono-1', { environment: 'sandbox' }), await own.key()];
      expect(test.token).toMatch(/^dz23_test_/u);
      expect(await own.call(test.token, 'GET', contacts)).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_TEST_KEY_ON_REAL_COMPANY' } });
      expect((await own.call(live.token, 'GET', contacts)).status).toBe(200);
      expect((await own.session('dono-1', 'GET', '/api/developer/test-company')).body.data).toEqual({ isTest: false });
      expect((await own.session('dono-1', 'POST', '/api/developer/test-company', {})).status).toBe(400);
      expect((await own.session('vendedor-1', 'POST', '/api/developer/test-company', { confirm: 'empresa de teste' })).status).toBe(403);
      expect((await own.session('dono-1', 'POST', '/api/developer/test-company', { confirm: 'empresa de teste' })).body.data).toEqual({ isTest: true, changed: true });
      expect((await own.session('dono-1', 'POST', '/api/developer/test-company', { confirm: 'empresa de teste' })).body.data).toEqual({ isTest: true, changed: false });
      expect((await own.call(test.token, 'GET', contacts)).status).toBe(200);
      expect(await own.call(live.token, 'GET', contacts)).toMatchObject({ status: 403, body: { code: 'PUBLIC_API_LIVE_KEY_ON_TEST_COMPANY' } });
      // R-F7-63: quem criou precisa ter acesso à empresa de teste.
      const outsider = await own.key('alguem-que-saiu', { environment: 'sandbox' });
      expect((await own.call(outsider.token, 'GET', contacts)).body.code).toBe('PUBLIC_API_KEY_OWNER_LEFT');
    } finally {
      await own.close();
    }
  });
});

describe('F7-C2: registro da chamada (REQ-F7-034; R-F7-46)', () => {
  const logged = (headers: Record<string, string>) => {
    const info = vi.fn();
    const request = {
      method: 'GET', url: '/api/v1/contacts/abc?q=52998224725', query: { q: '52998224725' }, body: { name: 'Maria SINTETICA' }, id: 'id-do-servidor', ip: '203.0.113.9', headers, routeOptions: { url: '/api/v1/contacts/:id' }, log: { info },
    } as unknown as FastifyRequest;
    Object.assign(callOf(request), { credentialRef: 'chave:1', tenantId: 't', companyId: 'c', errorCode: 'PUBLIC_API_NOT_FOUND' });
    logPublicApiCall(request, { statusCode: 404, elapsedTime: 12.4 } as FastifyReply);
    return info.mock.calls[0]![0] as Record<string, unknown>;
  };

  it('leva rota, credencial, empresa e resultado; nunca consulta, corpo, chave, endereço de rede nem pessoa', () => {
    const line = logged({ authorization: 'Bearer dz23_live_SINTETICA', 'idempotency-key': 'chave-secreta-1' });
    expect(line).toEqual({ event: 'public_api_call', version: 'v1', method: 'GET', route: '/api/v1/contacts/:id', statusCode: 404, durationMs: 12, requestId: 'id-do-servidor', credential: 'chave:1', tenantId: 't', companyId: 'c', errorCode: 'PUBLIC_API_NOT_FOUND' });
  });

  it('o id do cliente só entra em formato fechado e em campo separado', () => {
    expect(logged({ 'x-request-id': 'pedido-123456' })).toMatchObject({ requestId: 'id-do-servidor', clientRequestId: 'pedido-123456' });
    for (const bad of ['curto', 'com espaço e texto', 'dz23_live_SINTETICA', 'a'.repeat(65), 'linha\nfalsa-123']) expect(logged({ 'x-request-id': bad }).clientRequestId, bad).toBeUndefined();
  });
});
