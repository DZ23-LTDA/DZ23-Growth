/**
 * F5-A5 (ADR-0007 §2; decisão 2 do plano da F5): quantidade com 3 casas decimais.
 *
 * - Banco: `numeric(15,3)` (como hoje). TypeScript e API: inteiro em MILÉSIMOS (sufixo `QtyMilli`; 1,5 = 1500).
 * - Faixa: a do `numeric(15,3)` (±999.999.999.999,999 = `MAX_QTY_MILLI`), que cabe com folga no inteiro seguro.
 * - Nenhum float participa. Texto com mais de 3 casas significativas → `INVENTORY_QUANTITY_PRECISION` (nunca
 *   arredonda calado). A única conta que arredonda é `multiplyQty` (fator de 4 casas do kit/ficha técnica), e só pela
 *   NBR 5891 (`divideRoundHalfEven`, `rounding.ts`).
 * - Quantidade de estoque, entrada e saída é ≥ 0 (`assertQtyMilli`, `parseQuantity`, `parseQuantityMachine`). As
 *   pontes com o banco (`quantityToDecimalString`, `numericToQtyMilli`) aceitam sinal porque o movimento do razão é
 *   gravado com sinal.
 * - Dois leitores de texto, sem adivinhação (decisão R-F5-07, ADR-0007 §2.2):
 *   - `parseQuantity` = o que a pessoa DIGITA na tela: só VÍRGULA decimal ("1,5"). Qualquer ponto é recusado com
 *     "use vírgula para decimais" — "1.500" é ambíguo (mil e quinhentos ou um e meio?) e nunca vira 1,5 calado;
 *   - `parseQuantityMachine` = o que vem de MÁQUINA (XML da NF-e, CSV, API): só PONTO decimal, até 4 casas (o `qCom`
 *     da NF-e tem 4), conferindo que nada se perde ao ir para milésimos ("1.5000" → 1500; "1.2345" → erro).
 */

import { divideRoundHalfEven } from './rounding.js';

export const QTY_SCALE = 1000;
/** Maior quantidade do `numeric(15,3)` em milésimos (999.999.999.999,999). */
export const MAX_QTY_MILLI = 999_999_999_999_999;
/** Escala do fator de 4 casas (`catalog_kit_components.quantity numeric(14,4)`): 0,3333 = 3333. */
export const FACTOR4_SCALE = 10_000;
/**
 * Maior fator de 4 casas aceito por `multiplyQty`: o do `numeric(14,4)` da ficha técnica (9.999.999.999,9999 =
 * 99.999.999.999.999 décimos de milésimo). Fator maior não existe no banco: é dado corrompido, recusado.
 */
export const MAX_FACTOR4 = 99_999_999_999_999;

export type InventoryMathErrorCode =
  | 'INVENTORY_QUANTITY_INVALID'
  | 'INVENTORY_QUANTITY_PRECISION'
  | 'INVENTORY_VALUE_INVALID'
  | 'INVENTORY_POSITION_INVALID'
  | 'INVENTORY_INSUFFICIENT_STOCK'
  | 'INVENTORY_RETURN_EXCEEDS_ORIGINAL';

/** Erro de domínio do estoque: `code` estável para a API e `message` em português com a próxima ação. */
export class InventoryMathError extends Error {
  readonly field: string | undefined;

  constructor(readonly code: InventoryMathErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'InventoryMathError';
    this.field = field;
  }
}

const QTY_SCALE_BIG = BigInt(QTY_SCALE);
const MAX_QTY_BIG = BigInt(MAX_QTY_MILLI);
const FACTOR4_SCALE_BIG = BigInt(FACTOR4_SCALE);
/** Texto digitado na tela: dígitos e, no máximo, UMA vírgula decimal. Sem ponto, sem sinal, sem milhar. */
const INPUT_PATTERN = /^(\d+)(?:,(\d+))?$/u;
/** Texto de máquina (XML/CSV/API): dígitos e, no máximo, um ponto decimal com 1 a 4 casas. */
const MACHINE_PATTERN = /^(\d+)(?:\.(\d{1,4}))?$/u;
/** Texto do `numeric` que o `pg` devolve: sinal opcional, ponto decimal. */
const NUMERIC_PATTERN = /^(-?)(\d+)(?:\.(\d+))?$/u;

/** Confere que é inteiro em milésimos, ≥ 0 e dentro do `numeric(15,3)`; devolve o valor (sem `-0`). */
export function assertQtyMilli(value: number, field?: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_QTY_MILLI) {
    throw new InventoryMathError(
      'INVENTORY_QUANTITY_INVALID',
      `Quantidade fora do formato${field ? ` em ${field}` : ''}: use um número inteiro de milésimos entre 0 e ${MAX_QTY_MILLI}. Corrija a quantidade e tente de novo.`,
      field,
    );
  }
  return value === 0 ? 0 : value;
}

/**
 * Texto digitado NA TELA → milésimos (R-F5-07). Só a VÍRGULA é decimal: "1,5" → 1500; "0,001" → 1. Qualquer ponto
 * ("1.500", "1.5", "1.000,5") é recusado com "use vírgula para decimais" (nunca adivinha milhar × decimal). Sinal,
 * mais de uma vírgula e notação científica também são recusados. Zeros além da 3ª casa são aceitos ("1,5000");
 * qualquer outro algarismo além da 3ª casa → `INVENTORY_QUANTITY_PRECISION`. Texto de XML/CSV/API usa
 * `parseQuantityMachine`.
 */
export function parseQuantity(text: string): number {
  const trimmed = typeof text === 'string' ? text.trim() : null;
  if (trimmed !== null && trimmed.includes('.')) {
    throw new InventoryMathError(
      'INVENTORY_QUANTITY_INVALID',
      'Quantidade com ponto: use vírgula para decimais (por exemplo 1,5) e não use ponto de milhar.',
    );
  }
  const match = trimmed === null ? null : INPUT_PATTERN.exec(trimmed);
  if (!match) {
    throw new InventoryMathError(
      'INVENTORY_QUANTITY_INVALID',
      'Quantidade fora do formato: escreva só números e use vírgula para decimais (por exemplo 1,5), sem ponto de milhar e sem sinal.',
    );
  }
  return toQtyMilli('', match[1]!, match[2] ?? '');
}

/**
 * Texto de MÁQUINA (XML da NF-e, CSV, API) → milésimos (R-F5-07). Só PONTO decimal, até 4 casas na entrada
 * ("1.5000" → 1500; "1.2340" → 1234; "12" → 12000). A 4ª casa precisa ser zero, senão a conversão para milésimos
 * perderia valor → `INVENTORY_QUANTITY_PRECISION` ("1.2345"). Vírgula, separador de milhar, mais de 4 casas, sinal,
 * espaço interno e notação científica → `INVENTORY_QUANTITY_INVALID`.
 */
export function parseQuantityMachine(text: string): number {
  const match = typeof text === 'string' ? MACHINE_PATTERN.exec(text.trim()) : null;
  if (!match) {
    throw new InventoryMathError(
      'INVENTORY_QUANTITY_INVALID',
      'Quantidade do arquivo fora do formato: esperado número com ponto decimal e até 4 casas (por exemplo 1.5000), sem vírgula, sem separador de milhar e sem sinal. Confira o arquivo de origem.',
    );
  }
  return toQtyMilli('', match[1]!, match[2] ?? '');
}

/** Milésimos → texto para o `numeric(15,3)` ("1.500", "-0.001"). Aceita sinal (movimento com sinal). */
export function quantityToDecimalString(qtyMilli: number): string {
  if (typeof qtyMilli !== 'number' || !Number.isSafeInteger(qtyMilli) || qtyMilli > MAX_QTY_MILLI || qtyMilli < -MAX_QTY_MILLI) {
    throw new InventoryMathError(
      'INVENTORY_QUANTITY_INVALID',
      `Quantidade fora do formato: use um número inteiro de milésimos de até ${MAX_QTY_MILLI} (com ou sem sinal).`,
    );
  }
  const value = BigInt(qtyMilli);
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const integer = (absolute / QTY_SCALE_BIG).toString();
  const decimal = (absolute % QTY_SCALE_BIG).toString().padStart(3, '0');
  return `${negative ? '-' : ''}${integer}.${decimal}`;
}

/**
 * Texto do `numeric(15,3)` lido do banco ("15.250", "-3.000", "15") → milésimos, sem float. Zeros além da 3ª casa
 * são aceitos; outro algarismo além da 3ª casa → `INVENTORY_QUANTITY_PRECISION`. Aceita sinal (movimento com sinal).
 */
export function numericToQtyMilli(text: string): number {
  const match = typeof text === 'string' ? NUMERIC_PATTERN.exec(text) : null;
  if (!match) {
    throw new InventoryMathError(
      'INVENTORY_QUANTITY_INVALID',
      'Quantidade lida do banco fora do formato numeric(15,3). Confira a coluna lida (precisa ser numeric, com ponto decimal).',
    );
  }
  return toQtyMilli(match[1]!, match[2]!, match[3] ?? '');
}

/**
 * Quantidade (milésimos) × fator com 4 casas (inteiro ×10⁴; 0,3333 = 3333) → milésimos, arredondado pela NBR 5891.
 * É o consumo do componente de kit/ficha técnica (`numeric(14,4)`). Ex.: 1,000 × 0,3333 = 0,3333 → 0,333;
 * 1,500 × 0,3333 = 0,49995 → 0,500.
 */
export function multiplyQty(qtyMilli: number, factor4: number): number {
  assertQtyMilli(qtyMilli, 'qtyMilli');
  if (typeof factor4 !== 'number' || !Number.isSafeInteger(factor4) || factor4 < 0 || factor4 > MAX_FACTOR4) {
    throw new InventoryMathError(
      'INVENTORY_QUANTITY_INVALID',
      'Fator da ficha técnica fora do formato: use um inteiro de décimos de milésimo entre 0 e 9.999.999.999,9999 (0,3333 = 3333).',
      'factor4',
    );
  }
  const result = divideRoundHalfEven(BigInt(qtyMilli) * BigInt(factor4), FACTOR4_SCALE_BIG);
  return fromQtyBig(result);
}

/** Milésimos (BigInt) → número, conferindo o limite do `numeric(15,3)`. Uso interno de `quantity.ts` e `inventory-math.ts`. */
export function fromQtyBig(value: bigint): number {
  if (value > MAX_QTY_BIG || value < -MAX_QTY_BIG) {
    throw new InventoryMathError(
      'INVENTORY_QUANTITY_INVALID',
      `Quantidade acima do limite de ${MAX_QTY_MILLI} milésimos (numeric(15,3)). Divida a operação em partes menores.`,
    );
  }
  return value === 0n ? 0 : Number(value);
}

/** Milésimos → texto pt-BR com 3 casas ("1,500"), para mensagens. */
export function formatQuantityBR(qtyMilli: number): string {
  return quantityToDecimalString(qtyMilli).replace('.', ',');
}

function toQtyMilli(sign: string, integerPart: string, decimalPart: string): number {
  if (/[^0]/u.test(decimalPart.slice(3))) {
    throw new InventoryMathError(
      'INVENTORY_QUANTITY_PRECISION',
      'Quantidade com mais de 3 casas decimais: o estoque guarda até o milésimo (0,001). Arredonde a quantidade na origem e tente de novo.',
    );
  }
  const absolute = BigInt(integerPart) * QTY_SCALE_BIG + BigInt(decimalPart.slice(0, 3).padEnd(3, '0'));
  return fromQtyBig(sign === '-' ? -absolute : absolute);
}
