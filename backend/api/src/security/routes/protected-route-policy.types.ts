import type { FastifyRequest } from 'fastify';
import type { Permission } from '../permissions/index.js';
import type { RbacPolicyContext } from '../rbac/index.js';

export type RouteAuthMode = 'public' | 'optional' | 'authenticated' | 'permission';

export type RoutePermissionRequirement = {
  permission: Permission;
  context: RbacPolicyContext | ((request: FastifyRequest, params: Record<string, string>) => RbacPolicyContext);
};

export type ProtectedRoutePolicy = {
  method: string;
  path: string;
  mode: RouteAuthMode;
  description?: string;
  permission?: RoutePermissionRequirement;
};

export type RoutePolicyMatchResult = {
  matched: boolean;
  policy?: ProtectedRoutePolicy;
  params: Record<string, string>;
};

export interface RoutePolicyRegistry {
  register(policy: ProtectedRoutePolicy): void;
  match(method: string, path: string): RoutePolicyMatchResult;
  list(): ProtectedRoutePolicy[];
}
