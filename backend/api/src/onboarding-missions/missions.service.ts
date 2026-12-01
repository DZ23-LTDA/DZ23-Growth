import {
  MISSION_AVAILABLE_FROM,
  MISSIONS_CURRENT_PHASE,
  isMissionAvailable,
  isMissionId,
  missionSetFor,
} from '../../../shared/src/onboarding-missions.js';

import type { BusinessBranch } from '../../../shared/src/business-branch.js';
import type {
  MissionId,
  MissionPhase,
  MissionStatus,
  MissionsResponse,
} from '../../../shared/src/onboarding-missions.js';

/**
 * Fatos da empresa calculados no servidor (F1-F2). Registros de demonstração (`data.__demo`)
 * nunca contam; registros apagados também não.
 */
export type MissionFacts = {
  /** Razão social + cidade + ramo confirmado. */
  companyComplete: boolean;
  /** Mais de um membro ativo ou convite pendente. */
  hasTeam: boolean;
  hasContact: boolean;
  /** Produto com `catalogType` diferente de `service`. */
  hasProduct: boolean;
  hasService: boolean;
  /** Venda concluída no PDV. */
  hasPosSale: boolean;
  hasCalendarEvent: boolean;
  hasPurchase: boolean;
  /** Canal de WhatsApp conectado. */
  hasWhatsapp: boolean;
};

export function emptyMissionFacts(): MissionFacts {
  return {
    companyComplete: false,
    hasTeam: false,
    hasContact: false,
    hasProduct: false,
    hasService: false,
    hasPosSale: false,
    hasCalendarEvent: false,
    hasPurchase: false,
    hasWhatsapp: false,
  };
}

/** Qual fato conclui cada missão. */
const MISSION_FACT: Readonly<Record<MissionId, keyof MissionFacts>> = Object.freeze({
  empresa: 'companyComplete',
  equipe: 'hasTeam',
  primeiro_cliente: 'hasContact',
  primeiro_produto: 'hasProduct',
  primeiro_servico: 'hasService',
  primeira_venda_caixa: 'hasPosSale',
  primeiro_compromisso: 'hasCalendarEvent',
  primeira_compra: 'hasPurchase',
  whatsapp: 'hasWhatsapp',
});

/** O que o servidor sabe da empresa para calcular as missões. */
export type MissionContext = {
  /** Ramo CONFIRMADO; sem ele, só as missões comuns. */
  branch: BusinessBranch | undefined;
  facts: MissionFacts;
  /** `company_settings.onboarding_state.dismissedMissions` (pode trazer lixo: é ignorado). */
  dismissed: readonly string[];
};

export type MissionScope = {
  tenantId: string;
  companyId: string;
  /** Unidades de negócio do usuário (o RLS de `pos_sales` filtra por elas). */
  businessUnitIds: readonly string[];
};

export interface MissionsRepository {
  loadContext(scope: MissionScope): Promise<MissionContext>;
  /** Acrescenta (sem repetir) ou retira o id de `onboarding_state.dismissedMissions`, numa escrita atômica. */
  setDismissed(scope: MissionScope & { actorId: string }, id: MissionId, dismissed: boolean): Promise<void>;
}

export class MissionNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = 'MISSION_NOT_FOUND';

  constructor() {
    super('Esta missão não existe. Atualize a página e tente de novo.');
    this.name = 'MissionNotFoundError';
  }
}

export type ComputeMissionsOptions = {
  phase?: MissionPhase;
  availableFrom?: Readonly<Record<MissionId, MissionPhase>>;
};

/**
 * Progresso das missões. `feita` vale mais que `dispensada` (progresso real não some);
 * `total` conta só `feita` + `a_fazer`.
 */
export function computeMissions(context: MissionContext, options: ComputeMissionsOptions = {}): MissionsResponse {
  const dismissed = new Set(context.dismissed);
  const missions = missionSetFor(context.branch, options.phase, options.availableFrom).map((id) => {
    const status: MissionStatus = context.facts[MISSION_FACT[id]] ? 'feita' : dismissed.has(id) ? 'dispensada' : 'a_fazer';
    return { id, status };
  });
  const done = missions.filter((mission) => mission.status === 'feita').length;
  const total = missions.filter((mission) => mission.status !== 'dispensada').length;
  return { missions, done, total };
}

export type OnboardingMissionsServiceOptions = {
  repository: MissionsRepository;
  phase?: MissionPhase;
  availableFrom?: Readonly<Record<MissionId, MissionPhase>>;
};

export class OnboardingMissionsService {
  private readonly repository: MissionsRepository;
  private readonly options: Required<ComputeMissionsOptions>;

  constructor(options: OnboardingMissionsServiceOptions) {
    this.repository = options.repository;
    this.options = {
      phase: options.phase ?? MISSIONS_CURRENT_PHASE,
      availableFrom: options.availableFrom ?? MISSION_AVAILABLE_FROM,
    };
  }

  async list(scope: MissionScope): Promise<MissionsResponse> {
    return computeMissions(await this.repository.loadContext(scope), this.options);
  }

  async dismiss(scope: MissionScope & { actorId: string }, id: string): Promise<MissionsResponse> {
    return this.setDismissed(scope, id, true);
  }

  async restore(scope: MissionScope & { actorId: string }, id: string): Promise<MissionsResponse> {
    return this.setDismissed(scope, id, false);
  }

  /** Missão desconhecida ou de fase futura: 404, sem tocar no banco. */
  assertKnownMission(id: string): MissionId {
    if (!isMissionId(id) || !isMissionAvailable(id, this.options.phase, this.options.availableFrom)) throw new MissionNotFoundError();
    return id;
  }

  private async setDismissed(scope: MissionScope & { actorId: string }, id: string, dismissed: boolean): Promise<MissionsResponse> {
    const missionId = this.assertKnownMission(id);
    await this.repository.setDismissed(scope, missionId, dismissed);
    return this.list(scope);
  }
}
