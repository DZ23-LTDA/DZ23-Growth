import { OnboardingMissionsService, computeMissions } from '../../api/src/onboarding-missions/missions.service.js';
import { MISSION_IDS } from '../../shared/src/onboarding-missions.js';

import type {
  ComputeMissionsOptions,
  GrantedMissions,
  MissionContext,
  MissionScope,
} from '../../api/src/onboarding-missions/missions.service.js';
import type { MissionsResponse } from '../../shared/src/onboarding-missions.js';

/**
 * J2-D14: toda missão exige o acesso de quem pede. Os testes de ramo, fase, módulo e fato olham a empresa como a dona a vê; aqui fica
 * dito, num lugar só, que ela pode todas. A visão de relatório (F6-J1) fica de fora: os testes que a provam a concedem à mão.
 */
export const OWNER_MISSIONS: GrantedMissions = new Set(MISSION_IDS.filter((id) => id !== 'primeira_visao_relatorio'));

export function computeOwnerMissions(context: MissionContext, options: ComputeMissionsOptions = {}): MissionsResponse {
  return computeMissions(context, { granted: OWNER_MISSIONS, ...options });
}

export class OwnerMissionsService extends OnboardingMissionsService {
  override list(scope: MissionScope, granted: GrantedMissions = OWNER_MISSIONS): Promise<MissionsResponse> {
    return super.list(scope, granted);
  }

  override dismiss(scope: MissionScope & { actorId: string }, id: string, granted: GrantedMissions = OWNER_MISSIONS): Promise<MissionsResponse> {
    return super.dismiss(scope, id, granted);
  }

  override restore(scope: MissionScope & { actorId: string }, id: string, granted: GrantedMissions = OWNER_MISSIONS): Promise<MissionsResponse> {
    return super.restore(scope, id, granted);
  }
}
