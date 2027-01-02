import { describe, expect, it, vi } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { ACCESS_ACTIONS, ACCESS_RESOURCES } from '../api/src/access-control/access.types.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { COMPANY_WIDE_RESOURCES, supportsOwnOnly } from '../shared/src/access-control.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { buildTestApp } from './helpers/app.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { AccessAction, AccessResource, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * "Só os seus" só existe onde o registro tem dono. Nas áreas da empresa inteira (lotes, DDA, extrato, conciliação, conexões, contas,
 * configurações…) a marca é recusada ao salvar o perfil e, no perfil que já a tinha, não dá acesso a nada.
 */
const profile = (resource: AccessResource, actions: readonly AccessAction[], ownOnly: boolean): EffectiveAccess => ({
  profileId: 'p', profileName: 'Perfil', isOwner: false, grants: [{ resource, actions: [...actions], ownOnly }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});

describe('a marca "só os seus" por área', () => {
  it('área da empresa inteira: com a marca nenhuma ação vale, com registro ou sem; sem a marca vale como antes', () => {
    for (const resource of COMPANY_WIDE_RESOURCES) for (const action of ACCESS_ACTIONS) {
      for (const record of [undefined, { ownerId: 'eu', bankAccountId: 'c', costCenterId: 'c' }, { ownerId: 'outro' }]) {
        const target = { resource, action, ...(record ? { record } : {}) };
        expect(decideAccess('eu', profile(resource, ACCESS_ACTIONS, true), target), `${resource}.${action}`).toEqual({ allowed: false, code: 'ACCESS_OWN_ONLY' });
      }
      expect(decideAccess('eu', profile(resource, ACCESS_ACTIONS, false), { resource, action }).allowed).toBe(true);
    }
  });

  it('a lista de áreas da empresa inteira é esta; tirar uma daqui pede, antes, dono em cada registro dela', () => {
    expect([...COMPANY_WIDE_RESOURCES].sort()).toEqual(['audit', 'bank_accounts', 'finance_setup', 'fiscal_received', 'fiscal_setup', 'inventory', 'payment_batches', 'reconciliation', 'settings', 'users']);
  });

  it('área com dono: a marca continua separando o próprio do alheio', () => {
    for (const resource of ACCESS_RESOURCES.filter(supportsOwnOnly)) {
      const access = profile(resource, ACCESS_ACTIONS, true);
      const scopes = { bankAccountId: 'c', costCenterId: 'c' };
      expect(decideAccess('eu', access, { resource, action: 'view' }).allowed).toBe(true);
      expect(decideAccess('eu', access, { resource, action: 'view', record: { ownerId: 'eu', ...scopes } }).allowed).toBe(true);
      expect(decideAccess('eu', access, { resource, action: 'view', record: { ownerId: 'outro', ...scopes } }).allowed).toBe(false);
    }
  });

  it('ninguém ganha acesso: o que a marca permite é sempre parte do que o mesmo perfil sem ela permite', () => {
    for (const resource of ACCESS_RESOURCES) for (const action of ACCESS_ACTIONS) for (const ownerId of ['eu', 'outro']) {
      const target = { resource, action, record: { ownerId, bankAccountId: 'c', costCenterId: 'c' } };
      const marked = decideAccess('eu', profile(resource, ['view', 'edit'], true), target).allowed;
      if (marked) expect(decideAccess('eu', profile(resource, ['view', 'edit'], false), target).allowed).toBe(true);
    }
  });

  it('nenhum perfil pronto usa a marca numa área da empresa inteira', () => {
    for (const preset of Object.values(PRESET_PROFILES)) {
      expect(preset.grants.filter((grant) => grant.ownOnly && !supportsOwnOnly(grant.resource))).toEqual([]);
    }
  });

  // Em duas metades: salvar perfil tem limite de 30 pedidos por minuto.
  it.each([0, 1])('salvar: a marca nas áreas da empresa inteira é recusada com o nome da área; nas outras é aceita (metade %i)', { timeout: 60_000 }, async (half) => {
    const { app, close } = await buildTestApp({ RATE_LIMIT_MAX: '2000', RATE_LIMIT_SESSION_MAX: '2000' }, accessTestMemberData());
    try {
      for (const resource of ACCESS_RESOURCES.filter((_resource, index) => index % 2 === half)) {
        const response = await sendAs(app, 'dono-1', { method: 'POST', url: '/api/access/profiles', payload: { name: `Perfil ${resource}`, grants: [{ resource, actions: ['view'], ownOnly: true }] } });
        if (supportsOwnOnly(resource)) expect([errorCode(response.body), response.statusCode], `${resource}: ${response.body}`).not.toEqual(expect.arrayContaining([expect.stringMatching(/UNSUPPORTED|RATE_LIMIT/u)]));
        else {
          expect(response.statusCode, response.body).toBe(400);
          expect(errorCode(response.body)).toBe('ACCESS_OWN_ONLY_UNSUPPORTED');
          expect(response.body).toContain('áreas da empresa inteira');
        }
      }
    } finally { await close(); }
  });

  it('toda rota que só exige áreas da empresa inteira recusa o perfil que só tem a marca', { timeout: 300_000 }, async () => {
    const context = await buildTestApp({ RATE_LIMIT_MAX: '2000', RATE_LIMIT_SESSION_MAX: '2000' }, {
      ...accessTestMemberData(), billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
    });
    try {
      const marked = { ...profile('audit', ACCESS_ACTIONS, true), grants: ACCESS_RESOURCES.map((resource) => ({ resource, actions: [...ACCESS_ACTIONS], ownOnly: true })) };
      vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(marked);
      const routes = Object.entries(ROUTE_ACCESS_INVENTORY).filter(([, decision]) => decision.kind === 'profile' && decision.probe === 'deny'
        && decision.checks.length > 0 && decision.checks.every(([resource]) => !supportsOwnOnly(resource))).map(([route]) => route);
      for (const family of ['payment-batches', 'dda', 'reconciliation', 'bank-connections']) expect(routes.some((route) => route.includes(family)), family).toBe(true);
      const open: string[] = [];
      for (const route of routes) {
        const [method, path] = route.split(' ') as [HttpMethod, string];
        const response = await sendAs(context.app, 'admin-1', { method, url: path.replace(/:[A-Za-z]+/gu, '11111111-1111-4111-8111-111111111111'), ...(method === 'GET' || method === 'DELETE' ? {} : { payload: {} }) });
        if (response.statusCode !== 403 || !errorCode(response.body)?.startsWith('ACCESS_')) open.push(`${route} → ${response.statusCode} ${errorCode(response.body) ?? ''}`);
      }
      expect(open).toEqual([]);
    } finally { await context.close(); }
  });
});
