import { describe, expect, it } from 'vitest';

import {
  COMMON_MISSIONS,
  MISSION_AVAILABLE_FROM,
  MISSION_IDS,
  MISSION_MODULE,
  MISSION_SETS,
  MISSIONS_CURRENT_PHASE,
  isMissionAvailable,
  isMissionId,
  missionSetFor,
} from '../shared/src/onboarding-missions.js';
import {
  MissionNotFoundError,
  OnboardingMissionsService,
  emptyMissionFacts,
} from '../api/src/onboarding-missions/missions.service.js';
import { computeOwnerMissions as computeMissions } from './helpers/owner-missions.js';

import type { MissionContext, MissionFacts, MissionsRepository } from '../api/src/onboarding-missions/missions.service.js';
import type { MissionId, MissionsResponse } from '../shared/src/onboarding-missions.js';

/*
 * F3-I8: as quatro missões do financeiro. Valem a partir da F3 (F3-J1: a virada aconteceu, a fase atual é F3):
 *   - conta_bancaria     "Cadastre sua conta do banco"
 *   - extrato_importado  "Traga o extrato (OFX ou conectando o banco)"
 *   - primeiras_conciliadas "Concilie as primeiras linhas"
 *   - primeira_cobranca  "Gere sua primeira cobrança"
 * Aqui só o que não depende do banco nem das consultas de fatos (essas são a junção do backend, ver
 * evidencias/F03/I8/juncoes.md): ids, fase, conjuntos por ramo e o corte "só depois da virada".
 */
const F3_MISSIONS: readonly MissionId[] = ['conta_bancaria', 'extrato_importado', 'primeiras_conciliadas', 'primeira_cobranca'];
const F2 = { phase: 'F2' as const };
const F3 = { phase: 'F3' as const };
const context = (overrides: Partial<MissionContext> = {}): MissionContext => ({ branch: 'comercio', facts: emptyMissionFacts(), dismissed: [], ...overrides });
const ids = (response: { missions: Array<{ id: string }> }) => response.missions.map((mission) => mission.id);

const repository: MissionsRepository = {
  async loadContext() { return context(); },
  async setDismissed() { /* sem banco */ },
};

describe('missões do financeiro (F3-I8)', () => {
  it('os quatro ids existem e são reconhecidos como missão', () => {
    for (const id of F3_MISSIONS) {
      expect(MISSION_IDS, id).toContain(id);
      expect(isMissionId(id), id).toBe(true);
    }
    // F4-PEND-SRV (I7): + emissao_notas (vale a partir da F4). F5-H3: + as quatro missões da F5 (depósito, entrada de compra, turno e OS).
    expect(MISSION_IDS).toHaveLength(21); // F6-J1: + primeira_visao_relatorio
  });

  it('valem a partir da F3; as da F1 e da F2 não mudam de fase', () => {
    for (const id of F3_MISSIONS) expect(MISSION_AVAILABLE_FROM[id], id).toBe('F3');
    expect(MISSION_AVAILABLE_FROM.primeiro_orcamento).toBe('F2');
    expect(MISSION_AVAILABLE_FROM.primeira_venda).toBe('F2');
    expect(MISSION_AVAILABLE_FROM.empresa).toBe('F1');
  });

  it('F6-J1: a fase atual das missões é F6 (as do financeiro, da F3, continuam valendo)', () => {
    expect(MISSIONS_CURRENT_PHASE).toBe('F6');
  });

  it('na fase F2 (antes da virada) nenhuma das quatro aparece, em nenhum ramo; na fase atual (F3) todas aparecem', () => {
    for (const branch of ['comercio', 'servicos', 'industria', 'misto'] as const) {
      for (const id of F3_MISSIONS) expect(missionSetFor(branch), `${branch}/${id} na fase atual`).toContain(id);
      for (const id of F3_MISSIONS) expect(missionSetFor(branch, 'F2'), `${branch}/${id}`).not.toContain(id);
      expect(ids(computeMissions(context({ branch }), F2)), branch).toEqual(expect.not.arrayContaining([...F3_MISSIONS]));
    }
    for (const id of F3_MISSIONS) expect(isMissionAvailable(id, 'F2'), id).toBe(false);
  });

  it('com a fase F3 aparecem nos quatro ramos, no fim da lista e na ordem do caminho do dinheiro', () => {
    for (const branch of ['comercio', 'servicos', 'industria', 'misto'] as const) {
      expect(missionSetFor(branch, 'F3').slice(-4), branch).toEqual([...F3_MISSIONS]);
      // No conjunto inteiro vêm depois delas emissao_notas (F4-PEND-SRV, I7) e primeira_visao_relatorio (F6-J1), nesta ordem.
      expect(MISSION_SETS[branch].slice(-6), branch).toEqual([...F3_MISSIONS, 'emissao_notas', 'primeira_visao_relatorio']);
    }
    for (const id of F3_MISSIONS) expect(isMissionAvailable(id, 'F3'), id).toBe(true);
  });

  it('sem ramo confirmado continuam só as missões comuns, mesmo na F3', () => {
    expect(missionSetFor(undefined, 'F3')).toEqual([...COMMON_MISSIONS]);
    for (const id of F3_MISSIONS) expect(COMMON_MISSIONS).not.toContain(id);
  });

  it('na F3 entram a fazer e contam no total; na F2 o total é o de antes', () => {
    const before = computeMissions(context(), F2);
    const after = computeMissions(context(), F3);
    expect(after.total).toBe(before.total + 4);
    for (const id of F3_MISSIONS) expect(after.missions.find((mission) => mission.id === id)?.status, id).toBe('a_fazer');
    expect(ids(after).slice(0, before.missions.length)).toEqual(ids(before));
  });

  it('dispensar missão da F3 antes da virada é recusado (404), como missão desconhecida', async () => {
    const before = new OnboardingMissionsService({ repository, phase: 'F2' });
    for (const id of F3_MISSIONS) expect(() => before.assertKnownMission(id), id).toThrow(MissionNotFoundError);
    const after = new OnboardingMissionsService({ repository });
    for (const id of F3_MISSIONS) expect(after.assertKnownMission(id)).toBe(id);
  });

  it('o financeiro é essencial: nenhuma das quatro depende de módulo que se possa desligar', () => {
    for (const id of F3_MISSIONS) expect(MISSION_MODULE[id], id).toBeNull();
  });
});

/* F3-FIX11 item 1 (junção J1 da I8): cada fato do financeiro conclui a missão certa. */
describe('F3-FIX11: fatos do financeiro nas missões', () => {
  const status = (response: MissionsResponse, id: MissionId) => response.missions.find((mission) => mission.id === id)?.status;
  const done = (overrides: Partial<MissionFacts>) => computeMissions(context({ facts: { ...emptyMissionFacts(), ...overrides } }), F3);

  it('cada fato conclui a missão certa na F3 (e só ela)', () => {
    expect(status(done({ hasBankAccount: true }), 'conta_bancaria')).toBe('feita');
    expect(status(done({ hasStatementImport: true }), 'extrato_importado')).toBe('feita');
    expect(status(done({ hasReconciliation: true }), 'primeiras_conciliadas')).toBe('feita');
    expect(status(done({ hasCharge: true }), 'primeira_cobranca')).toBe('feita');
    expect(status(done({ hasBankAccount: true }), 'primeira_cobranca')).toBe('a_fazer');
    expect(status(done({}), 'primeira_cobranca')).toBe('a_fazer');
  });

  it('os quatro fatos nascem falsos', () => {
    expect(emptyMissionFacts()).toMatchObject({ hasBankAccount: false, hasStatementImport: false, hasReconciliation: false, hasCharge: false });
  });
});
