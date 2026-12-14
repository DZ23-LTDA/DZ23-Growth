import { PRESET_PROFILES } from '../../api/src/access-control/presets.js';
import { PRESET_PROFILE_KEYS } from '../../api/src/access-control/access.types.js';
import { ROUTE_ACCESS_FRAGMENTS } from '../../api/src/access-control/route-inventory/index.js';

import type { RouteAccessDecision } from '../../api/src/access-control/route-inventory/builders.js';
import type { AccessGrant, EffectiveAccess, PresetProfileKey } from '../../api/src/access-control/access.types.js';

/*
 * F4-H6 (REQ-F4-040, REQ-F4-041): matriz de acesso do fiscal DERIVADA do inventário. As rotas são as dos fragmentos
 * `f4-*` de `access-control/route-inventory/` (rota nova da F4 com política declarada entra sozinha, inclusive as de
 * NFCom e NFGás quando o fragmento delas chegar); o resultado esperado de cada perfil sai dos `checks` da própria
 * decisão (todos os pares recurso/ação exigidos, como o `preValidation` das rotas fiscais confere) e das concessões do
 * perfil pronto (`presets.ts`). Nada de lista de rotas escrita à mão.
 *
 * Escopo por registro, depois do portão (o portão só diz "passa" ou "403 antes do corpo"):
 *   - "só os seus": concessão `ownOnly` num recurso exigido (o vendedor no `fiscal: ver`) — a rota filtra pelo dono da
 *     operação de origem, devolve 404 para o registro de outra pessoa, ou recusa (403 ACCESS_OWN_ONLY / lista vazia
 *     marcada `restricted`) quando o dado é da empresa inteira;
 *   - empresa: tudo pela empresa da sessão (RLS); registro de outra empresa → 404.
 * O teste de unidade confere o portão; o de integração (Postgres) confere o escopo com registro de verdade.
 */
export const F4_FRAGMENT_PREFIX = 'f4-';

export type F4InventoryRoute = { readonly fragment: string; readonly decision: RouteAccessDecision };

/** Todas as rotas dos fragmentos `f4-*`, na ordem do inventário. */
export function f4InventoryRoutes(): Map<string, F4InventoryRoute> {
  const routes = new Map<string, F4InventoryRoute>();
  for (const fragment of ROUTE_ACCESS_FRAGMENTS) {
    if (!fragment.name.startsWith(F4_FRAGMENT_PREFIX)) continue;
    for (const [route, decision] of Object.entries(fragment.routes)) routes.set(route, { fragment: fragment.name, decision });
  }
  return routes;
}

export const F4_PROFILE_KEYS: readonly PresetProfileKey[] = PRESET_PROFILE_KEYS;

export const F4_PROFILE_LABELS: Readonly<Record<PresetProfileKey, string>> = {
  dono: 'Dono', administrador: 'Administrador', financeiro: 'Financeiro', vendedor: 'Vendedor', comprador: 'Comprador',
  atendente: 'Atendente', contador: 'Contador', somente_leitura: 'Somente leitura',
  // F5-A1: presets novos (sem nada fiscal: a matriz confere que recebem 403 em toda rota da F4 pelo perfil).
  operador_caixa: 'Operador de caixa', tecnico: 'Técnico', estoquista: 'Estoquista',
};

function grantsOf(key: PresetProfileKey): AccessGrant[] {
  return PRESET_PROFILES[key].grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly }));
}

export function f4EffectiveAccess(key: PresetProfileKey): EffectiveAccess {
  return {
    profileId: `h6:${key}`, profileName: F4_PROFILE_LABELS[key], isOwner: PRESET_PROFILES[key].isOwner, grants: grantsOf(key),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

export type F4Expected =
  | { readonly kind: 'profile'; readonly allowed: boolean; readonly ownOnly: boolean; readonly label: string }
  | { readonly kind: 'public' | 'role' | 'other'; readonly label: string };

/** O que o perfil pronto recebe na rota, pela decisão do inventário. */
export function f4ExpectedFor(key: PresetProfileKey, decision: RouteAccessDecision): F4Expected {
  if (decision.kind === 'public') return { kind: 'public', label: 'público' };
  // Papel da empresa: só o dono (company_owner) e o administrador da empresa (company_admin); o membro de teste do perfil
  // 'administrador' tem o papel 'manager', que não gerencia integrações.
  if (decision.kind === 'role') return { kind: 'role', label: key === 'dono' ? '200 (papel)' : '403 (papel)' };
  if (decision.kind !== 'profile') return { kind: 'other', label: decision.kind };
  const preset = PRESET_PROFILES[key];
  if (preset.isOwner) return { kind: 'profile', allowed: true, ownOnly: false, label: '200' };
  const grants = grantsOf(key);
  const allowed = decision.checks.every(([resource, action]) => grants.some((grant) => grant.resource === resource && grant.actions.includes(action)));
  if (!allowed) return { kind: 'profile', allowed: false, ownOnly: false, label: '403' };
  const ownOnly = decision.checks.some(([resource, action]) => {
    const matching = grants.filter((grant) => grant.resource === resource && grant.actions.includes(action));
    return matching.length > 0 && matching.every((grant) => grant.ownOnly);
  });
  return { kind: 'profile', allowed: true, ownOnly, label: ownOnly ? '200 só os seus' : '200' };
}

const PARAM_VALUES: Readonly<Record<string, string>> = { provider: 'open_notas_br', token: 'token-sintetico-h6', ruleId: '44444444-4444-4444-8444-444444444444' };
const SAMPLE_ID = '44444444-4444-4444-8444-444444444444';

/** Caminho com parâmetros trocados por valores de teste (id que não existe). */
export function f4ConcreteUrl(path: string): string {
  return path.replace(/:([A-Za-z]+)/gu, (_match, name: string) => PARAM_VALUES[name] ?? SAMPLE_ID);
}

export type F4Observed = { readonly status: number; readonly code: string };

export const isAccessDenied = (value: F4Observed): boolean => value.status === 403 && value.code.startsWith('ACCESS_');
