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
  /**
   * F4-D2: modo simulador. Só ele libera a URL de loopback do simulador local (`focus-nfe-simulador.ts`,
   * porta 4670) e nunca com NODE_ENV=production (o construtor recusa). Padrão: desligado, e o cliente só
   * fala com `api.`/`homologacao.focusnfe.com.br` em https, como sempre.
   */
  simulator?: boolean;
  /**
   * NODE_ENV já validado pelo `loadEnv` (este módulo não lê variáveis de ambiente). Obrigatório no modo simulador:
   * sem ele, ou com `production`, o construtor recusa (falha fechada).
   */
  nodeEnv?: string;
}

const allowedHosts = new Set(['api.focusnfe.com.br', 'homologacao.focusnfe.com.br']);
/**
 * F4-FOCUS-PONTE: armazenamento público dos arquivos da Focus, nas duas grafias que a documentação oficial usa
 * (`reference_consultar_cte_cte_os.md`, `reference_consultar_mdfe.md`, `reference_incluir_condutor_mdfe.md`).
 */
const focusFileHosts = new Set(['focusnfe.s3.sa-east-1.amazonaws.com', 'focusnfe.s3-sa-east-1.amazonaws.com']);
/** F4-D2: hosts de loopback aceitos só no modo simulador, fora de produção. */
const simulatorLoopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);

/** F4-D2: limite de leitura das chamadas novas (JSON): o mesmo 1 MiB do cliente original. */
export const FOCUS_JSON_RESPONSE_LIMIT_BYTES = 1_048_576;
/** F4-D2: limite do download de XML/PDF (DANFE com logotipo passa de 1 MiB). */
export const FOCUS_FILE_RESPONSE_LIMIT_BYTES = 10 * 1_048_576;
/** F4-D2: prazo padrão de toda chamada à Focus (15 s). */
export const FOCUS_TIMEOUT_MS = 15_000;

/** F4-D2: pedido genérico às rotas v2 da Focus (caminho começa em `/v2/`). */
export interface FocusExchangeRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  query?: Readonly<Record<string, string | undefined>>;
  body?: Record<string, unknown>;
}

/** F4-D2: resposta da Focus (qualquer HTTP); o corpo já vem sanitizado (sem token, senha, certificado). */
export interface FocusExchangeResponse {
  httpStatus: number;
  payload: Record<string, unknown>;
  /** Cabeçalhos de paginação das notas recebidas (`X-Total-Count`, `X-Max-Version`), quando vierem. */
  totalCount: number | null;
  maxVersion: string | null;
}

export class FocusNfeClient implements FiscalExtendedProviderClient {
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private readonly simulator: boolean;

  constructor(options: FocusNfeClientOptions = {}) {
    this.fetcher = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? FOCUS_TIMEOUT_MS;
    this.simulator = options.simulator === true;
    if (this.simulator && (options.nodeEnv === undefined || options.nodeEnv === 'production')) {
      throw new FiscalFocusError(
        'FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION',
        'O simulador da Focus NFe nunca roda em produção.',
        500,
      );
    }
  }

  /** F4-D2: modo simulador ligado (só fora de produção). */
  get simulatorMode(): boolean {
    return this.simulator;
  }

  /** F4-D2: origem segura para a credencial (oficial; loopback só no modo simulador). */
  baseUrlFor(credential: Pick<FiscalProviderCredential, 'baseUrl'>): string {
    return focusBaseUrl(credential.baseUrl, { allowSimulatorLoopback: this.simulator });
  }

  /**
   * F4-D2: chamada JSON a qualquer rota v2 da Focus. Devolve o HTTP e o corpo sanitizado mesmo em 4xx/5xx
   * (quem chama mapeia: o adaptador da porta v2). Lança só quando não há resposta: `FISCAL_PROVIDER_TIMEOUT`
   * e `_CONNECTION_LOST` (pode ter chegado), `_UNREACHABLE` (não saiu) e `_RESPONSE_TOO_LARGE`.
   */
  async exchange(credential: FiscalProviderCredential, request: FocusExchangeRequest): Promise<FocusExchangeResponse> {
    if (!request.path.startsWith('/v2/') || request.path.includes('..') || /[?#\\]/u.test(request.path)) {
      throw new FiscalFocusError('FISCAL_PROVIDER_PATH_INVALID', 'Caminho da API da Focus NFe inválido.', 400);
    }
    const url = new URL(request.path, `${this.baseUrlFor(credential)}/`);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    const { response, timeout } = await this.send(credential, url, request.method, 'application/json', request.body);
    const raw = await readLimited(response, FOCUS_JSON_RESPONSE_LIMIT_BYTES, timeout);
    const payload = sanitizeProviderPayload(parseProviderPayload(raw.toString('utf8')));
    return {
      httpStatus: response.status,
      payload,
      totalCount: integerHeader(response.headers.get('x-total-count')),
      maxVersion: versionHeader(response.headers.get('x-max-version')),
    };
  }

  /**
   * F4-D2: baixa um arquivo (XML ou PDF) pelo caminho que a própria Focus devolveu (`caminho_xml_*`,
   * `caminho_danfe`). Só caminho relativo do mesmo host (nada de URL de outro domínio). Resposta não 2xx
   * vira `FISCAL_PROVIDER_REJECTED`/`_CREDENTIAL_REJECTED`/`FISCAL_DOCUMENT_NOT_FOUND`.
   */
  async download(credential: FiscalProviderCredential, path: string, accept: 'application/xml' | 'application/pdf'): Promise<Uint8Array> {
    if (!/^\/[A-Za-z0-9_][A-Za-z0-9_./-]*$/u.test(path) || path.includes('..') || path.startsWith('//')) {
      throw new FiscalFocusError('FISCAL_PROVIDER_PATH_INVALID', 'Caminho de arquivo da Focus NFe inválido.', 502);
    }
    const base = this.baseUrlFor(credential);
    const url = new URL(path, `${base}/`);
    if (url.origin !== base) {
      throw new FiscalFocusError('FISCAL_PROVIDER_PATH_INVALID', 'Caminho de arquivo da Focus NFe inválido.', 502);
    }
    const { response, timeout } = await this.send(credential, url, 'GET', accept);
    const body = await readLimited(response, FOCUS_FILE_RESPONSE_LIMIT_BYTES, timeout);
    if (!response.ok) {
      throw new FiscalFocusError(
        response.status === 401 || response.status === 403
          ? 'FISCAL_PROVIDER_CREDENTIAL_REJECTED'
          : response.status === 404 ? 'FISCAL_DOCUMENT_NOT_FOUND' : 'FISCAL_PROVIDER_REJECTED',
        providerFailureMessage(response.status),
        response.status === 401 || response.status === 403 ? 502 : response.status,
        { providerStatus: response.status },
      );
    }
    return new Uint8Array(body);
  }

  /**
   * F4-FOCUS-PONTE: baixa o arquivo pelo endereço que a própria consulta devolveu. CT-e, MDF-e, DC-e, NFCom e NFGás
   * devolvem URL ABSOLUTA no armazenamento público de arquivos da Focus (documentação oficial: `caminho_xml`,
   * `caminho_dacte`... em `focusnfe.s3.sa-east-1.amazonaws.com`): esse download vai SEM o token (o arquivo é público pelo
   * endereço; a credencial nunca sai para outro host). Caminho relativo ou URL do próprio host da API → `download`
   * autenticado. No modo simulador, o simulador local faz o papel do armazenamento (mesma origem, sem token).
   */
  async downloadFile(credential: FiscalProviderCredential, location: string, accept: 'application/xml' | 'application/pdf'): Promise<Uint8Array> {
    if (location.startsWith('/')) return this.download(credential, location, accept);
    let url: URL;
    try {
      url = new URL(location);
    } catch {
      throw new FiscalFocusError('FISCAL_PROVIDER_PATH_INVALID', 'Endereço de arquivo da Focus NFe inválido.', 502);
    }
    const base = this.baseUrlFor(credential);
    if (url.origin === base && !this.simulator) return this.download(credential, `${url.pathname}`, accept);
    const publicStorage = url.protocol === 'https:' && focusFileHosts.has(url.hostname.toLowerCase()) && !url.port;
    const simulatorStorage = this.simulator && url.origin === base && url.pathname.startsWith('/arquivos_publicos/');
    if ((!publicStorage && !simulatorStorage) || url.username || url.password || url.hash || url.pathname.includes('..')) {
      throw new FiscalFocusError('FISCAL_PROVIDER_PATH_INVALID', 'Endereço de arquivo fora do armazenamento oficial da Focus NFe.', 502);
    }
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetcher(url, { method: 'GET', headers: { accept }, redirect: 'error', signal: timeout });
    } catch (error) {
      throw transportError(error, timeout);
    }
    const body = await readLimited(response, FOCUS_FILE_RESPONSE_LIMIT_BYTES, timeout);
    if (!response.ok) {
      throw new FiscalFocusError(response.status === 404 ? 'FISCAL_DOCUMENT_NOT_FOUND' : 'FISCAL_PROVIDER_REJECTED',
        providerFailureMessage(response.status), response.status, { providerStatus: response.status });
    }
    return new Uint8Array(body);
  }

  private async send(
    credential: FiscalProviderCredential,
    url: URL,
    method: FocusExchangeRequest['method'],
    accept: string,
    body?: Record<string, unknown>,
  ): Promise<{ response: Response; timeout: AbortSignal }> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      const response = await this.fetcher(url, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${credential.apiKey}:`).toString('base64')}`,
          accept,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: timeout,
      });
      return { response, timeout };
    } catch (error) {
      throw transportError(error, timeout);
    }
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
      response = await this.fetcher(new URL(path, `${this.baseUrlFor(credential)}/`), {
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
    const baseUrl = this.baseUrlFor(credential);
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

/**
 * F4-D2: o simulador local só vale em http de loopback, com porta, sem usuário/senha, sem caminho, busca nem
 * fragmento — e só quando o cliente está no modo simulador (que o construtor recusa em produção).
 */
export function isFocusSimulatorUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  return url.protocol === 'http:'
    && simulatorLoopbackHosts.has(host)
    && !url.username
    && !url.password
    && (url.pathname === '/' || url.pathname === '')
    && !url.search
    && !url.hash;
}

export function focusBaseUrl(value?: string, options: { allowSimulatorLoopback?: boolean } = {}): string {
  if (options.allowSimulatorLoopback === true && value !== undefined && isFocusSimulatorUrl(value)) {
    return new URL(value).origin;
  }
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

/** F4-D2: mesma regra do `request` original: timeout e conexão caída podem ter levado o pedido. */
function transportError(error: unknown, timeout: AbortSignal): FiscalFocusError {
  if (error instanceof FiscalFocusError) return error;
  if (timeout.aborted) {
    return new FiscalFocusError('FISCAL_PROVIDER_TIMEOUT', 'The fiscal provider did not respond within the allowed time.', 504, undefined, { cause: error });
  }
  if (failedBeforeSending(error)) {
    return new FiscalFocusError('FISCAL_PROVIDER_UNREACHABLE', 'The fiscal provider could not be reached.', 502, undefined, { cause: error });
  }
  return new FiscalFocusError('FISCAL_PROVIDER_CONNECTION_LOST', 'The connection to the fiscal provider was lost; the request may have been received.', 502, undefined, { cause: error });
}

/** F4-D2: lê o corpo em partes e para no limite (não carrega 100 MB para depois recusar). */
async function readLimited(response: Response, limit: number, timeout: AbortSignal): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => undefined);
    throw new FiscalFocusError('FISCAL_PROVIDER_RESPONSE_TOO_LARGE', 'The fiscal provider response exceeded the safe limit.', 502);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new FiscalFocusError('FISCAL_PROVIDER_RESPONSE_TOO_LARGE', 'The fiscal provider response exceeded the safe limit.', 502);
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    throw transportError(error, timeout);
  }
  return Buffer.concat(chunks, size);
}

function integerHeader(value: string | null): number | null {
  if (value === null || !/^\d{1,9}$/u.test(value.trim())) return null;
  return Number(value.trim());
}

function versionHeader(value: string | null): string | null {
  return value !== null && /^\d{1,20}$/u.test(value.trim()) ? value.trim() : null;
}

function failedBeforeSending(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && PRE_SEND_ERROR_CODES.has(code)) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
