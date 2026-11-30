import { createDefaultRoutePolicyRegistry } from '../security/index.js';

import type { FastifyInstance } from 'fastify';
import type { RoutePolicyRegistry } from '../security/index.js';

declare module 'fastify' {
  interface FastifyInstance {
    routePolicyRegistry: RoutePolicyRegistry;
    routePolicyInventory: RoutePolicyInventoryEntry[];
  }
}

export type RoutePolicyInventoryEntry = {
  method: string;
  path: string;
};

export async function registerRoutePolicyPlugin(app: FastifyInstance): Promise<void> {
  app.decorate('routePolicyRegistry', createDefaultRoutePolicyRegistry());
  app.decorate('routePolicyInventory', []);
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      const entry = { method: method.toUpperCase(), path: route.url };
      if (!app.routePolicyInventory.some((item) => item.method === entry.method && item.path === entry.path)) {
        app.routePolicyInventory.push(entry);
      }
    }
  });
}

export function routePolicyCoverage(app: FastifyInstance): {
  registered: RoutePolicyInventoryEntry[];
  uncovered: RoutePolicyInventoryEntry[];
} {
  const registered: RoutePolicyInventoryEntry[] = [];
  const uncovered: RoutePolicyInventoryEntry[] = [];
  for (const route of app.routePolicyInventory) {
    (app.routePolicyRegistry.match(route.method, route.path).matched ? registered : uncovered).push(route);
  }
  return { registered, uncovered };
}
