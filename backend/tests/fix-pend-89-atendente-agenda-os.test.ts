import { describe, expect, it } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { serviceOrderExecutionRouteAccess } from '../api/src/access-control/route-inventory/f5-os-execucao.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS, type PresetProfileKey } from '../shared/src/access-control.js';
import { CHANGED_IN_FIX_PEND_89, presetGrantRowsBeforeFixPend89, presetGrantRowsWithin } from './helpers/access-matrix-history.js';

import type { AccessTarget } from '../api/src/access-control/access-policy.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * FIX-PEND-89 (decisão da dona delegada ao coordenador em 22/12/2026): o perfil pronto de ATENDENTE passa a poder agendar
 * uma ordem de serviço; o TÉCNICO continua só com a própria agenda (não agenda); nenhum perfil perde ação.
 * Agendar = POST /api/service-orders/:id/schedule, que exige service_orders.edit + calendar.create (F5-E3, sem mudança).
 * Concessão escolhida: atendente service_orders [view] → [view, edit] SEM "só os seus" (o "só os seus" das OS é técnico OU
 * vendedor da OS — o atendente não é nenhum dos dois; não há ação "agendar" no modelo). Migração 20261222000300.
 */
const SCHEDULE = 'POST /api/service-orders/:id/schedule';

function access(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const grant = (key: PresetProfileKey, resource: string) => PRESET_PROFILES[key].grants.find((item) => item.resource === resource);
const scheduleChecks = (): AccessTarget[] => {
  const decision = serviceOrderExecutionRouteAccess.routes[SCHEDULE];
  return decision?.kind === 'profile' ? decision.checks.map(([resource, action]) => ({ resource, action })) : [];
};
/** O portão da rota de agendar com um registro de OS alheio (nem técnico nem vendedor da OS = outra pessoa). */
const canSchedule = (key: PresetProfileKey, record?: { ownerId: string }) =>
  scheduleChecks().every((target) => decideAccess(`${key}-1`, access(key), { ...target, ...(record ? { record } : {}) }).allowed);

describe('FIX-PEND-89: o atendente pronto agenda OS', () => {
  it('a rota de agendar continua exigindo editar a OS E criar na agenda (o portão não mudou)', () => {
    expect(scheduleChecks()).toEqual([{ resource: 'service_orders', action: 'edit' }, { resource: 'calendar', action: 'create' }]);
  });

  it('atendente: service_orders [view, edit] SEM "só os seus" (o resto do quadro igual) e agenda OS de qualquer técnico', () => {
    expect(grant('atendente', 'service_orders')).toEqual({ resource: 'service_orders', actions: ['view', 'edit'], ownOnly: false });
    expect(grant('atendente', 'calendar')).toEqual({ resource: 'calendar', actions: ['view', 'create', 'edit'], ownOnly: false });
    // Não abre, não cancela, não fatura OS.
    for (const action of ['create', 'delete', 'approve'] as const) {
      expect(decideAccess('atendente-1', access('atendente'), { resource: 'service_orders', action }).allowed, action).toBe(false);
    }
    expect(canSchedule('atendente')).toBe(true);
    // OS em que o atendente não é técnico nem vendedor: passa (sem "só os seus").
    expect(canSchedule('atendente', { ownerId: 'tecnico-9' })).toBe(true);
    expect(PRESET_PROFILES.atendente.grants.map((item) => item.resource))
      .toEqual(['inbox', 'customers', 'tasks', 'calendar', 'sales', 'privacy_requests', 'service_orders']);
  });

  it('técnico continua só com a própria agenda: não agenda OS (sem criar na agenda), nem a própria', () => {
    expect(grant('tecnico', 'calendar')).toEqual({ resource: 'calendar', actions: ['view', 'edit'], ownOnly: true });
    expect(grant('tecnico', 'service_orders')).toEqual({ resource: 'service_orders', actions: ['view', 'edit'], ownOnly: true });
    expect(canSchedule('tecnico')).toBe(false);
    expect(canSchedule('tecnico', { ownerId: 'tecnico-1' })).toBe(false);
  });

  it('quem já agendava continua agendando e quem não agendava continua sem agendar (só o atendente muda)', () => {
    const scheduling = PRESET_PROFILE_KEYS.filter((key) => canSchedule(key, { ownerId: 'outra-pessoa' }));
    expect(scheduling).toEqual(['dono', 'administrador', 'atendente']);
  });

  it('nenhum perfil perde ação: a única diferença para a matriz de antes é a do atendente (CHANGED_IN_FIX_PEND_89)', () => {
    const before = presetGrantRowsBeforeFixPend89(ACCESS_RESOURCES);
    const now = presetGrantRowsWithin(ACCESS_RESOURCES);
    expect(now.map((row) => [row.key, row.resource])).toEqual(before.map((row) => [row.key, row.resource]));
    const changed = now.filter((row, index) => JSON.stringify(row) !== JSON.stringify(before[index]));
    expect(changed).toEqual([{ key: 'atendente', resource: 'service_orders', actions: ['view', 'edit'], ownOnly: false }]);
    expect(CHANGED_IN_FIX_PEND_89).toEqual([
      { key: 'atendente', resource: 'service_orders', before: { actions: ['view'], ownOnly: false }, after: { actions: ['view', 'edit'], ownOnly: false } },
    ]);
    for (const [index, row] of now.entries()) {
      const old = before[index]!;
      expect(old.actions.every((action) => row.actions.includes(action)), `${row.key}.${row.resource}`).toBe(true);
      // Nenhuma concessão passou a "só os seus".
      expect(!old.ownOnly && row.ownOnly, `${row.key}.${row.resource}`).toBe(false);
    }
  });
});
