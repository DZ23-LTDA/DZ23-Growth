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

/*
 * F2-FIX18: concessões que SAÍRAM da matriz depois da 20261202000100 (decisão do coordenador: o vendedor
 * vê só a situação de crédito, sem pontuação nem histórico). A migração antiga é imutável e continua com
 * elas; a 20261202003400 as retira dos perfis prontos e do provisionamento. Cada uma estava no fim das
 * concessões do seu perfil.
 */
export const REMOVED_AFTER_F2A2: readonly PresetGrantRow[] = [
  { key: 'vendedor', resource: 'credit_checks', actions: ['view'], ownOnly: false },
];

/** Matriz como a 20261202000100 gravou: a atual mais o que saiu depois (no fim do perfil). */
export function presetGrantRowsAtF2A2(resources: readonly AccessResource[]): PresetGrantRow[] {
  const allowed = new Set<string>(resources);
  const rows = presetGrantRowsWithin(resources);
  for (const removed of REMOVED_AFTER_F2A2) {
    if (!allowed.has(removed.resource)) continue;
    const last = rows.map((row) => row.key).lastIndexOf(removed.key);
    rows.splice(last + 1, 0, { ...removed, actions: [...removed.actions] });
  }
  return rows;
}

/** Contagem por perfil como a 20261202000100 gravou. */
export function presetGrantCountsAtF2A2(resources: readonly AccessResource[]): Array<[PresetProfileKey, number]> {
  const allowed = new Set<string>(resources);
  return presetGrantCountsWithin(resources).map(([key, count]) => [key,
    count + REMOVED_AFTER_F2A2.filter((removed) => removed.key === key && allowed.has(removed.resource)).length]);
}
