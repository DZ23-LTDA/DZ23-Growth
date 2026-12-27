/**
 * F4-D5 (junção da D6, ONB-072): envio do certificado A1 ao cofre do `open_notas_br`.
 *
 * Rota do `openapi.json` do repositório público (cópia em `referencia/open_notas_br/openapi.json`):
 *   POST /v1/me/certificados   multipart/form-data { arquivo (.pfx/.p12), senha, apelido (1–100) }   → 201 CertificadoOut
 *   CertificadoOut: { id, apelido, cnpj?, subject_cn?, emissor?, numero_serie?, valido_de?, valido_ate?,
 *                     fingerprint_sha256?, ativo, created_at, dias_restantes? } — "sem PFX, sem senha, sem chave privada".
 * O contrato v2 (planos/open-notas-br-requisitos-dz23.md, linha "Continuam como estão: ... certificados") mantém a rota
 * do v1, então os dois adaptadores usam esta função.
 *
 * Segurança: o PFX e a senha vão só no corpo multipart desta chamada (`X-API-Key` da empresa no cabeçalho); nunca entram
 * em erro, log, `raw` ou resposta. Erros com código da porta e mensagem fixa. Só saem por https ou para loopback (A-08).
 */
import { ProviderError } from '../provider-errors.js';
import { isLoopbackHostname } from './open-notas.config.js';

import type { ProviderCertificateReceipt, ProviderCertificateUpload } from '../fiscal-provider.port.js';

export const OPEN_NOTAS_CERTIFICATES_PATH = '/v1/me/certificados';
/** O PFX tem até 5 MB (o mesmo teto da rota do DZ23); a resposta é um JSON pequeno. */
const MAX_PFX_BYTES = 5_000_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const PRE_SEND_ERROR_CODES: ReadonlySet<string> = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function failedBeforeSending(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && PRE_SEND_ERROR_CODES.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function text(value: unknown, pattern: RegExp): string | null {
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

export async function uploadOpenNotasCertificate(
  http: { baseUrl: string; fetch: typeof fetch; timeoutMs: number },
  call: { apiKey: string; requestId?: string },
  req: ProviderCertificateUpload,
): Promise<ProviderCertificateReceipt> {
  if (!call.apiKey) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
  // A-08: a configuração aceita http para IP de rede privada (chamadas comuns), mas o PFX e a senha só saem com TLS ou
  // para o serviço na própria máquina (loopback): na rede privada a senha do A1 iria em claro.
  const target = new URL(http.baseUrl);
  if (target.protocol !== 'https:' && !isLoopbackHostname(target.hostname)) {
    throw new ProviderError('FISCAL_PROVIDER_REJECTED', {
      message: 'O certificado A1 e a senha só vão ao emissor do DZ23 por https (ou para o serviço na própria máquina). Nada foi enviado; configure OPEN_NOTAS_BR_BASE_URL com https.',
    });
  }
  const alias = typeof req.alias === 'string' ? req.alias.trim() : '';
  if (alias.length < 1 || alias.length > 100) {
    throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'Apelido do certificado inválido (1 a 100 caracteres). Nada foi enviado.' });
  }
  if (!(req.pfx instanceof Uint8Array) || req.pfx.byteLength === 0 || req.pfx.byteLength > MAX_PFX_BYTES || typeof req.password !== 'string' || req.password.length === 0) {
    throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'Arquivo ou senha do certificado ausentes. Nada foi enviado.' });
  }

  const form = new FormData();
  // Cópia em ArrayBuffer próprio: o Blob não guarda referência ao buffer de quem chamou (que é zerado no fim).
  form.append('arquivo', new Blob([new Uint8Array(req.pfx)], { type: 'application/x-pkcs12' }), 'certificado.pfx');
  form.append('senha', req.password);
  form.append('apelido', alias);
  const headers: Record<string, string> = { accept: 'application/json', 'x-api-key': call.apiKey };
  if (call.requestId) headers['x-request-id'] = call.requestId.slice(0, 128);

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, http.timeoutMs);
  let status: number;
  let body: Record<string, unknown> | null;
  try {
    let response: Response;
    try {
      response = await http.fetch(new URL(`${http.baseUrl}${OPEN_NOTAS_CERTIFICATES_PATH}`), {
        method: 'POST', headers, body: form, redirect: 'error', signal: controller.signal,
      });
    } catch (error) {
      // Sem a causa: o corpo multipart carrega a senha e o arquivo.
      if (timedOut) throw new ProviderError('FISCAL_PROVIDER_TIMEOUT');
      if (failedBeforeSending(error)) throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
      throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST');
    }
    status = response.status;
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderError('FISCAL_PROVIDER_RESPONSE_TOO_LARGE');
    }
    const raw = await response.text().catch(() => '');
    if (raw.length > MAX_RESPONSE_BYTES) throw new ProviderError('FISCAL_PROVIDER_RESPONSE_TOO_LARGE');
    try {
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      body = null;
    }
  } finally {
    clearTimeout(timer);
  }

  if (status === 401 || status === 403) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
  if (status === 422 || status === 400) {
    throw new ProviderError('FISCAL_PROVIDER_REJECTED', {
      message: 'O emissor do DZ23 recusou o certificado A1 (arquivo, senha ou apelido). Nada foi guardado; confira o arquivo .pfx e a senha.',
    });
  }
  if (status === 429 || status === 503) {
    throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { message: 'O emissor do DZ23 está ocupado. O certificado não foi guardado; tente de novo em alguns minutos.' });
  }
  if (status !== 201 && status !== 200) {
    throw new ProviderError(status >= 500 ? 'FISCAL_PROVIDER_CONNECTION_LOST' : 'FISCAL_PROVIDER_REJECTED', {
      message: 'O emissor do DZ23 não confirmou o certificado A1. Nada foi guardado no DZ23; envie de novo.',
    });
  }
  const fingerprint = text(body?.fingerprint_sha256, /^[0-9A-Fa-f:]{64,95}$/u);
  return {
    providerCertificateRef: text(body?.id, /^[A-Za-z0-9._:-]{1,100}$/u),
    sha256Fingerprint: fingerprint === null ? null : fingerprint.replace(/:/gu, '').toLowerCase(),
    cnpj: text(body?.cnpj, /^[0-9A-Z]{14}$/u),
  };
}

/* ------------------------------------------------------------------------------------------------
 * F4-PEND-SRV (item 1): remoção do A1 no cofre do emissor
 *
 *   DELETE /v1/me/certificados/{certificado_id}   → 204 (openapi.json do open_notas_br, operação remover_certificado;
 *                                                   mantida no v2 como as demais rotas de certificado)
 *   GET    /v1/me/certificados                    → lista (CertificadoOut[]), para achar o id pela impressão digital
 *
 * "Removido" só com a palavra do emissor: 204/200 do DELETE, ou 404 (o emissor diz que não tem esse certificado). Sem a
 * referência gravada e sem achar a impressão digital na lista do emissor: NÃO confirma (`removed: false`).
 * ---------------------------------------------------------------------------------------------- */

const REF_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/u;

async function certificateCall(
  http: { baseUrl: string; fetch: typeof fetch; timeoutMs: number },
  call: { apiKey: string; requestId?: string },
  method: 'GET' | 'DELETE',
  path: string,
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { accept: 'application/json', 'x-api-key': call.apiKey };
  if (call.requestId) headers['x-request-id'] = call.requestId.slice(0, 128);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, http.timeoutMs);
  try {
    let response: Response;
    try {
      response = await http.fetch(new URL(`${http.baseUrl}${path}`), { method, headers, redirect: 'error', signal: controller.signal });
    } catch (error) {
      if (timedOut) throw new ProviderError('FISCAL_PROVIDER_TIMEOUT');
      if (failedBeforeSending(error)) throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
      throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST');
    }
    const raw = await response.text().catch(() => '');
    if (raw.length > MAX_RESPONSE_BYTES) throw new ProviderError('FISCAL_PROVIDER_RESPONSE_TOO_LARGE');
    let body: unknown = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function throwForCertificateStatus(status: number): void {
  if (status === 401 || status === 403) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
  if (status === 429 || status === 503) {
    throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { message: 'O emissor do DZ23 está ocupado. O certificado não foi removido; tente de novo em alguns minutos.' });
  }
  if (status === 422 || status === 400) {
    throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'O emissor do DZ23 recusou a remoção do certificado A1. Nada foi removido no DZ23.' });
  }
  if (status >= 500) throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { message: 'O emissor do DZ23 não confirmou a remoção do certificado. Nada foi removido no DZ23; tente de novo.' });
}

export async function removeOpenNotasCertificate(
  http: { baseUrl: string; fetch: typeof fetch; timeoutMs: number },
  call: { apiKey: string; requestId?: string },
  req: { providerCertificateRef: string | null; sha256Fingerprint: string },
): Promise<{ removed: boolean }> {
  if (!call.apiKey) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
  let ref = req.providerCertificateRef !== null && REF_PATTERN.test(req.providerCertificateRef) ? req.providerCertificateRef : null;
  if (ref === null) {
    const list = await certificateCall(http, call, 'GET', OPEN_NOTAS_CERTIFICATES_PATH);
    throwForCertificateStatus(list.status);
    if (list.status !== 200 || !Array.isArray(list.body)) return { removed: false };
    const wanted = req.sha256Fingerprint.replace(/:/gu, '').toLowerCase();
    const found = list.body.find((entry) => {
      const fingerprint = text((entry as Record<string, unknown> | null)?.fingerprint_sha256, /^[0-9A-Fa-f:]{64,95}$/u);
      return fingerprint !== null && fingerprint.replace(/:/gu, '').toLowerCase() === wanted;
    }) as Record<string, unknown> | undefined;
    ref = text(found?.id, REF_PATTERN);
    if (ref === null) return { removed: false };
  }
  const deleted = await certificateCall(http, call, 'DELETE', `${OPEN_NOTAS_CERTIFICATES_PATH}/${encodeURIComponent(ref)}`);
  throwForCertificateStatus(deleted.status);
  return { removed: deleted.status === 204 || deleted.status === 200 || deleted.status === 404 };
}
