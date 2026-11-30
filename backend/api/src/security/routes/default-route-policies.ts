import { InMemoryRoutePolicyRegistry } from './route-policy.registry.js';

import type { ProtectedRoutePolicy } from './protected-route-policy.types.js';

export const systemRoutePolicies: ProtectedRoutePolicy[] = [
  { method: 'GET', path: '/api/health', mode: 'public', description: 'System health endpoint.' },
  { method: 'GET', path: '/api/live', mode: 'public', description: 'System liveness endpoint.' },
  { method: 'GET', path: '/api/ready', mode: 'public', description: 'System readiness endpoint.' },
  { method: 'GET', path: '/api/version', mode: 'public', description: 'System version endpoint.' },
];

export const futureProtectedRouteContracts: ProtectedRoutePolicy[] = [
  {
    method: 'POST',
    path: '/api/storage/internal-upload',
    mode: 'permission',
    description: 'Future internal storage upload route contract.',
    permission: {
      permission: 'sofia:memory:index',
      context: { tenantId: ':tenantId' },
    },
  },
  {
    method: 'POST',
    path: '/api/sofia/memory',
    mode: 'permission',
    description: 'Future Sofia memory index route contract.',
    permission: {
      permission: 'sofia:memory:index',
      context: { tenantId: ':tenantId' },
    },
  },
  {
    method: 'POST',
    path: '/api/sofia/forget',
    mode: 'permission',
    description: 'Future Sofia forget route contract.',
    permission: {
      permission: 'sofia:forget:memory_document',
      context: { tenantId: ':tenantId' },
    },
  },
  {
    method: 'GET',
    path: '/api/admin/platform',
    mode: 'permission',
    description: 'Future platform administration route contract.',
    permission: {
      permission: 'sofia:forget:tenant',
      context: { tenantId: ':tenantId', explicitAllowTenantWide: true },
    },
  },
];

export function createDefaultRoutePolicyRegistry(): InMemoryRoutePolicyRegistry {
  const registry = new InMemoryRoutePolicyRegistry();

  for (const policy of systemRoutePolicies) {
    registry.register(policy);
  }

  return registry;
}
