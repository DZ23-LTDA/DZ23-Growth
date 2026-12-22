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
 * F5-A1: a 20261213000100 acrescenta service_orders, 3 perfis prontos (F5_PRESET_PROFILE_KEYS) e muda o
 * quadro de compras/estoque/caixa/agenda dos 8 perfis antigos (ADDED_IN_F5A1, CHANGED_IN_F5A1). As
 * migrações de antes da F5 comparam com presetGrantRowsBeforeF5 / PRE_F5_ACCESS_RESOURCES /
 * PRE_F5_PRESET_PROFILE_KEYS (as funções "Before*" já descontam a F5).
 * F5-J2-FIX: a 20261213001300 dá products [view] ao operador de caixa, ao técnico e ao estoquista (ADDED_IN_F5J2FIX). Os testes da
 * 20261213000100 comparam com presetGrantRowsAtF5A1 / presetGrantCountsAtF5A1.
 * F6-A1: a 20261221000100 troca reports do financeiro e do contador de [view] para [view, create, edit, delete] "só os
 * seus" (CHANGED_IN_F6A1). As migrações de antes (imutáveis) não têm isso: comparam com presetGrantRowsBeforeF6 (e as
 * funções "At*"/"Before*" já descontam a F6).
 * FIX-PEND-89: a 20261222000300 troca service_orders do atendente de [view] para [view, edit] (CHANGED_IN_FIX_PEND_89). As
 * migrações de antes (imutáveis, inclusive a 20261221000100) comparam com presetGrantRowsBeforeFixPend89; presetGrantRowsBeforeF6
 * e as funções "At*"/"Before*" já descontam a FIX-PEND-89.
 */
export const F2_ACCESS_RESOURCES = ['suppliers', 'commissions', 'credit_checks', 'data_imports', 'privacy_requests'] as const satisfies readonly AccessResource[];

/** F3-A1: recursos da F3, no fim de ACCESS_RESOURCES (migração 20261203000100). */
export const F3_ACCESS_RESOURCES = ['charges', 'reconciliation', 'payment_batches', 'finance_setup'] as const satisfies readonly AccessResource[];

/** F4-A1: recursos da F4, no fim de ACCESS_RESOURCES (migração 20261210000100). */
export const F4_ACCESS_RESOURCES = ['fiscal_setup', 'fiscal_received'] as const satisfies readonly AccessResource[];

/** F5-A1: recurso da F5, no fim de ACCESS_RESOURCES (migração 20261213000100). */
export const F5_ACCESS_RESOURCES = ['service_orders'] as const satisfies readonly AccessResource[];

/** F5-A1: perfis prontos da F5, no fim de PRESET_PROFILE_KEYS (migração 20261213000100). */
export const F5_PRESET_PROFILE_KEYS = ['operador_caixa', 'tecnico', 'estoquista'] as const satisfies readonly PresetProfileKey[];

const F2_SET: ReadonlySet<string> = new Set(F2_ACCESS_RESOURCES);
const F3_SET: ReadonlySet<string> = new Set(F3_ACCESS_RESOURCES);
const F4_SET: ReadonlySet<string> = new Set(F4_ACCESS_RESOURCES);
const F5_SET: ReadonlySet<string> = new Set(F5_ACCESS_RESOURCES);
const F5_KEYS: ReadonlySet<string> = new Set(F5_PRESET_PROFILE_KEYS);

/** Os 8 perfis prontos de antes da F5, na ordem de PRESET_PROFILE_KEYS. */
export const PRE_F5_PRESET_PROFILE_KEYS: readonly PresetProfileKey[] = PRESET_PROFILE_KEYS.filter((key) => !F5_KEYS.has(key));

/** Recursos da F1, na ordem de ACCESS_RESOURCES. */
export const F1_ACCESS_RESOURCES: readonly AccessResource[] = ACCESS_RESOURCES
  .filter((resource) => !F2_SET.has(resource) && !F3_SET.has(resource) && !F4_SET.has(resource) && !F5_SET.has(resource));

/** Recursos de antes da F3 (F1 + F2), na ordem de ACCESS_RESOURCES. */
export const PRE_F3_ACCESS_RESOURCES: readonly AccessResource[] = ACCESS_RESOURCES
  .filter((resource) => !F3_SET.has(resource) && !F4_SET.has(resource) && !F5_SET.has(resource));

/** Recursos de antes da F4 (F1 + F2 + F3), na ordem de ACCESS_RESOURCES. */
export const PRE_F4_ACCESS_RESOURCES: readonly AccessResource[] = ACCESS_RESOURCES
  .filter((resource) => !F4_SET.has(resource) && !F5_SET.has(resource));

/** Recursos de antes da F5 (F1 a F4), na ordem de ACCESS_RESOURCES. */
export const PRE_F5_ACCESS_RESOURCES: readonly AccessResource[] = ACCESS_RESOURCES.filter((resource) => !F5_SET.has(resource));

export type PresetGrantRow = { key: PresetProfileKey; resource: AccessResource; actions: string[]; ownOnly: boolean };

/*
 * F5-A1: concessões em recursos de ANTES da F5 que a 20261213000100 acrescenta aos 8 perfis antigos (cada
 * uma no fim da lista do perfil, antes de service_orders) e as que ela muda (`before` é o que as migrações
 * de antes gravaram; `after`, o quadro da F5). As migrações antigas (imutáveis) não têm isso.
 */
export const ADDED_IN_F5A1: readonly PresetGrantRow[] = [
  { key: 'financeiro', resource: 'inventory', actions: ['view'], ownOnly: false },
  { key: 'financeiro', resource: 'pos', actions: ['view'], ownOnly: false },
  // R-F5-06 (coordenador): o vendedor fecha o próprio turno (edit), como o operador de caixa.
  { key: 'vendedor', resource: 'pos', actions: ['view', 'create', 'edit'], ownOnly: true },
  { key: 'vendedor', resource: 'inventory', actions: ['view'], ownOnly: false },
  { key: 'contador', resource: 'inventory', actions: ['view'], ownOnly: false },
  { key: 'contador', resource: 'pos', actions: ['view'], ownOnly: false },
];

type GrantShape = { actions: string[]; ownOnly: boolean };

export const CHANGED_IN_F5A1: ReadonlyArray<{ key: PresetProfileKey; resource: AccessResource; before: GrantShape; after: GrantShape }> = [
  { key: 'financeiro', resource: 'purchases', before: { actions: ['view'], ownOnly: false }, after: { actions: ['view', 'approve'], ownOnly: false } },
  // R-F5-05 (coordenador): o vendedor mantém o Editar da F4, só que nos próprios agendamentos; o atendente não muda.
  { key: 'vendedor', resource: 'calendar', before: { actions: ['view', 'create', 'edit'], ownOnly: false }, after: { actions: ['view', 'create', 'edit'], ownOnly: true } },
  { key: 'comprador', resource: 'purchases', before: { actions: ['view', 'create', 'edit'], ownOnly: false }, after: { actions: ['view', 'create', 'edit', 'delete'], ownOnly: false } },
];

/*
 * F5-J2-FIX: a 20261213001300 acrescenta products [view] ao operador de caixa, ao técnico e ao estoquista (o Caixa só
 * mostra o leitor com products.view; o serviço de mão de obra da OS vem de GET /api/catalog/items; a contagem e a
 * conferência do recebimento só mostram o nome do produto com products.view). Cada uma no fim da lista
 * do perfil. A 20261213000100 (imutável) não as tem: os testes dela comparam com presetGrantRowsAtF5A1.
 */
export const ADDED_IN_F5J2FIX: readonly PresetGrantRow[] = [
  { key: 'operador_caixa', resource: 'products', actions: ['view'], ownOnly: false },
  { key: 'tecnico', resource: 'products', actions: ['view'], ownOnly: false },
  { key: 'estoquista', resource: 'products', actions: ['view'], ownOnly: false },
];

function addedInF5J2Fix(row: { key: string; resource: string }): boolean {
  return ADDED_IN_F5J2FIX.some((added) => added.key === row.key && added.resource === row.resource);
}

/*
 * F6-A1: o que a 20261221000100 muda em recurso que já existia (`before` é o que as migrações de antes gravaram; `after`,
 * o quadro da F6). Financeiro e contador criam os próprios relatórios; só dono e administrador compartilham e autorizam.
 */
export const CHANGED_IN_F6A1: ReadonlyArray<{ key: PresetProfileKey; resource: AccessResource; before: GrantShape; after: GrantShape }> = [
  { key: 'financeiro', resource: 'reports', before: { actions: ['view'], ownOnly: false }, after: { actions: ['view', 'create', 'edit', 'delete'], ownOnly: true } },
  { key: 'contador', resource: 'reports', before: { actions: ['view'], ownOnly: false }, after: { actions: ['view', 'create', 'edit', 'delete'], ownOnly: true } },
];

/*
 * FIX-PEND-89 (decisão da dona delegada ao coordenador em 22/12/2026): a 20261222000300 dá ao atendente PRONTO o Editar das
 * ordens de serviço — agendar a OS exige service_orders.edit + calendar.create, e o atendente já criava na agenda da
 * empresa inteira. `before` é o que a 20261221000100 (F6-A1) e as de antes gravaram; `after`, o quadro atual.
 */
export const CHANGED_IN_FIX_PEND_89: ReadonlyArray<{ key: PresetProfileKey; resource: AccessResource; before: GrantShape; after: GrantShape }> = [
  { key: 'atendente', resource: 'service_orders', before: { actions: ['view'], ownOnly: false }, after: { actions: ['view', 'edit'], ownOnly: false } },
];

/** Matriz de antes da FIX-PEND-89 (a da 20261221000100) dentro de um conjunto de recursos: a atual com CHANGED_IN_FIX_PEND_89 desfeito. */
export function presetGrantRowsBeforeFixPend89(resources: readonly AccessResource[]): PresetGrantRow[] {
  return presetGrantRowsWithin(resources).map((row) => {
    const changed = CHANGED_IN_FIX_PEND_89.find((change) => change.key === row.key && change.resource === row.resource);
    return changed ? { ...row, actions: [...changed.before.actions], ownOnly: changed.before.ownOnly } : row;
  });
}

/** Matriz de antes da F6-A1 (a da 20261213001300) dentro de um conjunto de recursos: a de antes da FIX-PEND-89 com CHANGED_IN_F6A1 desfeito. */
export function presetGrantRowsBeforeF6(resources: readonly AccessResource[]): PresetGrantRow[] {
  return presetGrantRowsBeforeFixPend89(resources).map((row) => {
    const changed = CHANGED_IN_F6A1.find((change) => change.key === row.key && change.resource === row.resource);
    return changed ? { ...row, actions: [...changed.before.actions], ownOnly: changed.before.ownOnly } : row;
  });
}

/** Matriz como a 20261213000100 (F5-A1) gravou, dentro de um conjunto de recursos: a de antes da F6 sem ADDED_IN_F5J2FIX. */
export function presetGrantRowsAtF5A1(resources: readonly AccessResource[]): PresetGrantRow[] {
  return presetGrantRowsBeforeF6(resources).filter((row) => !addedInF5J2Fix(row));
}

/** Contagem por perfil (os 11) como a 20261213000100 gravou. */
export function presetGrantCountsAtF5A1(resources: readonly AccessResource[]): Array<[PresetProfileKey, number]> {
  const rows = presetGrantRowsAtF5A1(resources);
  return PRESET_PROFILE_KEYS.map((key) => [key, rows.filter((row) => row.key === key).length]);
}

/** Matriz de antes da F5-A1 (a da F4) dentro de um conjunto de recursos: só os 8 perfis antigos. */
export function presetGrantRowsBeforeF5(resources: readonly AccessResource[]): PresetGrantRow[] {
  return presetGrantRowsAtF5A1(resources)
    .filter((row) => !F5_KEYS.has(row.key) && !F5_SET.has(row.resource))
    .filter((row) => !ADDED_IN_F5A1.some((added) => added.key === row.key && added.resource === row.resource))
    .map((row) => {
      const changed = CHANGED_IN_F5A1.find((change) => change.key === row.key && change.resource === row.resource);
      return changed ? { ...row, actions: [...changed.before.actions], ownOnly: changed.before.ownOnly } : row;
    });
}

/** Contagem por perfil (os 8 antigos) de antes da F5-A1. */
export function presetGrantCountsBeforeF5(resources: readonly AccessResource[]): Array<[PresetProfileKey, number]> {
  const rows = presetGrantRowsBeforeF5(resources);
  return PRE_F5_PRESET_PROFILE_KEYS.map((key) => [key, rows.filter((row) => row.key === key).length]);
}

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

/** Matriz de antes da F4-A1 (a da F3) dentro de um conjunto de recursos (parte da matriz de antes da F5). */
export function presetGrantRowsBeforeF4(resources: readonly AccessResource[]): PresetGrantRow[] {
  return presetGrantRowsBeforeF5(resources)
    .filter((row) => !ADDED_IN_F4A1.some((added) => added.key === row.key && added.resource === row.resource))
    .map((row) => {
      const changed = CHANGED_IN_F4A1.find((change) => change.key === row.key && change.resource === row.resource);
      return changed ? { ...row, actions: [...changed.before] } : row;
    });
}

/** Contagem por perfil de antes da F4-A1. */
export function presetGrantCountsBeforeF4(resources: readonly AccessResource[]): Array<[PresetProfileKey, number]> {
  const rows = presetGrantRowsBeforeF4(resources);
  return PRE_F5_PRESET_PROFILE_KEYS.map((key) => [key, rows.filter((row) => row.key === key).length]);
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
  return PRE_F5_PRESET_PROFILE_KEYS.map((key) => [key, presetGrantRowsBeforeF3(resources).filter((row) => row.key === key).length]);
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
