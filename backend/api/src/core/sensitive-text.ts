/**
 * SEG-13: máscara ÚNICA de segredo e de dado pessoal em texto livre. Usada no log
 * (mensagem de erro, inclusive a que veio do provedor), na resposta de erro e na saída da Sofia.
 *
 * `maskSecrets`: credencial nunca serve a quem lê (tela ou log). `maskPersonalData`: documento,
 * cartão, conta, chave Pix, e-mail e telefone; documento sem pontuação e cartão só são trocados com
 * dígito verificador válido, para não apagar id, data ou valor.
 */

const REDACTED = '[redacted]';

/** Formatos de credencial reconhecíveis pelo próprio valor. A varredura do CI usa a mesma lista. */
export const CREDENTIAL_PATTERNS: ReadonlyArray<{ rule: string; pattern: RegExp }> = [
  { rule: 'jwt-token', pattern: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu },
  { rule: 'known-token', pattern: /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|ghr|github_pat|xox[baprs]|ntn|whsec|glsa|re)_[A-Za-z0-9_=-]{20,}/gu },
  { rule: 'known-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}/gu },
  { rule: 'known-token', pattern: /\bsk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{20,}/gu },
  { rule: 'known-token', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/gu },
  { rule: 'known-token', pattern: /\bAIza[A-Za-z0-9_-]{35}/gu },
  { rule: 'known-token', pattern: /\bGOCSPX-[A-Za-z0-9_-]{20,}/gu },
  { rule: 'known-token', pattern: /\bEAA[A-Za-z0-9]{60,}/gu },
  { rule: 'known-token', pattern: /\$aact_[A-Za-z0-9_:$=-]{20,}/gu },
  { rule: 'known-token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/gu },
  { rule: 'known-token', pattern: /\bnpm_[A-Za-z0-9]{36}/gu },
  { rule: 'known-token', pattern: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/gu },
  { rule: 'known-token', pattern: /\bAPP_USR-\d{6,}-\d{4,}-[a-z0-9]{32}-\d+/giu },
  // Endereço de aviso: o segredo é o caminho, seja qual for o site. Isto só mascara; quem decide endereço permitido compara a origem (`new URL`).
  { rule: 'known-token', pattern: /\/services\/[A-Z0-9]{8,}\/[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}/gu },
];

/** Só o fim do nome (`client_secret`, `DB_PASSWORD`): sem repetição aberta antes dele, o custo é linear no texto. */
const SECRET_NAME = String.raw`(?:secret|password|passwd|senha|api[_-]?key|private[_-]?key|access[_-]?key|authorization|token|cookie|\bcvv|\bcvc)`;
const SECRET_ASSIGNMENT = new RegExp(String.raw`(${SECRET_NAME}["']?\s{0,5}[:=]\s{0,5})(?:"[^"]*"|'[^']*'|(?:Bearer|Basic)\s+[^\s,;"']+|[^\s,;"'}\]]+)`, 'giu');

export function maskSecrets(text: string): string {
  let result = text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, REDACTED)
    .replace(/(:\/\/[^:/\s@]+:)[^@\s/]+@/gu, `$1${REDACTED}@`)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, `$1 ${REDACTED}`)
    .replace(SECRET_ASSIGNMENT, `$1${REDACTED}`);
  for (const { pattern } of CREDENTIAL_PATTERNS) result = result.replace(pattern, REDACTED);
  return result;
}

const EMAIL = /[A-Z0-9._%+-]{1,64}@(?:[A-Z0-9-]{1,63}\.){1,8}[A-Z]{2,24}/giu;
const PIX_RANDOM_KEY = /((?:chave(?:\s+pix)?|pix(?:\s*key)?)\W{0,5})[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/giu;
const BANK_ACCOUNT = /\b((?:conta(?:\s+corrente)?|ag[eê]ncia|account(?:\s*number)?|branch)\W{1,4})\d[\d.]*(?:-[\dxX])?/giu;
const FORMATTED_DOCUMENT = /(?<![\d.])(?:\d{3}\.\d{3}\.\d{3}-\d{2}|[A-Z0-9]{2}\.[A-Z0-9]{3}\.[A-Z0-9]{3}\/[A-Z0-9]{4}-\d{2})(?!\d)/gu;
const PHONE = /(?<![\w.,-])(?:\+\d{2}\s?\(?\d{2}\)?\s?9?\d{4}[-\s]?\d{4}|\(\d{2}\)\s?9?\d{4}[-\s]?\d{4}|\d{2}\s9\d{4}[-\s]\d{4})(?!\d)/gu;
/** Telefone brasileiro com o 55 (celular, com ou sem o nono dígito, e fixo), como o WhatsApp identifica a pessoa. Hora em milissegundos não começa por 55. */
const WHATSAPP_NUMBER = /(?<![\w.,-])55[1-9]\d(?:9\d{8}|[2-9]\d{7})(?![\w-]|[.,]\d)/gu;
/** Sem pontuação, onze algarismos podem ser um pedido: só é telefone depois do nome do campo ou da palavra. */
const NAMED_PHONE = /(?<=(?:telefone|celular|fone|phone|whats\s?app|wa_?id|(?<!\p{L})tel)(?:(?:\s+d[aeo]s?\s+\p{L}+)?\W{1,4}))(?:\+?55)?0?[1-9]\d(?:9\d{8}|[2-9]\d{7})(?!\d)/giu;
const DIGIT_RUN = /(?<![\w.,-])\d(?:[ -]?\d){10,18}(?![\w-]|[.,]\d)/gu;

/** `keep` devolve true para o valor que pode ficar (ex.: o telefone que a própria pessoa escreveu). */
export function maskPersonalData(text: string, keep: (value: string) => boolean = () => false): string {
  const mask = (value: string) => (keep(value) ? value : REDACTED);
  return text
    .replace(EMAIL, mask)
    .replace(PIX_RANDOM_KEY, `$1${REDACTED}`)
    .replace(BANK_ACCOUNT, `$1${REDACTED}`)
    .replace(FORMATTED_DOCUMENT, mask)
    .replace(PHONE, mask)
    .replace(NAMED_PHONE, mask)
    .replace(WHATSAPP_NUMBER, mask)
    .replace(DIGIT_RUN, (value) => (isPersonalNumber(value.replace(/\D/gu, '')) ? mask(value) : value));
}

export function maskSensitiveText(text: string): string {
  return maskPersonalData(maskSecrets(text));
}

/** Comprimento e começo de cada bandeira (Diners 14, Amex 15, as demais 16, Maestro até 19). */
const CARD_NUMBER = /^(?:3\d{13}|3\d{14}|[2-6]\d{15}|6\d{16,18})$/u;

export function isPersonalNumber(digits: string): boolean {
  if (/^(\d)\1+$/u.test(digits)) return false;
  if (digits.length === 11) return hasCheckDigits(digits, [10, 9, 8, 7, 6, 5, 4, 3, 2]);
  if (digits.length === 14 && hasCheckDigits(digits, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2])) return true;
  return CARD_NUMBER.test(digits) && passesLuhn(digits);
}

/** Módulo 11 com dois dígitos (CPF e CNPJ); o segundo usa os pesos do primeiro com um a mais na frente. */
function hasCheckDigits(digits: string, weights: number[]): boolean {
  const digit = (size: number, factors: number[]) => {
    const sum = factors.reduce((total, factor, index) => total + factor * Number(digits[index]), 0);
    const rest = sum % 11;
    return (rest < 2 ? 0 : 11 - rest) === Number(digits[size]);
  };
  return digit(weights.length, weights) && digit(weights.length + 1, [weights[0]! + 1, ...weights]);
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    let value = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) value = value * 2 > 9 ? value * 2 - 9 : value * 2;
    sum += value;
  }
  return sum % 10 === 0;
}

const SENSITIVE_KEY = /^(?:authorization|cookie|set-?cookie|x-api-key|.*(?:password|passwd|senha|secret|api_?key|private_?key|secret_?key)|senha_.*|(?:access|refresh|id|auth|session|bearer|client)?_?token|pix_?key|chave_?pix|cpf|cnpj|cpf_?cnpj|(?:card|account)_?number|numero_?(?:cartao|conta)|pan|cvv|cvc)$/iu;
const MAX_DEPTH = 6;

/** Cópia de um valor estruturado com campo sensível trocado e textos mascarados por `maskText`. */
export function maskStructured(value: unknown, maskText: (text: string) => string, depth = 0): unknown {
  if (typeof value === 'string') return maskText(value);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map((item) => maskStructured(item, maskText, depth + 1));
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
    key,
    SENSITIVE_KEY.test(key) && entry !== null && entry !== undefined && typeof entry !== 'boolean' ? REDACTED : maskStructured(entry, maskText, depth + 1),
  ]));
}