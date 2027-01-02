import { Writable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';

import { Argon2PasswordVerifier, InMemoryCredentialRepository } from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { confirmedToken } from './helpers/identity-confirmation.js';

/*
 * Senha, tentativas de entrada, sessões depois de mudança de acesso e o que a lista de pessoas devolve.
 * Tudo pela rota HTTP, com os repositórios em memória.
 */
const createdAt = '2026-07-02T00:00:00.000Z';
const PASSWORD = 'Primeira#Senha2026';
/** Passa no tamanho e nas outras regras; está na lista de senhas vazadas. */
const KNOWN_PASSWORD = 'jesuscristo123';
const browser = { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0' };
const contexts: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  for (const context of contexts.splice(0)) await context.close();
});

const people = [
  { id: 'dona', tenant: 1, tenantRole: 'tenant_owner', role: 'company_owner', status: 'active' },
  { id: 'gestora', tenant: 1, tenantRole: 'operator', role: 'company_admin', status: 'active' },
  { id: 'vendedor', tenant: 1, tenantRole: 'operator', role: 'operator', status: 'active' },
  { id: 'convidado', tenant: 1, tenantRole: 'operator', role: 'operator', status: 'invited' },
  { id: 'vizinha', tenant: 2, tenantRole: 'tenant_owner', role: 'company_owner', status: 'active' },
] as const;

async function build(env: NodeJS.ProcessEnv = {}) {
  const credentials = new InMemoryCredentialRepository();
  const passwordHash = await new Argon2PasswordVerifier().hashPassword(PASSWORD);
  for (const { id } of people) {
    await credentials.savePasswordHash({ userId: id, passwordHash, passwordAlgorithm: 'argon2id', passwordVersion: 1, status: 'active' });
  }
  const context = await buildTestApp(env, {
    usersFallbackData: {
      users: people.map(({ id }) => ({
        id,
        email: `${id}@example.com`,
        status: 'active' as const,
        profile: { displayName: `Nome guardado de ${id}`, avatarUrl: `https://example.com/${id}.png`, phone: '+5511999990000', document: '12345678909' },
        createdAt,
        updatedAt: createdAt,
      })),
    } as never,
    membershipFallbackData: {
      tenantMemberships: people.map((item) => ({ actorId: item.id, tenantId: `tenant_${item.tenant}`, role: item.tenantRole, status: item.status })),
      companyMemberships: people.map((item) => ({
        actorId: item.id, tenantId: `tenant_${item.tenant}`, companyId: `company-${item.tenant}`, role: item.role, status: item.status,
      })),
    },
    credentialRepository: credentials,
    billing: cobrancaComPlano('enterprise', 'tenant_1', 'company-1'),
  });
  contexts.push(context);
  return context;
}

type Context = Awaited<ReturnType<typeof build>>;

let address = 0;
/** Um endereço por pedido, menos quando o teste mede o limite por endereço. */
const nextAddress = () => `10.8.0.${(address += 1) % 250 + 1}`;

function login(context: Context, id: string, password = PASSWORD, options: { headers?: Record<string, string>; remoteAddress?: string } = {}) {
  const tenant = people.find((item) => item.id === id)?.tenant ?? 1;
  return context.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { ...browser, ...options.headers },
    remoteAddress: options.remoteAddress ?? nextAddress(),
    payload: { email: `${id}@example.com`, password, ...(tenant === 1 ? {} : { tenantSlug: `tenant-${tenant}` }) },
  });
}

async function signedIn(context: Context, id: string, password = PASSWORD) {
  const response = await login(context, id, password);
  expect(response.statusCode, response.body).toBe(200);
  const data = response.json().data as { accessToken: string; sessionId: string };
  return { ...data, refresh: /dz23_rt=([^;]+)/u.exec(String(response.headers['set-cookie']))?.[1] ?? '' };
}

type Session = Awaited<ReturnType<typeof signedIn>>;

const call = (context: Context, method: 'GET' | 'POST' | 'PATCH', url: string, session?: Session, payload?: Record<string, unknown>) => context.app.inject({
  method, url, remoteAddress: nextAddress(), headers: { ...browser, ...(session ? { authorization: `Bearer ${session.accessToken}` } : {}) }, ...(payload ? { payload } : {}),
});

const refresh = (context: Context, session: Session) => context.app.inject({
  method: 'POST',
  url: '/api/auth/refresh',
  remoteAddress: nextAddress(),
  headers: { ...browser, origin: context.config.get('APP_PUBLIC_URL'), cookie: `dz23_rt=${session.refresh}` },
  payload: { sessionId: session.sessionId },
});

describe('senha conhecida em vazamento não é aceita', () => {
  const refused = { success: false, code: 'PASSWORD_BREACHED' };

  it('no cadastro', async () => {
    const context = await build();
    const response = await call(context, 'POST', '/api/auth/register', undefined, { email: 'nova@example.com', password: KNOWN_PASSWORD, name: 'Nova' });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toMatchObject(refused);
  });

  it('na troca', async () => {
    const context = await build();
    const session = await signedIn(context, 'vendedor');
    const response = await call(context, 'POST', '/api/auth/password/change', session, { currentPassword: PASSWORD, newPassword: KNOWN_PASSWORD });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toMatchObject(refused);
    expect((await login(context, 'vendedor')).statusCode).toBe(200);
  });

  it('na recuperação, sem gastar o link', async () => {
    const context = await build();
    const token = 'redefinir'.padEnd(64, 'y');
    await context.app.accountFlows.seedPasswordResetForTest({ token, userId: 'vendedor' });
    const response = await call(context, 'POST', '/api/auth/password/reset/confirm', undefined, { token, password: KNOWN_PASSWORD });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toMatchObject(refused);
    expect((await call(context, 'POST', '/api/auth/password/reset/confirm', undefined, { token, password: 'Outra#Senha2026' })).statusCode).toBe(200);
  });

  it('no convite', async () => {
    const context = await build();
    const invitation = await call(context, 'POST', '/api/users/invitations', await signedIn(context, 'dona'), { email: 'chegando@example.com', role: 'operator' });
    const token = new URL(invitation.json().data.invitation.acceptUrl).searchParams.get('token') ?? '';
    const response = await call(context, 'POST', `/api/auth/invitations/${token}/accept`, undefined, { password: KNOWN_PASSWORD, acceptTerms: true });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toMatchObject(refused);
  });
});

describe('tentativas de entrada', () => {
  it('a senha é guardada em Argon2id com o custo recomendado', async () => {
    await expect(new Argon2PasswordVerifier().hashPassword(PASSWORD)).resolves.toMatch(/^\$argon2id\$v=19\$m=19456,(?:t=2,p=1|p=1,t=2)\$/u);
  });

  it('cinco erros travam a conta mesmo com um endereço por pedido, inclusive para a senha certa', async () => {
    const context = await build();
    for (let attempt = 0; attempt < 5; attempt += 1) expect((await login(context, 'vendedor', 'errada-errada-1')).statusCode).toBe(401);
    expect((await login(context, 'vendedor')).statusCode).toBe(429);
    expect((await login(context, 'gestora')).statusCode).toBe(200);
  });

  it('o limite por endereço não muda com o cabeçalho que o cliente escreve', async () => {
    const context = await build();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      statuses.push((await login(context, `pessoa-${attempt}`, PASSWORD, {
        remoteAddress: '203.0.113.7',
        headers: { 'x-forwarded-for': `198.51.100.${attempt}`, 'x-real-ip': `198.51.100.${attempt}`, 'cf-connecting-ip': `198.51.100.${attempt}` },
      })).statusCode);
    }
    expect(statuses).toEqual([...Array<number>(10).fill(401), 429]);
  });

  it('um token no pedido de entrada não abre outra contagem', async () => {
    const context = await build();
    const session = await signedIn(context, 'gestora');
    for (let attempt = 0; attempt < 10; attempt += 1) await login(context, `pessoa-${attempt}`, PASSWORD, { remoteAddress: '203.0.113.8' });
    const response = await login(context, 'pessoa-10', PASSWORD, { remoteAddress: '203.0.113.8', headers: { authorization: `Bearer ${session.accessToken}` } });
    expect(response.statusCode).toBe(429);
  });

  it('e-mail sem conta responde igual e gasta o mesmo cálculo de senha', async () => {
    const context = await build();
    const [hash, verify] = [vi.spyOn(Argon2PasswordVerifier.prototype, 'hashPassword'), vi.spyOn(Argon2PasswordVerifier.prototype, 'verifyPassword')];
    try {
      const known = await login(context, 'vendedor', 'errada-errada-1');
      const workForKnown = hash.mock.calls.length + verify.mock.calls.length;
      hash.mockClear();
      verify.mockClear();
      const unknown = await login(context, 'ninguem', 'errada-errada-1');
      expect(unknown.statusCode).toBe(known.statusCode);
      const { requestId: _known, timestamp: _knownAt, ...knownBody } = known.json();
      const { requestId: _unknown, timestamp: _unknownAt, ...unknownBody } = unknown.json();
      expect(unknownBody).toEqual(knownBody);
      expect(workForKnown).toBe(1);
      expect(hash.mock.calls.length + verify.mock.calls.length).toBe(workForKnown);
    } finally {
      hash.mockRestore();
      verify.mockRestore();
    }
  });
});

async function expectSessionHistory(context: Context, userId: string, endedSessionId: string, reasonCode: string, keptSessionId?: string) {
  const events = await context.app.authSessionAudit.listByUser(userId);
  const requested = events.filter((event) => event.action === 'session_revoke_all_requested');
  expect(requested.map((event) => [event.reasonCode, event.sessionId])).toEqual([[reasonCode, keptSessionId]]);
  const ended = events.filter((event) => event.action === 'session_revoked');
  expect(ended.map((event) => [event.sessionId, event.reasonCode])).toEqual([[endedSessionId, reasonCode]]);
}

describe('mudança de papel ou de vínculo', () => {
  async function withKey(context: Context, actorId: string) {
    return context.app.developerApiKeys.create({
      tenantId: 'tenant_1', companyId: 'company-1', actorId, requestId: 'teste', name: `Chave de ${actorId}`,
      environment: 'sandbox', permissions: ['modules:read'], ipAllowlist: [],
    });
  }
  const useKey = (context: Context, token: string) => context.app.developerApiKeys.authenticate({
    token, sourceIp: '127.0.0.1', permission: 'modules:read', requestId: 'teste',
  });

  it.each([
    ['papel', { role: 'operator' }],
    ['suspensão', { status: 'suspended' }],
  ])('%s: sessão, refresh e chave de API da pessoa deixam de valer; os das outras continuam', async (_name, patch) => {
    const context = await build();
    const [owner, target] = [await signedIn(context, 'dona'), await signedIn(context, 'gestora')];
    const [hers, other] = [await withKey(context, 'gestora'), await withKey(context, 'dona')];
    expect((await call(context, 'GET', '/api/auth/me', target)).statusCode).toBe(200);
    await expect(useKey(context, hers.oneTimeToken)).resolves.toBeDefined();

    const changed = await call(context, 'PATCH', '/api/users/gestora/membership', owner, patch);
    expect(changed.statusCode, changed.body).toBe(200);
    await expectSessionHistory(context, 'gestora', target.sessionId, 'MEMBERSHIP_CHANGED');

    expect((await call(context, 'GET', '/api/auth/me', target)).statusCode).toBe(401);
    expect((await refresh(context, target)).statusCode).toBe(401);
    await expect(useKey(context, hers.oneTimeToken)).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_REVOKED' });
    expect((await call(context, 'GET', '/api/auth/me', owner)).statusCode).toBe(200);
    await expect(useKey(context, other.oneTimeToken)).resolves.toBeDefined();
  });

  it('recuperação e troca de senha: o histórico tem o pedido e cada sessão encerrada uma vez, com o motivo', async () => {
    const context = await build();
    const first = await signedIn(context, 'vendedor');
    const token = 'redefinir'.padEnd(64, 'y');
    await context.app.accountFlows.seedPasswordResetForTest({ token, userId: 'vendedor' });
    expect((await call(context, 'POST', '/api/auth/password/reset/confirm', undefined, { token, password: 'Outra#Senha2026' })).statusCode).toBe(200);
    await expectSessionHistory(context, 'vendedor', first.sessionId, 'PASSWORD_RESET');

    const [other, current] = [await signedIn(context, 'gestora'), await signedIn(context, 'gestora')];
    expect((await call(context, 'POST', '/api/auth/password/change', current, { currentPassword: PASSWORD, newPassword: 'Outra#Senha2026' })).statusCode).toBe(200);
    await expectSessionHistory(context, 'gestora', other.sessionId, 'PASSWORD_CHANGED', current.sessionId);
  });

  it('na troca da própria senha, a pessoa vê só as chaves que criou e desligam as que ela não mantém; sem escolha, nenhuma muda', async () => {
    const context = await build();
    const session = await signedIn(context, 'gestora');
    const [kept, dropped, other] = [await withKey(context, 'gestora'), await withKey(context, 'gestora'), await withKey(context, 'dona')];
    expect((await call(context, 'GET', '/api/auth/own-api-keys')).statusCode).toBe(401);
    const listed = await call(context, 'GET', '/api/auth/own-api-keys', session);
    expect(listed.statusCode, listed.body).toBe(200);
    expect((listed.json().data as Array<{ id: string }>).map(({ id }) => id).sort()).toEqual([kept.record.id, dropped.record.id].sort());
    for (const secret of [kept.oneTimeToken, dropped.record.tokenDigest, other.record.id]) expect(listed.body).not.toContain(secret);

    const unchosen = await call(context, 'POST', '/api/auth/password/change', session, { currentPassword: PASSWORD, newPassword: 'Outra#Senha2026' });
    expect(unchosen.json().data.suspendedApiKeys).toEqual([]);
    const again = await signedIn(context, 'gestora', 'Outra#Senha2026');
    const changed = await call(context, 'POST', '/api/auth/password/change', again, {
      currentPassword: 'Outra#Senha2026', newPassword: 'Terceira#Senha2026', keepApiKeyIds: [kept.record.id, other.record.id],
    });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json().data.suspendedApiKeys).toEqual([{ name: dropped.record.name, maskedToken: dropped.record.maskedToken }]);
    await expect(useKey(context, dropped.oneTimeToken)).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_REVOKED' });
    for (const key of [kept, other]) await useKey(context, key.oneTimeToken);
    // Foi escolha dela, não recuperação: religar segue a regra comum.
    await context.app.developerApiKeys.toggle({ tenantId: 'tenant_1', companyId: 'company-1', id: dropped.record.id, actorId: 'gestora', requestId: 'teste', byOwner: false });
    await useKey(context, dropped.oneTimeToken);
  });

  it('a chave suspensa na recuperação da conta só é religada pelo dono da empresa, na tela e na renovação', async () => {
    const context = await build();
    const key = await withKey(context, 'gestora');
    const token = 'redefinir'.padEnd(64, 'k');
    await context.app.accountFlows.seedPasswordResetForTest({ token, userId: 'gestora' });
    expect((await call(context, 'POST', '/api/auth/password/reset/confirm', undefined, { token, password: 'Outra#Senha2026' })).statusCode).toBe(200);
    const asPerson = async (id: string, password?: string) => {
      const session = await signedIn(context, id, password);
      return { ...session, accessToken: await confirmedToken(context.app, session.accessToken) };
    };
    const [admin, owner] = [await asPerson('gestora', 'Outra#Senha2026'), await asPerson('dona')];
    const url = `/api/developer/api-keys/${key.record.id}`;
    const list = async () => (await call(context, 'GET', '/api/developer/api-keys', owner)).json().data as unknown[];
    expect(await list()).toEqual([expect.objectContaining({ active: false, waitingOwner: true })]);
    for (const action of ['toggle', 'rotate']) {
      const refused = await call(context, 'POST', `${url}/${action}`, admin, {});
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.body).toContain('DEVELOPER_API_KEY_OWNER_REQUIRED');
    }
    expect((await call(context, 'POST', `${url}/toggle`, owner, { active: true })).statusCode).toBe(200);
    expect(await list()).toEqual([expect.objectContaining({ active: true, waitingOwner: false })]);
    await useKey(context, key.oneTimeToken);
  });

  it('a chave renovada pertence a quem renovou', async () => {
    const context = await build();
    const owner = await signedIn(context, 'dona');
    const created = await withKey(context, 'dona');
    const rotated = await context.app.developerApiKeys.rotate({
      tenantId: 'tenant_1', companyId: 'company-1', id: created.record.id, actorId: 'gestora', requestId: 'teste',
    });
    expect((await call(context, 'PATCH', '/api/users/gestora/membership', owner, { status: 'suspended' })).statusCode).toBe(200);
    await expect(useKey(context, rotated?.oneTimeToken ?? '')).rejects.toMatchObject({ code: 'DEVELOPER_API_KEY_REVOKED' });
  });

  it('refresh já trocado não é aceito de novo e encerra a sessão', async () => {
    const context = await build();
    const session = await signedIn(context, 'vendedor');
    expect((await refresh(context, session)).statusCode).toBe(200);
    expect((await refresh(context, session)).statusCode).toBe(401);
    expect((await call(context, 'GET', '/api/auth/me', session)).statusCode).toBe(401);
  });
});

describe('lista de pessoas da empresa', () => {
  const MEMBER_FIELDS = [
    'avatarUrl', 'createdAt', 'email', 'id', 'isPlatformAdmin', 'membershipRole', 'membershipStatus', 'name', 'permissions', 'role', 'status', 'updatedAt',
  ];
  const INVITED_FIELDS = MEMBER_FIELDS.filter((field) => !['avatarUrl', 'createdAt', 'updatedAt'].includes(field));

  it('sem entrar não responde', async () => {
    const context = await build();
    for (const url of ['/api/users', '/api/users/vendedor']) expect((await call(context, 'GET', url)).statusCode).toBe(401);
    expect((await call(context, 'PATCH', '/api/users/vendedor/membership', undefined, { role: 'viewer' })).statusCode).toBe(401);
    expect((await call(context, 'POST', '/api/users/invitations', undefined, { email: 'x@example.com', role: 'operator' })).statusCode).toBe(401);
  });

  it('só devolve as pessoas da própria empresa', async () => {
    const context = await build();
    const [owner, neighbour] = [await signedIn(context, 'dona'), await signedIn(context, 'vizinha')];
    const ids = async (session: Session) => ((await call(context, 'GET', '/api/users', session)).json().data.items as Array<{ id: string }>).map((item) => item.id).sort();
    expect(await ids(owner)).toEqual(['convidado', 'dona', 'gestora', 'vendedor']);
    expect(await ids(neighbour)).toEqual(['vizinha']);
    expect((await call(context, 'GET', '/api/users/vizinha', owner)).statusCode).toBe(403);
    expect((await call(context, 'PATCH', '/api/users/vizinha/membership', owner, { role: 'viewer' })).statusCode).toBe(403);
    expect((await call(context, 'PATCH', '/api/users/vendedor/membership', owner, { role: 'viewer', companyId: 'company-2' })).statusCode).toBe(403);
  });

  it('quem não administra a empresa não muda papel nem convida', async () => {
    const context = await build();
    const session = await signedIn(context, 'vendedor');
    expect((await call(context, 'PATCH', '/api/users/gestora/membership', session, { role: 'viewer' })).statusCode).toBe(403);
    expect((await call(context, 'POST', '/api/users/invitations', session, { email: 'x@example.com', role: 'operator' })).statusCode).toBe(403);
  });

  it('devolve exatamente os campos declarados (campo novo precisa entrar aqui)', async () => {
    const context = await build();
    const owner = await signedIn(context, 'dona');
    const items = (await call(context, 'GET', '/api/users', owner)).json().data.items as Array<Record<string, unknown>>;
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(item.membershipStatus === 'invited' ? INVITED_FIELDS : MEMBER_FIELDS);
    }
    expect(Object.keys((await call(context, 'GET', '/api/users/vendedor', owner)).json().data).sort()).toEqual(MEMBER_FIELDS);
    expect(JSON.stringify(items)).not.toMatch(/argon2|hash|token|\+5511|12345678909/iu);
  });

  it('de quem ainda não aceitou o convite, só o e-mail que a empresa já tinha', async () => {
    const context = await build();
    const owner = await signedIn(context, 'dona');
    const detail = (await call(context, 'GET', '/api/users/convidado', owner)).json().data;
    expect(detail).toMatchObject({ email: 'convidado@example.com', name: 'convidado', status: 'pending', membershipStatus: 'invited' });
    expect(JSON.stringify(detail)).not.toContain('Nome guardado');

    // Convidar quem já tem conta em outra empresa responde como para um e-mail novo.
    const answer = async (email: string) => (await call(context, 'POST', '/api/users/invitations', owner, { email, role: 'operator' })).json().data.user;
    const [existing, fresh] = [await answer('vizinha@example.com'), await answer('ninguem@example.com')];
    expect({ ...existing, id: '', email: '', name: '' }).toEqual({ ...fresh, id: '', email: '', name: '' });
    expect(existing.name).toBe('vizinha');
  });
});

describe('consulta de senha vazada', () => {
  const load = async () => import('../api/src/auth/password/breached-password.js');
  // Resumos já prontos das frases de exemplo, no formato que o serviço de consulta usa.
  const SAMPLES = {
    'Senha Longa Que Vazou 77': '43613E83402FA4BB4E47760567C9FEACD78975A5',
    'Senha Longa Sem Vazar 77': 'FC053FBCF3152D1BF325D0EF1E4197D15E05A963',
    'Senha Longa Sem Vazar 78': '6B6B973FF4BFF44D7701678D7B1A237BE2D1DCFD',
  } as const;

  it('só o começo do hash sai, e a comparação do resto é feita aqui', async () => {
    const { RangeBreachedPasswordChecker, checkNewPassword } = await load();
    const password = 'Senha Longa Que Vazou 77';
    const hash = SAMPLES[password];
    const asked: string[] = [];
    const checker = new RangeBreachedPasswordChecker(async (...args) => {
      asked.push(args[0]);
      return `${'0'.repeat(35)}:9\r\n${hash.slice(5)}:3\r\n${'F'.repeat(35)}:0`;
    });
    await expect(checkNewPassword(checker, { password })).resolves.toMatchObject({ allowed: false, code: 'PASSWORD_BREACHED' });
    await expect(checkNewPassword(checker, { password: `${password}8` })).resolves.toEqual({ allowed: true });
    expect(asked[0]).toBe(hash.slice(0, 5));
    expect(asked.every((prefix) => /^[0-9A-F]{5}$/u.test(prefix))).toBe(true);
  });

  it('o hash da consulta não é guardado nem vai para o log, e só o prefixo sai do servidor', async () => {
    const { RangeBreachedPasswordChecker, lookupBreachedPasswordRange, useBreachedPasswordChecker } = await load();
    const context = await build({ LOG_LEVEL: 'trace' });
    const lines: string[] = [];
    (context.app.log as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] = new Writable({
      write(chunk, _encoding, callback) { lines.push(String(chunk)); callback(); },
    });
    useBreachedPasswordChecker(context.app, new RangeBreachedPasswordChecker(lookupBreachedPasswordRange));
    const outside = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('')).mockRejectedValueOnce(new Error('fora do ar'));
    try {
      const passwords = ['Senha Longa Sem Vazar 77', 'Senha Longa Sem Vazar 78'] as const;
      let currentPassword: string = PASSWORD;
      for (const newPassword of passwords) {
        const session = await signedIn(context, 'vendedor', currentPassword);
        const changed = await call(context, 'POST', '/api/auth/password/change', session, { currentPassword, newPassword });
        expect(changed.statusCode, changed.body).toBe(200);
        currentPassword = newPassword;
      }

      const hashes = passwords.map((password) => SAMPLES[password]);
      expect(outside.mock.calls.map(([url]) => String(url))).toEqual(hashes.map((hash) => `https://api.pwnedpasswords.com/range/${hash.slice(0, 5)}`));
      expect(outside.mock.calls.every(([, init]) => init?.body === undefined && !init?.method)).toBe(true);
      expect(lines.length).toBeGreaterThan(0);
      const kept = JSON.stringify([
        lines, await context.app.credentials.getByUserId('vendedor'), await context.app.authSessionAudit.listByUser('vendedor'),
        outside.mock.calls.map(([, init]) => init?.headers),
      ]).toUpperCase();
      for (const hash of hashes) expect(kept).not.toContain(hash.slice(5));
    } finally {
      outside.mockRestore();
    }
  });

  it('linha de enchimento do serviço não conta', async () => {
    const { RangeBreachedPasswordChecker } = await load();
    const password = 'Senha Longa Sem Vazar 77';
    const suffix = SAMPLES[password].slice(5);
    await expect(new RangeBreachedPasswordChecker(async () => `${suffix}:0`).isBreached(password)).resolves.toBe(false);
  });

  it.each([
    ['responde com erro', async () => { throw new Error('fora do ar'); }],
    ['não responde', (_prefix: string, signal: AbortSignal) => new Promise<string>((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('tempo'))); })],
  ])('quando o serviço %s, vale a lista local', async (_name, lookup) => {
    const { RangeBreachedPasswordChecker } = await load();
    const checker = new RangeBreachedPasswordChecker(lookup, 20);
    await expect(checker.isBreached(KNOWN_PASSWORD.toUpperCase())).resolves.toBe(true);
    await expect(checker.isBreached('Senha Longa Sem Vazar 77')).resolves.toBe(false);
  });
});
