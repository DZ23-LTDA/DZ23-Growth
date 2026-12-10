/**
 * F4 FIX-O2: os simuladores fiscais da F4 guardam cada pedido em `requests` para o teste de contrato conferir. A
 * credencial (cabeçalho de autorização, `X-API-Key`, cookie) NUNCA fica crua ali: vira a impressão digital
 * `[redigido sha256:<12 hex>]`. O teste confere a credencial pela mesma impressão digital, sem o segredo em memória
 * de teste, em evidência ou em log. A checagem de acesso do próprio simulador usa o cabeçalho original.
 */
import { createHash } from 'node:crypto';

const SENSITIVE_HEADERS: ReadonlySet<string> = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'cookie', 'set-cookie']);

/** Impressão digital da credencial (o que o teste compara). */
export function simulatorSecretFingerprint(value: string): string {
  return `[redigido sha256:${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 12)}]`;
}

/** Cópia dos cabeçalhos com a credencial redigida (nomes em minúsculas, como o Node entrega). */
export function redactSimulatorHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [
    name,
    SENSITIVE_HEADERS.has(name.toLowerCase()) ? simulatorSecretFingerprint(value) : value,
  ]));
}
