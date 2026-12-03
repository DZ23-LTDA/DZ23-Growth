/**
 * F3-A2: formatos do Pix (compartilhado com o front). Só texto, sem rede.
 *
 * - Chave: CPF, CNPJ (numérico ou alfanumérico), e-mail, telefone celular (`+55DDNNNNNNNNN`) ou
 *   aleatória (EVP, UUID). Celular sem `+55` é aceito com máscara ("(11) 98888-7777"); 11 dígitos
 *   soltos que formam CPF válido são CPF.
 * - txid: alfanumérico de 26 a 35 caracteres (API Pix do BCB, cobrança com txid do recebedor).
 * - BR Code ("copia e cola"): TLV EMV-MPM, começa com `000201` e termina com o CRC (`6304` + 4 hex),
 *   CRC-16/CCITT-FALSE (polinômio 0x1021, início 0xFFFF) sobre os bytes UTF-8 até `6304` inclusive.
 *   Fonte: "Manual de Padrões para Iniciação do Pix", Banco Central do Brasil.
 */

import { normalizeCnpj } from './cnpj.js';
import { isValidCpf } from './person-document.js';

export type PixKeyKind = 'cpf' | 'cnpj' | 'email' | 'telefone' | 'aleatoria';

const EMAIL_MAX_LENGTH = 77;
// Expressão do DICT para e-mail (sem `&`), em minúsculas.
const EMAIL_PATTERN = /^[a-z0-9.!#$'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
const EVP_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;
const PHONE_MASK = /[\s().-]/gu;
const DOCUMENT_MASK = /[\s./-]/gu;
// DDD sem zero + celular de 9 dígitos começando com 9.
const BR_MOBILE = /^([1-9]{2})(9\d{8})$/u;
const TXID_PATTERN = /^[a-zA-Z0-9]{26,35}$/u;

export function detectPixKey(value: string): { kind: PixKeyKind; normalized: string } | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length === 0) return null;

  if (text.includes('@')) {
    const email = text.toLowerCase();
    return email.length <= EMAIL_MAX_LENGTH && EMAIL_PATTERN.test(email) ? { kind: 'email', normalized: email } : null;
  }
  const lower = text.toLowerCase();
  if (EVP_PATTERN.test(lower)) return { kind: 'aleatoria', normalized: lower };

  // Telefone escrito como telefone: com "+" ou com parênteses.
  if (text.startsWith('+') || text.includes('(')) return phoneKey(text);

  const digits = text.replace(DOCUMENT_MASK, '');
  if (/^\d{11}$/u.test(digits)) {
    if (isValidCpf(digits)) return { kind: 'cpf', normalized: digits };
    return phoneKey(digits);
  }
  const cnpj = normalizeCnpj(text);
  return cnpj ? { kind: 'cnpj', normalized: cnpj } : null;
}

export function isValidTxid(value: string): boolean {
  return typeof value === 'string' && TXID_PATTERN.test(value);
}

/** txid de 32 caracteres a partir do id (uuid) da cobrança: o uuid sem hífen, em minúsculas. */
export function buildTxid(chargeId: string): string {
  if (typeof chargeId !== 'string' || !UUID_PATTERN.test(chargeId)) throw new TypeError('buildTxid: chargeId precisa ser um uuid.');
  return chargeId.replace(/-/gu, '').toLowerCase();
}

/** CRC-16/CCITT-FALSE do BR Code sobre os bytes UTF-8, em 4 hexadecimais maiúsculos. */
export function crc16Ccitt(payload: string): string {
  let crc = 0xffff;
  for (const byte of new TextEncoder().encode(payload)) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/** TLV de 2+2 dígitos → mapa id → valor; `null` se mal formado ou com id repetido. */
function parseTlv(text: string): Map<string, string> | null {
  const fields = new Map<string, string>();
  let index = 0;
  while (index < text.length) {
    const id = text.slice(index, index + 2);
    const lengthText = text.slice(index + 2, index + 4);
    if (!/^\d{2}$/u.test(id) || !/^\d{2}$/u.test(lengthText)) return null;
    const length = Number(lengthText);
    if (index + 4 + length > text.length || fields.has(id)) return null;
    fields.set(id, text.slice(index + 4, index + 4 + length));
    index += 4 + length;
  }
  return fields;
}

const PIX_GUI = 'br.gov.bcb.pix';

/**
 * "Copia e cola" íntegro: TLV bem formado (ID e tamanho de 2 dígitos, tamanho medido em caracteres,
 * como no BR Code), último campo `63` com 4 hex e CRC correto, **e** os campos obrigatórios do Manual
 * de Padrões para Iniciação do Pix (BCB): `00` = `01`; conta do recebedor num template `26`–`51` com
 * GUI `br.gov.bcb.pix` (subcampo `00`) e chave (`01`) ou URL (`25`) — ou o template `80` da recorrência
 * do Pix Automático com o mesmo GUI e URL; `52` (4 dígitos); `53` = `986`;
 * `54` (se houver) decimal; `58` = `BR`; `59` (1–25); `60` (1–15); `62` com o `05` (txid ou `***`).
 */
export function isValidBrCode(payload: string): boolean {
  if (typeof payload !== 'string' || !payload.startsWith('000201')) return false;
  const crcAt = payload.length - 8;
  if (crcAt < 0 || payload.slice(crcAt, crcAt + 4) !== '6304') return false;
  const fields = parseTlv(payload);
  if (!fields || !fields.has('63')) return false;
  const crc = payload.slice(crcAt + 4).toUpperCase();
  if (!/^[0-9A-F]{4}$/u.test(crc) || crc16Ccitt(payload.slice(0, crcAt + 4)) !== crc) return false;

  if (fields.get('00') !== '01') return false;
  let hasPixAccount = false;
  // 26–51: conta do recebedor; 80: recorrência do Pix Automático (só a autorização, sem cobrança).
  for (const id of [...Array.from({ length: 26 }, (_unused, offset) => String(26 + offset)), '80']) {
    const template = fields.get(id);
    if (template === undefined) continue;
    const sub = parseTlv(template);
    if (sub && sub.get('00')?.toLowerCase() === PIX_GUI && ((sub.get('01')?.length ?? 0) > 0 || (sub.get('25')?.length ?? 0) > 0)) {
      hasPixAccount = true;
    }
  }
  if (!hasPixAccount) return false;
  if (!/^\d{4}$/u.test(fields.get('52') ?? '')) return false;
  if (fields.get('53') !== '986') return false;
  const amount = fields.get('54');
  if (amount !== undefined && !/^\d{1,10}(?:\.\d{1,2})?$/u.test(amount)) return false;
  if (fields.get('58') !== 'BR') return false;
  const name = fields.get('59') ?? '';
  const city = fields.get('60') ?? '';
  if (name.length < 1 || name.length > 25 || city.length < 1 || city.length > 15) return false;
  const additional = fields.get('62');
  const reference = additional === undefined ? null : parseTlv(additional)?.get('05');
  return typeof reference === 'string' && reference.length > 0;
}

function phoneKey(text: string): { kind: 'telefone'; normalized: string } | null {
  const plus = text.startsWith('+');
  const digits = (plus ? text.slice(1) : text).replace(PHONE_MASK, '');
  if (!/^\d+$/u.test(digits)) return null;
  let national: string;
  if (plus) {
    if (!digits.startsWith('55')) return null;
    national = digits.slice(2);
  } else {
    national = digits.length === 13 && digits.startsWith('55') ? digits.slice(2) : digits;
  }
  const match = BR_MOBILE.exec(national);
  return match ? { kind: 'telefone', normalized: `+55${match[1]}${match[2]}` } : null;
}
