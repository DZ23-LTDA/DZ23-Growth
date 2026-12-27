/*
 * PEND-214: teste com banco que calcula "hoje" no começo do arquivo falha se a meia-noite da empresa passar enquanto ele roda. A meia-noite
 * dos quatro fusos do Brasil cai às 2, 3, 4 e 5 horas em UTC (não há horário de verão): perto de uma delas, o arquivo espera ela passar.
 */
const MARGIN_MS = 3 * 60_000;
const MIDNIGHT_HOURS_UTC: readonly number[] = [2, 3, 4, 5];

/** Quanto esperar para a virada mais próxima já ter passado (0 = pode começar). */
export function waitForMidnightMs(now: Date): number {
  const nextHour = new Date(now.getTime());
  nextHour.setUTCMinutes(60, 0, 0);
  const left = nextHour.getTime() - now.getTime();
  return left <= MARGIN_MS && MIDNIGHT_HOURS_UTC.includes(nextHour.getUTCHours()) ? left + 1000 : 0;
}

/** Chamar logo depois dos `import`, antes de calcular o dia: `await awayFromMidnight();` */
export async function awayFromMidnight(): Promise<void> {
  const wait = waitForMidnightMs(new Date());
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}
