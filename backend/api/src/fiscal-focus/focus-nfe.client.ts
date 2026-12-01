import { FiscalFocusError } from './fiscal-focus.errors.js';

import type {
  FiscalCertificateInput,
  FiscalCertificateResult,
  FiscalDocumentType,
  FiscalExtendedProviderClient,
  FiscalProviderCredential,
  FiscalProviderResult,
  FiscalReceivedInvoiceResult,
} from './fiscal-focus.types.js';

export interface FocusNfeClientOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const allowedHosts = new Set(['api.focusnfe.com.br', 'homologacao.focusnfe.com.br']);

export class FocusNfeClient implements FiscalExtendedProviderClient {
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: FocusNfeClientOptions = {}) {
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  issue(
    credential: FiscalProviderCredential,
    type: FiscalDocumentType,
    reference: string,
    payload: Record<string, unknown>,
  ): Promise<FiscalProviderResult> {
    return this.request(credential, type, reference, 'POST', payload);
  }

  consult(
    credential: FiscalProviderCredential,
    type: FiscalDocumentType,
    reference: string,
  ): Promise<FiscalProviderResult> {
    return this.request(credential, type, reference, 'GET');
  }

  cancel(
    credential: FiscalProviderCredential,
    type: FiscalDocumentType,
    reference: string,
    justification: string,
  ): Promise<FiscalProviderResult> {
    return this.request(credential, type, reference, 'DELETE', { justificativa: justification });
  }

  async uploadCertificate(
    credential: FiscalProviderCredential,
    input: FiscalCertificateInput,
  ): Promise<FiscalCertificateResult> {
    const result = await this.requestJson(
      credential,
      `/v2/empresas?cnpj=${encodeURIComponent(input.cnpj)}`,
      'GET',
    );
    const companies = Array.isArray(result) ? result : [];
    const company = companies.find((item) => (
      item && typeof item === 'object'
      && cnpjKey((item as Record<string, unknown>).cnpj) === cnpjKey(input.cnpj)
    )) as Record<string, unknown> | undefined;
    const companyId = company?.id;
    if ((typeof companyId !== 'string' && typeof companyId !== 'number') || !String(companyId)) {
      throw new FiscalFocusError(
        'FISCAL_PROVIDER_COMPANY_NOT_FOUND',
        'The company CNPJ was not found in the connected Focus NFe account.',
        409,
      );
    }
    const updated = await this.requestJson(
      credential,
      `/v2/empresas/${encodeURIComponent(String(companyId))}`,
      'PUT',
      {
        arquivo_certificado_base64: Buffer.from(input.certificate).toString('base64'),
        senha_certificado: input.password,
      },
    );
    return {
      providerStatus: providerStatus(sanitizeProviderPayload(updated), 200),
      providerHttpStatus: 200,
    };
  }

  async getReceivedInvoice(
    credential: FiscalProviderCredential,
    accessKey: string,
    cnpj: string,
  ): Promise<FiscalReceivedInvoiceResult> {
    const result = await this.requestJson(
      credential,
      `/v2/nfes_recebidas/${encodeURIComponent(accessKey)}.json?cnpj=${encodeURIComponent(cnpj)}&completa=1`,
      'GET',
    );
    const payload = sanitizeProviderPayload(result);
    return {
      providerStatus: providerStatus(payload, 200),
      providerHttpStatus: 200,
      payload,
    };
  }

  private async requestJson(
    credential: FiscalProviderCredential,
    path: string,
    method: 'GET' | 'PUT',
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const deadline = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetcher(new URL(path, `${focusBaseUrl(credential.baseUrl)}/`), {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${credential.apiKey}:`).toString('base64')}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: deadline,
      });
    } catch (error) {
      throw new FiscalFocusError(
        deadline.aborted ? 'FISCAL_PROVIDER_TIMEOUT' : 'FISCAL_PROVIDER_UNREACHABLE',
        deadline.aborted ? 'The fiscal provider did not respond within the allowed time.' : 'The fiscal provider could not be reached.',
        deadline.aborted ? 504 : 502,
        undefined,
        { cause: error },
      );
    }
    const parsed = parseProviderPayload(await response.text());
    if (!response.ok) {
      const payload = sanitizeProviderPayload(parsed);
      throw new FiscalFocusError(
        response.status === 401 || response.status === 403
          ? 'FISCAL_PROVIDER_CREDENTIAL_REJECTED'
          : response.status === 404 ? 'FISCAL_DOCUMENT_NOT_FOUND' : 'FISCAL_PROVIDER_REJECTED',
        providerFailureMessage(response.status),
        response.status === 401 || response.status === 403 ? 502 : response.status,
        { providerStatus: response.status, providerResponse: sanitizeErrorPayload(payload) },
      );
    }
    return parsed;
  }

  private async request(
    credential: FiscalProviderCredential,
    type: FiscalDocumentType,
    reference: string,
    method: 'GET' | 'POST' | 'DELETE',
    body?: Record<string, unknown>,
  ): Promise<FiscalProviderResult> {
    const baseUrl = focusBaseUrl(credential.baseUrl);
    const path = method === 'POST'
      ? `/v2/${type}?ref=${encodeURIComponent(reference)}`
      : `/v2/${type}/${encodeURIComponent(reference)}`;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetcher(new URL(path, `${baseUrl}/`), {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${credential.apiKey}:`).toString('base64')}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: timeout,
      });
    } catch (error) {
      if (timeout.aborted) {
        throw new FiscalFocusError('FISCAL_PROVIDER_TIMEOUT', 'The fiscal provider did not respond within the allowed time.', 504, undefined, { cause: error });
      }
      // F0-D6d (Qwen E): só é "não chegou" quando a conexão nem abriu (recusa, DNS).
      // Conexão caída depois de conectar pode ter levado o pedido: é incerto.
      if (failedBeforeSending(error)) {
        throw new FiscalFocusError('FISCAL_PROVIDER_UNREACHABLE', 'The fiscal provider could not be reached.', 502, undefined, { cause: error });
      }
      throw new FiscalFocusError('FISCAL_PROVIDER_CONNECTION_LOST', 'The connection to the fiscal provider was lost; the request may have been received.', 502, undefined, { cause: error });
    }

    const raw = await response.text();
    const parsed = parseProviderPayload(raw);
    const payload = sanitizeProviderPayload(parsed);
    if (!response.ok) {
      throw new FiscalFocusError(
        response.status === 401 || response.status === 403
          ? 'FISCAL_PROVIDER_CREDENTIAL_REJECTED'
          : response.status === 404
            ? 'FISCAL_DOCUMENT_NOT_FOUND'
            : 'FISCAL_PROVIDER_REJECTED',
        providerFailureMessage(response.status),
        response.status === 401 || response.status === 403 ? 502 : response.status,
        { providerStatus: response.status, providerResponse: sanitizeErrorPayload(payload) },
      );
    }
    return {
      httpStatus: response.status,
      providerStatus: providerStatus(payload, response.status),
      payload,
    };
  }
}

/** F1-FIX2: tira só a máscara; as letras do CNPJ alfanumérico ficam, em maiúsculas. */
function cnpjKey(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/[^0-9A-Za-z]/gu, '').toUpperCase()
    : '';
}

function sanitizeErrorPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const safeKeys = [
    'codigo', 'code', 'status', 'status_sefaz', 'mensagem', 'message',
    'erros', 'errors', 'requisicao', 'ref',
  ];
  return Object.fromEntries(safeKeys
    .filter((key) => key in payload)
    .map((key) => [key, payload[key]]));
}

export function focusBaseUrl(value?: string): string {
  const url = new URL(value ?? 'https://api.focusnfe.com.br');
  if (
    url.protocol !== 'https:'
    || !allowedHosts.has(url.hostname.toLowerCase())
    || url.username
    || url.password
    || url.port
    || url.search
    || url.hash
  ) {
    throw new FiscalFocusError(
      'FISCAL_PROVIDER_BASE_URL_INVALID',
      'Focus NFe must use its official production or homologation endpoint.',
      400,
    );
  }
  return url.origin;
}

function parseProviderPayload(raw: string): unknown {
  if (raw.length > 1_048_576) {
    throw new FiscalFocusError(
      'FISCAL_PROVIDER_RESPONSE_TOO_LARGE',
      'The fiscal provider response exceeded the safe limit.',
      502,
    );
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return { mensagem: raw.slice(0, 1000) };
  }
}

const secretKeyPattern = /authorization|token|api.?key|senha|password|certificado|private.?key/i;

export function sanitizeProviderPayload(value: unknown, depth = 0): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { resultado: sanitizeValue(value, depth) };
  }
  return sanitizeValue(value, depth) as Record<string, unknown>;
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > 8) return '[truncated]';
  if (typeof value === 'string') return value.slice(0, 16_384);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 500).map((item) => sanitizeValue(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !secretKeyPattern.test(key))
      .slice(0, 500)
      .map(([key, item]) => [key, sanitizeValue(item, depth + 1)]));
  }
  return String(value).slice(0, 1000);
}

function providerStatus(payload: Record<string, unknown>, status: number): string {
  const candidate = payload.status ?? payload.status_sefaz ?? payload.codigo;
  return typeof candidate === 'string' || typeof candidate === 'number'
    ? String(candidate).slice(0, 100)
    : status === 202 ? 'processing' : 'accepted';
}

function providerFailureMessage(status: number): string {
  if (status === 401 || status === 403) return 'Focus NFe rejected the configured credential.';
  if (status === 404) return 'The fiscal document was not found at Focus NFe.';
  return 'Focus NFe rejected the fiscal operation.';
}

/** Erros de rede em que o pedido com certeza não saiu: conexão recusada ou nome não resolvido. */
const PRE_SEND_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
]);

function failedBeforeSending(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && PRE_SEND_ERROR_CODES.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
