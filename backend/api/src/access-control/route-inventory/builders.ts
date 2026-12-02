import type { AccessAction, AccessResource } from '../access.types.js';

/**
 * F2-A1: tipos e construtores de decisão do inventário de rotas, compartilhados entre o inventário
 * herdado da F1 (`route-access-inventory.ts`) e os fragmentos da F2 (`route-inventory/f2-<area>.ts`).
 * A semântica de cada tipo de decisão está documentada em `route-access-inventory.ts`.
 */
export type RouteAccessCheck = readonly [AccessResource, AccessAction];

export type RouteAccessDecision =
  | { kind: 'profile'; checks: readonly RouteAccessCheck[]; probe: 'deny' | 'filter' | 'record'; note?: string }
  | { kind: 'public' | 'self' | 'platform' | 'internal' | 'api-key' | 'member' | 'role'; reason: string };

/** Perfil vazio recebe 403 ACCESS_*. */
export const deny = (checks: readonly RouteAccessCheck[], note?: string): RouteAccessDecision => ({ kind: 'profile', checks, probe: 'deny', ...(note ? { note } : {}) });
/** Perfil vazio recebe lista vazia/sem itens (sem 403 geral). */
export const filter = (checks: readonly RouteAccessCheck[], note: string): RouteAccessDecision => ({ kind: 'profile', checks, probe: 'filter', note });
/** Depende do registro (403 ACCESS_* ou 404). */
export const byRecord = (checks: readonly RouteAccessCheck[], note: string): RouteAccessDecision => ({ kind: 'profile', checks, probe: 'record', note });
/** Decisão fora do perfil da empresa, sempre com o motivo. */
export const reason = (kind: Exclude<RouteAccessDecision['kind'], 'profile'>, text: string): RouteAccessDecision => ({ kind, reason: text });
