import type { BusinessBranch } from './business-branch.js';

/**
 * Missões de primeiro uso (F1-F2): ids, conjunto por ramo e fase em que cada uma passa a valer.
 * Fonte única para o servidor (que calcula o progresso) e o navegador (que mostra textos e destino).
 */
export const MISSION_IDS = [
  'empresa',
  'equipe',
  'primeiro_cliente',
  'primeiro_produto',
  'primeiro_servico',
  'primeira_venda_caixa',
  'primeiro_compromisso',
  'primeira_compra',
  'whatsapp',
] as const;

export type MissionId = (typeof MISSION_IDS)[number];

/** `dispensada` sai do total: o total conta só `feita` + `a_fazer`. */
export type MissionStatus = 'feita' | 'a_fazer' | 'dispensada';

export type MissionView = { id: MissionId; status: MissionStatus };

/** Resposta de `GET /api/onboarding/missions` (e de dispensar/restaurar). */
export type MissionsResponse = { missions: MissionView[]; done: number; total: number };

/** Fases do plano mestre (mesma lista de `Phase` em src/app/modules/types.ts). */
export type MissionPhase = 'F1' | 'F2' | 'F3' | 'F4' | 'F5' | 'F6' | 'F7' | 'F8' | 'F9' | 'F10' | 'F11';

/** Fase atual para as missões. Um teste do front confere que é a mesma `CURRENT_PHASE` do registro. */
export const MISSIONS_CURRENT_PHASE: MissionPhase = 'F1';

/**
 * "Nada anunciado sem funcionar": uma missão só aparece a partir da fase em que a tela ou o
 * formulário de destino funciona. As nove abaixo têm destino pronto na F1. Missões de conta
 * bancária, cobrança e nota entram aqui (com a sua fase) na F3/F4.
 */
export const MISSION_AVAILABLE_FROM: Readonly<Record<MissionId, MissionPhase>> = Object.freeze({
  empresa: 'F1',
  equipe: 'F1',
  primeiro_cliente: 'F1',
  primeiro_produto: 'F1',
  primeiro_servico: 'F1',
  primeira_venda_caixa: 'F1',
  primeiro_compromisso: 'F1',
  primeira_compra: 'F1',
  whatsapp: 'F1',
});

/** Missões que valem para todo ramo. Sem ramo confirmado, só estas aparecem. */
export const COMMON_MISSIONS: readonly MissionId[] = Object.freeze(['empresa', 'equipe', 'primeiro_cliente', 'whatsapp'] as const);

/** Conjunto de missões por ramo: as comuns mais as do ramo (plano F1, tarefa F2). */
export const MISSION_SETS: Readonly<Record<BusinessBranch, readonly MissionId[]>> = Object.freeze({
  comercio: Object.freeze([...COMMON_MISSIONS, 'primeiro_produto', 'primeira_venda_caixa'] as const),
  servicos: Object.freeze([...COMMON_MISSIONS, 'primeiro_servico', 'primeiro_compromisso'] as const),
  industria: Object.freeze([...COMMON_MISSIONS, 'primeiro_produto', 'primeira_compra'] as const),
  misto: Object.freeze([...COMMON_MISSIONS, 'primeiro_produto', 'primeiro_servico', 'primeira_venda_caixa'] as const),
});

const MISSION_ID_SET: ReadonlySet<string> = new Set(MISSION_IDS);

export function isMissionId(value: unknown): value is MissionId {
  return typeof value === 'string' && MISSION_ID_SET.has(value);
}

/** Compara pelo número: como texto, "F10" viria antes de "F9". */
function phaseNumber(phase: MissionPhase): number {
  return Number(phase.slice(1));
}

export function isMissionAvailable(
  id: MissionId,
  current: MissionPhase = MISSIONS_CURRENT_PHASE,
  availableFrom: Readonly<Record<MissionId, MissionPhase>> = MISSION_AVAILABLE_FROM,
): boolean {
  return phaseNumber(availableFrom[id]) <= phaseNumber(current);
}

/** Missões da empresa: as do ramo (ou só as comuns, sem ramo), só as que já funcionam. */
export function missionSetFor(
  branch: BusinessBranch | undefined,
  current: MissionPhase = MISSIONS_CURRENT_PHASE,
  availableFrom: Readonly<Record<MissionId, MissionPhase>> = MISSION_AVAILABLE_FROM,
): MissionId[] {
  const set = branch ? MISSION_SETS[branch] : COMMON_MISSIONS;
  return set.filter((id) => isMissionAvailable(id, current, availableFrom));
}
