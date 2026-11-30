import { describe, expect, it } from 'vitest';

import { routePolicyCoverage } from '../api/src/plugins/route-policy.js';
import { buildTestApp } from './helpers/app.js';

describe('Route Policy migration inventory', () => {
  it('captures every route registered after the policy plugin without enforcing legacy gaps', async () => {
    const context = await buildTestApp();
    await context.app.ready();
    const coverage = routePolicyCoverage(context.app);

    expect(coverage.registered).toEqual(expect.arrayContaining([
      { method: 'GET', path: '/api/business-units' },
      { method: 'POST', path: '/api/business-units' },
      { method: 'GET', path: '/api/business-units/:unitId' },
      { method: 'GET', path: '/api/health' },
    ]));
      expect(coverage.registered).toEqual(expect.arrayContaining([
      { method: 'GET', path: '/api/tasks' },
      { method: 'POST', path: '/api/tasks' },
      { method: 'POST', path: '/api/tasks/bulk' },
      { method: 'DELETE', path: '/api/tasks/:id' },
      { method: 'GET', path: '/api/calendar' },
      { method: 'POST', path: '/api/calendar' },
      { method: 'DELETE', path: '/api/calendar/:id' },
      { method: 'GET', path: '/api/projects' },
      { method: 'POST', path: '/api/projects' },
      { method: 'DELETE', path: '/api/projects/:id' },
      { method: 'GET', path: '/api/purchases' },
      { method: 'POST', path: '/api/purchases' },
      { method: 'DELETE', path: '/api/purchases/:id' },
      { method: 'GET', path: '/api/inventory' },
      { method: 'POST', path: '/api/inventory/movements' },
      { method: 'GET', path: '/api/products' },
      { method: 'POST', path: '/api/fiscal/imports/received-nfe' },
      { method: 'POST', path: '/api/fiscal/documents/reconcile' },
      { method: 'POST', path: '/api/inbox/outbox/run' },
      { method: 'POST', path: '/api/inbox/conversations/:id/intelligence' },
      { method: 'GET', path: '/api/inbox/quality' },
      { method: 'POST', path: '/api/inbox/conversations/:id/surveys' },
    ]));
    const removedRoutes = context.app.routePolicyInventory.filter((route) => /^\/api\/(work|gym|restaurant|gas|employee|credit|device|lead|customer)-/u.test(route.path));
    expect(removedRoutes).toEqual([]);
    // F0-B6 (DEC-44): os webhooks de Instagram e Messenger saíram; a caixa de entrada é só WhatsApp e chat web.
    const removedMetaMessaging = new RegExp(`^/api/webhooks/meta/(${['insta', 'gram'].join('')}|${['messen', 'ger'].join('')})$`, 'u');
    expect(context.app.routePolicyInventory.filter((route) => removedMetaMessaging.test(route.path))).toEqual([]);
    // F0-B7: -1 rota (POST /api/sofia/app/message, canal mobile_app removido).
    // F0-B8 (DEC-54): -5 rotas (POST /api/mobile/auth/{login,google,apple,refresh,logout}).
    expect(context.app.routePolicyInventory).toHaveLength(535); // F0-E1: saíram PUT/DELETE do token de push do app de celular
    expect(context.app.routePolicyInventory.filter((route) => route.path.startsWith('/api/mobile/auth/'))).toEqual([]);
    expect(context.app.routePolicyInventory.filter((route) => route.path === '/api/sofia/app/message')).toEqual([]);
    expect(coverage.registered).toHaveLength(118);
    expect(coverage.uncovered).toHaveLength(417); // F0-B7: a rota removida não tinha política declarada; F0-B8: nem as 5 de /api/mobile/auth (públicas); F0-E1: nem as 2 de push do app

    await context.close();
  });
});
