/**
 * F3-A2: id idempotente único para o código novo da F3 (linha do razão, baixa de webhook, parcela
 * gerada, mensagem da régua, título migrado…). Mesma entrada → mesmo id, então repetir o pedido
 * não duplica; o `UNIQUE` no banco cobre a concorrência.
 *
 * Derivação: HKDF-SHA256 (RFC 5869) com material = partes unidas por `\u0000`, salt vazio e
 * `info` = rótulo do uso (ex.: `dz23:f3:ledger-entry:v1`), 16 bytes, com os bits de versão 8 e de
 * variante RFC 9562. Não é hash de senha: é a chave de idempotência virando identificador.
 * Trocar esta derivação muda todos os ids já gravados: para mudar, crie um `info` novo (`:v2`).
 *
 * Só para o backend (usa `node:crypto`); o front não importa este arquivo.
 */

import { hkdfSync } from 'node:crypto';

export type DeterministicIdErrorCode = 'DETERMINISTIC_ID_INFO_INVALID' | 'DETERMINISTIC_ID_PARTS_INVALID';

export class DeterministicIdError extends Error {
  constructor(readonly code: DeterministicIdErrorCode) {
    super(code === 'DETERMINISTIC_ID_INFO_INVALID'
      ? 'Rótulo (info) do id determinístico vazio ou inválido.'
      : 'Partes do id determinístico inválidas: ao menos uma, todas texto e sem o caractere \\u0000.');
    this.name = 'DeterministicIdError';
  }
}

const SEPARATOR = '\u0000';
/** Limite do `info` no HKDF do Node (1024 bytes); o rótulo é curto na prática. */
const MAX_INFO_BYTES = 1024;

export function deterministicUuid(info: string, parts: readonly string[]): string {
  if (typeof info !== 'string' || info.length === 0 || Buffer.byteLength(info, 'utf8') > MAX_INFO_BYTES) {
    throw new DeterministicIdError('DETERMINISTIC_ID_INFO_INVALID');
  }
  // Uma parte com \u0000 tornaria ["a\u0000b"] igual a ["a", "b"]: recusa em vez de colidir.
  if (!Array.isArray(parts) || parts.length === 0 || parts.some((part) => typeof part !== 'string' || part.includes(SEPARATOR))) {
    throw new DeterministicIdError('DETERMINISTIC_ID_PARTS_INVALID');
  }
  const bytes = Buffer.from(hkdfSync('sha256', parts.join(SEPARATOR), '', info, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x80; // versão 8
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // variante 10xx (RFC 9562)
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
