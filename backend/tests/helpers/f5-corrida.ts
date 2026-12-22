/**
 * FIX-F5-O2 (item 3): regras da corrida venda × fechamento × cartão × estoque (`f5-juncao-o2.integration.test.ts`), puras
 * para poderem ser provadas sem banco (`f5-corrida-regras.test.ts`). O teste de corrida só vale se:
 *  - o número de rodadas é um inteiro ≥ 3 (uma de cada modo); vazio, zero ou texto → falha CLARA, nunca "0 rodadas, verde";
 *  - as rodadas alternam modos DETERMINÍSTICOS (venda antes do fechamento, fechamento antes da venda) além do simultâneo;
 *  - recusa de venda/cobrança só é tolerada se o turno estava MESMO fechando/fechado/divergente quando ela voltou;
 *  - no fim houve venda gravada, cobrança aprovada e pelo menos uma recusa tolerada (senão a corrida não provou nada).
 */
export const RACE_MODES = ['venda-antes', 'fechamento-antes', 'simultaneo'] as const;
export type RaceMode = (typeof RACE_MODES)[number];

/** Vícios de propósito (só para provar que o teste reprova): nenhum por padrão. */
export const RACE_FLAWS = ['nenhum', 'so-fechamento-antes', 'recusa-com-turno-aberto'] as const;
export type RaceFlaw = (typeof RACE_FLAWS)[number];

export function parseRounds(raw: string | undefined, fallback = 12): number {
  if (raw === undefined) return fallback;
  const text = raw.trim();
  const value = Number(text);
  if (!/^\d+$/u.test(text) || !Number.isSafeInteger(value) || value < RACE_MODES.length) {
    throw new Error(`F5_JUNCAO_O2_ROUNDS inválido ("${raw}"): use um número inteiro de rodadas, no mínimo ${RACE_MODES.length} (uma de cada modo: venda antes, fechamento antes e simultâneo).`);
  }
  return value;
}

export function parseFlaw(raw: string | undefined): RaceFlaw {
  if (raw === undefined || raw.trim() === '') return 'nenhum';
  if (!(RACE_FLAWS as readonly string[]).includes(raw.trim())) {
    throw new Error(`F5_JUNCAO_O2_VICIO inválido ("${raw}"): use ${RACE_FLAWS.join(', ')}.`);
  }
  return raw.trim() as RaceFlaw;
}

export function roundMode(round: number, flaw: RaceFlaw = 'nenhum'): RaceMode {
  if (flaw === 'so-fechamento-antes') return 'fechamento-antes';
  return RACE_MODES[round % RACE_MODES.length]!;
}

const SALE_REFUSALS = new Set(['POS_REGISTER_REQUIRED', 'POS_REGISTER_NOT_OPEN', 'POS_SHIFT_CLOSED', 'POS_SHIFT_CLOSING']);
const CARD_REFUSALS = new Set(['POS_SHIFT_CLOSED', 'POS_SHIFT_CLOSING']);
const NOT_OPEN = new Set(['fechando', 'fechado', 'divergente']);

/**
 * Recusa tolerada? Só venda/cobrança, só com o código de "turno não aberto" e só se o turno, relido logo depois da recusa,
 * estava fechando/fechado/divergente (o turno da rodada nunca volta a abrir: o estado relido vale para o instante dela).
 */
export function refusalTolerated(refusal: { op: string; code?: string | undefined }, shiftStatusAfter: string | null): boolean {
  const known = (refusal.op === 'venda' && SALE_REFUSALS.has(refusal.code ?? '')) || (refusal.op === 'cartao' && CARD_REFUSALS.has(refusal.code ?? ''));
  return known && shiftStatusAfter !== null && NOT_OPEN.has(shiftStatusAfter);
}

/** Falha se a corrida não provou nada (nenhuma venda gravada, nenhuma cobrança aprovada ou nenhuma recusa tolerada). */
export function assertRaceProvedSomething(summary: { soldUnits: number; approvedCards: number; tolerated: number; rounds: number }): void {
  const missing = [
    summary.soldUnits > 0 ? null : 'nenhuma venda gravada',
    summary.approvedCards > 0 ? null : 'nenhuma cobrança aprovada',
    summary.tolerated > 0 ? null : 'nenhuma recusa tolerada (venda/cobrança com o turno fechado)',
  ].filter((item): item is string => item !== null);
  if (missing.length > 0) throw new Error(`A corrida de ${summary.rounds} rodada(s) não provou nada: ${missing.join('; ')}.`);
}
