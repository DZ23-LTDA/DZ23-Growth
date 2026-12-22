/**
 * F5-E1: máquina de estados da OS. O banco recusa as mesmas transições (gatilho `dz23_private.f5_service_order_guard`,
 * lista `v_allowed` conferida por `f5-ordens-de-servico-migration.test.ts`).
 *
 *   aberta → agendada | em_execucao | cancelada
 *   agendada → em_execucao | cancelada
 *   em_execucao → aguardando_aceite | cancelada
 *   aguardando_aceite → concluida (com aceite, se a empresa exigir) | em_execucao (voltar, com motivo)
 *   concluida → faturada (E4) | cancelada (só sem fatura)
 *   faturada e cancelada são finais.
 */
import { SERVICE_ORDER_EDITABLE_STATUSES } from '../service-order.types.js';
import { ServiceOrderError } from '../service-order.errors.js';

import type { ServiceOrderStatus } from '../service-order.types.js';

export const SERVICE_ORDER_TRANSITIONS: Readonly<Record<ServiceOrderStatus, readonly ServiceOrderStatus[]>> = Object.freeze({
  aberta: Object.freeze(['agendada', 'em_execucao', 'cancelada'] as const),
  agendada: Object.freeze(['em_execucao', 'cancelada'] as const),
  em_execucao: Object.freeze(['aguardando_aceite', 'cancelada'] as const),
  aguardando_aceite: Object.freeze(['concluida', 'em_execucao'] as const),
  concluida: Object.freeze(['faturada', 'cancelada'] as const),
  faturada: Object.freeze([] as const),
  cancelada: Object.freeze([] as const),
});

/** Transições que exigem motivo (cancelar e voltar do aguardando_aceite para a execução). */
export function transitionNeedsReason(from: ServiceOrderStatus, to: ServiceOrderStatus): boolean {
  return to === 'cancelada' || (from === 'aguardando_aceite' && to === 'em_execucao');
}

export function canTransition(from: ServiceOrderStatus, to: ServiceOrderStatus): boolean {
  return SERVICE_ORDER_TRANSITIONS[from].includes(to);
}

const LABELS: Readonly<Record<ServiceOrderStatus, string>> = {
  aberta: 'aberta', agendada: 'agendada', em_execucao: 'em execução', aguardando_aceite: 'aguardando aceite',
  concluida: 'concluída', faturada: 'faturada', cancelada: 'cancelada',
};

/** 409 SERVICE_ORDER_INVALID_TRANSITION com o estado atual e as saídas permitidas. */
export function assertServiceOrderTransition(from: ServiceOrderStatus, to: ServiceOrderStatus): void {
  if (canTransition(from, to)) return;
  const allowed = [...SERVICE_ORDER_TRANSITIONS[from]];
  const next = allowed.length === 0 ? 'nenhuma: a ordem de serviço está encerrada' : allowed.map((status) => LABELS[status]).join(', ');
  throw new ServiceOrderError('SERVICE_ORDER_INVALID_TRANSITION', { from, to, allowed },
    `A ordem de serviço está ${LABELS[from]} e não pode passar para ${LABELS[to]}. Próximas etapas permitidas: ${next}.`);
}

export function isEditableStatus(status: ServiceOrderStatus): boolean {
  return (SERVICE_ORDER_EDITABLE_STATUSES as readonly ServiceOrderStatus[]).includes(status);
}
