import { PRESET_PROFILES } from '../../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS, type AccessResource, type PresetProfileKey } from '../../shared/src/access-control.js';

/*
 * F2-A2: a matriz de acesso cresce por fase, sempre no fim de ACCESS_RESOURCES. As migrações da F1
 * (20261201110000 e 20261201160000) gravaram a parte da F1; a 20261202000100 acrescenta a da F2.
 * Os testes estáticos das migrações antigas comparam com a matriz atual RESTRITA aos recursos da
 * fase delas (a F2 só acrescenta; nada da F1 muda).
 */
export const F2_ACCESS_RESOURCES = ['suppliers', 'commissions', 'credit_checks', 'data_imports', 'privacy_requests'] as const satisfies readonly AccessResource[];

const F2_SET: ReadonlySet<string> = new Set(F2_ACCESS_RESOURCES);

/** Recursos da F1, na ordem de ACCESS_RESOURCES. */
export const F1_ACCESS_RESOURCES: readonly AccessResource[] = ACCESS_RESOURCES.filter((resource) => !F2_SET.has(resource));

export type PresetGrantRow = { key: PresetProfileKey; resource: AccessResource; actions: string[]; ownOnly: boolean };

/** Concessões de presets.ts limitadas a um conjunto de recursos, na ordem do código. */
export function presetGrantRowsWithin(resources: readonly AccessResource[]): PresetGrantRow[] {
  const allowed = new Set<string>(resources);
  return PRESET_PROFILE_KEYS.flatMap((key) => PRESET_PROFILES[key].grants
    .filter((grant) => allowed.has(grant.resource))
    .map((grant) => ({ key, resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })));
}

/** Quantas concessões cada perfil pronto tem dentro de um conjunto de recursos. */
export function presetGrantCountsWithin(resources: readonly AccessResource[]): Array<[PresetProfileKey, number]> {
  const allowed = new Set<string>(resources);
  return PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].grants.filter((grant) => allowed.has(grant.resource)).length]);
}
