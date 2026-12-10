/**
 * F4 FIX-O2: os simuladores fiscais da F4 guardam cada pedido em `requests` para o teste de contrato conferir. A
 * credencial (cabeçalho de autorização, `X-API-Key`, cookie) NUNCA fica crua ali: vira um rótulo estável dentro do
 * processo, `[redigido:credencial-N]`. A mesma credencial dá sempre o mesmo rótulo; credenciais diferentes dão
 * rótulos diferentes. Não há hash nem pedaço do segredo no rótulo (CodeQL js/insufficient-password-hash, CI
 * 48550236913). O simulador roda no mesmo processo do teste, que confere a credencial pelo mesmo rótulo. A checagem
 * de acesso do próprio simulador usa o cabeçalho original.
 */
const SENSITIVE_HEADERS: ReadonlySet<string> = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'cookie', 'set-cookie']);

// Só vive na memória do processo do simulador; nunca é gravado nem enviado.
const labels = new Map<string, string>();

/** Rótulo da credencial (o que o teste compara). */
export function simulatorSecretFingerprint(value: string): string {
  let label = labels.get(value);
  if (label === undefined) {
    label = `[redigido:credencial-${labels.size + 1}]`;
    labels.set(value, label);
  }
  return label;
}

/** Cópia dos cabeçalhos com a credencial redigida (nomes em minúsculas, como o Node entrega). */
export function redactSimulatorHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [
    name,
    SENSITIVE_HEADERS.has(name.toLowerCase()) ? simulatorSecretFingerprint(value) : value,
  ]));
}
