/**
 * Tipos do controle de acesso fino no servidor (F1-C1).
 *
 * O vocabulário (recursos, ações, concessão, escopos, acesso efetivo, chaves dos perfis prontos)
 * é compartilhado com o navegador em backend/shared; aqui ficam só os formatos do banco.
 */
export {
  ACCESS_ACTIONS,
  ACCESS_RESOURCES,
  supportsOwnOnly,
  PRESET_PROFILE_KEYS,
  type AccessAction,
  type AccessGrant,
  type AccessResource,
  type AccessScopes,
  type EffectiveAccess,
  type PresetProfileKey,
} from '../../../shared/src/access-control.js';

import type { AccessAction, AccessResource, PresetProfileKey } from '../../../shared/src/access-control.js';

/** Tipos de escopo de `access_profile_scopes`. Sem linha de um tipo, o perfil vê tudo daquele tipo. */
export const ACCESS_SCOPE_TYPES = ['bank_account', 'cost_center'] as const;
export type AccessScopeType = (typeof ACCESS_SCOPE_TYPES)[number];

/** Linha de `access_profiles`. */
export type AccessProfileRecord = {
  id: string;
  tenantId: string;
  companyId: string;
  name: string;
  presetKey: PresetProfileKey | null;
  isSystem: boolean;
  createdAt: Date;
  updatedAt: Date;
};

/** Linha de `access_profile_grants`. */
export type AccessProfileGrantRecord = {
  profileId: string;
  tenantId: string;
  companyId: string;
  resource: AccessResource;
  actions: AccessAction[];
  ownOnly: boolean;
};

/** Linha de `access_profile_scopes`. */
export type AccessProfileScopeRecord = {
  profileId: string;
  tenantId: string;
  companyId: string;
  scopeType: AccessScopeType;
  scopeId: string;
};
