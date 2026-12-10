/**
 * F3-A2: linha digitável de boleto (compartilhado com o front). Só texto, sem rede.
 *
 * - Cobrança (47 dígitos, padrão FEBRABAN): campo 1 (banco, moeda e 5 do campo livre) + DV,
 *   campo 2 (10 do campo livre) + DV, campo 3 (10 do campo livre) + DV — os três por módulo 10 —,
 *   DV geral (módulo 11 sobre o código de barras de 44 posições sem ele; 0, 10 ou 11 → 1),
 *   fator de vencimento (4) e valor (10).
 * - Arrecadação (48 dígitos: convênios, tributos, contas de consumo): 4 blocos de 11 + DV. Começa
 *   com 8; o 3º dígito diz o módulo dos DVs (6 ou 7 → módulo 10; 8 ou 9 → módulo 11) e se o valor é
 *   efetivo (6 e 8) ou de referência (7 e 9). DV geral na 4ª posição do código de barras.
 * - Fator de vencimento: dias desde 07/10/1997; ao chegar a 9999 (21/02/2025) o ciclo reiniciou em
 *   1000 = 22/02/2025. O mesmo fator vale nos dois ciclos: vence o que fica mais perto da data de
 *   referência (padrão: hoje em São Paulo).
 */

import { businessToday } from './finance.js';

const DAY_MS = 86_400_000;
const OLD_CYCLE_BASE = Date.UTC(1997, 9, 7);
const NEW_CYCLE_BASE = Date.UTC(2025, 1, 22); // fator 1000
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

export function normalizeLinhaDigitavel(value: string): string {
  return typeof value === 'string' ? value.replace(/\D/gu, '') : '';
}

export function isValidLinhaDigitavel(value: string): boolean {
  const linha = normalizeLinhaDigitavel(value);
  if (linha.length === 47) return isValidCobranca(linha);
  if (linha.length === 48) return isValidArrecadacao(linha);
  return false;
}

/** Valor embutido em centavos; `null` se zerado, de referência (arrecadação 7/9) ou linha inválida. */
export function boletoAmountCents(linha: string): number | null {
  const digits = normalizeLinhaDigitavel(linha);
  if (!isValidLinhaDigitavel(digits)) return null;
  let amount: number;
  if (digits.length === 47) {
    amount = Number(digits.slice(37, 47));
  } else {
    if (digits[2] !== '6' && digits[2] !== '8') return null;
    amount = Number(arrecadacaoBarcode(digits).slice(4, 15));
  }
  return amount === 0 ? null : amount;
}

/**
 * Vencimento embutido (`AAAA-MM-DD`) de boleto de cobrança; `null` para fator 0000, arrecadação ou
 * linha inválida. `reference` (`AAAA-MM-DD`) escolhe o ciclo do fator; padrão: hoje em São Paulo.
 */
export function boletoDueDate(linha: string, reference?: string): string | null {
  const digits = normalizeLinhaDigitavel(linha);
  if (digits.length !== 47 || !isValidCobranca(digits)) return null;
  const factor = Number(digits.slice(33, 37));
  if (factor === 0) return null;
  const referenceDate = reference ?? businessToday();
  if (!DATE_PATTERN.test(referenceDate)) throw new TypeError('boletoDueDate: referência precisa ser AAAA-MM-DD.');
  const [year, month, day] = referenceDate.split('-').map(Number) as [number, number, number];
  const referenceTime = Date.UTC(year, month - 1, day);
  const oldCycle = OLD_CYCLE_BASE + factor * DAY_MS;
  const candidates = factor >= 1000 ? [oldCycle, NEW_CYCLE_BASE + (factor - 1000) * DAY_MS] : [oldCycle];
  // Empate (só teórico): fica o ciclo novo, que é o vigente.
  const chosen = candidates.reduce((best, current) => (
    Math.abs(current - referenceTime) <= Math.abs(best - referenceTime) ? current : best
  ));
  return new Date(chosen).toISOString().slice(0, 10);
}

function isValidCobranca(linha: string): boolean {
  if (mod10(linha.slice(0, 9)) !== Number(linha[9])) return false;
  if (mod10(linha.slice(10, 20)) !== Number(linha[20])) return false;
  if (mod10(linha.slice(21, 31)) !== Number(linha[31])) return false;
  const barcodeWithoutDv = linha.slice(0, 4) + linha.slice(33, 47) + linha.slice(4, 9) + linha.slice(10, 20) + linha.slice(21, 31);
  return mod11Cobranca(barcodeWithoutDv) === Number(linha[32]);
}

function isValidArrecadacao(linha: string): boolean {
  if (linha[0] !== '8') return false;
  const kind = linha[2];
  const dvOf = kind === '6' || kind === '7' ? mod10 : kind === '8' || kind === '9' ? mod11Arrecadacao : null;
  if (!dvOf) return false;
  for (let block = 0; block < 4; block += 1) {
    const start = block * 12;
    if (dvOf(linha.slice(start, start + 11)) !== Number(linha[start + 11])) return false;
  }
  const barcode = arrecadacaoBarcode(linha);
  return dvOf(barcode.slice(0, 3) + barcode.slice(4)) === Number(barcode[3]);
}

function arrecadacaoBarcode(linha: string): string {
  return [0, 12, 24, 36].map((start) => linha.slice(start, start + 11)).join('');
}

/** Módulo 10: pesos 2,1 da direita; soma os dígitos de cada produto; DV = (10 − soma mod 10) mod 10. */
function mod10(digits: string): number {
  let sum = 0;
  let weight = 2;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    const product = Number(digits[index]) * weight;
    sum += Math.floor(product / 10) + (product % 10);
    weight = weight === 2 ? 1 : 2;
  }
  return (10 - (sum % 10)) % 10;
}

function mod11Sum(digits: string): number {
  let sum = 0;
  let weight = 2;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    sum += Number(digits[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  return sum;
}

/** DV geral da cobrança: 11 − resto; 0, 10 ou 11 → 1. */
function mod11Cobranca(digits: string): number {
  const dv = 11 - (mod11Sum(digits) % 11);
  return dv === 0 || dv === 10 || dv === 11 ? 1 : dv;
}

/** DV da arrecadação em módulo 11: resto 0 ou 1 → 0; senão 11 − resto. */
function mod11Arrecadacao(digits: string): number {
  const remainder = mod11Sum(digits) % 11;
  return remainder <= 1 ? 0 : 11 - remainder;
}
