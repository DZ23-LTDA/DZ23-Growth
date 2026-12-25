/**
 * F7-K4 (REQ-F7-077): a marca do registro que a prévia leu. Se ela mudar até a confirmação, o que a pessoa leu não é mais o que aconteceria,
 * e o pedido é refeito.
 *
 * Fica de fora só o que muda sozinho a cada leitura: o número do pedido, a hora da resposta e os endereços assinados (com código depois do `?`).
 */
import { canonicalJson, sha256 } from '../agent-executions/action-preview.js';

const VOLATILE: ReadonlySet<string> = new Set(['requestId', 'timestamp', 'generatedAt', 'dataAsOf', 'serverTime']);
const SIGNED_ADDRESS = /^https?:\/\/[^\s?#]+\?/iu;

function steady(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(steady);
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).filter(([name]) => !VOLATILE.has(name)).map(([name, item]) => [name, steady(item)]));
  return typeof value === 'string' && SIGNED_ADDRESS.test(value) ? '[endereço]' : value;
}

export function fingerprintOf(before: unknown): string {
  return sha256(canonicalJson(steady(before ?? null)));
}
