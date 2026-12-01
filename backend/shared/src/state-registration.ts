/**
 * Inscrição estadual por UF, compartilhada pelo frontend e pelo backend (F2-A4).
 *
 * Fonte de cada algoritmo: roteiro de crítica da inscrição estadual publicado no
 * SINTEGRA, uma página por UF em `http://www.sintegra.gov.br/Cad_Estados/cad_<UF>.html`
 * (índice em http://www.sintegra.gov.br/insc_est.html), lido em 2026-12-01:
 *
 * | UF | Tamanho | Regra (resumo do roteiro)                                                   |
 * |----|---------|-----------------------------------------------------------------------------|
 * | AC | 13      | começa com 01; 2 DV módulo 11, pesos 2..9 da direita; 10/11 → 0             |
 * | AL | 9       | começa com 24; DV = (soma pesos 9..2 × 10) mod 11; 10 → 0                   |
 * | AP | 9       | começa com 03; p/d pela faixa; DV = 11 − (p + soma) mod 11; 10 → 0; 11 → d  |
 * | AM | 9       | pesos 9..2; soma < 11 → 11 − soma; senão resto ≤ 1 → 0, senão 11 − resto    |
 * | BA | 8 ou 9  | 2 DV (o último é calculado primeiro); módulo 10 ou 11 pelo 1º/2º dígito     |
 * | CE | 9       | pesos 9..2; 11 − resto; 10/11 → 0                                           |
 * | DF | 13      | 2 DV módulo 11, pesos 2..9 da direita; 10/11 → 0 (roteiro em imagem)        |
 * | ES | 9       | pesos 9..2; resto < 2 → 0, senão 11 − resto                                 |
 * | GO | 9       | começa com 10, 11 ou 20–29; pesos 9..2; resto 0/1 → 0, senão 11 − resto     |
 * | MA | 9       | começa com 12; pesos 9..2; resto 0/1 → 0, senão 11 − resto                  |
 * | MT | 11      | pesos 3,2,9..2; resto 0/1 → 0, senão 11 − resto                             |
 * | MS | 9       | começa com 28 ou 50; pesos 9..2; resto 0 → 0; 11 − resto > 9 → 0            |
 * | MG | 13      | D1: insere 0 após o município, pesos 1/2, soma dos algarismos; D2: módulo 11|
 * | PA | 9       | começa com 15 ou 75–79; pesos 9..2; resto 0/1 → 0, senão 11 − resto         |
 * | PB | 9       | pesos 9..2; 11 − resto; 10/11 → 0                                           |
 * | PR | 10      | 2 DV módulo 11, pesos 2..7 da direita; 10/11 → 0                            |
 * | PE | 9 ou 14 | eFisco: 2 DV, pesos 8..2 e 9..2, resto 0/1 → 0; antiga (CACEPE): 1 DV       |
 * | PI | 9       | pesos 9..2; 11 − resto; 10/11 → 0                                           |
 * | RJ | 8       | pesos 2,7,6,5,4,3,2; resto ≤ 1 → 0, senão 11 − resto (roteiro em imagem)    |
 * | RN | 9 ou 10 | começa com 20; DV = (soma × 10) mod 11; 10 → 0                              |
 * | RS | 10      | pesos 2,9..2; 11 − resto; 10/11 → 0                                         |
 * | RO | 14 ou 9 | pesos 2..9 da direita; 11 − resto; 10/11 → subtrai 10 (9 = fórmula antiga)  |
 * | RR | 9       | começa com 24; DV = soma(dígito × posição 1..8) mod 9                        |
 * | SC | 9       | pesos 9..2; resto 0/1 → 0, senão 11 − resto                                 |
 * | SP | 12      | DV na 9ª e 12ª posição: algarismo das unidades de (soma mod 11); rural "P"  |
 * | SE | 9       | pesos 9..2; 11 − resto; 10/11 → 0                                           |
 * | TO | 11      | dígitos 3 e 4 fora da conta; pesos 9..2; resto < 2 → 0, senão 11 − resto    |
 *
 * Fora do roteiro (decisões registradas na evidência F02/A4):
 * - Os dígitos de "tipo de empresa" (AL 3º dígito, TO 3º–4º) não são conferidos: só
 *   prefixo fixo, tamanho e DV. Recusar tipo novo bloquearia cadastro real.
 * - TO com 9 dígitos (formato posterior ao roteiro) não tem regra confirmável na fonte:
 *   é aceito com `reason: 'IE_NAO_VERIFICADA'` (UF marcada PARTIAL na evidência).
 * - As exceções de GO (11094402 e faixa 10103105–10119997) não constam do roteiro e
 *   não são aplicadas.
 *
 * `ISENTO` (qualquer caixa) é aceito para qualquer UF.
 */

export const UFS = [
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA',
  'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO',
] as const;

export type Uf = (typeof UFS)[number];

export type StateRegistrationReason =
  | 'IE_VAZIA'
  | 'IE_FORMATO'
  | 'IE_TAMANHO'
  | 'IE_PREFIXO'
  | 'IE_DIGITO'
  | 'IE_NAO_VERIFICADA'
  | 'UF_INVALIDA';

export type StateRegistrationResult = {
  valid: boolean;
  normalized: string | 'ISENTO';
  reason?: StateRegistrationReason;
};

type Outcome = 'ok' | Exclude<StateRegistrationReason, 'IE_VAZIA' | 'IE_FORMATO' | 'UF_INVALIDA'>;

const UF_SET: ReadonlySet<string> = new Set(UFS);

export function isUf(value: unknown): value is Uf {
  return typeof value === 'string' && UF_SET.has(value);
}

const MASK_CHARS = /[.\-/\s]/g;

function digitsOf(value: string): number[] {
  return Array.from(value, (char) => Number(char));
}

function weightedSum(digits: readonly number[], weights: readonly number[]): number {
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    sum += (digits[index] as number) * (weights[index] as number);
  }
  return sum;
}

/** Pesos de `min` a `max` aplicados da direita para a esquerda, reiniciando em `min`. */
function cyclicWeights(length: number, min: number, max: number): number[] {
  const weights = new Array<number>(length);
  let weight = min;
  for (let index = length - 1; index >= 0; index -= 1) {
    weights[index] = weight;
    weight = weight === max ? min : weight + 1;
  }
  return weights;
}

/** Resto 0 ou 1 → 0; senão 11 − resto (o mesmo que "11 − resto; 10 ou 11 → 0"). */
function mod11(sum: number): number {
  const remainder = sum % 11;
  return remainder < 2 ? 0 : 11 - remainder;
}

function mod11Cyclic(digits: readonly number[], max = 9): number {
  return mod11(weightedSum(digits, cyclicWeights(digits.length, 2, max)));
}

/** Confere tamanho, prefixos permitidos e uma lista de dígitos verificadores calculados. */
function check(
  ie: string,
  sizes: readonly number[],
  prefixes: readonly string[] | null,
  expected: (ie: string) => string,
): Outcome {
  if (!sizes.includes(ie.length)) return 'IE_TAMANHO';
  if (prefixes && !prefixes.some((prefix) => ie.startsWith(prefix))) return 'IE_PREFIXO';
  return expected(ie) === ie ? 'ok' : 'IE_DIGITO';
}

/** 8 dígitos + 1 DV, pesos 9..2, resto 0/1 → 0 (CE, ES, GO, MA, MS, PA, PB, PI, SC, SE). */
function standardNine(ie: string): string {
  const base = ie.slice(0, 8);
  return `${base}${mod11Cyclic(digitsOf(base))}`;
}

function twoDigitsMod11(baseLength: number, max = 9) {
  return (ie: string): string => {
    const base = ie.slice(0, baseLength);
    const first = mod11Cyclic(digitsOf(base), max);
    const second = mod11Cyclic(digitsOf(`${base}${first}`), max);
    return `${base}${first}${second}`;
  };
}

function prefixRange(from: number, to: number): string[] {
  const prefixes: string[] = [];
  for (let value = from; value <= to; value += 1) prefixes.push(String(value).padStart(2, '0'));
  return prefixes;
}

function apExpected(ie: string): string {
  const base = ie.slice(0, 8);
  const number = Number(base);
  let p = 0;
  let d = 0;
  if (number >= 3000001 && number <= 3017000) {
    p = 5;
  } else if (number >= 3017001 && number <= 3019022) {
    p = 9;
    d = 1;
  }
  const result = 11 - ((p + weightedSum(digitsOf(base), [9, 8, 7, 6, 5, 4, 3, 2])) % 11);
  const dv = result === 10 ? 0 : result === 11 ? d : result;
  return `${base}${dv}`;
}

function amExpected(ie: string): string {
  const base = ie.slice(0, 8);
  const sum = weightedSum(digitsOf(base), [9, 8, 7, 6, 5, 4, 3, 2]);
  // soma 0 ou 1 daria "11"/"10": não cabe num dígito, então o número nunca confere.
  const dv = sum < 11 ? 11 - sum : mod11(sum);
  return `${base}${dv}`;
}

/** AL e RN: DV = (soma × 10) mod 11; 10 → 0. */
function times10Expected(ie: string): string {
  const base = ie.slice(0, ie.length - 1);
  const digits = digitsOf(base);
  const remainder = (weightedSum(digits, cyclicWeights(digits.length, 2, 10)) * 10) % 11;
  return `${base}${remainder === 10 ? 0 : remainder}`;
}

function baExpected(ie: string): string {
  const baseLength = ie.length - 2;
  const base = ie.slice(0, baseLength);
  const selector = ie.length === 8 ? ie[0] : ie[1];
  const modulus = selector === '6' || selector === '7' || selector === '9' ? 11 : 10;
  const digitFor = (digits: number[]): number => {
    const sum = weightedSum(digits, cyclicWeights(digits.length, 2, digits.length + 1));
    const remainder = sum % modulus;
    if (modulus === 10) return remainder === 0 ? 0 : 10 - remainder;
    return remainder < 2 ? 0 : 11 - remainder;
  };
  const second = digitFor(digitsOf(base));
  const first = digitFor(digitsOf(`${base}${second}`));
  return `${base}${first}${second}`;
}

function mgExpected(ie: string): string {
  const base = ie.slice(0, 11);
  const padded = `${base.slice(0, 3)}0${base.slice(3)}`;
  let algarismSum = 0;
  digitsOf(padded).forEach((digit, index) => {
    const product = digit * (index % 2 === 0 ? 1 : 2);
    algarismSum += Math.floor(product / 10) + (product % 10);
  });
  const first = (10 - (algarismSum % 10)) % 10;
  const second = mod11Cyclic(digitsOf(`${base}${first}`), 11);
  return `${base}${first}${second}`;
}

function mtExpected(ie: string): string {
  const base = ie.slice(0, 10);
  return `${base}${mod11Cyclic(digitsOf(base))}`;
}

function rjExpected(ie: string): string {
  const base = ie.slice(0, 7);
  return `${base}${mod11Cyclic(digitsOf(base), 7)}`;
}

function rsExpected(ie: string): string {
  const base = ie.slice(0, 9);
  return `${base}${mod11Cyclic(digitsOf(base))}`;
}

function peExpected(ie: string): string {
  if (ie.length === 9) {
    const base = ie.slice(0, 7);
    const first = mod11Cyclic(digitsOf(base));
    const second = mod11Cyclic(digitsOf(`${base}${first}`));
    return `${base}${first}${second}`;
  }
  // Inscrição antiga do CACEPE: 13 dígitos + 1 DV; 11 − resto; > 9 → subtrai 10.
  const base = ie.slice(0, 13);
  const result = 11 - (weightedSum(digitsOf(base), [5, 4, 3, 2, 1, 9, 8, 7, 6, 5, 4, 3, 2]) % 11);
  return `${base}${result > 9 ? result - 10 : result}`;
}

function roExpected(ie: string): string {
  const base = ie.slice(0, ie.length - 1);
  // Fórmula antiga (9 dígitos): só os 5 dígitos da empresa (posições 4–8), pesos 6..2.
  const counted = ie.length === 9 ? base.slice(3) : base;
  const digits = digitsOf(counted);
  const result = 11 - (weightedSum(digits, cyclicWeights(digits.length, 2, 9)) % 11);
  return `${base}${result > 9 ? result - 10 : result}`;
}

function rrExpected(ie: string): string {
  const base = ie.slice(0, 8);
  const sum = weightedSum(digitsOf(base), [1, 2, 3, 4, 5, 6, 7, 8]);
  return `${base}${sum % 9}`;
}

function spExpected(ie: string): string {
  if (ie.startsWith('P')) {
    const digits = ie.slice(1);
    const base = digits.slice(0, 8);
    const dv = (weightedSum(digitsOf(base), [1, 3, 4, 5, 6, 7, 8, 10]) % 11) % 10;
    return `P${base}${dv}${digits.slice(9)}`;
  }
  const base = ie.slice(0, 8);
  const first = (weightedSum(digitsOf(base), [1, 3, 4, 5, 6, 7, 8, 10]) % 11) % 10;
  const middle = `${base}${first}${ie.slice(9, 11)}`;
  const second = (weightedSum(digitsOf(middle), [3, 2, 10, 9, 8, 7, 6, 5, 4, 3, 2]) % 11) % 10;
  return `${middle}${second}`;
}

function toExpected(ie: string): string {
  const counted = `${ie.slice(0, 2)}${ie.slice(4, 10)}`;
  return `${ie.slice(0, 10)}${mod11Cyclic(digitsOf(counted))}`;
}

const VALIDATORS: Record<Uf, (ie: string) => Outcome> = {
  AC: (ie) => check(ie, [13], ['01'], twoDigitsMod11(11)),
  AL: (ie) => check(ie, [9], ['24'], times10Expected),
  AP: (ie) => check(ie, [9], ['03'], apExpected),
  AM: (ie) => check(ie, [9], null, amExpected),
  BA: (ie) => check(ie, [8, 9], null, baExpected),
  CE: (ie) => check(ie, [9], null, standardNine),
  DF: (ie) => check(ie, [13], null, twoDigitsMod11(11)),
  ES: (ie) => check(ie, [9], null, standardNine),
  GO: (ie) => check(ie, [9], ['10', '11', ...prefixRange(20, 29)], standardNine),
  MA: (ie) => check(ie, [9], ['12'], standardNine),
  MT: (ie) => check(ie, [11], null, mtExpected),
  MS: (ie) => check(ie, [9], ['28', '50'], standardNine),
  MG: (ie) => check(ie, [13], null, mgExpected),
  PA: (ie) => check(ie, [9], ['15', ...prefixRange(75, 79)], standardNine),
  PB: (ie) => check(ie, [9], null, standardNine),
  PR: (ie) => check(ie, [10], null, twoDigitsMod11(8, 7)),
  PE: (ie) => check(ie, [9, 14], null, peExpected),
  PI: (ie) => check(ie, [9], null, standardNine),
  RJ: (ie) => check(ie, [8], null, rjExpected),
  RN: (ie) => check(ie, [9, 10], ['20'], times10Expected),
  RS: (ie) => check(ie, [10], null, rsExpected),
  RO: (ie) => check(ie, [9, 14], null, roExpected),
  RR: (ie) => check(ie, [9], ['24'], rrExpected),
  SC: (ie) => check(ie, [9], null, standardNine),
  SP: (ie) => (ie.startsWith('P') ? check(ie, [13], ['P'], spExpected) : check(ie, [12], null, spExpected)),
  SE: (ie) => check(ie, [9], null, standardNine),
  TO: (ie) => (ie.length === 9 ? 'IE_NAO_VERIFICADA' : check(ie, [11], null, toExpected)),
};

/**
 * Valida a inscrição estadual da UF. Tira a máscara (`.`, `-`, `/`, espaços), aceita
 * `ISENTO` em qualquer caixa e devolve o motivo da recusa em `reason`.
 */
export function validateStateRegistration(uf: Uf, ie: string): StateRegistrationResult {
  const cleaned = typeof ie === 'string' ? ie.trim().toUpperCase().replace(MASK_CHARS, '') : '';
  if (cleaned === '') return { valid: false, normalized: '', reason: 'IE_VAZIA' };
  if (cleaned === 'ISENTO') return { valid: true, normalized: 'ISENTO' };
  if (!isUf(uf)) return { valid: false, normalized: cleaned, reason: 'UF_INVALIDA' };

  const shape = uf === 'SP' ? /^P?\d+$/ : /^\d+$/;
  if (!shape.test(cleaned)) return { valid: false, normalized: cleaned, reason: 'IE_FORMATO' };

  const outcome = VALIDATORS[uf](cleaned);
  if (outcome === 'ok') return { valid: true, normalized: cleaned };
  if (outcome === 'IE_NAO_VERIFICADA') return { valid: true, normalized: cleaned, reason: outcome };
  return { valid: false, normalized: cleaned, reason: outcome };
}
