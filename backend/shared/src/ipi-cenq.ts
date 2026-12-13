/**
 * F4 (tradutor, ONB-T13): Código de Enquadramento Legal do IPI (cEnq, campo O06 da NF-e, 3 dígitos). Compartilhado entre
 * a regra de operação, o motor, os tradutores e as telas.
 *
 * Tabela: MOC 7.0, Visão Geral, seção 8.9, Tabela 8-6 (tipo `cenq` das tabelas fiscais de referência), com o grupo de cada
 * código pela faixa: 0xx Imunidade, 1xx Suspensão, 3xx Isenção, 6xx Redução e 999 Outros ("Tributação normal IPI; Outros").
 * Regra de validação: MOC 7.0 Anexo I, O06-10 (rejeição 388 "Código de Enquadramento Legal do IPI incompatível com o CST"):
 * CST 02/52 → 301 a 399; CST 04/54 → 001 a 099; CST 05/55 → 101 a 199. Os demais CST não têm faixa na regra.
 */
export const CENQ_GROUPS = ['Imunidade', 'Suspensão', 'Isenção', 'Redução', 'Outros'] as const;
export type CenqGroup = (typeof CENQ_GROUPS)[number];

/** Grupo pela 1.ª posição do código (o 999 é "Outros"). */
export const CENQ_GROUP_OF_PREFIX: Readonly<Record<string, CenqGroup>> = Object.freeze({ 0: 'Imunidade', 1: 'Suspensão', 3: 'Isenção', 6: 'Redução' });

export const CENQ_PATTERN = /^\d{3}$/u;

export type CenqRange = { from: string; to: string; group: CenqGroup };

const RANGES: Readonly<Record<string, CenqRange>> = Object.freeze({
  '02': { from: '301', to: '399', group: 'Isenção' },
  '52': { from: '301', to: '399', group: 'Isenção' },
  '04': { from: '001', to: '099', group: 'Imunidade' },
  '54': { from: '001', to: '099', group: 'Imunidade' },
  '05': { from: '101', to: '199', group: 'Suspensão' },
  '55': { from: '101', to: '199', group: 'Suspensão' },
});

/** Faixa de cEnq que o CST do IPI exige (O06-10); `null` = o CST não tem faixa na regra. */
export function cenqRangeForIpiCst(cst: string | null | undefined): CenqRange | null {
  return typeof cst === 'string' && Object.hasOwn(RANGES, cst) ? { ...RANGES[cst]! } : null;
}

/** Mensagem quando o cEnq não cabe no CST do IPI (rejeição 388); `null` = coerente (ou sem CST/cEnq para cruzar). */
export function cenqCstConflict(cst: string | null | undefined, cEnq: string | null | undefined): string | null {
  if (typeof cEnq !== 'string' || !CENQ_PATTERN.test(cEnq)) return null;
  const range = cenqRangeForIpiCst(cst);
  if (!range || (cEnq >= range.from && cEnq <= range.to)) return null;
  return `O CST ${String(cst)} do IPI pede cEnq de ${range.from} a ${range.to} (${range.group}); ${cEnq} não serve (MOC 7.0 Anexo I, regra O06-10, rejeição 388).`;
}
