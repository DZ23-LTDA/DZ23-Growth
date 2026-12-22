// JUNCAO-O11 (TRIAGEM-J2BE T5) — conta dos segredos no traço do Playwright (`stopTrace` em e2e/helpers/f5-aceite.ts), tirada para
// uma função pura testável com node:test. Devolve só NOMES de segredo, nunca o valor.

/** Menos que isto "casa" com qualquer traço (falso positivo) e não dá para conferir: quem chama falha alto com a lista. */
export const TAMANHO_MINIMO_DO_SEGREDO = 6;

/** Nomes dos segredos curtos demais (ou vazios) para conferir no traço. */
export function segredosCurtos(secrets) {
  return Object.entries(secrets).filter(([, value]) => String(value).length < TAMANHO_MINIMO_DO_SEGREDO).map(([key]) => key);
}

/** Nomes dos segredos (com o tamanho mínimo) encontrados em algum dos conteúdos (Buffer). */
export function segredosVazados(secrets, conteudos) {
  const lista = [...conteudos];
  return Object.entries(secrets)
    .filter(([, value]) => String(value).length >= TAMANHO_MINIMO_DO_SEGREDO && lista.some((content) => content.includes(Buffer.from(String(value), "utf8"))))
    .map(([key]) => key);
}