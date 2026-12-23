import { describe, expect, it } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { DelegatedPrincipalService, intersectAccess } from '../api/src/oauth-server/delegated-principal.js';
import { InMemoryOAuthRepository, OAuthService } from '../api/src/oauth-server/index.js';
import { s256Challenge } from '../api/src/oauth-server/pkce.js';
import { ACCESS_ACTIONS, ACCESS_RESOURCES } from '../shared/src/access-control.js';
import { OAUTH_SCOPE_KEYS, scopesAllow } from '../shared/src/public-scopes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { MembershipContext, MembershipRole } from '../api/src/membership/index.js';
import type { UserContext } from '../api/src/users/index.js';
import type { PublicScope } from '../shared/src/public-scopes.js';

/* F7-B3 (REQ-F7-031, 032 e 050): identidade delegada = pessoa + vínculo + perfil lidos AGORA ∩ escopos. Dados SINTETICO. */
const ISSUER = 'https://api.sintetico.exemplo';
const API = `${ISSUER}/api/v1`;
const MCP = `${ISSUER}/mcp`;
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const REDIRECT = 'https://app.sintetico.exemplo/retorno';
const UNIT = '11111111-1111-4111-8111-111111111111';
const A = { tenantId: 'inquilino-sintetico', companyId: 'empresa-a' };
const profile = (over: Partial<EffectiveAccess> = {}): EffectiveAccess => ({
  profileId: 'p1', profileName: 'Financeiro SINTETICO', isOwner: false,
  grants: [{ resource: 'finance_receivables', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false }, { resource: 'sales', actions: ['view'], ownOnly: true }],
  scopes: { bankAccountIds: ['conta-1'], costCenterIds: 'all' }, ...over,
});

describe('F7-B3: acesso = perfil ∩ escopos', () => {
  it('corta o que o escopo não cobre e mantém "só os seus" e os escopos de conta', () => {
    const access = intersectAccess(profile(), ['receivables:read', 'sales:read', 'inventory:read']);
    expect(access.grants).toEqual([{ resource: 'finance_receivables', actions: ['view'], ownOnly: false }, { resource: 'sales', actions: ['view'], ownOnly: true }]);
    expect(access.scopes).toEqual({ bankAccountIds: ['conta-1'], costCenterIds: 'all' });
    expect(access.isOwner).toBe(false);
  });

  it('o dono não vira dono pelo token: só os recursos dos escopos, em qualquer registro', () => {
    const access = intersectAccess(profile({ isOwner: true, grants: [], scopes: { bankAccountIds: [], costCenterIds: [] } }), ['receivables:read']);
    expect(access.isOwner).toBe(false);
    expect(decideAccess('dono', access, { resource: 'finance_receivables', action: 'view', record: { ownerId: 'outra', bankAccountId: 'x', costCenterId: 'y' } })).toEqual({ allowed: true });
    expect(decideAccess('dono', access, { resource: 'finance_receivables', action: 'edit' }).allowed).toBe(false);
    expect(decideAccess('dono', access, { resource: 'users', action: 'view' }).allowed).toBe(false);
  });

  it('nunca passa da pessoa nem do escopo, em todo recurso e ação, e nunca aprova nem exclui', () => {
    const everything = profile({ grants: ACCESS_RESOURCES.map((resource) => ({ resource, actions: [...ACCESS_ACTIONS], ownOnly: false })) });
    let allowed = 0;
    for (const person of [profile(), profile({ isOwner: true }), everything, profile({ grants: [] })]) {
      for (const scopes of [...OAUTH_SCOPE_KEYS.map((scope) => [scope]), [...OAUTH_SCOPE_KEYS], [] as PublicScope[]]) {
        const access = intersectAccess(person, scopes);
        for (const resource of ACCESS_RESOURCES) for (const action of ACCESS_ACTIONS) {
          if (!decideAccess('p', access, { resource, action }).allowed) continue;
          allowed += 1;
          expect(decideAccess('p', person, { resource, action }).allowed && scopesAllow(scopes, resource, action), `${scopes.join()} ${resource} ${action}`).toBe(true);
          expect(['approve', 'delete']).not.toContain(action);
        }
      }
    }
    expect(allowed).toBeGreaterThan(50);
  });
});

function setup(role: MembershipRole = 'company_owner') {
  const clock = { now: new Date('2027-01-04T12:00:00.000Z') };
  const state = { user: 'active', member: true, broken: '', access: profile(), reads: [] as string[] };
  const repository = new InMemoryOAuthRepository();
  repository.personActive = () => state.member;
  const oauth = new OAuthService({
    repository, issuer: ISSUER, now: () => clock.now, resources: [{ uri: API, scopes: OAUTH_SCOPE_KEYS }, { uri: MCP, scopes: OAUTH_SCOPE_KEYS }],
    clientMetadata: { resolve: async (clientId) => ({ clientId, name: 'Assistente SINTETICO', redirectUris: [REDIRECT], refreshAllowed: true }) },
  });
  const read = (name: string) => { state.reads.push(name); if (state.broken === name) throw new Error('banco fora SINTETICO'); };
  const service = new DelegatedPrincipalService({
    oauth, repository, now: () => clock.now,
    users: { validateUserActive: async ({ userId }) => {
      read('pessoa');
      return state.user === 'active' ? { valid: true, context: { userId } as UserContext } : { valid: false, code: 'USER_BLOCKED', message: '' };
    } },
    membership: { resolveMembership: async (_context, input) => {
      read('vinculo');
      if (!state.member) return { success: false, code: 'MEMBERSHIP_COMPANY_NOT_FOUND', message: '' };
      const base = { id: 'v', tenantId: A.tenantId, actorId: input.actorId, status: 'active' as const, createdAt: '', updatedAt: '' };
      const context: MembershipContext = {
        actorId: input.actorId, tenantId: A.tenantId, companyId: 'empresa-a', tenantMembership: { ...base, role: 'operator' }, companyMembership: { ...base, companyId: 'empresa-a', role },
        tenantRole: 'operator', companyRole: role, status: 'active', allowedCompanyIds: ['empresa-a', 'empresa-b'], allowedBusinessUnitIds: [UNIT], roles: [role],
      };
      return { success: true, context };
    } },
    access: { effectiveFor: async () => { read('perfil'); return state.access; } },
  });
  const token = async (scope = 'receivables:read', resource = API) => {
    const params = { response_type: 'code', client_id: 'https://app.sintetico.exemplo/c.json', redirect_uri: REDIRECT, scope, resource, code_challenge: s256Challenge(VERIFIER), code_challenge_method: 'S256' };
    const { requestHash } = await oauth.startAuthorization(params, A);
    const { redirectTo } = await oauth.approve({ ...A, params, userId: 'pessoa-1', requestHash, requestId: 'r' });
    return (await oauth.exchangeCode({ clientId: params.client_id, code: new URL(redirectTo).searchParams.get('code')!, codeVerifier: VERIFIER, requestId: 'r' })).access_token;
  };
  return { clock, state, repository, service, token };
}
type Setup = ReturnType<typeof setup>;

describe('F7-B3: quem é o token, a cada chamada', () => {
  it('lê pessoa, vínculo e perfil em TODA chamada; rebaixar o perfil vale na seguinte', async () => {
    const { state, service, token } = setup();
    const value = await token();
    expect((await service.resolve(value, API)).access.grants).toHaveLength(1);
    state.access = profile({ grants: [] });
    expect((await service.resolve(value, API)).access.grants).toEqual([]);
    expect([...state.reads].sort()).toEqual(['perfil', 'perfil', 'pessoa', 'pessoa', 'vinculo', 'vinculo']);
  });

  it('só a empresa do token, mesmo que a pessoa tenha outra; papel nunca acima de operador', async () => {
    const { service, token } = setup();
    const reader = await service.resolve(await token(), API);
    expect(reader.membershipContext).toMatchObject({ companyId: 'empresa-a', allowedCompanyIds: ['empresa-a'], allowedBusinessUnitIds: [UNIT] });
    expect(reader.actor).toMatchObject({ id: 'pessoa-1', role: 'viewer', companyId: 'empresa-a', companyIds: ['empresa-a'], businessUnitIds: [UNIT] });
    expect(reader.authContext.sessionId).toBeUndefined();
    expect((await service.resolve(await token('contacts:write'), API)).actor.role).toBe('operator');
    const viewer = setup('viewer');
    expect((await viewer.service.resolve(await viewer.token('contacts:write'), API)).actor.role).toBe('viewer');
  });

  it('diz se a pessoa é o dono (para as unidades), sem dar o acesso de dono', async () => {
    const { state, service, token } = setup();
    const value = await token();
    expect((await service.resolve(value, API)).personIsOwner).toBe(false);
    state.access = profile({ isOwner: true });
    expect(await service.resolve(value, API)).toMatchObject({ personIsOwner: true, access: { isOwner: false } });
  });

  it.each<[string, (s: Setup) => Promise<unknown>]>([
    ['token de outro recurso', async (s) => s.service.resolve(await s.token(), MCP)],
    ['token vencido', async (s) => { const value = await s.token(); s.clock.now = new Date('2027-01-04T12:15:00.000Z'); return s.service.resolve(value, API); }],
    ['token inventado', async (s) => s.service.resolve(`dz23_oat_${'a'.repeat(43)}`, API)],
    ['pessoa bloqueada', async (s) => { const value = await s.token(); s.state.user = 'blocked'; return s.service.resolve(value, API); }],
    ['pessoa fora da empresa', async (s) => { const value = await s.token(); s.state.member = false; return s.service.resolve(value, API); }],
  ])('%s → 401 sem dizer o motivo', async (_name, work) => {
    await expect(work(setup())).rejects.toMatchObject({ statusCode: 401, code: 'OAUTH_TOKEN_INVALID', message: 'O acesso deste aplicativo não vale mais. Autorize o aplicativo de novo.' });
  });

  it('quem saiu perde a autorização na primeira chamada: voltar à empresa não a traz de volta (R-F7-36)', async () => {
    const { state, repository, service, token } = setup();
    const value = await token();
    state.member = false;
    await expect(service.resolve(value, API)).rejects.toMatchObject({ statusCode: 401 });
    state.member = true;
    await expect(service.resolve(value, API)).rejects.toMatchObject({ statusCode: 401 });
    expect(repository.state.events.at(-1)).toMatchObject({ action: 'familia_revogada', reasonCode: 'pessoa_sem_acesso' });
  });

  it.each([
    ['empresa suspensa', { company: 'suspended', account: 'active' }, 'empresa_suspensa'], ['conta suspensa', { company: 'active', account: 'suspended' }, 'conta_suspensa'],
    ['empresa sem linha no banco', { company: undefined, account: 'active' }, 'empresa_desconhecida'], ['conta sem linha no banco', { company: 'active', account: undefined }, 'conta_desconhecida'],
  ])('R-F7-60: %s só bloqueia: 401 enquanto durar, um registro na trilha, e volta sem nova autorização', async (_name, situation, reasonCode) => {
    const { repository, service, token } = setup();
    const value = await token();
    const before = repository.state.events.length;
    repository.situation = () => situation;
    for (let call = 0; call < 5; call += 1) await expect(service.resolve(value, API)).rejects.toMatchObject({ statusCode: 401, code: 'OAUTH_TOKEN_INVALID' });
    expect(repository.state.events.slice(before)).toMatchObject([{ outcome: 'recusado', reasonCode }]);
    expect(repository.state.grants[0]!.revokedAt).toBeNull();
    repository.situation = () => ({ company: 'active', account: 'active' });
    await expect(service.resolve(value, API)).resolves.toMatchObject({ clientId: 'https://app.sintetico.exemplo/c.json' });
  });

  it.each([
    ['empresa arquivada', { company: 'archived', account: 'active' }, 'empresa_encerrada'], ['empresa desativada', { company: 'inactive', account: 'suspended' }, 'empresa_encerrada'],
    ['conta desativada', { company: 'suspended', account: 'inactive' }, 'conta_encerrada'],
  ])('R-F7-60: %s derruba a autorização, e reabrir não a traz de volta', async (_name, situation, reasonCode) => {
    const { repository, service, token } = setup();
    const value = await token();
    repository.situation = () => situation;
    await expect(service.resolve(value, API)).rejects.toMatchObject({ statusCode: 401 });
    expect(repository.state.events.at(-1)).toMatchObject({ action: 'familia_revogada', reasonCode });
    repository.situation = () => ({ company: 'active', account: 'active' });
    await expect(service.resolve(value, API)).rejects.toMatchObject({ statusCode: 401 });
  });

  it('R-F7-60: quem saiu perde a autorização mesmo com a empresa suspensa', async () => {
    const { state, repository, service, token } = setup();
    const value = await token();
    repository.situation = () => ({ company: 'suspended', account: 'active' });
    state.member = false;
    await expect(service.resolve(value, API)).rejects.toMatchObject({ statusCode: 401 });
    expect(repository.state.events.at(-1)).toMatchObject({ action: 'familia_revogada', reasonCode: 'pessoa_sem_acesso' });
  });

  it('leitura passageira sem vínculo não derruba a autorização de quem continua na empresa', async () => {
    const { state, repository, service, token } = setup();
    const value = await token();
    repository.personActive = () => true;
    state.member = false;
    await expect(service.resolve(value, API)).rejects.toMatchObject({ statusCode: 401 });
    state.member = true;
    await expect(service.resolve(value, API)).resolves.toMatchObject({ clientId: 'https://app.sintetico.exemplo/c.json' });
  });

  it.each(['pessoa', 'vinculo', 'perfil'])('falha ao ler %s → negado com 503, e a autorização continua', async (what) => {
    const { state, repository, service, token } = setup();
    const value = await token();
    state.broken = what;
    await expect(service.resolve(value, API)).rejects.toMatchObject({ statusCode: 503, code: 'OAUTH_ACCESS_UNAVAILABLE' });
    expect(repository.state.grants[0]!.revokedAt).toBeNull();
  });
});
