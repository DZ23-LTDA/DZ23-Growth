/**
 * F7-K3 (REQ-F7-053, 059 e 074; adendo da DEC-70, §4.2; ADR-0012): a função da IA executa a PRÓPRIA rota da tela.
 *
 * Não há regra de negócio aqui. O servidor monta o pedido da ficha, entrega um bilhete em memória (`dispatch-context.ts`) e chama a rota por
 * dentro (`app.inject`). `plugins/delegated-auth.ts` confere o bilhete e lê a pessoa, o vínculo e o perfil NA HORA; dali em diante valem as
 * barreiras da tela: perfil, "só os seus", unidade, módulo, validação e trilha.
 *
 * Ordem: a ficha é a do catálogo e a rota pode ser despachada → entrada só com os campos da ficha → a conexão pode esta função agora →
 * (ação) reserva o limite → a rota roda → (ação) grava o resultado; (consulta) confere a conexão de novo antes de entregar.
 *
 * Resultado da ação: 2xx/3xx = concluída; 4xx = a tela recusou, nada aconteceu, o limite volta; 5xx, queda, cancelamento ou tempo esgotado =
 * incerta: o limite fica gasto e ninguém repete sozinho.
 *
 * Fora do `index.ts` de propósito: a permissão da conexão importa o catálogo, e daqui para lá daria volta.
 * Não chamar com transação aberta: a rota abre a dela.
 */
import { createHash } from 'node:crypto';

import { ROUTE_ACCESS_INVENTORY } from '../access-control/route-access-inventory.js';
import { ConnectionUsageError } from '../connection-permissions/types.js';
import { checkConnection, reserveUsage, settleUsage } from '../connection-permissions/usage.js';
import { ObjectKeyBuilder } from '../storage/objects/object-key-builder.js';
import { sanitizeFilename } from '../storage/objects/filename.js';
import { buildContentDisposition } from '../storage/validation/file-content-validation.js';
import { withDispatchTicket } from './dispatch-context.js';
import { isRecord, toContractSchema } from './json-schema.js';
import { isRead } from './registry.js';

import type { FastifyInstance } from 'fastify';
import type { ZodType } from 'zod';
import type { RouteAccessDecision } from '../access-control/route-access-inventory.js';
import type { ConnectionRef, Reservation, ReservationInput, UsageOutcome } from '../connection-permissions/usage.js';
import type { UseCheck } from '../connection-permissions/types.js';
import type { DelegatedPrincipal } from '../oauth-server/delegated-principal.js';
import type { FunctionCard } from './types.js';

export type DispatchPrincipal = Pick<DelegatedPrincipal, 'tokenId' | 'grantId' | 'clientId' | 'scopes' | 'resource' | 'expiresAt' | 'actor' | 'membershipContext'>;

export interface DispatchRequest {
  /** `request.delegated` do pedido de entrada. Só os identificadores são usados. */
  principal: DispatchPrincipal;
  /** O objeto do catálogo (`catalog.get(key)`). Ficha montada por fora é recusada. */
  card: FunctionCard;
  /** `{ params?, query?, body? }`, e mais nada. */
  input: unknown;
  /** O id da operação (UUID). Obrigatório para ação; a rota recebe o mesmo valor no campo de `card.retry`. */
  idempotencyKey?: string | undefined;
  signal: AbortSignal;
  /** Ação: o registro relido pelo servidor agora, para `card.amountCents`. */
  before?: unknown;
  /** Ação em massa: quantos itens. Sem isso, vale a maior lista do corpo quando a ficha tem `maxItems`. */
  items?: number | undefined;
}

export interface DispatchResult {
  status: number;
  /** O corpo da tela, com o mesmo envelope. Arquivo vira `{ arquivo: { nome, tipo, tamanho, link, validadeSegundos } }`. */
  data: unknown;
  /** Pode trazer texto escrito por gente de fora: quem entrega para a IA marca como dado, nunca como ordem. */
  foreignText: boolean;
  /** Aviso para a pessoa: resposta cortada, arquivo sem link, conexão pausada no meio. */
  notice?: string;
}

const FAILURES = {
  FUNCTION_NOT_DISPATCHABLE: [403, 'Esta função só pode ser usada na tela do DZ23.'],
  FUNCTION_CONNECTION_REFUSED: [403, 'Esta conexão não pode usar esta função.'],
  FUNCTION_NEEDS_TOUCH: [409, 'Confirme esta ação no DZ23.'],
  FUNCTION_INPUT_INVALID: [400, 'Os dados enviados não servem para esta função.'],
  FUNCTION_KEY_REQUIRED: [400, 'A ação precisa do número da operação.'],
  FUNCTION_ALREADY_RUN: [409, 'Esta operação já foi executada. Confira o resultado antes de pedir de novo.'],
  FUNCTION_OPERATION_CLOSED: [409, 'Esta operação já terminou. Peça de novo para começar outra.'],
  FUNCTION_ACCESS_UNAVAILABLE: [503, 'Não foi possível conferir o acesso agora. Tente de novo em instantes.'],
  FUNCTION_CANCELED: [499, 'O pedido foi cancelado.'],
  FUNCTION_TIMEOUT: [504, 'A resposta demorou demais.'],
  FUNCTION_UNFINISHED: [502, 'A função não terminou.'],
} as const satisfies Record<string, readonly [number, string]>;
export type DispatchFailureCode = keyof typeof FAILURES;

/** O despacho não chegou a uma resposta da tela. Recusa da própria tela NÃO é erro: volta em `status` e `data`. */
export class DispatchError extends Error {
  readonly statusCode: number;
  readonly expose = true;
  /** `incerto`: a ação pode ter acontecido. Nunca repetir sozinho. */
  readonly outcome: 'nao_aconteceu' | 'incerto';
  /** O motivo da conexão (`conexao_pausada`, `limite_do_dia`…). */
  readonly reason: string | undefined;

  constructor(readonly code: DispatchFailureCode, detail: { message?: string; reason?: string; outcome?: 'incerto'; cause?: unknown } = {}) {
    super(detail.message ?? FAILURES[code][1], detail.cause === undefined ? undefined : { cause: detail.cause });
    this.name = 'DispatchError';
    this.statusCode = FAILURES[code][0];
    this.outcome = detail.outcome ?? 'nao_aconteceu';
    this.reason = detail.reason;
  }
}

/** O que a conexão pode e gasta (F7-K2). Injetável só para teste sem banco. */
export interface DispatchUsagePort {
  check(connection: ConnectionRef, card: FunctionCard): Promise<UseCheck>;
  reserve(input: ReservationInput): Promise<Reservation>;
  settle(connection: ConnectionRef, operationId: string, outcome: UsageOutcome): Promise<void>;
}

export interface DispatchFile { tenantId: string; companyId: string; name: string; type: string; body: Buffer }
/** Guarda o arquivo por pouco tempo e devolve o link assinado. */
export type DispatchFileStore = (file: DispatchFile) => Promise<{ link: string; expiresInSeconds: number }>;

export interface FunctionDispatcherOptions {
  /** `(key) => app.getFunctionCatalog().get(key)`. */
  cardOf(key: string): FunctionCard | undefined;
  inventory?: Readonly<Record<string, RouteAccessDecision>>;
  usage?: DispatchUsagePort;
  storeFile?: DispatchFileStore;
  timeoutMs?: number;
  maxRows?: number;
  maxBytes?: number;
}

export interface FunctionDispatcher { dispatch(request: DispatchRequest): Promise<DispatchResult> }

/** Quem decide é o perfil da pessoa. Rota que decide por papel, da plataforma, interna, pública ou de chave não é despachada. */
const DISPATCHABLE_KINDS: ReadonlySet<string> = new Set(['profile', 'member']);
/** Nem com ficha: entrada na conta, sessão, senha, token, chave, aviso para outro sistema, conexão e plataforma. */
const BLOCKED_SEGMENTS = /\/(?:auth|oauth|integration-oauth|sessions?|passwords?|passkeys?|totp|otp|tokens?|credentials?|api-keys?|developer|webhooks?|connections|platform|internal|public|claims|invitations|mcp)(?:\/|$)/u;
/** Mudar isto é mexer no acesso, na conta ou no certificado: só a pessoa, na tela. */
const BLOCKED_ACTION_SEGMENTS = /\/(?:access|users|members|membership|certificates?|integration-connections|billing|modules|csc)(?:\/|$)/u;
const ROUTE = /^(GET|POST|PUT|PATCH|DELETE) (\/api(?:\/(?::\w+|[\w.-]+))+)$/u;

/** Por que esta ficha não pode ser despachada; `null` = pode. */
export function dispatchProblem(card: Pick<FunctionCard, 'route' | 'risk' | 'exception'>, inventory: Readonly<Record<string, RouteAccessDecision>> = ROUTE_ACCESS_INVENTORY): string | null {
  const [, method, path = ''] = ROUTE.exec(card.route) ?? [];
  if (!method) return 'rota fora do padrão.';
  const decision = Object.hasOwn(inventory, card.route) ? inventory[card.route] : undefined;
  if (!decision) return 'rota sem decisão de acesso no inventário.';
  // Dado da própria pessoa (self): ela pode perguntar; mudar é só na tela.
  if (!DISPATCHABLE_KINDS.has(decision.kind) && !(decision.kind === 'self' && isRead(card))) return `quem decide o acesso da rota não é o perfil (${decision.kind}).`;
  if (BLOCKED_SEGMENTS.test(path)) return 'rota de sessão, senha, token, chave, webhook, conexão ou plataforma.';
  if (card.risk === 'tela' || card.exception !== undefined) return 'só termina com a pessoa na tela.';
  if (isRead(card)) return method === 'GET' || method === 'POST' ? null : 'consulta em rota que altera.';
  return BLOCKED_ACTION_SEGMENTS.test(path) ? 'rota de administração.' : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Um pedaço do caminho: sem barra, sem código, sem controle. `.` e `..` sobem de pasta. */
const PATH_VALUE = /^(?!\.{1,2}$)[^\p{C}/\\%?#]{1,200}$/u;
const PAUSED_ON_THE_WAY = 'A ação terminou, mas a conexão foi pausada ou desligada enquanto ela rodava. Confira no DZ23.';

const invalid = (detail: string): DispatchError => new DispatchError('FUNCTION_INPUT_INVALID', { message: `${FAILURES.FUNCTION_INPUT_INVALID[1]} ${detail}` });

interface Answer { status: number; headers: Record<string, unknown>; body: Buffer }
interface ScreenCall { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; url: string; headers: Record<string, string>; payload?: string }

export function createFunctionDispatcher(app: FastifyInstance, options: FunctionDispatcherOptions): FunctionDispatcher {
  const { inventory = ROUTE_ACCESS_INVENTORY, timeoutMs = 30_000, maxRows = 100, maxBytes = 256 * 1024 } = options;
  const usage = options.usage ?? databaseUsage(app);
  const storeFile = options.storeFile ?? temporaryFiles(app);

  const allowed = async (connection: ConnectionRef, card: FunctionCard): Promise<UseCheck> => {
    try {
      return await usage.check(connection, card);
    } catch (cause) {
      app.log.error({ event: 'function_dispatch_access_unavailable', functionKey: card.key, connectionId: connection.connectionId, err: cause }, 'não foi possível conferir a conexão');
      throw new DispatchError('FUNCTION_ACCESS_UNAVAILABLE', { cause });
    }
  };

  const settle = async (connection: ConnectionRef, card: FunctionCard, operationId: string, outcome: UsageOutcome): Promise<void> => {
    try {
      await usage.settle(connection, operationId, outcome);
    } catch (error) {
      // A rota já respondeu: o resultado verdadeiro vale mais. A reserva continua contando, que é o lado seguro.
      app.log.error({ event: 'function_dispatch_settle_failed', functionKey: card.key, operationId, outcome, err: error }, 'o resultado da ação não foi gravado no limite da conexão');
    }
  };

  const callScreen = (call: ScreenCall, card: FunctionCard, principal: DispatchPrincipal, connection: ConnectionRef, gate: Promise<void>): Promise<Answer> => {
    const address = addressOf(connection.connectionId);
    const { method, path, url, headers, payload } = call;
    const identity = { tenantId: connection.tenantId, companyId: connection.companyId, userId: principal.actor.id, connectionId: principal.grantId, clientId: principal.clientId, tokenId: principal.tokenId, scopes: principal.scopes, resource: principal.resource, expiresAt: principal.expiresAt };
    return withDispatchTicket({ functionKey: card.key, method, path, url, address, gate, identity }, async () => {
      const answer = await app.inject({ method, url, headers, remoteAddress: address, ...(payload === undefined ? {} : { payload }) });
      return { status: answer.statusCode, headers: answer.headers, body: answer.rawPayload };
    });
  };

  const present = async (answer: Answer, card: FunctionCard, connection: ConnectionRef): Promise<DispatchResult> => {
    const { status } = answer;
    const foreignText = card.foreignText;
    const type = String(answer.headers['content-type'] ?? '');
    const location = answer.headers.location;
    if (status >= 300 && status < 400 && typeof location === 'string') return { status, data: { link: location }, foreignText };
    if (answer.body.length === 0) return { status, data: null, foreignText };
    if (/^application\/(?:[\w.-]+\+)?json\b/iu.test(type)) return { status, foreignText, ...fit(JSON.parse(answer.body.toString('utf8')), answer.body.length, maxRows, maxBytes) };
    const name = fileNameOf(String(answer.headers['content-disposition'] ?? ''));
    try {
      const { link, expiresInSeconds } = await storeFile({ tenantId: connection.tenantId, companyId: connection.companyId, name, type: type || 'application/octet-stream', body: answer.body });
      return { status, foreignText, data: { arquivo: { nome: name, tipo: type, tamanho: answer.body.length, link, validadeSegundos: expiresInSeconds } }, notice: `O link do arquivo vale ${Math.round(expiresInSeconds / 60)} minutos.` };
    } catch (error) {
      app.log.error({ event: 'function_dispatch_file_failed', functionKey: card.key, err: error }, 'o arquivo da função ficou sem link');
      return { status, data: null, foreignText, notice: 'O arquivo foi gerado, mas não deu para preparar o link. Baixe pela tela do DZ23.' };
    }
  };

  const dispatch = async ({ principal, card, input, idempotencyKey, signal, before, items }: DispatchRequest): Promise<DispatchResult> => {
    if (options.cardOf(card.key) !== card || dispatchProblem(card, inventory) !== null) throw new DispatchError('FUNCTION_NOT_DISPATCHABLE');
    const { tenantId, companyId } = principal.membershipContext;
    if (!companyId) throw new DispatchError('FUNCTION_NOT_DISPATCHABLE');
    const connection: ConnectionRef = { tenantId, companyId, connectionId: principal.grantId, tokenScopes: principal.scopes };
    if (signal.aborted) throw new DispatchError('FUNCTION_CANCELED');

    const read = isRead(card);
    if (!read && !UUID.test(idempotencyKey ?? '')) throw new DispatchError('FUNCTION_KEY_REQUIRED');
    const call = screenCall(card, input, read ? undefined : idempotencyKey);
    const gate = allowed(connection, card).then(assertAllowed);
    // Quem espera por ela é a rota ou a linha seguinte; se o pedido for cancelado antes, a recusa não fica solta.
    gate.catch(() => undefined);

    if (read) {
      const answer = await within(callScreen(call, card, principal, connection, gate), signal, timeoutMs);
      await gate;
      // Pausada enquanto a consulta rodava: o que ela leu não sai.
      assertAllowed(await allowed(connection, card));
      return present(answer, card, connection);
    }

    await gate;
    const operationId = idempotencyKey!;
    const replayed = await reserve({ ...connection, operationId, card, amountCents: amountOf(card, input, before), ...countOf(card, call, items) });
    if (replayed && card.retry.kind === 'unica') throw new DispatchError('FUNCTION_ALREADY_RUN', { outcome: 'incerto' });
    if (signal.aborted) {
      if (!replayed) await settle(connection, card, operationId, 'falhou');
      // Numa repetição, a primeira vez pode ter acontecido.
      throw new DispatchError('FUNCTION_CANCELED', replayed ? { outcome: 'incerto' } : {});
    }
    let answer: Answer;
    try {
      answer = await within(callScreen(call, card, principal, connection, gate), signal, timeoutMs);
    } catch (error) {
      if (!replayed) await settle(connection, card, operationId, 'incerta');
      throw error instanceof DispatchError ? new DispatchError(error.code, { outcome: 'incerto', cause: error.cause }) : error;
    }
    const outcome: UsageOutcome = answer.status < 400 ? 'concluida' : answer.status < 500 && answer.status !== 408 ? 'falhou' : 'incerta';
    // Repetição: a primeira vez já disse o que aconteceu. Só a confirmação de que deu certo acrescenta algo.
    if (!replayed || outcome === 'concluida') await settle(connection, card, operationId, outcome);
    // Pausar não desfaz o que já aconteceu, mas a conexão pausada não recebe mais nada.
    const still = await allowed(connection, card).catch(() => null);
    if (still === null || still.status === 'recusado') return { status: answer.status, data: null, foreignText: false, notice: answer.status < 400 ? PAUSED_ON_THE_WAY : 'A conexão foi pausada ou desligada. Confira no DZ23.' };
    return present(answer, card, connection);
  };

  const reserve = async (request: ReservationInput): Promise<boolean> => {
    let answer: Reservation;
    try {
      answer = await usage.reserve(request);
    } catch (cause) {
      if (cause instanceof ConnectionUsageError && cause.code === 'CONNECTION_USAGE_CONFLICT') throw new DispatchError('FUNCTION_OPERATION_CLOSED', { cause });
      app.log.error({ event: 'function_dispatch_reserve_failed', functionKey: request.card.key, operationId: request.operationId, err: cause }, 'não foi possível reservar o limite da conexão');
      throw new DispatchError('FUNCTION_ACCESS_UNAVAILABLE', { cause });
    }
    assertAllowed(answer);
    return answer.status === 'ok' && answer.replayed;
  };

  return { dispatch };
}

function assertAllowed(answer: UseCheck | Reservation): void {
  if (answer.status === 'recusado') throw new DispatchError('FUNCTION_CONNECTION_REFUSED', { message: answer.message, reason: answer.reason });
  if (answer.status === 'precisa_toque') throw new DispatchError('FUNCTION_NEEDS_TOUCH', { message: answer.message, reason: answer.reason });
}

/** O pedido da tela, só com o que a ficha declara. O método e o molde vêm da ficha; a IA só preenche valores. */
function screenCall(card: FunctionCard, input: unknown, operationId: string | undefined): ScreenCall {
  const [, method, path = ''] = ROUTE.exec(card.route)!;
  if (!isRecord(input)) throw invalid('Envie um objeto com os campos da função.');
  const extra = Object.keys(input).filter((name) => !['params', 'query', 'body'].includes(name));
  if (extra.length > 0) throw invalid(`Campo desconhecido: ${extra[0]!.slice(0, 40)}.`);

  const names = [...path.matchAll(/:(\w+)/gu)].map((match) => match[1]!);
  const params = fieldsOf(input.params, names);
  const url = path.replace(/:(\w+)/gu, (_whole, name: string) => {
    const value = params[name];
    const text = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
    if (!PATH_VALUE.test(text)) throw invalid(`Confira o campo ${name}.`);
    return encodeURIComponent(text);
  });

  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(fieldsOf(input.query, namesOf(card.input.query)))) {
    for (const item of [value].flat()) {
      if (item === undefined || item === null) continue;
      if (typeof item === 'object') throw invalid(`Confira o campo ${name}.`);
      search.append(name, String(item));
    }
  }

  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'dz23-funcao' };
  let body = input.body;
  if (body !== undefined && !card.input.body) throw invalid('Esta função não recebe corpo.');
  const known = namesOf(card.input.body);
  if (isRecord(body) && known.length > 0) body = fieldsOf(body, known);
  if (operationId !== undefined && card.retry.kind === 'chave') {
    // A chave é do servidor: o que a IA mandar no lugar dela é trocado.
    if (/^idempotency-key$/iu.test(card.retry.field)) headers['idempotency-key'] = operationId;
    else body = { ...(isRecord(body) ? body : {}), [card.retry.field]: operationId };
  }
  const query = search.size > 0 ? `?${search}` : '';
  if (body === undefined) return { method: method as ScreenCall['method'], path, url: url + query, headers };
  headers['content-type'] = 'application/json';
  return { method: method as ScreenCall['method'], path, url: url + query, headers, payload: JSON.stringify(body) };
}

const known = new WeakMap<ZodType, readonly string[]>();
/** Os campos que o esquema declara. Lista vazia = não declara campo nenhum pelo nome. */
function namesOf(schema: ZodType | undefined): readonly string[] {
  if (!schema) return [];
  const found = known.get(schema) ?? Object.keys(toContractSchema(schema).properties ?? {});
  known.set(schema, found);
  return found;
}

function fieldsOf(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw invalid('Envie um objeto com os campos da função.');
  const unknown = Object.keys(value).find((name) => !names.includes(name));
  if (unknown !== undefined) throw invalid(`Campo desconhecido: ${unknown.slice(0, 40)}.`);
  return value;
}

/** O valor vem da ficha, com o registro relido. Ficha que não sabe dizer: `null`, e a pessoa confirma na tela. */
function amountOf(card: FunctionCard, input: unknown, before: unknown): number | 'sem_valor' | null {
  if (card.amountCents === undefined || card.amountCents === 'sem_valor') return card.risk === 'alto' && card.amountCents === undefined ? null : 'sem_valor';
  try {
    const cents = card.amountCents(input, before);
    return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
  } catch {
    return null;
  }
}

function countOf(card: FunctionCard, call: ScreenCall, items: number | undefined): { items?: number } {
  if (items !== undefined) return { items };
  if (card.maxItems === undefined || call.payload === undefined) return {};
  const body: unknown = JSON.parse(call.payload);
  const lists = isRecord(body) ? Object.values(body) : [body];
  return { items: Math.max(1, ...lists.map((value) => (Array.isArray(value) ? value.length : 0))) };
}

/** Espera a rota até o tempo ou o cancelamento. A rota abandonada termina sozinha; ninguém recebe o que ela disser. */
async function within(work: Promise<Answer>, signal: AbortSignal, timeoutMs: number): Promise<Answer> {
  let stop: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    stop = () => { reject(new DispatchError('FUNCTION_CANCELED')); };
    signal.addEventListener('abort', stop, { once: true });
    timer = setTimeout(() => { reject(new DispatchError('FUNCTION_TIMEOUT')); }, timeoutMs);
    if (signal.aborted) stop();
  });
  try {
    return await Promise.race([work, limit]);
  } catch (cause) {
    work.catch(() => undefined);
    throw cause instanceof DispatchError ? cause : new DispatchError('FUNCTION_UNFINISHED', { cause });
  } finally {
    clearTimeout(timer);
    if (stop) signal.removeEventListener('abort', stop);
  }
}

/** Cada lista fica com até `maxRows` linhas; se ainda pesar, com menos. Resposta que cabe volta intacta. */
export function fit(data: unknown, size: number, maxRows: number, maxBytes: number): { data: unknown; notice?: string } {
  if (size <= maxBytes && !hasLongList(data, maxRows)) return { data };
  for (let rows = maxRows; rows >= 1; rows = Math.floor(rows / 2)) {
    const shorter = cut(data, rows);
    if (Buffer.byteLength(JSON.stringify(shorter)) <= maxBytes) return { data: shorter, notice: `Resposta cortada: cada lista ficou com até ${rows} ${rows === 1 ? 'linha' : 'linhas'}. Use os filtros ou a próxima página para ver o resto.` };
  }
  return { data: null, notice: 'A resposta é grande demais para mostrar aqui. Use os filtros ou abra na tela do DZ23.' };
}

const hasLongList = (value: unknown, rows: number): boolean =>
  (Array.isArray(value) ? value.length > rows || value.some((item) => hasLongList(item, rows)) : isRecord(value) && Object.values(value).some((item) => hasLongList(item, rows)));
const cut = (value: unknown, rows: number): unknown => {
  if (Array.isArray(value)) return value.slice(0, rows).map((item) => cut(item, rows));
  return isRecord(value) ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, cut(item, rows)])) : value;
};

/**
 * O endereço de rede do pedido interno: uma faixa que não existe na internet (fd00::/8), fixa por conexão. Assim o limite de pedidos por
 * endereço das rotas conta por conexão, e não soma todas as empresas em 127.0.0.1.
 */
function addressOf(connectionId: string): string {
  const hash = createHash('sha256').update(`dz23-funcao:${connectionId}`).digest('hex');
  return `fd${hash.slice(0, 2)}:${hash.slice(2, 30).match(/.{4}/gu)!.join(':')}`;
}

function fileNameOf(disposition: string): string {
  const encoded = /filename\*=UTF-8''([^;\s]+)/iu.exec(disposition)?.[1];
  const plain = /filename="([^"]+)"/iu.exec(disposition)?.[1];
  let name = plain ?? 'arquivo';
  try {
    if (encoded) name = decodeURIComponent(encoded);
  } catch { /* fica com o nome simples */ }
  return name.replace(/[\p{C}/\\:]/gu, '').replace(/\.{2,}/gu, '.').slice(0, 150) || 'arquivo';
}

function databaseUsage(app: FastifyInstance): DispatchUsagePort {
  const scopeOf = ({ tenantId, companyId }: ConnectionRef) => ({ tenantId, companyId });
  return {
    check: (connection, card) => app.database.withTenantScope(scopeOf(connection), (tx) => checkConnection(tx, connection, card)),
    reserve: (input) => app.database.withTenantScope(scopeOf(input), (tx) => reserveUsage(tx, input)),
    settle: async (connection, operationId, outcome) => { await app.database.withTenantScope(scopeOf(connection), (tx) => settleUsage(tx, { ...scopeOf(connection), operationId, outcome })); },
  };
}

const FILE_SECONDS = 300;

/** Pasta própria no armazenamento privado. Apagado depois do prazo; se o processo cair antes, a limpeza da pasta fica para a junção. */
function temporaryFiles(app: FastifyInstance): DispatchFileStore {
  const keys = new ObjectKeyBuilder();
  return async ({ tenantId, companyId, name, type, body }) => {
    const key = keys.build({ tenantId, companyId, module: 'funcao-temporario', filename: safeName(name) });
    await app.storage.putObject({ key, body, contentType: type });
    const timer = setTimeout(() => {
      app.storage.deleteObject(key).catch((error: unknown) => { app.log.warn({ event: 'function_dispatch_file_cleanup_failed', err: error }, 'arquivo temporário não foi apagado'); });
    }, (FILE_SECONDS + 60) * 1_000);
    timer.unref();
    return { link: await app.storage.createSignedDownloadUrl({ key, ttlSeconds: FILE_SECONDS, contentType: type, contentDisposition: buildContentDisposition(name, 'attachment') }), expiresInSeconds: FILE_SECONDS };
  };
}

function safeName(name: string): string {
  try {
    return sanitizeFilename(name);
  } catch {
    return 'arquivo';
  }
}
