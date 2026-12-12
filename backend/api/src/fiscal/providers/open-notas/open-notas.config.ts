/**
 * F4-D3: configuração do piloto `open_notas_br` (NFS-e Nacional). As variáveis entram em
 * `config/env.ts` (junção do coordenador); a regra fica aqui para ser testada sem montar o ambiente.
 *
 *   OPEN_NOTAS_BR_MODE      none | simulador | real    (F4-D3b: padrão por `resolveOpenNotasMode` — simulador em
 *                           desenvolvimento e teste; fora deles none: o serviço real só liga com `real` declarado)
 *   OPEN_NOTAS_BR_BASE_URL  URL do serviço: loopback no simulador; no real, rede privada ou https
 *   OPEN_NOTAS_BR_CONTRACT  1 | 2 (F4-D3b: padrão 2, contrato v2 multi-modelo; 1 = piloto /v1/emissoes)
 *
 * Regras (plano F4, D3): produção recusa `simulador`; o simulador só em loopback; o serviço real nunca
 * na internet pública sem TLS (http só para loopback ou IP literal de rede privada); URL sem usuário,
 * senha, consulta nem fragmento; o envio do certificado A1 e da senha exige https ou loopback mesmo na rede privada
 * (A-08, `certificates.ts`). A chave de API NÃO é variável de ambiente: é por empresa, cifrada em
 * `integration_connections` (provedor `open_notas_br`).
 */

export const OPEN_NOTAS_MODES = ['none', 'simulador', 'real'] as const;
export type OpenNotasMode = (typeof OPEN_NOTAS_MODES)[number];

/**
 * F4-D3b (DEC-69): versão do contrato com o `open_notas_br`. `2` (padrão) = contrato v2 multi-modelo
 * (`/v2/{modelo}/documentos`, adaptador `v2/client.ts`); `1` = piloto da D3 (`/v1/emissoes`, só NFS-e Nacional), que
 * fica até o `open_notas_br` publicar o `/v2`.
 */
export const OPEN_NOTAS_CONTRACTS = [1, 2] as const;
export type OpenNotasContract = (typeof OPEN_NOTAS_CONTRACTS)[number];
export const OPEN_NOTAS_DEFAULT_CONTRACT: OpenNotasContract = 2;

/**
 * F4-D3b (adendo DEC-69, junção do `env.ts`): modo quando `OPEN_NOTAS_BR_MODE` não foi informado — `simulador` em
 * desenvolvimento e teste (o emissor principal funciona sem credencial, só com simulação); fora deles (produção,
 * homologação de deploy), `none`. O serviço real só liga com `OPEN_NOTAS_BR_MODE=real` declarado: uma URL sozinha
 * nunca ativa chamadas ao emissor. Valor informado sempre vale.
 */
export function resolveOpenNotasMode(value: { NODE_ENV: string; OPEN_NOTAS_BR_MODE?: OpenNotasMode | undefined }): OpenNotasMode {
  if (value.OPEN_NOTAS_BR_MODE !== undefined) return value.OPEN_NOTAS_BR_MODE;
  if (value.NODE_ENV === 'development' || value.NODE_ENV === 'test') return 'simulador';
  return 'none';
}

/** `OPEN_NOTAS_BR_CONTRACT` (texto do ambiente ou número) → 1 | 2; ausente → 2; outro valor → erro com código estável. */
export function parseOpenNotasContract(raw: unknown): OpenNotasContract {
  if (raw === undefined || raw === null || raw === '') return OPEN_NOTAS_DEFAULT_CONTRACT;
  const value = typeof raw === 'string' ? raw.trim() : raw;
  if (value === 1 || value === '1') return 1;
  if (value === 2 || value === '2') return 2;
  throw new Error('OPEN_NOTAS_BR_CONTRACT_INVALID');
}

/** Porta padrão do simulador local (padrão dos simuladores: F3 4610–4660, F4 4670 Focus e 4680 aqui). */
export const OPEN_NOTAS_SIMULATOR_PORT = 4680;
export const OPEN_NOTAS_SIMULATOR_DEFAULT_URL = `http://127.0.0.1:${OPEN_NOTAS_SIMULATOR_PORT}`;

export type OpenNotasNetwork = 'loopback' | 'private_or_tls';

export interface OpenNotasConfigIssue {
  path: 'OPEN_NOTAS_BR_MODE' | 'OPEN_NOTAS_BR_BASE_URL' | 'OPEN_NOTAS_BR_CONTRACT';
  message: string;
}

function stripBrackets(hostname: string): string {
  return hostname.replace(/^\[|\]$/gu, '').toLowerCase();
}

export function isLoopbackHostname(hostname: string): boolean {
  const host = stripBrackets(hostname);
  return host === 'localhost' || host === '::1' || /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.test(host);
}

/** IP literal de rede privada: 10/8, 172.16/12, 192.168/16 (RFC 1918) ou fc00::/7 (RFC 4193). */
export function isPrivateIpLiteral(hostname: string): boolean {
  const host = stripBrackets(hostname);
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (v4) {
    const bytes = v4.slice(1).map(Number);
    if (bytes.some((byte) => byte > 255)) return false;
    const [a, b] = bytes as [number, number, number, number];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return /^f[cd][0-9a-f]{0,2}:/u.test(host);
}

/** Normaliza a URL base conforme a rede; erro com código estável (nunca a URL no texto). */
export function normalizeOpenNotasBaseUrl(raw: string, network: OpenNotasNetwork): string {
  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    throw new Error('OPEN_NOTAS_BR_BASE_URL_INVALID');
  }
  if (base.username || base.password || base.search || base.hash) throw new Error('OPEN_NOTAS_BR_BASE_URL_INVALID');
  if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('OPEN_NOTAS_BR_BASE_URL_INVALID');
  if (network === 'loopback') {
    if (!isLoopbackHostname(base.hostname)) throw new Error('OPEN_NOTAS_BR_SIMULATOR_REQUIRES_LOOPBACK');
  } else if (base.protocol !== 'https:' && !isLoopbackHostname(base.hostname) && !isPrivateIpLiteral(base.hostname)) {
    throw new Error('OPEN_NOTAS_BR_BASE_URL_MUST_USE_TLS');
  }
  return base.toString().replace(/\/+$/u, '');
}

/**
 * Problemas de configuração para o `superRefine` do `env.ts`. Lista vazia = válido.
 * Códigos: OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION, OPEN_NOTAS_BR_SIMULATOR_REQUIRES_LOOPBACK,
 * OPEN_NOTAS_BR_BASE_URL_REQUIRED, OPEN_NOTAS_BR_BASE_URL_MUST_USE_TLS, OPEN_NOTAS_BR_BASE_URL_INVALID,
 * OPEN_NOTAS_BR_CONTRACT_INVALID (F4-D3b). Sem OPEN_NOTAS_BR_MODE, vale `resolveOpenNotasMode`.
 */
export function openNotasConfigIssues(value: {
  NODE_ENV: string;
  OPEN_NOTAS_BR_MODE?: OpenNotasMode | undefined;
  OPEN_NOTAS_BR_BASE_URL?: string | undefined;
  OPEN_NOTAS_BR_CONTRACT?: unknown;
}): OpenNotasConfigIssue[] {
  const issues: OpenNotasConfigIssue[] = [];
  try {
    parseOpenNotasContract(value.OPEN_NOTAS_BR_CONTRACT);
  } catch {
    issues.push({ path: 'OPEN_NOTAS_BR_CONTRACT', message: 'OPEN_NOTAS_BR_CONTRACT_INVALID: use 2 (contrato v2, padrão) ou 1 (piloto da NFS-e Nacional, /v1/emissoes).' });
  }
  const mode = resolveOpenNotasMode(value);
  if (mode === 'none') return issues;
  if (mode === 'simulador' && value.NODE_ENV === 'production') {
    issues.push({
      path: 'OPEN_NOTAS_BR_MODE',
      message: 'OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION: em produção use OPEN_NOTAS_BR_MODE=real (serviço homologado em rede privada) ou none.',
    });
  }
  const url = value.OPEN_NOTAS_BR_BASE_URL ?? (mode === 'simulador' ? OPEN_NOTAS_SIMULATOR_DEFAULT_URL : undefined);
  if (!url) {
    issues.push({ path: 'OPEN_NOTAS_BR_BASE_URL', message: 'OPEN_NOTAS_BR_BASE_URL_REQUIRED: informe a URL do serviço open_notas_br (rede privada).' });
    return issues;
  }
  try {
    normalizeOpenNotasBaseUrl(url, mode === 'simulador' ? 'loopback' : 'private_or_tls');
  } catch (error) {
    const code = error instanceof Error ? error.message : 'OPEN_NOTAS_BR_BASE_URL_INVALID';
    const explain: Record<string, string> = {
      OPEN_NOTAS_BR_SIMULATOR_REQUIRES_LOOPBACK: 'o simulador do open_notas_br roda em 127.0.0.1, localhost ou ::1.',
      OPEN_NOTAS_BR_BASE_URL_MUST_USE_TLS: 'fora da rede privada o serviço exige https.',
      OPEN_NOTAS_BR_BASE_URL_INVALID: 'URL inválida (sem usuário, senha, consulta ou fragmento).',
    };
    issues.push({ path: 'OPEN_NOTAS_BR_BASE_URL', message: `${code}: ${explain[code] ?? explain.OPEN_NOTAS_BR_BASE_URL_INVALID}` });
  }
  return issues;
}
