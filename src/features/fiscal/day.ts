import type { BusinessDay } from "@/hooks/useBusinessDay";

/**
 * FUSO-TELAS: o dia que vai ao servidor na hora de gravar. Campo ainda no "hoje" que a tela mostra (a pessoa não mudou) vale o
 * "hoje" lido do relógio NESTE instante: tela aberta desde ontem não grava o dia anterior, nem que o temporizador da virada
 * ainda não tenha rodado. Dia que a pessoa escolheu (ou campo vazio) segue como está.
 */
export function dayForSave(value: string, day: Pick<BusinessDay, "today" | "todayNow">): string {
  return value !== "" && value === day.today ? day.todayNow() : value;
}
