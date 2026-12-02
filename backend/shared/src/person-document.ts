/**
 * Documento de pessoa (CPF ou CNPJ) num único campo, compartilhado pelo frontend e
 * pelo backend (F2-A4).
 *
 * CPF (Receita Federal): 9 dígitos + 2 DV pelo módulo 11. 1º DV com pesos 10..2 sobre
 * os 9 primeiros; 2º DV com pesos 11..2 sobre os 10 primeiros; DV = 0 se o resto for
 * < 2, senão 11 − resto. CPF com 11 dígitos iguais passa na conta, mas é recusado.
 * CNPJ (numérico ou alfanumérico) é delegado a `normalizeCnpj` (F1-A2).
 */
import { formatCnpj, normalizeCnpj } from './cnpj.js';

export type PersonDocumentKind = 'cpf' | 'cnpj';

export type PersonDocument = { kind: PersonDocumentKind; value: string };

const MASK_CHARS = /[.\-/\s]/g;

function cpfCheckDigit(digits: string): number {
  let sum = 0;
  let weight = digits.length + 1;
  for (const char of digits) {
    sum += Number(char) * weight;
    weight -= 1;
  }
  const remainder = sum % 11;
  return remainder < 2 ? 0 : 11 - remainder;
}

function normalizeCpf(input: string): string | null {
  const candidate = input.replace(MASK_CHARS, '');
  if (!/^\d{11}$/.test(candidate)) return null;
  if (/^(\d)\1{10}$/.test(candidate)) return null;
  const base = candidate.slice(0, 9);
  const first = cpfCheckDigit(base);
  const second = cpfCheckDigit(`${base}${first}`);
  return candidate.endsWith(`${first}${second}`) ? candidate : null;
}

export function isValidCpf(input: string): boolean {
  if (typeof input !== 'string') return false;
  return normalizeCpf(input) !== null;
}

/**
 * Tira a máscara e decide pelo formato: 11 dígitos é CPF; 14 posições é CNPJ.
 * Devolve `null` quando não é um CPF nem um CNPJ válido.
 */
export function normalizePersonDocument(input: string): PersonDocument | null {
  if (typeof input !== 'string') return null;
  const cpf = normalizeCpf(input);
  if (cpf !== null) return { kind: 'cpf', value: cpf };
  const cnpj = normalizeCnpj(input);
  if (cnpj !== null) return { kind: 'cnpj', value: cnpj };
  return null;
}

/** Máscara `000.000.000-00` (CPF) ou `00.000.000/0000-00` (CNPJ) sobre valor normalizado. */
export function formatPersonDocument(doc: PersonDocument): string {
  if (doc.kind === 'cnpj') return formatCnpj(doc.value);
  const value = doc.value;
  return `${value.slice(0, 3)}.${value.slice(3, 6)}.${value.slice(6, 9)}-${value.slice(9, 11)}`;
}
