/**
 * CNPJ numérico e alfanumérico, compartilhado pelo frontend e pelo backend (F1-A2).
 *
 * Regra da IN RFB 2.229/2024: as 12 primeiras posições aceitam `[0-9A-Z]` e as 2
 * últimas são dígitos verificadores numéricos. Cada caractere vale o seu código
 * ASCII − 48 (`0`→0 … `9`→9, `A`→17 … `Z`→42). Pesos 2..9 da direita para a
 * esquerda, reiniciando em 2; DV = 0 se o resto da divisão por 11 for < 2, senão
 * 11 − resto. Para um CNPJ só com dígitos a conta é a mesma de sempre.
 */

const MASK_CHARS = /[.\-/\s]/g;
const NORMALIZED_SHAPE = /^[0-9A-Z]{12}[0-9]{2}$/;

function charValue(char: string): number {
  return char.charCodeAt(0) - 48;
}

function checkDigit(base: string): number {
  let sum = 0;
  let weight = 2;
  for (let index = base.length - 1; index >= 0; index -= 1) {
    sum += charValue(base[index] as string) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  return remainder < 2 ? 0 : 11 - remainder;
}

/**
 * Tira a máscara (`.`, `/`, `-`, espaços), põe em maiúsculas e confere formato e
 * dígitos verificadores. Devolve as 14 posições ou `null` se o CNPJ não é válido.
 */
export function normalizeCnpj(input: string): string | null {
  if (typeof input !== 'string') return null;
  const candidate = input.replace(MASK_CHARS, '').toUpperCase();
  if (!NORMALIZED_SHAPE.test(candidate)) return null;
  // 14 caracteres iguais ("00000000000000") passam na conta, mas não existem.
  if (/^(.)\1{13}$/.test(candidate)) return null;

  const base = candidate.slice(0, 12);
  const first = checkDigit(base);
  const second = checkDigit(`${base}${first}`);
  return candidate.endsWith(`${first}${second}`) ? candidate : null;
}

export function isValidCnpj(input: string): boolean {
  return normalizeCnpj(input) !== null;
}

/** Máscara `00.000.000/0000-00` sobre um valor já normalizado (14 posições). */
export function formatCnpj(normalized: string): string {
  const value = normalized.toUpperCase();
  return `${value.slice(0, 2)}.${value.slice(2, 5)}.${value.slice(5, 8)}/${value.slice(8, 12)}-${value.slice(12, 14)}`;
}
