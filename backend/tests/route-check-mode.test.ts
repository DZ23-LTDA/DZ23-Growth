import { describe, expect, it } from 'vitest';

import { classifiedRoutes, isCheckModeKnown, profileReaches } from '../api/src/access-control/route-check-mode.js';
import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/* F7-FIX-K4 (PEND-211, item 5): rota com mais de uma permissão diz se basta uma ou se são todas. */
const many = Object.entries(ROUTE_ACCESS_INVENTORY).flatMap(([route, decision]) => (decision.kind === 'profile' && decision.checks.length > 1 ? [route] : []));
const accessTo = (...pairs: [string, string][]): EffectiveAccess => ({ profileId: 'p', profileName: 'P', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, grants: pairs.map(([resource, action]) => ({ resource, actions: [action], ownOnly: false })) }) as EffectiveAccess;
const reaches = (route: string, ...pairs: [string, string][]) => profileReaches(route, ROUTE_ACCESS_INVENTORY[route], 'u', accessTo(...pairs));

describe('F7-FIX-K4: rota de várias permissões', () => {
  it('toda rota do inventário com mais de uma permissão está classificada, uma vez, e a lista não tem sobra', () => {
    expect(many.filter((route) => !isCheckModeKnown(route))).toEqual([]);
    expect(classifiedRoutes().sort()).toEqual([...many].sort());
  });

  it('todas: uma só não basta. Uma delas: basta. Rota esquecida exige todas; fora do inventário, não', () => {
    expect(reaches('GET /api/reports/indicators/customer-health', ['reports', 'view'])).toBe(false);
    expect(reaches('GET /api/reports/indicators/customer-health', ['reports', 'view'], ['customers', 'view'])).toBe(true);
    expect(reaches('GET /api/finance/titles', ['finance_receivables', 'view'])).toBe(true);
    expect(reaches('GET /api/finance/balances', ['finance_receivables', 'view'])).toBe(false);
    const two = { ...ROUTE_ACCESS_INVENTORY['GET /api/reports/indicators/customer-health']! };
    expect(profileReaches('GET /api/rota/nova', two, 'u', accessTo(['reports', 'view']))).toBe(false);
    expect(profileReaches('GET /api/rota/nova', undefined, 'u', accessTo(['reports', 'view']))).toBe(false);
  });
});
