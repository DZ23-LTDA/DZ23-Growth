import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { reportRunContextOf, reportScopeOf } from '../api/src/reports/engine/index.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';

/*
 * F6-B2 (REQ-F6-028, REQ-F6-029; ADR-0009 §2.6): o escopo único dos relatórios. Dados SINTETICOS.
 * Regra da unidade (lição da F5): só o dono vê todas (`'all'`); os demais SEMPRE lista — vazia = só registros sem
 * unidade, nunca `'all'` nem `null`. Centro de custo e conta pelo `titleVisibilityFor`.
 */
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const CC1 = 'c0000000-0000-4000-8000-0000000000c1';
const NOW = new Date('2026-12-22T02:30:00.000Z'); // 21/12 em São Paulo, 22/12 em UTC

function preset(key: PresetProfileKey, scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes,
  };
}

const base = { tenantId: 'tenant_1', companyId: 'company-1', actorId: 'ator-1', timeZone: 'America/Sao_Paulo', now: NOW };

describe('F6-B2: escopo de acesso dos relatórios (reportScopeOf)', () => {
  it('dono → todas as unidades (all), dia de negócio no fuso da empresa e títulos sem restrição', () => {
    const scope = reportScopeOf({ ...base, access: preset('dono'), memberBusinessUnitIds: [] });
    expect(scope).toMatchObject({ isOwner: true, businessUnitIds: 'all', today: '2026-12-21', timeZone: 'America/Sao_Paulo', tenantId: 'tenant_1', companyId: 'company-1' });
    expect(scope.titleVisibility).toEqual({ receber: { costCenterIds: 'all', bankAccountIds: 'all' }, pagar: { costCenterIds: 'all', bankAccountIds: 'all' } });
    expect(reportScopeOf({ ...base, timeZone: 'UTC', access: preset('dono'), memberBusinessUnitIds: [] }).today).toBe('2026-12-22');
  });

  it('membro com a unidade U1 → [u1] (minúsculas, sem repetição, em ordem)', () => {
    const scope = reportScopeOf({ ...base, access: preset('financeiro'), memberBusinessUnitIds: [U2.toUpperCase(), U1, U2] });
    expect(scope.businessUnitIds).toEqual([U1, U2]);
    expect(reportScopeOf({ ...base, access: preset('vendedor'), memberBusinessUnitIds: [U1] }).businessUnitIds).toEqual([U1]);
  });

  it('membro sem unidade → [] (nunca all nem null), também com o vínculo ausente ou malformado', () => {
    for (const units of [[], undefined, null, ['nao-e-uuid', 42, '']] as const) {
      const scope = reportScopeOf({ ...base, access: preset('vendedor'), memberBusinessUnitIds: units as readonly unknown[] | null | undefined });
      expect(scope.businessUnitIds).toEqual([]);
      expect(scope.businessUnitIds).not.toBe('all');
      expect(scope.isOwner).toBe(false);
    }
    // O administrador vê tudo pelo perfil, mas NÃO é o dono: unidades continuam em lista.
    expect(reportScopeOf({ ...base, access: preset('administrador'), memberBusinessUnitIds: [] }).businessUnitIds).toEqual([]);
  });

  it('perfil com escopo de centro de custo → titleVisibility.receber.costCenterIds = a lista', () => {
    const scope = reportScopeOf({ ...base, access: preset('financeiro', { costCenterIds: [CC1.toUpperCase()], bankAccountIds: 'all' }), memberBusinessUnitIds: [] });
    expect(scope.titleVisibility.receber).toEqual({ costCenterIds: [CC1], bankAccountIds: 'all' });
    expect(scope.titleVisibility.pagar).toEqual({ costCenterIds: [CC1], bankAccountIds: 'all' });
  });

  it('perfil sem contas a pagar → pagar: null; "só os seus" em contas a receber → só o dono do título', () => {
    const scope = reportScopeOf({ ...base, access: preset('vendedor'), memberBusinessUnitIds: [] });
    expect(scope.titleVisibility.pagar).toBeNull();
    expect(scope.titleVisibility.receber).toEqual({ ownerId: 'ator-1', costCenterIds: 'all', bankAccountIds: 'all' });
    const empty: EffectiveAccess = { profileId: 'vazio', profileName: 'Vazio', isOwner: false, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    expect(reportScopeOf({ ...base, access: empty, memberBusinessUnitIds: [] }).titleVisibility).toEqual({ receber: null, pagar: null });
  });

  it('contexto da execução (A3): unidades null só para o dono; para os demais cópia da lista; retrato e "gerado em" em ISO', () => {
    const tx = { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction;
    const snapshot = { tx, dataAsOf: new Date('2026-12-21T12:00:00.000Z') };
    const owner = reportRunContextOf(reportScopeOf({ ...base, access: preset('dono'), memberBusinessUnitIds: [U1] }), snapshot, new Date('2026-12-21T12:00:01.000Z'));
    expect(owner).toMatchObject({ businessUnitIds: null, dataAsOf: '2026-12-21T12:00:00.000Z', generatedAt: '2026-12-21T12:00:01.000Z', today: '2026-12-21', actorId: 'ator-1' });
    expect(owner.tx).toBe(tx);
    const memberScope = reportScopeOf({ ...base, access: preset('vendedor'), memberBusinessUnitIds: [] });
    const member = reportRunContextOf(memberScope, snapshot, NOW);
    expect(member.businessUnitIds).toEqual([]);
    expect(member.businessUnitIds).not.toBe(memberScope.businessUnitIds);
  });
});
