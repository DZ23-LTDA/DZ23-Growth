import { createHash } from 'node:crypto';

/**
 * F5-C1: impressão digital (SHA-256 em hexadecimal) do JSON canônico — chaves em ordem alfabética em todos os níveis,
 * listas na ordem recebida, `undefined` fora. Serve para a idempotência ("mesma chave + mesmo corpo") e para o
 * `previewHash` da aprovação (o que a pessoa decide e os valores informados; nada derivado de custo médio — o pedido
 * de compra não tem valor derivado, ADR-0007 §2.10).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('PURCHASE_FINGERPRINT_NUMBER_INVALID');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  throw new Error('PURCHASE_FINGERPRINT_TYPE_INVALID');
}

export function purchaseFingerprint(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}
