import { describe, expect, it } from 'vitest';

import {
  COMMON_MISSIONS,
  MISSION_AVAILABLE_FROM,
  MISSION_IDS,
  MISSION_MODULE,
  MISSION_SETS,
  missionSetFor,
} from '../shared/src/onboarding-missions.js';
import { emptyMissionFacts } from '../api/src/onboarding-missions/missions.service.js';
import { computeOwnerMissions as computeMissions } from './helpers/owner-missions.js';

import type { MissionContext } from '../api/src/onboarding-missions/missions.service.js';

/*
 * F4-PEND-SRV item 3 (I7): missão "Configure a emissão de notas" (`emissao_notas`). Vale a partir da F4, em todo ramo, sem
 * módulo desligável; concluída pelo fato `hasFiscalSetup` (emissor ligado + pelo menos um certificado A1 ativo), calculado no
 * servidor. A consulta no Postgres está em f4-pend-srv.integration.test.ts.
 */
const context = (overrides: Partial<MissionContext> = {}): MissionContext => ({ branch: 'comercio', facts: emptyMissionFacts(), dismissed: [], ...overrides });

describe('F4-PEND-SRV item 3: missão emissao_notas', () => {
  it('existe, vale a partir da F4, sem módulo, no fim do conjunto de todo ramo (depois dela só a da F6) e fora das comuns', () => {
    expect(MISSION_IDS).toContain('emissao_notas');
    expect(MISSION_AVAILABLE_FROM.emissao_notas).toBe('F4');
    expect(MISSION_MODULE.emissao_notas).toBeNull();
    for (const branch of ['comercio', 'servicos', 'industria', 'misto'] as const) expect(MISSION_SETS[branch].slice(-2), branch).toEqual(['emissao_notas', 'primeira_visao_relatorio']);
    expect(COMMON_MISSIONS).not.toContain('emissao_notas');
  });

  it('nada anunciado sem funcionar: na F3 não aparece; na F4 aparece em todo ramo', () => {
    for (const branch of ['comercio', 'servicos', 'industria', 'misto'] as const) {
      expect(missionSetFor(branch, 'F3'), branch).not.toContain('emissao_notas');
      expect(missionSetFor(branch, 'F4'), branch).toContain('emissao_notas');
    }
  });

  it('o fato hasFiscalSetup (padrão falso) conclui a missão', () => {
    expect(emptyMissionFacts()).toMatchObject({ hasFiscalSetup: false });
    const todo = computeMissions(context(), { phase: 'F4' });
    expect(todo.missions.find((mission) => mission.id === 'emissao_notas')?.status).toBe('a_fazer');
    const done = computeMissions(context({ facts: { ...emptyMissionFacts(), hasFiscalSetup: true } }), { phase: 'F4' });
    expect(done.missions.find((mission) => mission.id === 'emissao_notas')?.status).toBe('feita');
    expect(done.done).toBe(1);
  });
});
