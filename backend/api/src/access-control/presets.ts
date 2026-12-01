import {
  ACCESS_ACTIONS,
  ACCESS_RESOURCES,
  type AccessAction,
  type AccessGrant,
  type AccessResource,
  type PresetProfileKey,
} from './access.types.js';

/**
 * Perfis prontos (F1-C1). Fonte única da matriz: a migração 20261201110000 grava em cada empresa
 * exatamente estas concessões (access-profiles-migration.test.ts confere linha a linha). A matriz
 * não vai para o navegador: o servidor decide e o /me devolve só o acesso efetivo.
 */
export type PresetProfile = {
  readonly name: string;
  readonly isOwner: boolean;
  readonly grants: readonly Readonly<AccessGrant>[];
};

const ALL: readonly AccessAction[] = ACCESS_ACTIONS;
const VIEW_CREATE_EDIT: readonly AccessAction[] = ['view', 'create', 'edit'];
const VIEW_CREATE: readonly AccessAction[] = ['view', 'create'];
const VIEW: readonly AccessAction[] = ['view'];

type GrantSpec = readonly [AccessResource, readonly AccessAction[], ownOnly?: boolean];

function preset(name: string, isOwner: boolean, specs: readonly GrantSpec[]): PresetProfile {
  const grants = specs.map(([resource, actions, ownOnly = false]) => Object.freeze({
    resource,
    // Ordem canônica de ACCESS_ACTIONS, sem repetição.
    actions: Object.freeze(ACCESS_ACTIONS.filter((action) => actions.includes(action))) as AccessAction[],
    ownOnly,
  }));
  return Object.freeze({ name, isOwner, grants: Object.freeze(grants) });
}

const everything: GrantSpec[] = ACCESS_RESOURCES.map((resource) => [resource, ALL]);

export const PRESET_PROFILES: Readonly<Record<PresetProfileKey, PresetProfile>> = Object.freeze({
  dono: preset('Dono', true, everything),
  administrador: preset('Administrador', false, everything),
  financeiro: preset('Financeiro', false, [
    ['finance_receivables', ALL],
    ['finance_payables', ALL],
    ['bank_accounts', ALL],
    ['customers', VIEW_CREATE_EDIT],
    ['purchases', VIEW],
    ['fiscal', VIEW],
    ['reports', VIEW],
    ['audit', VIEW],
    ['documents', VIEW_CREATE],
  ]),
  vendedor: preset('Vendedor', false, [
    ['customers', VIEW_CREATE_EDIT],
    ['products', VIEW],
    ['sales', VIEW_CREATE_EDIT, true],
    ['inbox', VIEW_CREATE],
    ['tasks', VIEW_CREATE_EDIT],
    ['calendar', VIEW_CREATE_EDIT],
  ]),
  comprador: preset('Comprador', false, [
    ['purchases', VIEW_CREATE_EDIT],
    ['products', VIEW_CREATE_EDIT],
    ['inventory', VIEW_CREATE_EDIT],
    ['customers', VIEW_CREATE_EDIT],
    ['finance_payables', VIEW_CREATE],
  ]),
  atendente: preset('Atendente', false, [
    ['inbox', VIEW_CREATE_EDIT],
    ['customers', VIEW_CREATE_EDIT],
    ['tasks', VIEW_CREATE_EDIT],
    ['calendar', VIEW_CREATE_EDIT],
    ['sales', VIEW],
  ]),
  contador: preset('Contador', false, [
    ['finance_receivables', VIEW],
    ['finance_payables', VIEW],
    ['bank_accounts', VIEW],
    ['fiscal', VIEW],
    ['reports', VIEW],
    ['audit', VIEW],
    ['customers', VIEW],
    ['purchases', VIEW],
  ]),
  somente_leitura: preset('Somente leitura', false, ACCESS_RESOURCES
    .filter((resource) => resource !== 'settings' && resource !== 'users' && resource !== 'audit')
    .map((resource): GrantSpec => [resource, VIEW])),
});

/**
 * Perfil inicial pelo papel atual. O papel ATIVO do inquilino (dono/administrador) vale em toda
 * empresa do inquilino, como em effectiveMembershipRole; senão vale o papel da empresa.
 * A migração usa o mesmo mapa (conferido no teste).
 */
export const TENANT_ROLE_PRESETS: Readonly<Record<string, PresetProfileKey>> = Object.freeze({
  tenant_owner: 'dono',
  tenant_admin: 'administrador',
});

export const COMPANY_ROLE_PRESETS: Readonly<Record<string, PresetProfileKey>> = Object.freeze({
  tenant_owner: 'dono',
  company_owner: 'dono',
  tenant_admin: 'administrador',
  company_admin: 'administrador',
  manager: 'administrador',
  financial: 'financeiro',
  sales: 'vendedor',
  operator: 'atendente',
  accountant: 'contador',
  viewer: 'somente_leitura',
  lawyer: 'somente_leitura',
});

/** Papel desconhecido, de sistema ou de plataforma: menor acesso (falha fechada). */
export const FALLBACK_PRESET_KEY: PresetProfileKey = 'somente_leitura';

export function presetKeyForMembershipRole(
  activeTenantRole: string | null | undefined,
  companyRole: string | null | undefined,
): PresetProfileKey {
  if (activeTenantRole && Object.hasOwn(TENANT_ROLE_PRESETS, activeTenantRole)) {
    return TENANT_ROLE_PRESETS[activeTenantRole]!;
  }
  if (companyRole && Object.hasOwn(COMPANY_ROLE_PRESETS, companyRole)) {
    return COMPANY_ROLE_PRESETS[companyRole]!;
  }
  return FALLBACK_PRESET_KEY;
}
