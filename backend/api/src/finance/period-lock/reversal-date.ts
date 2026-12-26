/**
 * R27 DIN-1 (REQ-F8-140, R-DIN-04): a data de um estorno, decidida AQUI e em nenhum outro lugar (baixa, baixa sem caixa, transferência e nota de devolução cancelada;
 * a linha do razão, o registro do estorno e a competência do evento contábil usam o mesmo dia).
 *
 * Duas opções previstas e testadas; trocar é mudar `REVERSAL_DATE_RULE`:
 * - `dia_em_que_acontece` (vale hoje, não validada por contador, PEND-255): o mês da baixa original não muda, aberto ou fechado;
 * - `data_original`: o estorno volta para o dia da baixa; se o mês dela está fechado, entra no dia em que acontece.
 */
export const REVERSAL_DATE_RULES = ['dia_em_que_acontece', 'data_original'] as const;
export type ReversalDateRule = (typeof REVERSAL_DATE_RULES)[number];
export const REVERSAL_DATE_RULE: ReversalDateRule = 'dia_em_que_acontece';

/** Dia seguinte (AAAA-MM-DD). */
export function dayAfter(day: string): string {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, date + 1)).toISOString().slice(0, 10);
}

/** O dia aberto em que um movimento de hoje entra: hoje, ou o primeiro dia depois do fechamento. */
export function openDay(today: string, closedThrough: string | null): string {
  return closedThrough !== null && today <= closedThrough ? dayAfter(closedThrough) : today;
}

export type ReversalDateInput = {
  originalDate: string; today: string; closedThrough: string | null; rule?: ReversalDateRule;
  /** O dia do fato que desfaz (cancelamento homologado), quando ele chega ao sistema depois. Padrão: hoje. */
  happenedOn?: string;
};
/** `factDate` preenchida: o dia do fato já está fechado; o estorno entra em `date` e a diferença vira pendência. */
export type ReversalPosting = { date: string; factDate: string | null };

/** Nunca antes do original: a baixa com data futura é estornada na data dela. */
export function reversalPosting(input: ReversalDateInput): ReversalPosting {
  const isClosed = (day: string) => input.closedThrough !== null && day <= input.closedThrough;
  if ((input.rule ?? REVERSAL_DATE_RULE) === 'data_original' && !isClosed(input.originalDate)) return { date: input.originalDate, factDate: null };
  const happened = input.happenedOn !== undefined && input.happenedOn < input.today ? input.happenedOn : input.today;
  const day = isClosed(happened) ? openDay(input.today, input.closedThrough) : happened;
  const date = day > input.originalDate ? day : input.originalDate;
  return { date, factDate: input.happenedOn !== undefined && isClosed(happened) ? happened : null };
}

export const reversalDate = (input: ReversalDateInput): string => reversalPosting(input).date;
