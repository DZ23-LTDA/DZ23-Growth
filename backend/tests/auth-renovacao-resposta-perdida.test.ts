import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryAuthSessionAuditRepository, JwtTokenIssuer, hashSessionToken } from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

/*
 * Renovação cuja resposta não chegou ao navegador (a página saiu, a rede falhou): o mesmo pedido, reenviado em
 * seguida pelo mesmo aparelho, recebe a mesma resposta. Qualquer outro uso de uma renovação já trocada encerra a sessão.
 */
const PEDIDO = 'pedido_do_navegador_da_pessoa_0001';
const OUTRO_PEDIDO = 'pedido_sorteado_por_outra_origem_2';
const APARELHO = { ip: '203.0.113.10', agente: 'Mozilla/5.0 (Windows NT 10.0) Chrome/126.0' };
const INICIO = Date.parse('2026-12-26T12:00:00.000Z');

type Contexto = Awaited<ReturnType<typeof buildTestApp>> & { audit: InMemoryAuthSessionAuditRepository };
type Pedido = { attemptId?: string; ip?: string; agente?: string; sessionId?: string };
let aberto: Contexto | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await aberto?.close();
  aberto = undefined;
});

async function abrir(): Promise<Contexto> {
  vi.useFakeTimers({ toFake: ['Date'], now: INICIO });
  const audit = new InMemoryAuthSessionAuditRepository();
  aberto = { ...await buildTestApp({}, { authSessionAuditRepository: audit }), audit };
  return aberto;
}

const passar = (ms: number) => vi.setSystemTime(Date.now() + ms);

async function entrar(contexto: Contexto, companyId = 'company-1') {
  const session = await contexto.sessions.createSession({
    userId: 'user-1', tenantId: 'tenant_1', companyIds: [companyId], role: 'manager', expiresAt: '2099-08-01T00:00:00.000Z',
  });
  const issued = await new JwtTokenIssuer(createJwtAuthConfig(contexto.config)).issueTokenPair({ session, allowedRoles: ['manager'] });
  if (!issued.success) throw new Error('sem par de acesso no preparo do teste');
  await contexto.sessions.markRefreshRotated({
    sessionId: session.id, refreshTokenHash: hashSessionToken(issued.tokens.refreshToken), refreshTokenVersion: 2, rotatedAt: new Date(INICIO - 3_600_000).toISOString(),
  });
  return { id: session.id, cookie: issued.tokens.refreshToken, acesso: issued.tokens.accessToken };
}

async function renovar(contexto: Contexto, sessionId: string, cookie: string, pedido: Pedido = {}) {
  const resposta = await contexto.app.inject({
    method: 'POST', url: '/api/auth/refresh', remoteAddress: pedido.ip ?? APARELHO.ip,
    headers: { cookie: `dz23_rt=${cookie}`, 'user-agent': pedido.agente ?? APARELHO.agente },
    payload: { sessionId: pedido.sessionId ?? sessionId, ...(pedido.attemptId ? { attemptId: pedido.attemptId } : {}) },
  });
  const novo = /dz23_rt=([^;]*)/u.exec(String(resposta.headers['set-cookie'] ?? ''))?.[1] ?? '';
  return { status: resposta.statusCode, codigo: resposta.json().code as string | undefined, cookie: novo };
}

const situacao = async (contexto: Contexto, id: string) => (await contexto.sessions.getSessionById(id))?.status;
const geracao = async (contexto: Contexto, id: string) => (await contexto.sessions.getSessionById(id))?.refreshTokenVersion;

describe('renovação com a resposta perdida', () => {
  it('quatro páginas seguidas com o cookie antigo recebem a MESMA renovação, e a próxima troca segue dela', async () => {
    const contexto = await abrir();
    const sessao = await entrar(contexto);
    const respostas = [];
    for (let pagina = 0; pagina < 4; pagina += 1) {
      respostas.push(await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO }));
      passar(700);
    }
    expect(respostas.map((item) => item.status)).toEqual([200, 200, 200, 200]);
    expect(new Set(respostas.map((item) => item.cookie)).size).toBe(1);
    expect(respostas[0]!.cookie).not.toBe(sessao.cookie);
    expect(await geracao(contexto, sessao.id)).toBe(3);

    const seguinte = await renovar(contexto, sessao.id, respostas[3]!.cookie, { attemptId: OUTRO_PEDIDO });
    expect(seguinte.status).toBe(200);
    expect(seguinte.cookie).not.toBe(respostas[0]!.cookie);
    expect(await geracao(contexto, sessao.id)).toBe(4);
    const eventos = await contexto.audit.listBySession(sessao.id);
    expect(eventos.filter((item) => item.reasonCode === 'REFRESH_RESPONSE_REPEATED')).toHaveLength(3);
  });

  it('o mesmo identificador com o cookie novo é outra renovação: a anterior deixa de valer', async () => {
    const contexto = await abrir();
    const sessao = await entrar(contexto);
    const primeira = await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO });
    const segunda = await renovar(contexto, sessao.id, primeira.cookie, { attemptId: PEDIDO });
    expect(segunda.status).toBe(200);
    expect(segunda.cookie).not.toBe(primeira.cookie);
    expect(await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO })).toMatchObject({ status: 401, codigo: 'AUTH_REFRESH_REUSED' });
    expect(await situacao(contexto, sessao.id)).toBe('revoked');
  });

  it('repetir não alonga a janela: ela conta da primeira troca', async () => {
    const contexto = await abrir();
    const sessao = await entrar(contexto);
    const primeira = await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO });
    passar(9_900);
    expect(await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO })).toMatchObject({ status: 200, cookie: primeira.cookie });
    passar(200);
    expect(await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO })).toMatchObject({ status: 401, codigo: 'AUTH_REFRESH_REUSED' });
    expect(await situacao(contexto, sessao.id)).toBe('revoked');
  });

  it('dois envios do mesmo pedido ao mesmo tempo (duas abas) terminam com uma renovação só', async () => {
    const contexto = await abrir();
    const sessao = await entrar(contexto);
    const respostas = await Promise.all([1, 2, 3].map(() => renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO })));
    expect(respostas.map((item) => item.status)).toEqual([200, 200, 200]);
    expect(new Set(respostas.map((item) => item.cookie)).size).toBe(1);
    expect(await geracao(contexto, sessao.id)).toBe(3);
  });
});

describe('uso de uma renovação copiada', () => {
  it.each<[string, Pedido, number]>([
    ['sem o identificador do pedido, dentro da janela', {}, 500],
    ['com outro identificador, dentro da janela', { attemptId: OUTRO_PEDIDO }, 500],
    ['pedido inteiro copiado, de outro endereço', { attemptId: PEDIDO, ip: '198.51.100.77' }, 500],
    ['pedido inteiro copiado, em outro navegador', { attemptId: PEDIDO, agente: 'curl/8.9' }, 500],
    ['pedido inteiro copiado, fora da janela', { attemptId: PEDIDO }, 10_001],
  ])('%s: recusada, e a sessão é encerrada para os dois lados', async (_nome, copia, depois) => {
    const contexto = await abrir();
    const sessao = await entrar(contexto);
    const dono = await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO });
    expect(dono.status).toBe(200);
    passar(depois);
    expect(await renovar(contexto, sessao.id, sessao.cookie, copia)).toMatchObject({ status: 401, codigo: 'AUTH_REFRESH_REUSED', cookie: '' });
    expect(await situacao(contexto, sessao.id)).toBe('revoked');
    expect((await renovar(contexto, sessao.id, dono.cookie, { attemptId: OUTRO_PEDIDO })).codigo).toBe('AUTH_REFRESH_SESSION_REVOKED');
    expect(await contexto.audit.listBySession(sessao.id)).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'refresh_reused', status: 'denied' })]));
  });

  it('duas vezes na janela: a primeira já encerra a sessão e a segunda não recebe nada', async () => {
    const contexto = await abrir();
    const sessao = await entrar(contexto);
    await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO });
    passar(300);
    expect((await renovar(contexto, sessao.id, sessao.cookie)).codigo).toBe('AUTH_REFRESH_REUSED');
    passar(300);
    expect(await renovar(contexto, sessao.id, sessao.cookie)).toMatchObject({ status: 401, codigo: 'AUTH_REFRESH_SESSION_REVOKED', cookie: '' });
  });

  it('usada antes da pessoa: a renovação da pessoa mostra o reuso e encerra as duas', async () => {
    const contexto = await abrir();
    const sessao = await entrar(contexto);
    const ladrao = await renovar(contexto, sessao.id, sessao.cookie, { ip: '198.51.100.77', agente: 'curl/8.9' });
    expect(ladrao.status).toBe(200);
    expect((await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO })).codigo).toBe('AUTH_REFRESH_REUSED');
    expect((await renovar(contexto, sessao.id, ladrao.cookie, { ip: '198.51.100.77', agente: 'curl/8.9' })).status).toBe(401);
  });

  it('duas ou mais trocas atrás: continua reconhecida como desta sessão e a encerra', async () => {
    const contexto = await abrir();
    const sessao = await entrar(contexto);
    const segunda = await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO });
    const terceira = await renovar(contexto, sessao.id, segunda.cookie, { attemptId: OUTRO_PEDIDO });
    expect(terceira.status).toBe(200);
    expect((await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO })).codigo).toBe('AUTH_REFRESH_REUSED');
    expect(await situacao(contexto, sessao.id)).toBe('revoked');
  });

  it('valor inventado ou renovação de outra sessão: recusados sem derrubar a sessão de ninguém', async () => {
    const contexto = await abrir();
    const [uma, outra] = [await entrar(contexto), await entrar(contexto, 'company-2')];
    const inventado = `dz23_rt_${'A'.repeat(86)}`;
    for (const cookie of [inventado, 'dz23_rt_curto', outra.cookie, `${uma.cookie.slice(0, -1)}${uma.cookie.endsWith('A') ? 'Q' : 'A'}`]) {
      expect((await renovar(contexto, uma.id, cookie, { attemptId: PEDIDO })).codigo).toBe('AUTH_REFRESH_INVALID');
    }
    expect([await situacao(contexto, uma.id), await situacao(contexto, outra.id)]).toEqual(['active', 'active']);
  });

  it('depois de sair, nem o pedido repetido na janela é atendido', async () => {
    const contexto = await abrir();
    const sessao = await entrar(contexto);
    const atual = await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO });
    const saida = await contexto.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: `dz23_rt=${atual.cookie}` }, payload: { sessionId: sessao.id } });
    expect(saida.statusCode, saida.body).toBe(200);
    for (const cookie of [sessao.cookie, atual.cookie]) {
      expect(await renovar(contexto, sessao.id, cookie, { attemptId: PEDIDO })).toMatchObject({ status: 401, codigo: 'AUTH_REFRESH_SESSION_REVOKED', cookie: '' });
    }
  });

  it('a renovação não revela a sessão nem o pedido, e identificador fora do formato é recusado', async () => {
    const contexto = await abrir();
    const sessao = await entrar(contexto);
    const resposta = await renovar(contexto, sessao.id, sessao.cookie, { attemptId: PEDIDO });
    expect(resposta.cookie).toMatch(/^dz23_rt_[A-Za-z0-9_-]{86}$/u);
    for (const parte of [sessao.id, PEDIDO, sessao.cookie.slice(8)]) expect(resposta.cookie).not.toContain(parte);
    expect((await renovar(contexto, sessao.id, resposta.cookie, { attemptId: 'curto' })).status).toBe(400);
    expect(await situacao(contexto, sessao.id)).toBe('active');
  });
});
