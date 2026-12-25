import type { ContractAdjustmentRecord } from './contracts.types.js';

/**
 * J2-D18: por que o reajuste foi adiado, num campo próprio da resposta (`deferReason`), para a tela não depender do texto livre.
 * Os textos gravados em `note` nascem aqui e são lidos aqui: quem mudar um muda os dois lados. Sem coluna nova: o motivo sai do
 * que já está gravado, inclusive nos reajustes adiados antes deste campo existir.
 */
export type AdjustmentDeferReason = 'aviso_curto' | 'indice_nao_publicado';

/** A proposta foi avisada, mas a menos de 15 dias da geração da cobrança. */
export const LATE_NOTICE_NOTE = 'Aviso dado com menos de 15 dias da geração: reajuste adiado para a competência seguinte';
/** Nem houve proposta a tempo de avisar. */
export const NO_NOTICE_NOTE = 'Reajuste adiado: não houve o aviso de 15 dias antes da geração desta cobrança.';
/** `month` já escrito ("novembro/2027"). */
export const missingIndexNote = (month: string): string => `Reajuste adiado: índice de ${month} ainda não publicado.`;

const MISSING_INDEX = /^Reajuste adiado: índice de .+ ainda não publicado\.$/u;

/**
 * O motivo, ou `undefined` quando não está adiado ou não dá para saber. Percentual fixo não depende de índice, e reajuste que já
 * tinha o acumulado calculado também não: nesses dois só o prazo do aviso adia.
 */
export function adjustmentDeferReason(record: Pick<ContractAdjustmentRecord, 'status' | 'mode' | 'accumulatedPercent' | 'note'>): AdjustmentDeferReason | undefined {
  if (record.status !== 'adiado') return undefined;
  if (record.mode === 'percentual_fixo' || record.accumulatedPercent !== undefined) return 'aviso_curto';
  if (record.note === LATE_NOTICE_NOTE || record.note === NO_NOTICE_NOTE) return 'aviso_curto';
  return MISSING_INDEX.test(record.note ?? '') ? 'indice_nao_publicado' : undefined;
}
