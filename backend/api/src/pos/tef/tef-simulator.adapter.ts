import { CardTerminalError, sanitizeAuthorization } from './card-terminal.port.js';
import { TEF_SIMULATOR_DEFAULT_URL, isTefSimulatorUrl } from './tef-env.js';
import { leavingPort } from '../../security/leaving-port.js';

import type { CardAuthorization, CardAuthorizeInput, CardTerminalProvider } from './card-terminal.port.js';
import type { TefEnvValues } from './tef-env.js';

/**
 * F5-D4: adaptador do simulador local de TEF (`backend/scripts/simuladores/tef-simulador.ts`, porta 4690), que fala o
 * protocolo NEUTRO "TEF DZ23 v1" — não é protocolo de fabricante. Um provedor real ganha o próprio adaptador da mesma porta.
 *
 *   POST /v1/authorizations                     { terminalRef, amountCents, method, installments, idempotencyKey }
 *   GET  /v1/authorizations?idempotencyKey=…    consulta pela NOSSA chave (404 = não conhece)
 *   GET  /v1/authorizations/{ref}               consulta pela referência do provedor
 *   POST /v1/authorizations/{ref}/confirm       { idempotencyKey }
 *   POST /v1/authorizations/{ref}/cancel        { amountCents, idempotencyKey }
 *   GET  /v1/health
 * Resposta: { transaction: { transactionRef, status, amountCents, nsu, authorizationCode, brand, cardLast4, declineReason, confirmed } }.
 *
 * Classificação da falha (o que o serviço faz com ela):
 *   - conexão recusada / endereço inexistente → `nao_enviado` (nada saiu daqui);
 *   - prazo esgotado, conexão derrubada no meio, 5xx, 408 e 429 (FIX-F5-O2: o provedor pode ter recebido e processado),
 *     redirecionamento (nunca seguido: `redirect: 'error'`), corpo que não é JSON → `incerto` (pode ter cobrado);
 *   - 400/401/403/404/409/422 → `recusado` (o provedor recusou o pedido em si).
 * A credencial (quando houver) só vai no cabeçalho `Authorization`; nenhuma mensagem de erro carrega credencial, corpo do
 * provedor ou dado de cartão.
 */
export type TefSimulatorAdapterOptions = {
  baseUrl: string;
  /** Prazo de cada chamada. Padrão 25 s (a maquininha que espera o cliente devolve `pendente` antes disso). */
  timeoutMs?: number;
  credential?: string;
  fetch?: typeof fetch;
};

export const TEF_DEFAULT_TIMEOUT_MS = 25_000;

const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'ERR_INVALID_URL']);

function causeCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

function transportFailure(error: unknown): CardTerminalError {
  const name = (error as { name?: unknown })?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new CardTerminalError('incerto', 'TEF_PROVIDER_TIMEOUT', 'A maquininha não respondeu a tempo depois de receber o pedido. A cobrança fica incerta até a consulta.');
  }
  const code = causeCode(error);
  if (code && NOT_SENT_CODES.has(code)) {
    return new CardTerminalError('nao_enviado', 'TEF_PROVIDER_UNREACHABLE', 'Não foi possível falar com a maquininha; nada foi cobrado. Confira a conexão e tente de novo.');
  }
  return new CardTerminalError('incerto', 'TEF_PROVIDER_CONNECTION_LOST', 'A conexão com a maquininha caiu no meio da cobrança. A cobrança fica incerta até a consulta.');
}

function httpFailure(status: number): CardTerminalError {
  // FIX-F5-O2: 408 (o provedor desistiu de esperar o pedido) e 429 (muitos pedidos) não dizem que NADA foi cobrado —
  // o pedido pode ter sido processado antes da resposta. Incerto: consulta antes de qualquer nova tentativa.
  if (status === 408) {
    return new CardTerminalError('incerto', 'TEF_PROVIDER_TIMEOUT', 'A maquininha não respondeu a tempo depois de receber o pedido. A cobrança fica incerta até a consulta.');
  }
  if (status === 429) {
    return new CardTerminalError('incerto', 'TEF_PROVIDER_THROTTLED', 'A maquininha pediu para esperar (muitos pedidos ao mesmo tempo). A cobrança fica incerta até a consulta.');
  }
  if (status >= 500) {
    return new CardTerminalError('incerto', 'TEF_PROVIDER_ERROR', 'A maquininha respondeu com erro interno. A cobrança fica incerta até a consulta.');
  }
  if (status === 401 || status === 403) {
    return new CardTerminalError('recusado', 'TEF_PROVIDER_AUTH', 'A maquininha recusou a credencial do DZ23; nada foi cobrado. Confira a conexão do TEF.');
  }
  if (status === 404) return new CardTerminalError('recusado', 'TEF_PROVIDER_NOT_FOUND', 'A maquininha não reconhece esta cobrança.');
  if (status === 409) {
    return new CardTerminalError('recusado', 'TEF_PROVIDER_IDEMPOTENCY_CONFLICT', 'A maquininha já recebeu esta chave com outros dados; nada novo foi cobrado.');
  }
  return new CardTerminalError('recusado', 'TEF_PROVIDER_REJECTED', 'A maquininha recusou o pedido; nada foi cobrado.');
}

export class TefSimulatorAdapter implements CardTerminalProvider {
  readonly id = 'simulador';
  readonly isSimulator = true;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly credential: string | undefined;
  private readonly fetcher: typeof fetch;

  constructor(options: TefSimulatorAdapterOptions) {
    // Defesa em profundidade: o simulador só existe em loopback (o ambiente já confere; quem monta à mão também).
    if (!isTefSimulatorUrl(options.baseUrl)) throw new Error('TEF_SIMULATOR_REQUIRES_LOOPBACK_URL');
    this.baseUrl = options.baseUrl.replace(/\/+$/u, '');
    this.timeoutMs = options.timeoutMs ?? TEF_DEFAULT_TIMEOUT_MS;
    this.credential = options.credential;
    this.fetcher = options.fetch ?? fetch;
  }

  async authorize(input: CardAuthorizeInput): Promise<CardAuthorization> {
    const body = await this.call('POST', '/v1/authorizations', {
      terminalRef: input.terminalRef, amountCents: input.amountCents, method: input.method, installments: input.installments, idempotencyKey: input.idempotencyKey,
    });
    return sanitizeAuthorization(transactionOf(body), input.amountCents);
  }

  async status(input: { idempotencyKey: string; transactionRef: string | null }): Promise<CardAuthorization | null> {
    const path = input.transactionRef
      ? `/v1/authorizations/${encodeURIComponent(input.transactionRef)}`
      : `/v1/authorizations?idempotencyKey=${encodeURIComponent(input.idempotencyKey)}`;
    const body = await this.call('GET', path, undefined, { notFoundAsNull: true });
    if (body === null) return null;
    const transaction = transactionOf(body);
    const amount = (transaction as { amountCents?: unknown } | null)?.amountCents;
    return sanitizeAuthorization(transaction, typeof amount === 'number' ? amount : Number.NaN);
  }

  async confirm(input: { transactionRef: string; idempotencyKey: string }): Promise<CardAuthorization> {
    const body = await this.call('POST', `/v1/authorizations/${encodeURIComponent(input.transactionRef)}/confirm`, { idempotencyKey: input.idempotencyKey });
    const transaction = transactionOf(body);
    const amount = (transaction as { amountCents?: unknown } | null)?.amountCents;
    return sanitizeAuthorization(transaction, typeof amount === 'number' ? amount : Number.NaN);
  }

  async cancel(input: { transactionRef: string; amountCents: number; idempotencyKey: string }): Promise<CardAuthorization> {
    const body = await this.call('POST', `/v1/authorizations/${encodeURIComponent(input.transactionRef)}/cancel`, {
      amountCents: input.amountCents, idempotencyKey: input.idempotencyKey,
    });
    return sanitizeAuthorization(transactionOf(body), input.amountCents);
  }

  async healthCheck(): Promise<{ ok: boolean; latencyMs: number }> {
    const started = Date.now();
    try {
      await this.call('GET', '/v1/health');
      return { ok: true, latencyMs: Date.now() - started };
    } catch {
      return { ok: false, latencyMs: Date.now() - started };
    }
  }

  private async call(method: 'GET' | 'POST', path: string, payload?: unknown, options: { notFoundAsNull?: boolean } = {}): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetcher(`${this.baseUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
          ...(this.credential ? { authorization: `Bearer ${this.credential}` } : {}),
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        // FIX-F5-O2: redirecionamento nunca é seguido (a credencial e o pedido não vão para outro endereço); vira falha
        // de transporte → incerto.
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw transportFailure(error);
    }
    if (response.status === 404 && options.notFoundAsNull) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw transportFailure(error);
    }
    if (!response.ok) throw httpFailure(response.status);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new CardTerminalError('incerto', 'TEF_PROVIDER_RESPONSE_INVALID', 'A maquininha respondeu fora do formato combinado. A cobrança fica incerta até a consulta.');
    }
  }
}

function transactionOf(body: unknown): unknown {
  return body !== null && typeof body === 'object' ? (body as { transaction?: unknown }).transaction ?? null : null;
}

/** Provedor da maquininha pelo ambiente; `null` = nenhum ligado ("pronto, aguardando credencial"). */
export function createCardTerminalProvider(env: TefEnvValues, options: Omit<TefSimulatorAdapterOptions, 'baseUrl'> = {}): CardTerminalProvider | null {
  const setting = env.TEF_PROVIDER ?? 'nenhum';
  if (setting === 'nenhum') return null;
  // Defesa em profundidade (quem montar sem o loadEnv): produção nunca usa o simulador.
  if (env.NODE_ENV === 'production') throw new Error('TEF_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
  const baseUrl = env.TEF_SIMULATOR_URL ?? TEF_SIMULATOR_DEFAULT_URL;
  if (!isTefSimulatorUrl(baseUrl)) throw new Error('TEF_SIMULATOR_REQUIRES_LOOPBACK_URL');
  return leavingPort('maquininha', new TefSimulatorAdapter({ ...options, baseUrl }) as CardTerminalProvider);
}
