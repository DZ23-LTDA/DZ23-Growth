/**
 * Semestres em que o Simples Nacional pode escolher CBS e IBS por fora da guia, e o prazo de cada escolha no site da Receita. Lido pelo
 * servidor e pela tela (por isso mora aqui: a imagem do site só recebe `backend/shared`). Fontes: Resolução CGSN 186/2026,
 * art. 2º, na redação da CGSN 194/2026 (DOU de 28/09/2026), e CGSN 200/2026, art. 1º, § 2º, III, que mantém a opção feita em 2026; o
 * semestre de julho vem da notícia da Receita de 17/04/2026. Semestre depois do último desta lista ainda não tem regra confirmada: a tela avisa, não bloqueia.
 * Não é o início da cobrança de CBS e IBS, que sai do catálogo de regras do servidor.
 */
export const SIMPLES_OPTION_SEMESTERS = [
  { start: '2027-01-01', from: '2026-09-01', until: '2026-10-30' },
  { start: '2027-07-01', from: '2027-03-01', until: '2027-03-31' },
] as const;

/** Primeiro dia do primeiro semestre com a opção. */
export const SIMPLES_OPTION_FIRST_DAY: string = SIMPLES_OPTION_SEMESTERS[0].start;

/** O prazo da Receita para escolher o semestre que começa em `start`; `null` = não confirmado. */
export function simplesOptionWindow(start: string): { from: string; until: string } | null {
  const found = SIMPLES_OPTION_SEMESTERS.find((semester) => semester.start === start);
  return found ? { from: found.from, until: found.until } : null;
}
