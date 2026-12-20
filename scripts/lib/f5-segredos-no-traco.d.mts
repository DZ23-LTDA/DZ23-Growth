/** JUNCAO-O11 (TRIAGEM-J2BE T5) — tipos da conta dos segredos no traço (`f5-segredos-no-traco.mjs`). */
export const TAMANHO_MINIMO_DO_SEGREDO: number;

/** Nomes dos segredos curtos demais (ou vazios) para conferir no traço. */
export function segredosCurtos(secrets: Record<string, string>): string[];

/** Nomes dos segredos (com o tamanho mínimo) encontrados em algum dos conteúdos. */
export function segredosVazados(secrets: Record<string, string>, conteudos: Iterable<Buffer>): string[];