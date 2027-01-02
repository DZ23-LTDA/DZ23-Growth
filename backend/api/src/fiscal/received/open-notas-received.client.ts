/**
 * F4-F1: cliente das notas recebidas do `open_notas_br` v2 (ONB-220 e ONB-224), no contrato
 * `planos/open-notas-br-requisitos-dz23.md` §4:
 *   POST /v2/recebidos/sincronizar             manda buscar um lote na SEFAZ (o emissor não busca sozinho); um pedido por modelo
 *   GET /v2/recebidos?modelo=&interessado=&cursor=&limite=   itens em ordem de NSU, `proximo_cursor`, `lacunas`, `completo`
 *   GET /v2/recebidos/{chave}/xml              XML completo com `X-Sha256` (conferido; diferente → nada é guardado)
 *
 * Por que um cliente próprio e não `OpenNotasV2Adapter.listReceived` (D3b): a porta v2 devolve `ReceivedSummary` sem
 * modelo, destinatário, tipo (resumo × completo), prazo de manifestação e lacunas, e não baixa o XML recebido — e o
 * adaptador é de outra tarefa (não é mexido aqui). Mesmas regras do adaptador: chave de API em `x-api-key`, só a URL do
 * ambiente (`normalizeOpenNotasBaseUrl`: loopback no simulador, rede privada ou TLS no real), sem redirecionamento,
 * tempo-limite e teto de tamanho; erros viram `ProviderError` sem o corpo. Simulador nunca em produção.
 *
 * JUNCAO-R27-W1 (medido no emissor de verdade): sem `modelo` a lista traz só NF-e, então NF-e e CT-e são lidos em seguida, cada um com o
 * seu cursor, num cursor só do DZ23; a consulta leva o CNPJ do estabelecimento em `interessado`, que é o destinatário de tudo o que volta.
 * NFS-e tomada: o emissor ainda não a distribui (`501 MODELO_SEM_MOTOR`).
 */

import { createHash } from 'node:crypto';

import { MANIFEST_KINDS } from '../providers/fiscal-provider.port.js';
import { ProviderError } from '../providers/provider-errors.js';
import { normalizeOpenNotasBaseUrl, OPEN_NOTAS_SIMULATOR_DEFAULT_URL, resolveOpenNotasMode } from '../providers/open-notas/open-notas.config.js';

import type { ManifestKind, ProviderContext } from '../providers/fiscal-provider.port.js';
import type { OpenNotasMode } from '../providers/open-notas/open-notas.config.js';
import type { ReceivedDistributionClient, ReceivedDistributionItem, ReceivedModel, ReceivedPage, ReceivedSyncResult } from './received.types.js';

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

/** Modelos com distribuição no emissor, na ordem em que são lidos. */
type DistributedModel = 'nfe' | 'cte';
/** Lotes por modelo e rodada (até 50 documentos cada, NT 2014.002): o resto fica para a próxima. */
const MAX_SYNC_BATCHES = 20;
const MAX_LIMIT = 100;

/** Onde a leitura está: a posição em cada modelo, o modelo da vez e o que os anteriores disseram (lacunas e fila completa). */
type Position = { nfe: string | null; cte: string | null; model: DistributedModel; gaps: number; complete: boolean };
const POSITION = /^nfe\.([A-Za-z0-9_=-]*)~cte\.([A-Za-z0-9_=-]*)~(nfe|cte)\.(\d{1,6})\.([01])$/u;
const START: Position = { nfe: null, cte: null, model: 'nfe', gaps: 0, complete: true };
const encodePosition = (at: Position) => `nfe.${at.nfe ?? ''}~cte.${at.cte ?? ''}~${at.model}.${at.gaps}.${at.complete ? 1 : 0}`;
/** Cursor de antes desta forma recomeça do início: a chave única da nota impede duplicar. */
function decodePosition(cursor: string | null): Position {
  const match = cursor === null ? null : POSITION.exec(cursor);
  return match ? { nfe: match[1] || null, cte: match[2] || null, model: match[3] as DistributedModel, gaps: Number(match[4]), complete: match[5] === '1' } : START;
}

const environmentOf = (ctx: ProviderContext) => (ctx.environment === 'producao' ? 'producao' : 'homologacao');
const instantOf = (value: unknown): string | null => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);

/** Item do contrato → item do DZ23; inválido (sem chave, modelo ou emitente) → null (descartado, contado pelo chamador). */
export function receivedItemFromV2(item: Record<string, unknown>): ReceivedDistributionItem | null {
  const model = typeof item.modelo === 'string' ? MODEL_BY_ROUTE[item.modelo] : undefined;
  const accessKey = typeof item.chave === 'string' ? item.chave.trim().toUpperCase() : '';
  const issuer = isRecord(item.emitente) ? item.emitente : {};
  const issuerCnpj = digits(issuer.documento ?? issuer.CNPJ ?? issuer.cnpj ?? issuer.CPF);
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

  async synchronize(ctx: ProviderContext): Promise<ReceivedSyncResult> {
    const result: ReceivedSyncResult = { nextAllowedAt: null, failures: [] };
    for (const model of ['nfe', 'cte'] as const) {
      try {
        const next = await this.synchronizeModel(ctx, model);
        if (next !== null && (result.nextAllowedAt === null || next > result.nextAllowedAt)) result.nextAllowedAt = next;
      } catch (error) {
        result.failures.push({ model, code: (error as { code?: string }).code ?? 'FISCAL_PROVIDER_UNREACHABLE' });
        // Sem credencial o outro modelo recusaria igual.
        if ((error as { code?: string }).code === 'FISCAL_PROVIDER_CREDENTIAL_REJECTED') break;
      }
    }
    return result;
  }

  /** Um lote por pedido, enquanto o emissor disser que há mais. Devolve quando a SEFAZ deixa consultar de novo. */
  private async synchronizeModel(ctx: ProviderContext, model: DistributedModel): Promise<string | null> {
    // O leiaute da distribuição do CT-e exige a UF do interessado; sem ela no cadastro, a busca do CT-e é uma falha à vista.
    if (model === 'cte' && !ctx.emitterUf) throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'Falta a UF do estabelecimento para buscar os CT-e recebidos. Complete o cadastro em Configurações fiscais.' });
    const body = JSON.stringify({ modelo: model, ambiente: environmentOf(ctx), interessado: ctx.emitterCnpj, ...(model === 'cte' ? { uf_autor: ctx.emitterUf } : {}) });
    for (let batch = 0; batch < MAX_SYNC_BATCHES; batch += 1) {
      const response = await this.request(ctx, '/v2/recebidos/sincronizar', 'application/json', MAX_JSON_BYTES, body);
      const json = this.jsonOf(response.bytes);
      // A SEFAZ mandou esperar (NT 2014.002): não é erro, o que já chegou é lido; o emissor diz até quando.
      if (response.status === 429 && json?.codigo === 'DISTRIBUICAO_EM_ESPERA') return instantOf(json.proxima_consulta_em);
      this.throwForStatus(response.status, 'busca das notas recebidas');
      if (!json || typeof json.deve_continuar !== 'boolean') {
        throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'O emissor fiscal respondeu à busca das notas recebidas fora do contrato.' });
      }
      if (!json.deve_continuar) return instantOf(json.proxima_consulta_em);
    }
    return null;
  }

  async listReceivedPage(ctx: ProviderContext, req: { cursor: string | null; limit: number }): Promise<ReceivedPage> {
    if (req.cursor !== null && !CURSOR.test(req.cursor)) throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'Cursor de recebidos fora do formato. Nada foi consultado.' });
    let at = decodePosition(req.cursor);
    for (;;) {
      const page = await this.listModelPage(ctx, at.model, at[at.model], req.limit);
      if (page.next !== null) return { items: page.items, nextCursor: encodePosition({ ...at, [at.model]: page.next }), gaps: at.gaps + page.gaps, complete: false };
      const seen = { gaps: at.gaps + page.gaps, complete: at.complete && page.complete };
      if (at.model === 'cte') {
        return { items: page.items, nextCursor: null, resumeCursor: encodePosition({ ...START, nfe: at.nfe, cte: at.cte }), gaps: seen.gaps, complete: seen.complete };
      }
      at = { ...at, ...seen, model: 'cte' };
      // Página sem item não pode terminar a rodada: o CT-e ainda não foi lido.
      if (page.items.length > 0) return { items: page.items, nextCursor: encodePosition(at), gaps: seen.gaps, complete: false };
    }
  }

  private async listModelPage(ctx: ProviderContext, model: DistributedModel, cursor: string | null, limit: number) {
    // R27-B0: o contrato publicado lê homologação quando o ambiente não vem.
    const query = new URLSearchParams({ modelo: model, limite: String(Math.max(1, Math.min(limit, MAX_LIMIT))), ambiente: environmentOf(ctx), interessado: ctx.emitterCnpj });
    if (cursor !== null) query.set('cursor', cursor);
    const response = await this.request(ctx, `/v2/recebidos?${query.toString()}`, 'application/json', MAX_JSON_BYTES);
    this.throwForStatus(response.status, 'leitura das notas recebidas');
    const json = this.jsonOf(response.bytes);
    if (!json) throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'O emissor fiscal devolveu a lista de recebidos ilegível. Nada foi gravado.' });
    if (!Array.isArray(json.itens)) {
      throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: 'O emissor fiscal devolveu a lista de recebidos fora do contrato. Nada foi gravado.' });
    }
    const items = json.itens.filter(isRecord).map(receivedItemFromV2).filter((item): item is ReceivedDistributionItem => item !== null)
      .map((item) => ({ ...item, recipientCnpj: item.recipientCnpj ?? digits(ctx.emitterCnpj) }));
    const next = typeof json.proximo_cursor === 'string' && /^[A-Za-z0-9_=-]{1,90}$/u.test(json.proximo_cursor) ? json.proximo_cursor : null;
    const gaps = Array.isArray(json.lacunas) ? json.lacunas.length : 0;
    return { items, next, gaps, complete: json.completo === true && gaps === 0 };
  }

  private jsonOf(bytes: Buffer): Record<string, unknown> | null {
    try {
      const json: unknown = JSON.parse(bytes.toString('utf8'));
      return isRecord(json) ? json : null;
    } catch {
      return null;
    }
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
      throw new ProviderError('FISCAL_PROVIDER_UNREACHABLE', { message: `O emissor fiscal está ocupado (${what}). Nada foi gravado; o DZ23 tenta de novo depois.` });
    }
    if (status >= 500) throw new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST', { message: `O emissor fiscal respondeu com erro (${what}). Nada foi gravado.` });
    throw new ProviderError('FISCAL_PROVIDER_REJECTED', { message: `O emissor fiscal recusou o pedido de ${what}. Nada foi gravado.` });
  }

  private async request(ctx: ProviderContext, path: string, accept: string, maxBytes: number, body?: string): Promise<{ status: number; bytes: Buffer; headers: Headers }> {
    if (!ctx.credential.apiKey) throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED');
    const headers: Record<string, string> = { accept, 'x-api-key': ctx.credential.apiKey, ...(body === undefined ? {} : { 'content-type': 'application/json' }) };
    if (ctx.requestId) headers['x-request-id'] = ctx.requestId.slice(0, 128);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(new URL(`${this.baseUrl}${path}`), { method: body === undefined ? 'GET' : 'POST', ...(body === undefined ? {} : { body }), headers, redirect: 'error', signal: controller.signal });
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
