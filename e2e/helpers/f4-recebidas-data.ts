/**
 * F5-J2B-FIX — datas das notas recebidas do simulador do open_notas_br acompanham o relógio de quem testa.
 *
 * Antes a emissão era fixa (08/12/2026): o prazo legal da ciência (10 dias da autorização) venceu em 18/12/2026 e a API,
 * com razão, passou a recusar a manifestação. Agora o `playwright.f4.config.ts` fixa `SIMULADOR_RECEBIDOS_EMISSAO` com a
 * emissão de ONTEM (dia civil de São Paulo, 09h) antes de subir a pilha; o simulador usa esse valor e o spec calcula daí o
 * prazo da NF-e (emissão + 90 dias, como na data padrão: 08/12/2026 → 08/03/2027) e o relógio do alerta de 7 dias.
 * Dados SINTÉTICOS. Sem importações, para o config e o spec poderem usar.
 */
export const DIAS_ATE_PRAZO_NFE = 90;
const DAY_MS = 86_400_000;

/** Dia civil AAAA-MM-DD de um instante no fuso de São Paulo. */
function civilDaySaoPaulo(instant: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(instant);
  const get = (type: string) => parts.find((part) => part.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function addDays(day: string, days: number): string {
  return new Date(Date.parse(`${day}T12:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Emissão (ISO, 09h de Brasília) de ontem em relação ao relógio real. */
export function defaultReceivedIssuedAt(now: Date = new Date()): string {
  return `${addDays(civilDaySaoPaulo(now), -1)}T09:00:00-03:00`;
}

/** Emissão em uso: a que o config fixou no ambiente ou, sem ela, a de ontem. */
export function receivedIssuedAt(): string {
  return process.env.SIMULADOR_RECEBIDOS_EMISSAO?.trim() || defaultReceivedIssuedAt();
}

/** Prazo da NF-e do simulador (AAAA-MM-DD): emissão + 90 dias. */
export function nfeManifestationDeadline(issuedAt: string = receivedIssuedAt()): string {
  return addDays(issuedAt.slice(0, 10), DIAS_ATE_PRAZO_NFE);
}

/** Relógio do worker a `days` dias do prazo, às 12:00 UTC (09h de Brasília): a 5 dias, o aviso de 7 dias. */
export function workerClockBeforeDeadline(days: number, issuedAt: string = receivedIssuedAt()): string {
  return `${addDays(nfeManifestationDeadline(issuedAt), -days)}T12:00:00.000Z`;
}

/** Data AAAA-MM-DD → dd/mm/aaaa (como a tela mostra). */
export function brDate(day: string): string {
  return day.split("-").reverse().join("/");
}
