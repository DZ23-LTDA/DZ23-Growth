import { CLOCK_TOLERANCE_MS, OFFLINE_QUEUE_MAX_AGE_MS, OFFLINE_QUEUE_MAX_SALES } from './offline-sync.types.js';

import type { OfflineConflict, OfflineSaleInput, OfflineUnusualReason, PosDeviceRow } from './offline-sync.types.js';

/**
 * SEG-13: o que, numa venda feita sem internet, merece um aviso ao dono. É aviso, não trava: o dinheiro já entrou, então a venda entra
 * (ou é recusada) pelas mesmas regras de sempre e fica a conferir. Os motivos ficam na própria venda e na trilha.
 */
/** Quantas vendas do mesmo aparelho em 24 horas já pedem um aviso. O aviso é um por dia, e todas as vendas do aparelho no dia ficam a conferir. */
export const UNUSUAL_SALES_PER_DAY = 100;
/** Quanto o mesmo aparelho soma em 24 horas antes de pedir um aviso (também um por dia): o valor de um dia de muitas vendas no preço de costume. */
export const UNUSUAL_DAY_MIN_CENTS = 500_000;
export const UNUSUAL_NEW_COMPANY_DAY_CENTS = 2_000_000;
/** Muito acima do costume: tantas vezes a média das vendas recentes, e nunca abaixo de um piso. */
export const UNUSUAL_AVERAGE_TIMES = 10;
export const UNUSUAL_MIN_CENTS = 50_000;
/** Empresa ainda sem costume (poucas vendas): vale um valor fixo. */
export const UNUSUAL_HISTORY = 20;
export const UNUSUAL_NEW_COMPANY_CENTS = 500_000;
/** Aparelho sem falar com o sistema por tanto tempo (fim de semana prolongado não conta). */
export const UNUSUAL_IDLE_MS = 5 * 24 * 60 * 60_000;

/** O costume da empresa e do aparelho, lido antes de gravar a venda. */
export interface OfflineSaleHabits {
  /** Vendas deste aparelho que chegaram nas últimas 24 horas. */
  receivedToday: number;
  /** Já houve aviso de muitas vendas deste aparelho nas últimas 24 horas. */
  warnedToday: boolean;
  /** Quanto essas vendas somam, e se já houve aviso dessa soma. */
  receivedTodayCents: number;
  warnedTotalToday: boolean;
  /** Vendas recentes da empresa que entraram na média: as de antes das últimas 24 horas, para o dia de hoje não mudar o costume. */
  recentSales: number;
  averageCents: number;
}

/** Quanto um dia de muitas vendas soma no preço de costume da empresa. */
const usualDayCents = (habits: Pick<OfflineSaleHabits, 'recentSales' | 'averageCents'>): number =>
  (habits.recentSales >= UNUSUAL_HISTORY ? Math.max(habits.averageCents * UNUSUAL_SALES_PER_DAY, UNUSUAL_DAY_MIN_CENTS) : UNUSUAL_NEW_COMPANY_DAY_CENTS);

/** Quanto a fila do aparelho pode somar sem internet: as vendas que cabem nela, no preço de costume. Passou disso, ele para até reconectar. */
export const offlineQueueMaxCents = (habits: Pick<OfflineSaleHabits, 'recentSales' | 'averageCents'>): number =>
  Math.min(usualDayCents(habits) * (OFFLINE_QUEUE_MAX_SALES / UNUSUAL_SALES_PER_DAY), Number.MAX_SAFE_INTEGER);

export function unusualReasons(input: {
  sale: OfflineSaleInput;
  soldAt: string;
  now: Date;
  device: PosDeviceRow | null;
  window: { openedAt: string; closedAt: string | null } | null;
  habits: OfflineSaleHabits;
  withoutLicense: boolean;
  /** A venda diz ser de antes de uma virada do imposto, sem prova do servidor: a nota sai com o dia em que ela chegou. */
  movedByTurn: boolean;
}): OfflineUnusualReason[] {
  const { habits, device, window } = input;
  const now = input.now.getTime();
  const soldAt = Date.parse(input.soldAt);
  const total = input.sale.payments.reduce((sum, payment) => sum + payment.amountCents, 0) - input.sale.changeCents;
  const usual = habits.recentSales >= UNUSUAL_HISTORY ? Math.max(habits.averageCents * UNUSUAL_AVERAGE_TIMES, UNUSUAL_MIN_CENTS) : UNUSUAL_NEW_COMPANY_CENTS;
  const reasons: OfflineUnusualReason[] = [];
  if (habits.receivedToday + 1 >= UNUSUAL_SALES_PER_DAY && !habits.warnedToday) reasons.push('muitas_vendas');
  if (habits.receivedTodayCents + total >= usualDayCents(habits) && !habits.warnedTotalToday) reasons.push('soma_do_dia');
  if (total >= usual) reasons.push('valor_alto');
  if (soldAt > now + CLOCK_TOLERANCE_MS) reasons.push('data_no_futuro');
  else if (now - soldAt > OFFLINE_QUEUE_MAX_AGE_MS) reasons.push('venda_antiga');
  if (window && (soldAt < Date.parse(window.openedAt) - CLOCK_TOLERANCE_MS || (window.closedAt !== null && soldAt > Date.parse(window.closedAt) + CLOCK_TOLERANCE_MS))) {
    reasons.push('fora_do_turno');
  }
  if (!device || !device.active) reasons.push('aparelho_nao_liberado');
  else if (now - Date.parse(device.lastHeartbeatAt ?? device.createdAt) > UNUSUAL_IDLE_MS) reasons.push('aparelho_parado');
  if (input.withoutLicense) reasons.push('sem_assinatura');
  if (input.movedByTurn) reasons.push('dia_da_virada');
  return reasons;
}

/** O aviso é para quem responde pelas vendas da empresa; as outras pessoas veem só o que precisam resolver. */
export function visibleConflicts(conflicts: OfflineConflict[], canSeeUnusual: boolean): OfflineConflict[] {
  return canSeeUnusual ? conflicts : conflicts.filter((conflict) => conflict.kind !== 'fora_do_normal');
}
