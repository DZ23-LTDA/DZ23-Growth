import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { InMemoryOAuthRepository, OAuthError, OAuthService, createOAuthRepository } from '../api/src/oauth-server/index.js';
import { s256Challenge } from '../api/src/oauth-server/pkce.js';

import type { ClientMetadata } from '../api/src/oauth-server/client-metadata.js';
import type { OAuthAuthorizationParams, OAuthTokenResponse } from '../api/src/oauth-server/index.js';

/*
 * F7-A5 (REQ-F7-031, REQ-F7-032): o serviço OAuth em memória. Os horários são os do plano. A concorrência e o que o banco
 * guarda estão em f7-oauth-servidor.integration.test.ts (Postgres real).
 */
const A = { tenantId: 'inquilino-sintetico', companyId: 'empresa-a-sintetico' };
const B = { tenantId: 'inquilino-sintetico', companyId: 'empresa-b-sintetico' };
const ISSUER = 'https://api.sintetico.exemplo';
const MCP = `${ISSUER}/mcp`;
const API = `${ISSUER}/api/v1`;
const CIMD = 'https://app.sintetico.exemplo/oauth/cliente.json';
const REDIRECT = 'https://app.sintetico.exemplo/retorno';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const GRANT_ERROR = { error: 'invalid_grant', code: 'OAUTH_INVALID_GRANT', statusCode: 400, redirectTo: undefined };

let now: Date;
let repository: InMemoryOAuthRepository;
let service: OAuthService;
let metadata: ClientMetadata;
const at = (iso: string) => { now = new Date(iso); };

beforeEach(() => {
  at('2027-01-04T12:00:00Z');
  metadata = { clientId: CIMD, name: 'Assistente SINTETICO', redirectUris: [REDIRECT, 'http://127.0.0.1/retorno'], refreshAllowed: true };
  repository = new InMemoryOAuthRepository();
  service = new OAuthService({
    repository, issuer: ISSUER, now: () => now, clientMetadata: { resolve: async () => metadata },
    resources: [{ uri: MCP, scopes: ['sales:read', 'balances:read', 'actions:propose'] }, { uri: API, scopes: ['contacts:read', 'sales:read', 'sales:write'] }],
  });
});

const params = (extra: Record<string, unknown> = {}): OAuthAuthorizationParams => ({
  response_type: 'code', client_id: CIMD, redirect_uri: REDIRECT, scope: 'sales:read balances:read', state: 'estado-sintetico', resource: MCP,
  code_challenge: s256Challenge(VERIFIER), code_challenge_method: 'S256', ...extra,
});
const authorize = async (extra: Record<string, unknown> = {}, scope = A, userId = 'pessoa-1') => {
  const request = await service.startAuthorization(params(extra), scope);
  const { redirectTo } = await service.approve({ ...scope, params: params(extra), userId, requestHash: request.requestHash, requestId: 'req-1' });
  return new URL(redirectTo).searchParams.get('code')!;
};
const exchange = (code: string, extra: Record<string, unknown> = {}) => service.exchangeCode({ clientId: CIMD, code, codeVerifier: VERIFIER, requestId: 'req-2', ...extra });
const refresh = (refreshToken: string, extra: Record<string, unknown> = {}) => service.refresh({ clientId: CIMD, refreshToken, requestId: 'req-3', ...extra });
const active = async (response: OAuthTokenResponse, resource = MCP) => (await service.introspect(response.access_token, resource)).active;
const failure = async (work: Promise<unknown>): Promise<OAuthError> => {
  const error = await work.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(OAuthError);
  return error as OAuthError;
};
const reasons = () => repository.state.events.map((event) => event.reasonCode ?? event.action);

describe('pedido de autorização', () => {
  it('mostra aplicativo, domínio do documento, destino, escopos e recurso, sem gravar nada', async () => {
    await expect(service.startAuthorization(params(), A)).resolves.toEqual({
      client: { clientId: CIMD, name: 'Assistente SINTETICO', kind: 'cimd', domain: 'app.sintetico.exemplo' }, redirectUri: REDIRECT, redirectHost: 'app.sintetico.exemplo', redirectLocal: false,
      scopes: ['sales:read', 'balances:read'], resource: MCP, requestHash: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    await expect(service.startAuthorization(params({ redirect_uri: 'http://127.0.0.1:51004/retorno' }), A)).resolves.toMatchObject({ redirectHost: '127.0.0.1:51004', redirectLocal: true });
    expect(repository.state).toEqual({ clients: [], grants: [], codes: [], tokens: [], events: [] });
  });

  it('aplicativo ou retorno ruim: erro SEM redirecionar', async () => {
    for (const extra of [
      { redirect_uri: `${REDIRECT}/` }, { redirect_uri: 'https://app.sintetico.exemplo:8443/retorno' }, { redirect_uri: 'https://app.sintetico.exemplo/Retorno' }, { redirect_uri: 'https://app.sintetico.exemplo/retorn' },
      { redirect_uri: undefined }, { redirect_uri: [REDIRECT, REDIRECT] }, { client_id: undefined }, { client_id: [CIMD, CIMD] }, { client_id: 'desconhecido' }, { client_id: 'http://app.sintetico.exemplo/cliente.json' },
    ]) expect((await failure(service.startAuthorization(params(extra), A))).redirectTo, JSON.stringify(extra)).toBeUndefined();
  });

  it.each([
    ['PKCE ausente', { code_challenge: undefined, code_challenge_method: undefined }, 'invalid_request'], ['PKCE plain', { code_challenge: VERIFIER, code_challenge_method: 'plain' }, 'invalid_request'],
    ['método ausente (vale plain)', { code_challenge_method: undefined }, 'invalid_request'], ['método em minúscula', { code_challenge_method: 's256' }, 'invalid_request'],
    ['desafio malformado', { code_challenge: 'curto' }, 'invalid_request'], ['desafio repetido', { code_challenge: [s256Challenge(VERIFIER), 'x'] }, 'invalid_request'],
    ['resposta implícita', { response_type: 'token' }, 'unsupported_response_type'], ['sem tipo', { response_type: undefined }, 'invalid_request'],
    ['sem recurso', { resource: undefined }, 'invalid_target'], ['recurso de fora', { resource: 'https://outro.exemplo/mcp' }, 'invalid_target'], ['dois recursos', { resource: [MCP, API] }, 'invalid_request'],
    ['sem escopo', { scope: undefined }, 'invalid_scope'], ['escopo desconhecido', { scope: 'sales:read actions:approve' }, 'invalid_scope'], ['escopo de outro recurso', { scope: 'contacts:read' }, 'invalid_scope'],
    ['escopo fora do OAuth', { scope: 'whatsapp:send' }, 'invalid_scope'],
  ])('%s: volta ao aplicativo com o erro, o state e o emissor', async (_name, extra, error) => {
    const refused = await failure(service.startAuthorization(params(extra), A));
    expect(refused.error).toBe(error);
    const back = new URL(refused.redirectTo!);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(Object.fromEntries(back.searchParams)).toEqual({ error, state: 'estado-sintetico', iss: ISSUER });
  });

  it('state grande demais ou repetido é recusado e não volta', async () => {
    for (const state of ['x'.repeat(2049), ['a', 'b']]) expect(new URL((await failure(service.startAuthorization(params({ state }), A))).redirectTo!).searchParams.has('state')).toBe(false);
  });

  it('aprovar devolve código, state exato e iss; recusar devolve access_denied e não grava', async () => {
    const state = 'a&b=c d%20+/';
    const denied = new URL((await service.deny(params({ state }), A)).redirectTo);
    expect(Object.fromEntries(denied.searchParams)).toEqual({ error: 'access_denied', state, iss: ISSUER });
    expect(repository.state.grants).toEqual([]);
    const { requestHash } = await service.startAuthorization(params({ state }), A);
    const approved = new URL((await service.approve({ ...A, params: params({ state }), userId: 'pessoa-1', requestHash, requestId: 'r' })).redirectTo);
    expect(Object.fromEntries(approved.searchParams)).toEqual({ code: expect.stringMatching(/^dz23_oac_[A-Za-z0-9_-]{43}$/u), state, iss: ISSUER });
  });

  it('aprovar exige exatamente o que a pessoa viu: escopo, empresa ou nome do aplicativo trocado → recusado', async () => {
    const { requestHash } = await service.startAuthorization(params(), A);
    const approve = (extra: Record<string, unknown>, scope = A) => service.approve({ ...scope, params: params(extra), userId: 'pessoa-1', requestHash, requestId: 'r' });
    expect(await failure(approve({ scope: 'sales:read balances:read actions:propose' }))).toMatchObject({ error: 'invalid_request', redirectTo: undefined });
    await failure(approve({}, B));
    metadata = { ...metadata, name: 'Outro nome SINTETICO' };
    await failure(approve({}));
    expect(repository.state.grants).toEqual([]);
  });
});

describe('troca do código', () => {
  it('vale às 12:00:59 e vence às 12:01:00', async () => {
    const [first, second] = [await authorize(), await authorize()];
    at('2027-01-04T12:00:59Z');
    await expect(exchange(first)).resolves.toMatchObject({ token_type: 'Bearer', expires_in: 900, scope: 'sales:read balances:read' });
    at('2027-01-04T12:01:00Z');
    expect(await failure(exchange(second))).toMatchObject(GRANT_ERROR);
    expect(reasons()).toContain('codigo_vencido');
  });

  it('segundo uso válido: recusado e a família cai (acesso, renovação e autorização), mesmo depois dos 60 s', async () => {
    const code = await authorize();
    const tokens = await exchange(code);
    expect(await active(tokens)).toBe(true);
    at('2027-01-04T12:05:00Z');
    expect(await failure(exchange(code))).toMatchObject(GRANT_ERROR);
    expect(await active(tokens)).toBe(false);
    expect(await failure(refresh(tokens.refresh_token!))).toMatchObject(GRANT_ERROR);
    expect(repository.state.grants[0]!.revokedAt).toEqual(now);
    // Dois eventos: a família derrubada e a troca recusada.
    expect(reasons().filter((reason) => reason === 'codigo_reutilizado')).toHaveLength(2);
  });

  it('segundo uso INVÁLIDO só é recusado: quem viu o código não desconecta a pessoa (OAuth 2.1 §7.5.3)', async () => {
    const code = await authorize();
    const tokens = await exchange(code);
    for (const extra of [{ codeVerifier: 'x'.repeat(43) }, { clientId: 'https://outro.exemplo/cliente.json' }, { redirectUri: `${REDIRECT}/` }, { resource: API }]) await failure(exchange(code, extra));
    expect(await active(tokens)).toBe(true);
  });

  it.each([
    ['verificador errado', { codeVerifier: 'x'.repeat(43) }, 'invalid_grant'], ['verificador = desafio (plain)', { codeVerifier: s256Challenge(VERIFIER) }, 'invalid_grant'], ['verificador ausente', { codeVerifier: '' }, 'invalid_request'],
    ['aplicativo trocado', { clientId: 'https://outro.exemplo/cliente.json' }, 'invalid_grant'], ['segredo em cliente público', { clientSecret: 'SINTETICO' }, 'invalid_client'],
    ['retorno com barra', { redirectUri: `${REDIRECT}/` }, 'invalid_grant'], ['retorno cadastrado, mas outro', { redirectUri: 'http://127.0.0.1/retorno' }, 'invalid_grant'], ['recurso diferente', { resource: API }, 'invalid_target'],
  ])('%s: erro sem redirecionar, sem token e sem gastar o código', async (_name, extra, error) => {
    const code = await authorize();
    expect(await failure(exchange(code, extra))).toMatchObject({ error, redirectTo: undefined });
    expect(repository.state.tokens).toEqual([]);
    await expect(exchange(code, { redirectUri: REDIRECT, resource: MCP })).resolves.toBeTruthy();
  });

  it('código desconhecido, malformado ou um token no lugar dele', async () => {
    const tokens = await exchange(await authorize());
    for (const code of [`dz23_oac_${'a'.repeat(43)}`, 'x', '', tokens.access_token, tokens.refresh_token!]) expect(await failure(exchange(code)), code.slice(0, 9)).toMatchObject(GRANT_ERROR);
  });

  it('dez trocas ao mesmo tempo: uma vence e a família cai', async () => {
    const code = await authorize();
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => exchange(code)));
    const won = results.filter((result) => result.status === 'fulfilled');
    expect(won).toHaveLength(1);
    expect(await active((won[0] as PromiseFulfilledResult<OAuthTokenResponse>).value)).toBe(false);
  });

  it('documento que não aceita renovação: só o token de acesso', async () => {
    metadata = { ...metadata, refreshAllowed: false };
    expect(await exchange(await authorize())).not.toHaveProperty('refresh_token');
    expect(repository.state.tokens.map((token) => token.kind)).toEqual(['acesso']);
  });
});

describe('renovação', () => {
  it('acesso até 12:15:00; renovação até 2027-02-03T12:00:00Z', async () => {
    const tokens = await exchange(await authorize());
    at('2027-01-04T12:14:59.999Z');
    expect(await active(tokens)).toBe(true);
    at('2027-01-04T12:15:00Z');
    expect(await active(tokens)).toBe(false);
    at('2027-02-03T12:00:00Z');
    expect(await failure(refresh(tokens.refresh_token!))).toMatchObject(GRANT_ERROR);
    at('2027-02-03T11:59:59Z');
    // Perto do fim, o acesso não passa do prazo da família.
    await expect(refresh(tokens.refresh_token!)).resolves.toMatchObject({ expires_in: 1 });
  });

  it('troca os dois tokens e NÃO estica o prazo da família', async () => {
    const first = await exchange(await authorize());
    at('2027-01-20T12:00:00Z');
    const second = await refresh(first.refresh_token!);
    expect(second.access_token).not.toBe(first.access_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(await active(second)).toBe(true);
    const renewals = repository.state.tokens.filter((token) => token.kind === 'renovacao');
    expect(renewals.map((token) => token.expiresAt.toISOString())).toEqual(['2027-02-03T12:00:00.000Z', '2027-02-03T12:00:00.000Z']);
  });

  it('o acesso antigo cai na hora da renovação', async () => {
    const first = await exchange(await authorize());
    at('2027-01-04T12:05:00Z');
    await refresh(first.refresh_token!);
    expect(await active(first)).toBe(false);
  });

  it('renovação antiga reapresentada: a família inteira cai, inclusive a renovação nova', async () => {
    const first = await exchange(await authorize());
    const second = await refresh(first.refresh_token!);
    const third = await refresh(second.refresh_token!);
    const other = await exchange(await authorize());
    expect(await failure(refresh(first.refresh_token!))).toMatchObject(GRANT_ERROR);
    expect(await active(third)).toBe(false);
    expect(await failure(refresh(third.refresh_token!))).toMatchObject(GRANT_ERROR);
    expect(repository.state.tokens.filter((token) => token.familyId === repository.state.grants[0]!.id).every((token) => token.revokedAt)).toBe(true);
    // A outra autorização da mesma pessoa continua.
    expect(await active(other)).toBe(true);
    expect(reasons()).toContain('renovacao_reutilizada');
  });

  it('escopo só diminui, e a renovação guarda o original', async () => {
    const first = await exchange(await authorize());
    expect(await failure(refresh(first.refresh_token!, { scope: 'sales:read actions:propose' }))).toMatchObject({ error: 'invalid_scope' });
    const second = await refresh(first.refresh_token!, { scope: 'sales:read' });
    expect(second.scope).toBe('sales:read');
    await expect(service.introspect(second.access_token, MCP)).resolves.toMatchObject({ scopes: ['sales:read'] });
    await expect(refresh(second.refresh_token!)).resolves.toMatchObject({ scope: 'sales:read balances:read' });
  });

  it('aplicativo ou recurso trocado, ou token de acesso no lugar: recusado sem gastar a renovação', async () => {
    const tokens = await exchange(await authorize());
    expect(await failure(refresh(tokens.refresh_token!, { clientId: 'https://outro.exemplo/cliente.json' }))).toMatchObject(GRANT_ERROR);
    expect(await failure(refresh(tokens.refresh_token!, { resource: API }))).toMatchObject({ error: 'invalid_target' });
    expect(await failure(refresh(tokens.access_token))).toMatchObject(GRANT_ERROR);
    await expect(refresh(tokens.refresh_token!)).resolves.toBeTruthy();
  });
});

describe('introspecção', () => {
  it('diz pessoa, empresa, aplicativo, escopos e recurso; nunca o perfil', async () => {
    const tokens = await exchange(await authorize());
    const result = await service.introspect(tokens.access_token, 'HTTPS://API.sintetico.exemplo/mcp');
    expect(result).toEqual({
      active: true, tokenId: expect.any(String), grantId: repository.state.grants[0]!.id, ...A, userId: 'pessoa-1', clientId: CIMD, scopes: ['sales:read', 'balances:read'], resource: MCP,
      expiresAt: new Date('2027-01-04T12:15:00Z'),
    });
  });

  it('outro recurso, renovação no lugar do acesso, desconhecido ou malformado → inativo, sem motivo', async () => {
    const tokens = await exchange(await authorize());
    for (const [token, resource] of [[tokens.access_token, API], [tokens.access_token, `${MCP}/`], [tokens.access_token, ''], [tokens.refresh_token!, MCP], [`dz23_oat_${'a'.repeat(43)}`, MCP], ['', MCP], [`${tokens.access_token} `, MCP]] as const) {
      expect(await service.introspect(token, resource)).toEqual({ active: false });
    }
  });
});

describe('revogação', () => {
  it('pela renovação cai a família; pelo acesso, só ele; desconhecido não é erro', async () => {
    const tokens = await exchange(await authorize());
    await service.revoke({ clientId: CIMD, token: tokens.access_token, requestId: 'r' });
    expect(await active(tokens)).toBe(false);
    const second = await refresh(tokens.refresh_token!);
    await service.revoke({ clientId: CIMD, token: second.refresh_token!, requestId: 'r' });
    expect(await active(second)).toBe(false);
    await failure(refresh(second.refresh_token!));
    await expect(service.revoke({ clientId: CIMD, token: `dz23_oat_${'a'.repeat(43)}`, requestId: 'r' })).resolves.toBeUndefined();
    await expect(service.revoke({ clientId: CIMD, token: 'x', requestId: 'r' })).resolves.toBeUndefined();
  });

  it('aplicativo não revoga token de outro', async () => {
    const tokens = await exchange(await authorize());
    await failure(service.revoke({ clientId: 'https://outro.exemplo/cliente.json', token: tokens.refresh_token!, requestId: 'r' }));
    expect(await active(tokens)).toBe(true);
  });

  it('"Desconectar": só na empresa e (com userId) só a própria; antes da troca o código também morre', async () => {
    const tokens = await exchange(await authorize());
    const [entry] = await service.listGrants(A, 'pessoa-1');
    expect(entry).toMatchObject({ clientName: 'Assistente SINTETICO', grant: { clientId: CIMD, lastUsedAt: now } });
    expect(await service.listGrants(A, 'pessoa-2')).toEqual([]);
    expect(await service.listGrants(B)).toEqual([]);
    const grantId = entry!.grant.id;
    expect(await service.revokeGrant({ ...B, grantId, requestId: 'r' })).toBe(false);
    expect(await service.revokeGrant({ ...A, grantId, userId: 'pessoa-2', requestId: 'r' })).toBe(false);
    expect(await service.revokeGrant({ ...A, grantId: 'nao-e-uuid', requestId: 'r' })).toBe(false);
    expect(await active(tokens)).toBe(true);
    expect(await service.revokeGrant({ ...A, grantId, userId: 'pessoa-1', requestId: 'r' })).toBe(true);
    expect(await active(tokens)).toBe(false);
    expect(await service.listGrants(A)).toEqual([]);

    const pending = await authorize();
    expect(await service.listGrants(A)).toEqual([]);
    await service.revokeGrant({ ...A, grantId: repository.state.grants[1]!.id, requestId: 'r' });
    expect(await failure(exchange(pending))).toMatchObject(GRANT_ERROR);
  });
});

describe('FIX-F7-W1: a pessoa saiu da empresa', () => {
  it('renovar é recusado, a família cai e voltar para a empresa não ressuscita o acesso', async () => {
    const tokens = await exchange(await authorize());
    const other = await exchange(await authorize({}, A, 'pessoa-2'));
    repository.personActive = (scope, userId) => scope.companyId === A.companyId && userId !== 'pessoa-1';
    expect(await failure(refresh(tokens.refresh_token!))).toMatchObject(GRANT_ERROR);
    expect(reasons()).toContain('pessoa_sem_acesso');
    expect(await active(tokens)).toBe(false);
    await expect(refresh(other.refresh_token!)).resolves.toBeTruthy();
    repository.personActive = () => true;
    expect(await failure(refresh(tokens.refresh_token!))).toMatchObject(GRANT_ERROR);
    expect(await active(tokens)).toBe(false);
  });

  it('trocar o código é recusado e nenhum token nasce', async () => {
    const code = await authorize();
    repository.personActive = () => false;
    expect(await failure(exchange(code))).toMatchObject(GRANT_ERROR);
    expect(repository.state.tokens).toEqual([]);
    repository.personActive = () => true;
    expect(await failure(exchange(code))).toMatchObject(GRANT_ERROR);
  });

  it('pedido inválido não derruba a família nem conta que a pessoa saiu', async () => {
    const tokens = await exchange(await authorize());
    repository.personActive = () => false;
    await failure(refresh(tokens.refresh_token!, { clientId: 'https://outro.exemplo/cliente.json' }));
    expect(await active(tokens)).toBe(true);
  });
});

describe('R-F7-60: conta ou empresa fora de uso', () => {
  const inUse = () => ({ company: 'active', account: 'active' });

  it('suspensa: renovar é recusado sem gastar nada, com um registro só; ao voltar, os mesmos tokens valem', async () => {
    const tokens = await exchange(await authorize());
    const before = repository.state.events.length;
    repository.situation = () => ({ company: 'suspended', account: 'active' });
    // `invalid_grant` faria o aplicativo jogar o token fora; este código diz para tentar depois.
    for (let attempt = 0; attempt < 5; attempt += 1) expect(await failure(refresh(tokens.refresh_token!))).toMatchObject({ error: 'temporarily_unavailable', statusCode: 503, redirectTo: undefined });
    expect(repository.state.events.slice(before)).toMatchObject([{ action: 'renovacao_recusada', outcome: 'recusado', reasonCode: 'empresa_suspensa' }]);
    repository.situation = inUse;
    expect(await active(tokens)).toBe(true);
    const renewed = await refresh(tokens.refresh_token!);
    expect(await active(renewed)).toBe(true);
    // Outra suspensão, outro registro.
    repository.situation = () => ({ company: 'suspended', account: 'active' });
    await failure(refresh(renewed.refresh_token!));
    expect(reasons().filter((reason) => reason === 'empresa_suspensa')).toHaveLength(2);
  });

  it('suspensa: o código não é gasto e troca se ela voltar dentro do minuto', async () => {
    const code = await authorize();
    repository.situation = () => ({ company: 'active', account: 'suspended' });
    expect(await failure(exchange(code))).toMatchObject({ error: 'temporarily_unavailable' });
    expect(repository.state.tokens).toEqual([]);
    expect(reasons().at(-1)).toBe('conta_suspensa');
    repository.situation = inUse;
    await expect(exchange(code)).resolves.toBeTruthy();
  });

  it('suspensa não esconde o reuso: renovação antiga reapresentada continua derrubando a família', async () => {
    const first = await exchange(await authorize());
    const second = await refresh(first.refresh_token!);
    repository.situation = () => ({ company: 'suspended', account: 'active' });
    expect(await failure(refresh(first.refresh_token!))).toMatchObject(GRANT_ERROR);
    repository.situation = inUse;
    expect(await active(second)).toBe(false);
  });

  it('encerrada: renovar derruba a família e reabrir não ressuscita', async () => {
    const tokens = await exchange(await authorize());
    repository.situation = () => ({ company: 'archived', account: 'active' });
    expect(await failure(refresh(tokens.refresh_token!))).toMatchObject(GRANT_ERROR);
    expect(reasons()).toContain('empresa_encerrada');
    repository.situation = inUse;
    expect(await active(tokens)).toBe(false);
  });

  it.each([
    ['suspended', 'active', 'temporarily_unavailable'], ['active', 'suspended', 'temporarily_unavailable'], ['archived', 'active', 'access_denied'], [undefined, 'active', 'temporarily_unavailable'], ['active', undefined, 'temporarily_unavailable'],
  ])('autorização nova com empresa %s e conta %s: nem abre nem aprova, e volta ao aplicativo', async (company, account, error) => {
    const { requestHash } = await service.startAuthorization(params(), A);
    repository.situation = () => ({ company, account });
    for (const work of [service.startAuthorization(params(), A), service.approve({ ...A, params: params(), userId: 'pessoa-1', requestHash, requestId: 'r' })]) {
      const refused = await failure(work);
      expect(refused.error).toBe(error);
      expect(Object.fromEntries(new URL(refused.redirectTo!).searchParams)).toEqual({ error, state: 'estado-sintetico', iss: ISSUER });
    }
    expect(repository.state.grants).toEqual([]);
    await expect(service.deny(params(), A)).resolves.toBeTruthy();
  });

  it('em teste e com pagamento atrasado a conta continua em uso', async () => {
    let tokens = await exchange(await authorize());
    for (const account of ['trial', 'past_due', 'active']) {
      repository.situation = () => ({ company: 'active', account });
      tokens = await refresh(tokens.refresh_token!);
    }
  });
});

describe('FIX-F7-W1: servidores com relógios diferentes', () => {
  it('quem renova com o relógio atrasado não grava um token com mais de 30 dias nem data anterior à família', async () => {
    const tokens = await exchange(await authorize());
    at('2027-01-04T11:59:58Z');
    await expect(refresh(tokens.refresh_token!)).resolves.toMatchObject({ expires_in: 900 });
    for (const token of repository.state.tokens) {
      expect(token.createdAt.getTime()).toBeGreaterThanOrEqual(Date.parse('2027-01-04T12:00:00Z'));
      expect(token.expiresAt.getTime() - token.createdAt.getTime()).toBeLessThanOrEqual(30 * 24 * 60 * 60_000);
    }
  });
});

describe('aplicativo cadastrado à mão', () => {
  const register = (confidential: boolean) => service.registerClient({ ...A, name: ' Integrador SINTETICO ', redirectUris: ['https://integrador.exemplo/volta'], confidential, actorId: 'dona-1', requestId: 'r' });
  const local = (clientId: string) => ({ client_id: clientId, redirect_uri: 'https://integrador.exemplo/volta' });

  it('confidencial: o segredo aparece uma vez, só o resumo é guardado e a troca o exige', async () => {
    const { client, clientSecret } = await register(true);
    expect(client).toMatchObject({ ...A, kind: 'cadastrado', name: 'Integrador SINTETICO', createdBy: 'dona-1', secretHash: createHash('sha256').update(clientSecret!).digest('hex') });
    const code = await authorize(local(client.clientId));
    for (const wrong of [undefined, '', `${clientSecret!.slice(0, -1)}!`]) {
      expect(await failure(exchange(code, { clientId: client.clientId, clientSecret: wrong }))).toMatchObject({ error: 'invalid_client', statusCode: 401 });
    }
    const tokens = await exchange(code, { clientId: client.clientId, clientSecret });
    expect(await failure(refresh(tokens.refresh_token!, { clientId: client.clientId }))).toMatchObject({ error: 'invalid_client' });
    await expect(refresh(tokens.refresh_token!, { clientId: client.clientId, clientSecret })).resolves.toBeTruthy();
  });

  it('só existe na empresa que cadastrou, com retorno exato', async () => {
    const { client } = await register(false);
    expect(await failure(service.startAuthorization(params(local(client.clientId)), B))).toMatchObject({ error: 'invalid_client', redirectTo: undefined });
    expect(await failure(service.startAuthorization(params({ client_id: client.clientId }), A))).toMatchObject({ error: 'invalid_request', redirectTo: undefined });
    for (const redirectUris of [[], ['http://integrador.exemplo/volta'], ['https://integrador.exemplo/volta#x']]) {
      await failure(service.registerClient({ ...A, name: 'x', redirectUris, confidential: false, actorId: 'dona-1', requestId: 'r' }));
    }
    await failure(service.registerClient({ ...A, name: ' ', redirectUris: [REDIRECT], confidential: false, actorId: 'dona-1', requestId: 'r' }));
  });

  it('desativar derruba as autorizações e impede novas; em outra empresa não alcança', async () => {
    const { client } = await register(false);
    const tokens = await exchange(await authorize(local(client.clientId)), { clientId: client.clientId });
    const pending = await authorize(local(client.clientId));
    expect(await service.disableClient({ ...B, id: client.id, actorId: 'dona-2', requestId: 'r' })).toBe(false);
    expect(await active(tokens)).toBe(true);
    expect(await service.disableClient({ ...A, id: client.id, actorId: 'dona-1', requestId: 'r' })).toBe(true);
    expect(await active(tokens)).toBe(false);
    await failure(exchange(pending, { clientId: client.clientId }));
    await failure(service.startAuthorization(params(local(client.clientId)), A));
  });

  it('CIMD bloqueado pela empresa não volta por o documento continuar no ar', async () => {
    await authorize();
    await service.disableClient({ ...A, id: repository.state.clients[0]!.id, actorId: 'dona-1', requestId: 'r' });
    expect(await failure(service.startAuthorization(params(), A))).toMatchObject({ error: 'invalid_client' });
    await expect(service.startAuthorization(params(), B)).resolves.toBeTruthy();
  });
});

describe('nada vaza', () => {
  it('token, código, segredo e verificador não aparecem em guarda, trilha, erro nem saída do processo', async () => {
    const written: string[] = [];
    for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, 'write').mockImplementation((chunk) => { written.push(String(chunk)); return true; });
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, method).mockImplementation((...values) => { written.push(JSON.stringify(values)); });
    const secrets: string[] = [VERIFIER];
    const errors: unknown[] = [];
    try {
      const { client, clientSecret } = await service.registerClient({ ...A, name: 'Integrador SINTETICO', redirectUris: [REDIRECT], confidential: true, actorId: 'dona-1', requestId: 'r' });
      const credentials = { clientId: client.clientId, clientSecret };
      const code = await authorize({ client_id: client.clientId });
      errors.push(await failure(exchange(code, { ...credentials, codeVerifier: 'x'.repeat(43) })), await failure(exchange(code, { ...credentials, clientSecret: `${clientSecret}x` })));
      const first = await exchange(code, credentials);
      const second = await refresh(first.refresh_token!, credentials);
      errors.push(await failure(refresh(first.refresh_token!, credentials)), await failure(exchange(code, credentials)), await failure(refresh(second.refresh_token!, credentials)));
      secrets.push(clientSecret!, code, first.access_token, first.refresh_token!, second.access_token, second.refresh_token!);
    } finally {
      vi.restoreAllMocks();
    }
    const visible = JSON.stringify([repository.state, written, errors.map((error) => ({ ...(error as object), message: (error as Error).message, stack: (error as Error).stack, cause: (error as Error).cause }))]);
    for (const secret of secrets) {
      expect(visible).not.toContain(secret);
      expect(visible).not.toContain(secret.replace(/^dz23_o.._/u, ''));
    }
    expect(repository.state.events.length).toBeGreaterThan(8);
  });

  it('toda comparação de resumo, desafio e segredo passa por constantTimeEqual (timingSafeEqual)', () => {
    const source = readFileSync(new URL('../api/src/oauth-server/oauth.service.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/(?:Hash|Secret|codeChallenge|codeVerifier)\s*(?:===|!==)(?!\s*(?:null|undefined))/u);
    expect(source.match(/constantTimeEqual\(/gu)!.length).toBe(5);
    expect(readFileSync(new URL('../api/src/oauth-server/pkce.ts', import.meta.url), 'utf8')).toContain('a.length === b.length && timingSafeEqual(a, b)');
  });
});

describe('montagem', () => {
  it('recusa emissor sem https, recurso fora da forma canônica e escopo que não é do OAuth', () => {
    const build = (extra: object) => () => new OAuthService({ repository, issuer: ISSUER, clientMetadata: { resolve: async () => metadata }, resources: [{ uri: MCP, scopes: ['sales:read'] }], ...extra });
    expect(build({})).not.toThrow();
    expect(build({ issuer: 'http://api.sintetico.exemplo' })).toThrow('OAUTH_ISSUER_INVALID');
    expect(build({ resources: [{ uri: 'HTTPS://api.sintetico.exemplo/mcp', scopes: ['sales:read'] }] })).toThrow('OAUTH_RESOURCE_INVALID');
    expect(build({ resources: [{ uri: MCP, scopes: ['whatsapp:send'] }] })).toThrow('OAUTH_RESOURCE_SCOPE_INVALID');
  });

  it('produção sem banco não cai na guarda em memória', async () => {
    const database = { health: async () => ({ status: 'disconnected' }) } as unknown as Parameters<typeof createOAuthRepository>[1];
    const config = (env: string) => ({ get: () => env }) as unknown as Parameters<typeof createOAuthRepository>[0];
    await expect(createOAuthRepository(config('production'), database)).rejects.toThrow('OAUTH_REPOSITORY_UNAVAILABLE');
    await expect(createOAuthRepository(config('test'), database)).resolves.toBeInstanceOf(InMemoryOAuthRepository);
  });
});
