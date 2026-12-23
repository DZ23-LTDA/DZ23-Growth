import {
  MISSION_ACCESS,
  MISSION_AVAILABLE_FROM,
  MISSION_MODULE,
  MISSIONS_CURRENT_PHASE,
  isMissionAvailable,
  isMissionId,
  missionSetFor,
} from '../../../shared/src/onboarding-missions.js';
import { coreWorkspaceModuleIds, workspaceModuleDependencies } from '../workspace-records/workspace-module-catalog.js';

import type { BusinessBranch } from '../../../shared/src/business-branch.js';
import type {
  MissionId,
  MissionPhase,
  MissionStatus,
  MissionsResponse,
} from '../../../shared/src/onboarding-missions.js';

/**
 * Fatos da empresa calculados no servidor (F1-F2). Registros de demonstração (`data.__demo` nos
 * registros genéricos, `is_demo` no domínio novo) nunca contam; registros apagados também não.
 * F2-I1: cliente, produto e serviço contam no domínio novo (`parties`, `catalog_items`); orçamento e
 * venda nos documentos de venda (`sales_documents`).
 */
export type MissionFacts = {
  /** Razão social + cidade + ramo confirmado. */
  companyComplete: boolean;
  /** Mais de um membro ativo ou convite pendente. */
  hasTeam: boolean;
  /** Pessoa com papel de cliente. */
  hasContact: boolean;
  /** Item do catálogo do tipo produto (ou kit); serviço não conta. */
  hasProduct: boolean;
  hasService: boolean;
  /** F2-I1: orçamento real (não de demonstração). */
  hasQuote: boolean;
  /** F2-I1: venda real confirmada. */
  hasSale: boolean;
  /** Venda concluída no PDV. */
  hasPosSale: boolean;
  hasCalendarEvent: boolean;
  hasPurchase: boolean;
  /** Canal de WhatsApp conectado. */
  hasWhatsapp: boolean;
  /** F3-I8/FIX11: conta bancária (do razão) cadastrada e ativa. */
  hasBankAccount: boolean;
  /** F3-I8/FIX11: extrato trazido (OFX, CSV, PDF conferido ou sincronização do Open Finance). */
  hasStatementImport: boolean;
  /** F3-I8/FIX11: linha do extrato conciliada (não ignorada) e não desfeita. */
  hasReconciliation: boolean;
  /** F3-I8/FIX11: cobrança gerada no provedor (Pix, boleto ou link): nem 'criando' nem 'falhou'. */
  hasCharge: boolean;
  /**
   * F4-PEND-SRV (I7): emissão de notas configurada — emissor fiscal ligado (conexão validada do open_notas_br ou da Focus)
   * E pelo menos um certificado A1 ativo (o último enviado de um estabelecimento ativo, não removido e não vencido).
   */
  hasFiscalSetup: boolean;
  /** F5-H3: há saldo em algum depósito (ou houve saldo inicial lançado). Só o razão de estoque grava saldo. */
  hasStockSetup: boolean;
  /** F5-H3: pelo menos um recebimento de compra confirmado (a entrada no estoque aconteceu). */
  hasPurchaseEntry: boolean;
  /** F5-H3: pelo menos um turno do caixa aberto alguma vez (não apagado). */
  hasShift: boolean;
  /** F5-H3: pelo menos uma ordem de serviço. */
  hasServiceOrder: boolean;
  /** F6-J1: pelo menos uma visão de relatório salva e não apagada. */
  hasReportView: boolean;
};

export function emptyMissionFacts(): MissionFacts {
  return {
    companyComplete: false,
    hasTeam: false,
    hasContact: false,
    hasProduct: false,
    hasService: false,
    hasQuote: false,
    hasSale: false,
    hasPosSale: false,
    hasCalendarEvent: false,
    hasPurchase: false,
    hasWhatsapp: false,
    hasBankAccount: false,
    hasStatementImport: false,
    hasReconciliation: false,
    hasCharge: false,
    hasFiscalSetup: false,
    hasStockSetup: false,
    hasPurchaseEntry: false,
    hasShift: false,
    hasServiceOrder: false,
    hasReportView: false,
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
  primeiro_orcamento: 'hasQuote',
  primeira_venda: 'hasSale',
  conta_bancaria: 'hasBankAccount',
  extrato_importado: 'hasStatementImport',
  primeiras_conciliadas: 'hasReconciliation',
  primeira_cobranca: 'hasCharge',
  emissao_notas: 'hasFiscalSetup',
  primeiro_deposito: 'hasStockSetup',
  primeira_entrada_compra: 'hasPurchaseEntry',
  primeiro_turno_caixa: 'hasShift',
  primeira_os: 'hasServiceOrder',
  primeira_visao_relatorio: 'hasReportView',
});

/** O que o servidor sabe da empresa para calcular as missões. */
export type MissionContext = {
  /** Ramo CONFIRMADO; sem ele, só as missões comuns. */
  branch: BusinessBranch | undefined;
  facts: MissionFacts;
  /** `company_settings.onboarding_state.dismissedMissions` (pode trazer lixo: é ignorado). */
  dismissed: readonly string[];
  /** F2-I1: módulos que a empresa desligou (`module_state` com `enabled: false`). Ausente: nenhum. */
  disabledModules?: readonly string[];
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
  /**
   * F6-J1: missões com acesso próprio (MISSION_ACCESS) que a pessoa da sessão pode receber. Ausente: nenhuma delas entra (falha
   * fechada); as missões sem acesso próprio não dependem disto.
   */
  granted?: GrantedMissions;
};

export type GrantedMissions = ReadonlySet<MissionId>;

const NO_GRANTED_MISSIONS: GrantedMissions = new Set();

/**
 * F2-I1 (dívida BAIXO da F1): a missão depende de módulo desligado? Desligado = o módulo ou algum
 * de que ele depende (catálogo de módulos do servidor) com estado salvo desligado. Módulo essencial
 * não se desliga (o servidor recusa), então estado salvo dele não vale aqui.
 */
export function missionModuleDisabled(id: MissionId, disabled: ReadonlySet<string>): boolean {
  const moduleId = MISSION_MODULE[id];
  if (moduleId === null || disabled.size === 0) return false;
  const seen = new Set<string>();
  const off = (candidate: string): boolean => {
    if (seen.has(candidate)) return false;
    seen.add(candidate);
    if (!coreWorkspaceModuleIds.has(candidate) && disabled.has(candidate)) return true;
    return (workspaceModuleDependencies[candidate] ?? []).some(off);
  };
  return off(moduleId);
}

/**
 * Progresso das missões. `feita` vale mais que `dispensada` (progresso real não some);
 * `total` conta só `feita` + `a_fazer`. Missão de módulo desligado, ou que a pessoa não pode receber, sai da lista e do total.
 */
export function computeMissions(context: MissionContext, options: ComputeMissionsOptions = {}): MissionsResponse {
  const dismissed = new Set(context.dismissed);
  const disabled = new Set(context.disabledModules ?? []);
  const granted = options.granted ?? NO_GRANTED_MISSIONS;
  const set = missionSetFor(context.branch, options.phase, options.availableFrom)
    .filter((id) => !missionModuleDisabled(id, disabled) && (!MISSION_ACCESS[id] || granted.has(id)));
  const missions = set.map((id) => {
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
  private readonly options: Required<Omit<ComputeMissionsOptions, 'granted'>>;

  constructor(options: OnboardingMissionsServiceOptions) {
    this.repository = options.repository;
    this.options = {
      phase: options.phase ?? MISSIONS_CURRENT_PHASE,
      availableFrom: options.availableFrom ?? MISSION_AVAILABLE_FROM,
    };
  }

  /** `granted`: as missões com acesso próprio que quem pede pode receber (F6-J1). */
  async list(scope: MissionScope, granted: GrantedMissions = NO_GRANTED_MISSIONS): Promise<MissionsResponse> {
    return computeMissions(await this.repository.loadContext(scope), { ...this.options, granted });
  }

  async dismiss(scope: MissionScope & { actorId: string }, id: string, granted?: GrantedMissions): Promise<MissionsResponse> {
    return this.setDismissed(scope, id, true, granted);
  }

  async restore(scope: MissionScope & { actorId: string }, id: string, granted?: GrantedMissions): Promise<MissionsResponse> {
    return this.setDismissed(scope, id, false, granted);
  }

  /** Missão desconhecida ou de fase futura: 404, sem tocar no banco. */
  assertKnownMission(id: string): MissionId {
    if (!isMissionId(id) || !isMissionAvailable(id, this.options.phase, this.options.availableFrom)) throw new MissionNotFoundError();
    return id;
  }

  private async setDismissed(scope: MissionScope & { actorId: string }, id: string, dismissed: boolean, granted?: GrantedMissions): Promise<MissionsResponse> {
    const missionId = this.assertKnownMission(id);
    await this.repository.setDismissed(scope, missionId, dismissed);
    return this.list(scope, granted);
  }
}
