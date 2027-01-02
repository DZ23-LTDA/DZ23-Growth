import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/*
 * F1-E3: HOTP (RFC 4226) e TOTP (RFC 6238) com node:crypto, sem biblioteca.
 * Parâmetros fixos e compatíveis com qualquer aplicativo autenticador: SHA-1, 6 dígitos,
 * passo de 30 s e janela de ±1 passo (tolera relógio do celular até ~30 s fora).
 */

export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_WINDOW_STEPS = 1;
/** 160 bits, o tamanho recomendado pela RFC 4226 para HMAC-SHA-1. */
export const TOTP_SECRET_BYTES = 20;
export const RECOVERY_CODE_COUNT = 10;
/** Erros por desafio de login antes de ele morrer (igual ao CHECK da tabela). */
export const TOTP_CHALLENGE_MAX_ATTEMPTS = 5;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** Crockford base32 em minúsculas: sem i, l, o, u (não confunde 1/l, 0/o). 32 símbolos = 5 bits. */
const RECOVERY_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const RECOVERY_CODE_LENGTH = 15;
/** Os códigos emitidos antes, com 10 símbolos, continuam valendo até serem usados ou trocados. */
const EARLIER_RECOVERY_CODE_LENGTH = 10;

export function base32Encode(data: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of data) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(input: string): Buffer {
  const cleaned = input.replace(/[\s=-]/gu, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const character of cleaned) {
    const index = BASE32_ALPHABET.indexOf(character);
    if (index === -1) throw new Error('TOTP_BASE32_INVALID');
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** HOTP (RFC 4226 §5.3): HMAC-SHA-1 do contador de 8 bytes, truncamento dinâmico. */
export function hotp(secret: Buffer, counter: number | bigint, digits = TOTP_DIGITS): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secret).update(message).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary = ((digest[offset]! & 0x7f) << 24)
    | (digest[offset + 1]! << 16)
    | (digest[offset + 2]! << 8)
    | digest[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export function totpStep(unixMs: number, periodSeconds = TOTP_PERIOD_SECONDS): number {
  return Math.floor(unixMs / 1000 / periodSeconds);
}

export function totp(secret: Buffer, unixMs: number, digits = TOTP_DIGITS): string {
  return hotp(secret, totpStep(unixMs), digits);
}

export type VerifyTotpOptions = {
  window?: number;
  /** Último passo já aceito: só vale passo MAIOR (o mesmo código não entra duas vezes). */
  afterStep?: number | null;
};

/**
 * Devolve o passo que casou ou `null`. Compara todos os candidatos em tempo constante (não
 * para no primeiro acerto) e nunca lança por formato errado.
 */
export function verifyTotp(
  secret: Buffer,
  code: string,
  unixMs: number,
  options: VerifyTotpOptions = {},
): number | null {
  const normalized = normalizeTotpCode(code);
  if (!normalized) return null;
  const window = options.window ?? TOTP_WINDOW_STEPS;
  const current = totpStep(unixMs);
  const provided = Buffer.from(normalized, 'utf8');
  let matched: number | null = null;
  for (let offset = -window; offset <= window; offset += 1) {
    const step = current + offset;
    if (step < 0) continue;
    const expected = Buffer.from(hotp(secret, step), 'utf8');
    const equal = timingSafeEqual(expected, provided);
    const fresh = options.afterStep === undefined || options.afterStep === null || step > options.afterStep;
    if (equal && fresh && matched === null) matched = step;
  }
  return matched;
}

export function normalizeTotpCode(code: string): string | null {
  const compact = code.replace(/\s/gu, '');
  return /^\d{6}$/u.test(compact) ? compact : null;
}

export function generateTotpSecret(): Buffer {
  return randomBytes(TOTP_SECRET_BYTES);
}

export function buildOtpauthUrl(input: { issuer: string; accountName: string; secretBase32: string }): string {
  const label = `${encodeURIComponent(input.issuer)}:${encodeURIComponent(input.accountName)}`;
  const params = new URLSearchParams({
    secret: input.secretBase32,
    issuer: input.issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/** 10 códigos de 75 bits cada (a NIST SP 800-63B-4 pede 64 ou mais), no formato `xxxxx-xxxxx-xxxxx`, mostrados uma vez só. */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  const codes = new Set<string>();
  while (codes.size < count) {
    const bytes = randomBytes(RECOVERY_CODE_LENGTH);
    const raw = [...bytes].map((byte) => RECOVERY_ALPHABET[byte & 31]).join('');
    codes.add(`${raw.slice(0, 5)}-${raw.slice(5, 10)}-${raw.slice(10)}`);
  }
  return [...codes];
}

/** Aceita maiúsculas, espaços e hífen; devolve só os símbolos ou `null`. */
export function normalizeRecoveryCode(input: string): string | null {
  const compact = input.replace(/[\s-]/gu, '').toLowerCase();
  if (compact.length !== RECOVERY_CODE_LENGTH && compact.length !== EARLIER_RECOVERY_CODE_LENGTH) return null;
  for (const character of compact) if (!RECOVERY_ALPHABET.includes(character)) return null;
  return compact;
}
