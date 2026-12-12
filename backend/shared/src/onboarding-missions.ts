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
  // F2-I1: contam no domínio novo (documentos de venda); valem a partir da F2.
  'primeiro_orcamento',
  'primeira_venda',
  // F3-I8: o caminho do dinheiro (conta, extrato, conciliação, cobrança); valem a partir da F3.
  'conta_bancaria',
  'extrato_importado',
  'primeiras_conciliadas',
  'primeira_cobranca',
  // F4-PEND-SRV (I7): configure a emissão de notas (emissor ligado + certificado A1 ativo); vale a partir da F4.
  'emissao_notas',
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
export const MISSIONS_CURRENT_PHASE: MissionPhase = 'F4';

/**
 * "Nada anunciado sem funcionar": uma missão só aparece a partir da fase em que a tela ou o
 * formulário de destino funciona. As nove abaixo têm destino pronto na F1. Missões de conta
 * bancária, extrato, conciliação e cobrança entraram na F3-I8 (fase F3); nota entra na F4.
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
  // F2-I1: o formulário único de orçamento e venda (G3) só entra no menu na virada J1.
  primeiro_orcamento: 'F2',
  primeira_venda: 'F2',
  // F3-I8: as telas de destino (Contas bancárias, Conciliação e Cobranças) entram no menu na virada J1.
  conta_bancaria: 'F3',
  extrato_importado: 'F3',
  primeiras_conciliadas: 'F3',
  primeira_cobranca: 'F3',
  // F4-PEND-SRV (I7): o destino (Configurações fiscais) e as notas entram com a virada J1 da F4.
  emissao_notas: 'F4',
});

/** Missões que valem para todo ramo. Sem ramo confirmado, só estas aparecem. */
export const COMMON_MISSIONS: readonly MissionId[] = Object.freeze(['empresa', 'equipe', 'primeiro_cliente', 'whatsapp'] as const);

/** F3-I8: o caminho do dinheiro, na ordem em que a pessoa o percorre. */
const FINANCE_MISSIONS = Object.freeze(['conta_bancaria', 'extrato_importado', 'primeiras_conciliadas', 'primeira_cobranca'] as const);

/** F4-PEND-SRV (I7): todo ramo emite nota (DEC-63: nada é bloqueado por ramo), então a missão fiscal vale para os quatro. */
const FISCAL_MISSIONS = Object.freeze(['emissao_notas'] as const);

/**
 * Conjunto de missões por ramo: as comuns mais as do ramo (plano F1, tarefa F2). F2-I1 acrescenta no
 * fim `primeiro_orcamento` (comércio, serviços e misto) e `primeira_venda` (os quatro ramos); as duas
 * só aparecem quando a fase atual chega a F2 (`MISSION_AVAILABLE_FROM`). F3-I8 acrescenta, depois delas e
 * em todo ramo (o financeiro é o mesmo para todos, DEC-63), as quatro do caminho do dinheiro. F4-PEND-SRV (I7) acrescenta no fim,
 * em todo ramo, emissao_notas (só aparece com a fase em F4).
 */
export const MISSION_SETS: Readonly<Record<BusinessBranch, readonly MissionId[]>> = Object.freeze({
  comercio: Object.freeze([...COMMON_MISSIONS, 'primeiro_produto', 'primeira_venda_caixa', 'primeiro_orcamento', 'primeira_venda', ...FINANCE_MISSIONS, ...FISCAL_MISSIONS] as const),
  servicos: Object.freeze([...COMMON_MISSIONS, 'primeiro_servico', 'primeiro_compromisso', 'primeiro_orcamento', 'primeira_venda', ...FINANCE_MISSIONS, ...FISCAL_MISSIONS] as const),
  industria: Object.freeze([...COMMON_MISSIONS, 'primeiro_produto', 'primeira_compra', 'primeira_venda', ...FINANCE_MISSIONS, ...FISCAL_MISSIONS] as const),
  misto: Object.freeze([...COMMON_MISSIONS, 'primeiro_produto', 'primeiro_servico', 'primeira_venda_caixa', 'primeiro_orcamento', 'primeira_venda', ...FINANCE_MISSIONS, ...FISCAL_MISSIONS] as const),
});

/**
 * F2-I1 (dívida BAIXO da F1): módulo de que cada missão depende. Missão cujo módulo a empresa
 * desligou (estado `module_state` com `enabled: false`, ou um módulo de que ele depende desligado)
 * sai da lista e do total. `null`: não depende de módulo que se possa desligar.
 */
export const MISSION_MODULE: Readonly<Record<MissionId, string | null>> = Object.freeze({
  empresa: null,
  equipe: null,
  primeiro_cliente: 'contacts',
  primeiro_produto: 'products',
  primeiro_servico: 'products',
  primeira_venda_caixa: 'pos',
  primeiro_compromisso: 'calendar',
  primeira_compra: 'purchases',
  whatsapp: 'whatsapp',
  primeiro_orcamento: 'crm',
  primeira_venda: 'crm',
  // F3-I8: o financeiro é essencial (não se desliga): nenhuma dessas depende de módulo desligável.
  conta_bancaria: null,
  extrato_importado: null,
  primeiras_conciliadas: null,
  primeira_cobranca: null,
  // F4-PEND-SRV (I7): o fiscal não depende de módulo desligável (Notas fiscais aparece para todo ramo).
  emissao_notas: null,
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
