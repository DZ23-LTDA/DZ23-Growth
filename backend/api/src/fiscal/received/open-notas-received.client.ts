/**
 * F4-F1: cliente das notas recebidas do `open_notas_br` v2 (ONB-220 e ONB-224), no contrato
 * `planos/open-notas-br-requisitos-dz23.md` §4:
 *   GET /v2/recebidos?cursor=&limite=          itens em ordem de NSU, `proximo_cursor`, `lacunas`, `completo`
 *   GET /v2/recebidos/{chave}/xml              XML completo com `X-Sha256` (conferido; diferente → nada é guardado)
 *
 * Por que um cliente próprio e não `OpenNotasV2Adapter.listReceived` (D3b): a porta v2 devolve `ReceivedSummary` sem
 * modelo, destinatário, tipo (resumo × completo), prazo de manifestação e lacunas, e não baixa o XML recebido — e o
 * adaptador é de outra tarefa (não é mexido aqui). Mesmas regras do adaptador: chave de API em `x-api-key`, só a URL do
 * ambiente (`normalizeOpenNotasBaseUrl`: loopback no simulador, rede privada ou TLS no real), sem redirecionamento,
 * tempo-limite e teto de tamanho; erros viram `ProviderError` sem o corpo. Simulador nunca em produção.
 *
 * Destinatário: lido de `destinatario.CNPJ` (ou `destinatario_cnpj`) quando o `open_notas_br` mandar. O filtro por CNPJ
 * do estabelecimento ainda não existe no ONB-220 (pedido registrado); o DZ23 filtra pelo destinatário (capture.service).
 */

import { createHash } from 'node:crypto';

import { MANIFEST_KINDS } from '../providers/fiscal-provider.port.js';
import { ProviderError } from '../providers/provider-errors.js';
import { normalizeOpenNotasBaseUrl, OPEN_NOTAS_SIMULATOR_DEFAULT_URL, resolveOpenNotasMode } from '../providers/open-notas/open-notas.config.js';

import type { ManifestKind, ProviderContext } from '../providers/fiscal-provider.port.js';
import type { OpenNotasMode } from '../providers/open-notas/open-notas.config.js';
import type { ReceivedDistributionClient, ReceivedDistributionItem, ReceivedModel, ReceivedPage } from './received.types.js';

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_XML_BYTES = 1024 * 1024;
const TIMEOUT_MS = 20_000;
const CURSOR = /^[A-Za-z0-9._~=-]{1,200}$/u;
const KEY = /^[0-9A-Z]{44}$|^[0-9A-Z]{50}$/u;
const DOC = /^([0-9]{11}|[0-9A-Z]{12}[0-9]{2})$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const MODEL_BY_ROUTE: Readonly<Record<string, ReceivedModel>> = { nfe: 'nfe', cte: 'cte', 'nfse-nacional': 'nfse_nacional' };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const digits = (value: unknown) => (typeof value === 'string' ? value.toUpperCase().replace(/[^0-9A-Z]/gu, '') : '');

/** Item do contrato → item do DZ23; inválido (sem chave, modelo ou emitente) → null (descartado, contado pelo chamador). */
export function receivedItemFromV2(item: Record<string, unknown>): ReceivedDistributionItem | null {
  const model = typeof item.modelo === 'string' ? MODEL_BY_ROUTE[item.modelo] : undefined;
  const accessKey = typeof item.chave === 'string' ? item.chave.trim().toUpperCase() : '';
  const issuer = isRecord(item.emitente) ? item.emitente : {};
  const issuerCnpj = digits(issuer.CNPJ ?? issuer.cnpj ?? issuer.CPF);
  if (!model || !KEY.test(accessKey) || !DOC.test(issuerCnpj)) return null;
  const recipient = isRecord(item.destinatario) ? digits(item.destinatario.CNPJ ?? item.destinatario.cnpj) : digits(item.destinatario_cnpj);
  const situation = item.situacao;
  const manifestation = typeof item.manifestacao === 'string' && (MANIFEST_KINDS as readonly string[]).includes(item.manifestacao) ? item.manifestacao as ManifestKind : null;
  const issuedAt = typeof item.emissao === 'string' && Number.isFinite(Date.parse(item.emissao)) ? new Date(item.emissao).toISOString() : null;
  return {
    model,
    accessKey,
    nsu: typeof item.nsu === 'string' && /^[0-9]{1,20}$/u.test(item.nsu) ? item.nsu : null,
    issuerCnpj,
    issuerName: typeof issuer.nome === 'string' && issuer.nome.trim() !== '' ? issuer.nome.trim().slice(0, 200) : null,
    recipientCnpj: DOC.test(recipient) ? recipient : null,
    issuedAt,
    totalCents: typeof item.valor_cents === 'number' && Number.isSafeInteger(item.valor_cents) && item.valor_cents >= 0 ? item.valor_cents : null,
    providerStatus: situation === 'autorizada' || situation === 'cancelada' || situation === 'denegada' ? situation : 'desconhecida',
    payloadKind: item.tipo === 'completo' ? 'completo' : 'resumo',
    manifestation,
    manifestationDeadline: typeof item.prazo_manifestacao === 'string' && DATE.test(item.prazo_manifestacao) ? item.prazo_manifestacao : null,
  };
}

export interface OpenNotasReceivedClientOptions {
  mode: Exclude<OpenNotasMode, 'none'>;
  baseUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class OpenNotasReceivedClient implements ReceivedDistributionClient {
  readonly providerId = 'open_notas_br' as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: OpenNotasReceivedClientOptions) {
    if (options.mode !== 'simulador' && options.mode !== 'real') throw new Error('OPEN_NOTAS_BR_MODE_INVALID');
    this.baseUrl = normalizeOpenNotasBaseUrl(options.baseUrl, options.mode === 'simulador' ? 'loopback' : 'private_or_tls');
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  }

  async listReceivedPage(ctx: ProviderContext, req: { cursor: string | null; limit: number }): Promise<ReceivedPage> {
    const query = new URLSearchParams({ limite: String(Math.max(1, Math.min(req.limit, 200))) });
    if (req.cursor !== null) {
      if (!CURSOR.test(req.cursor)) throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'Cursor de recebidos fora do formato. Nada foi consultado.' });
      query.set('cursor', req.cursor);
    }
    const response = await this.request(ctx, `/v2/recebidos?${query.toString()}`, 'application/json', MAX_JSON_BYTES);
    this.throwForStatus(response.status, 'leitura das notas recebidas');
    let json: unknown;
    try {
      json = JSON.parse(response.bytes.toString('utf8'));
    } catch {
      throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'O emissor do DZ23 devolveu a lista de recebidos ilegível. Nada foi gravado.' });
    }
    if (!isRecord(json) || !Array.isArray(json.itens)) {
      throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'O emissor do DZ23 devolveu a lista de recebidos fora do contrato. Nada foi gravado.' });
    }
    const items = json.itens.filter(isRecord).map(receivedItemFromV2).filter((item): item is ReceivedDistributionItem => item !== null);
    const next = typeof json.proximo_cursor === 'string' && CURSOR.test(json.proximo_cursor) ? json.proximo_cursor : null;
    const gaps = Array.isArray(json.lacunas) ? json.lacunas.length : 0;
    return { items, nextCursor: next, gaps, complete: json.completo === true && gaps === 0 };
  }

  async downloadReceivedXml(ctx: ProviderContext, req: { accessKey: string }): Promise<Uint8Array> {
    if (!KEY.test(req.accessKey)) throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'Chave de acesso fora do formato. Nada foi consultado.' });
    const response = await this.request(ctx, `/v2/recebidos/${req.accessKey}/xml`, 'application/xml', MAX_XML_BYTES);
    this.throwForStatus(response.status, 'download do XML recebido');
    const declared = response.headers.get('x-sha256')?.trim().toLowerCase() ?? '';
    const actual = createHash('sha256').update(response.bytes).digest('hex');
    if (!/^[0-9a-f]{64}$/u.test(declared) || declared !== actual) {
      throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { message: 'O XML recebido chegou diferente do hash informado (X-Sha256). Nada foi guardado; o DZ23 baixa de novo.' });
    }
    return new Uint8Array(response.bytes);
  }

  private throwForStatus(status: number, what: string): void {
    if (status >= 200 && status < 300) return;
    if (status === 401 || status === 403) throw new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED');
    if (status === 429 || status === 503) {
      throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { message: `O emissor do DZ23 está ocupado (${what}). Nada foi gravado; o DZ23 tenta de novo depois.` });
    }
    if (status >= 500) throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { message: `O emissor do DZ23 respondeu com erro (${what}). Nada foi gravado.` });
    throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: `O emissor do DZ23 recusou o pedido de ${what}. Nada foi gravado.` });
  }

  private async request(ctx: ProviderContext, path: string, accept: string, maxBytes: number): Promise<{ status: number; bytes: Buffer; headers: Headers }> {
    if (!ctx.credential.apiKey) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
    const headers: Record<string, string> = { accept, 'x-api-key': ctx.credential.apiKey };
    if (ctx.requestId) headers['x-request-id'] = ctx.requestId.slice(0, 128);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(new URL(`${this.baseUrl}${path}`), { method: 'GET', headers, redirect: 'error', signal: controller.signal });
      } catch (error) {
        throw new ProviderError(timedOut ? 'FISCAL_PROVIDER_TIMEOUT' : 'FISCAL_PROVIDER_UNREACHABLE', { cause: error });
      }
      const declared = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new ProviderError('FISCAL_PROVIDER_RESPONSE_TOO_LARGE');
      }
      let bytes: Buffer;
      try {
        bytes = Buffer.from(await response.arrayBuffer());
      } catch (error) {
        throw new ProviderError(timedOut ? 'FISCAL_PROVIDER_TIMEOUT' : 'FISCAL_PROVIDER_CONNECTION_LOST', { cause: error });
      }
      if (bytes.byteLength > maxBytes) throw new ProviderError('FISCAL_PROVIDER_RESPONSE_TOO_LARGE');
      return { status: response.status, bytes, headers: response.headers };
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Cria o cliente a partir do ambiente já validado por `loadEnv` (as mesmas variáveis do adaptador: OPEN_NOTAS_BR_MODE e
 * OPEN_NOTAS_BR_BASE_URL). `none` → null (recebidas "aguardando ligação"). Simulador nunca em produção.
 */
export function createOpenNotasReceivedClient(env: {
  NODE_ENV: string;
  OPEN_NOTAS_BR_MODE?: OpenNotasMode | undefined;
  OPEN_NOTAS_BR_BASE_URL?: string | undefined;
}, options: { fetch?: typeof fetch } = {}): OpenNotasReceivedClient | null {
  const mode = resolveOpenNotasMode(env);
  if (mode === 'none') return null;
  if (mode === 'simulador' && env.NODE_ENV === 'production') throw new Error('OPEN_NOTAS_BR_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
  const baseUrl = env.OPEN_NOTAS_BR_BASE_URL ?? (mode === 'simulador' ? OPEN_NOTAS_SIMULATOR_DEFAULT_URL : undefined);
  if (!baseUrl) throw new Error('OPEN_NOTAS_BR_BASE_URL_REQUIRED');
  return new OpenNotasReceivedClient({ mode, baseUrl, ...(options.fetch ? { fetch: options.fetch } : {}) });
}
