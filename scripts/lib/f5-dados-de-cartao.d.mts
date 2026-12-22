/** F5-J2 (passo 6) — tipos do detector de dado de cartão (`f5-dados-de-cartao.mjs`). */
export type CardDataFinding = { kind: "numero_de_cartao" | "campo_de_cartao"; index: number };

/** Achados de dado de cartão no texto: só o tipo e a posição, nunca o dado em si. */
export function cardDataFindings(text: string): CardDataFinding[];