/** F7-K4 (T8): o texto da prévia. Nome e observação vindos do cadastro não podem se passar por resumo nem por recado do sistema. */

/** Sem caractere invisível nem de controle, numa linha só e cortado. */
export function cleanText(value: unknown, max: number): string {
  const text = String(value ?? '').normalize('NFC').replace(/\s+/gu, ' ').replace(/[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]/gu, '').replace(/ {2,}/gu, ' ').trim();
  const letters = [...text];
  return letters.length <= max ? text : `${letters.slice(0, max - 1).join('')}…`;
}

/** Nome vindo do cadastro: entre aspas, para não se passar por resumo nem por recado do sistema. */
export function quoted(value: unknown, max = 80): string {
  return `"${cleanText(value, max).replace(/["“”„‟«»]/gu, "'")}"`;
}
