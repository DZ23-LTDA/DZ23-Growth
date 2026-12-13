import { PRESET_PROFILES } from '../../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS, type AccessResource, type PresetProfileKey } from '../../shared/src/access-control.js';

/*
 * F2-A2: a matriz de acesso cresce por fase, sempre no fim de ACCESS_RESOURCES. As migrações da F1
 * (20261201110000 e 20261201160000) gravaram a parte da F1; a 20261202000100 acrescenta a da F2.
 * Os testes estáticos das migrações antigas comparam com a matriz atual RESTRITA aos recursos da
 * fase delas (a F2 só acrescenta; nada da F1 muda).
 * F3-A1: a 20261203000100 acrescenta os recursos da F3 e uma concessão em recurso da F1 (vendedor:
 * contas a receber só as suas, ADDED_IN_F3A1). As migrações de antes da F3 comparam com
 * presetGrantRowsBeforeF3 / PRE_F3_ACCESS_RESOURCES.
 * F4-A1: a 20261210000100 acrescenta os recursos da F4 e muda `fiscal` (ADDED_IN_F4A1, CHANGED_IN_F4A1).
 * As migrações de antes da F4 comparam com presetGrantRowsBeforeF4 / PRE_F4_ACCESS_RESOURCES.
 */
export const F2_ACCESS_RESOURCES = ['suppliers', 'commissions', 'credit_checks', 'data_imports', 'privacy_requests'] as const satisfies readonly AccessResource[];

/** F3-A1: recursos da F3, no fim de ACCESS_RESOURCES (migração 20261203000100). */
export const F3_ACCESS_RESOURCES = ['charges', 'reconciliation', 'payment_batches', 'finance_setup'] as const satisfies readonly AccessResource[];

/** F4-A1: recursos da F4, no fim de ACCESS_RESOURCES (migração 20261210000100). */
export const F4_ACCESS_RESOURCES = ['fiscal_setup', 'fiscal_received'] as const satisfies readonly AccessResource[];

const F2_SET: ReadonlySet<string> = new Set(F2_ACCESS_RESOURCES);
const F3_SET: ReadonlySet<string> = new Set(F3_ACCESS_RESOURCES);
const F4_SET: ReadonlySet<string> = new Set(F4_ACCESS_RESOURCES);

/** Recursos da F1, na ordem de ACCESS_RESOURCES. */
export const F1_ACCESS_RESOURCES: readonly AccessResource[] = ACCESS_RESOURCES
  .filter((resource) => !F2_SET.has(resource) && !F3_SET.has(resource) && !F4_SET.has(resource));

/** Recursos de antes da F3 (F1 + F2), na ordem de ACCESS_RESOURCES. */
export const PRE_F3_ACCESS_RESOURCES: readonly AccessResource[] = ACCESS_RESOURCES
  .filter((resource) => !F3_SET.has(resource) && !F4_SET.has(resource));

/** Recursos de antes da F4 (F1 + F2 + F3), na ordem de ACCESS_RESOURCES. */
export const PRE_F4_ACCESS_RESOURCES: readonly AccessResource[] = ACCESS_RESOURCES.filter((resource) => !F4_SET.has(resource));

export type PresetGrantRow = { key: PresetProfileKey; resource: AccessResource; actions: string[]; ownOnly: boolean };

/*
 * F4-A1: a 20261210000100 mexe em `fiscal` (recurso da F1) nos perfis prontos — o vendedor passa a ver as
 * notas das próprias vendas (ADDED_IN_F4A1) e o financeiro e o contador ganham ações (CHANGED_IN_F4A1:
 * `before` é o que as migrações de antes gravaram, `after` o quadro da F4). As migrações antigas
 * (imutáveis) não têm isso: comparam com presetGrantRowsBeforeF4.
 */
export const ADDED_IN_F4A1: readonly PresetGrantRow[] = [
  { key: 'vendedor', resource: 'fiscal', actions: ['view'], ownOnly: true },
];

export const CHANGED_IN_F4A1: ReadonlyArray<{ key: PresetProfileKey; resource: AccessResource; before: string[]; after: string[]; ownOnly: boolean }> = [
  { key: 'financeiro', resource: 'fiscal', before: ['view'], after: ['view', 'create', 'edit'], ownOnly: false },
  { key: 'contador', resource: 'fiscal', before: ['view'], after: ['view', 'edit'], ownOnly: false },
];

/** Matriz de antes da F4-A1 (a da F3) dentro de um conjunto de recursos. */
export function presetGrantRowsBeforeF4(resources: readonly AccessResource[]): PresetGrantRow[] {
  return presetGrantRowsWithin(resources)
    .filter((row) => !ADDED_IN_F4A1.some((added) => added.key === row.key && added.resource === row.resource))
    .map((row) => {
      const changed = CHANGED_IN_F4A1.find((change) => change.key === row.key && change.resource === row.resource);
      return changed ? { ...row, actions: [...changed.before] } : row;
    });
}

/** Contagem por perfil de antes da F4-A1. */
export function presetGrantCountsBeforeF4(resources: readonly AccessResource[]): Array<[PresetProfileKey, number]> {
  const rows = presetGrantRowsBeforeF4(resources);
  return PRESET_PROFILE_KEYS.map((key) => [key, rows.filter((row) => row.key === key).length]);
}

/*
 * F3-A1: concessões em recursos de ANTES da F3 que a 20261203000100 acrescentou aos perfis prontos
 * (plano F3, A1: o vendedor vê os títulos das próprias vendas). Cada uma está no fim das concessões
 * anteriores à F3 do seu perfil. As migrações antigas (imutáveis) não as têm.
 */
export const ADDED_IN_F3A1: readonly PresetGrantRow[] = [
  { key: 'vendedor', resource: 'finance_receivables', actions: ['view'], ownOnly: true },
];

function addedInF3A1(row: { key: string; resource: string }): boolean {
  return ADDED_IN_F3A1.some((added) => added.key === row.key && added.resource === row.resource);
}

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

/** Matriz de antes da F3-A1 (a da F2-FIX18) dentro de um conjunto de recursos: sem ADDED_IN_F3A1 (nem a F4). */
export function presetGrantRowsBeforeF3(resources: readonly AccessResource[]): PresetGrantRow[] {
  return presetGrantRowsBeforeF4(resources).filter((row) => !addedInF3A1(row));
}

/** Contagem por perfil de antes da F3-A1. */
export function presetGrantCountsBeforeF3(resources: readonly AccessResource[]): Array<[PresetProfileKey, number]> {
  return PRESET_PROFILE_KEYS.map((key) => [key, presetGrantRowsBeforeF3(resources).filter((row) => row.key === key).length]);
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
  const rows = presetGrantRowsBeforeF3(resources);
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
  return presetGrantCountsBeforeF3(resources).map(([key, count]) => [key,
    count + REMOVED_AFTER_F2A2.filter((removed) => removed.key === key && allowed.has(removed.resource)).length]);
}
