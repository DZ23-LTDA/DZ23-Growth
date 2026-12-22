import { isBankingDay, nextBankingDay } from "../../backend/shared/src/banking-calendar";

/**
 * F3-J2 (FIX-J3A) — datas do roteiro "DRE, fluxo e saldo" que não dependem do dia da semana em que o teste roda.
 *
 * O roteiro paga a 1ª parcela 2 dias DEPOIS do vencimento (multa 2 % + juros 1 % ao mês por 2 dias = R$ 408,27) e a tela
 * mostra "Atrasada há 2 dias". A regra de produto (`computeAmountDue`, backend/shared/src/finance.ts) só conta atraso
 * depois do último dia para pagar sem encargos: o vencimento, ou o PRÓXIMO DIA ÚTIL bancário se ele cair em sábado,
 * domingo ou feriado nacional. Antes, o spec fixava o vencimento em "hoje − 2 dias": quando isso caía no fim de semana
 * (hoje = segunda ou domingo), o título não estava atrasado, e a tela não mostrava "Atrasada há 2 dias".
 *
 * Agora o 1º vencimento é o dia útil bancário mais recente que seja de hoje − 2 dias para trás, e a baixa é lançada
 * em vencimento + 2 dias (nunca depois de hoje). Assim o vencimento é sempre um dia útil (vale a data dele, sem
 * empurrar), o atraso é sempre de 2 dias corridos e o total é sempre R$ 408,27, em qualquer dia da semana.
 * Nada aqui muda a regra de produto: só escolhe datas coerentes com ela.
 */
export const ATRASO_DIAS = 2;

export interface PlanoDoMes {
  /** O roteiro cabe no mês de `hoje`? Quando não, `motivo` diz por quê (o spec se declara pulado). */
  ok: boolean;
  motivo: string | null;
  hoje: string;
  /** 1º vencimento: dia útil bancário, no mesmo mês de hoje. */
  firstDue: string;
  /** Data da baixa: `firstDue` + 2 dias corridos (nunca depois de hoje). */
  payDate: string;
  /** Dias entre as parcelas ("A cada N dias"). */
  gap: number;
  /** `AAAA-MM`. */
  month: string;
}

function shiftIso(iso: string, days: number): string {
  const [year, month, day] = iso.split("-").map(Number) as [number, number, number];
  const value = new Date(Date.UTC(year, month - 1, day + days));
  return `${String(value.getUTCFullYear()).padStart(4, "0")}-${String(value.getUTCMonth() + 1).padStart(2, "0")}-${String(value.getUTCDate()).padStart(2, "0")}`;
}

function daysBetween(from: string, to: string): number {
  const toUtc = (iso: string) => {
    const [year, month, day] = iso.split("-").map(Number) as [number, number, number];
    return Date.UTC(year, month - 1, day);
  };
  return Math.round((toUtc(to) - toUtc(from)) / 86_400_000);
}

/** Plano do mês para o dia `today` (`AAAA-MM-DD`, o "hoje" do fuso da empresa). Função pura: serve de teste unitário. */
export function planDreMonth(today: string): PlanoDoMes {
  const month = today.slice(0, 7);
  // Vencimento: dia útil bancário mais recente, de hoje − 2 dias para trás (no máximo uma semana e um feriado de folga).
  let firstDue = shiftIso(today, -ATRASO_DIAS);
  for (let guard = 0; guard < 15 && !isBankingDay(firstDue); guard += 1) firstDue = shiftIso(firstDue, -1);
  const payDate = shiftIso(firstDue, ATRASO_DIAS);
  const [year, monthNumber] = today.split("-").map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const dueDay = Number(firstDue.slice(8, 10));
  const gap = Math.min(7, Math.floor((lastDay - dueDay) / 2));
  const base = { hoje: today, firstDue, payDate, gap, month };
  if (firstDue.slice(0, 7) !== month) {
    return { ...base, ok: false, motivo: `o vencimento útil (${firstDue}) cai no mês anterior a hoje (${today})` };
  }
  // As parcelas 2 e 3 têm de continuar a vencer DEPOIS de hoje (previstas, não atrasadas): intervalo > dias entre o vencimento e hoje.
  const minGap = daysBetween(firstDue, today) + 1;
  if (gap < minGap) return { ...base, ok: false, motivo: `não cabem 3 parcelas a cada ${minGap} dias ou mais depois de ${firstDue} dentro do mês` };
  // A 3ª parcela precisa continuar no mês mesmo se cair em dia sem expediente (o fluxo prevê pelo dia útil).
  const lastInstallment = shiftIso(firstDue, gap * 2);
  if (nextBankingDay(lastInstallment).slice(0, 7) !== month) {
    return { ...base, ok: false, motivo: `a 3ª parcela (${lastInstallment}) sairia do mês ao ir para o próximo dia útil` };
  }
  return { ...base, ok: true, motivo: null };
}
