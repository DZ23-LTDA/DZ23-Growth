/**
 * F7-K3 (REQ-F7-053, 059 e 074; adendo da DEC-70, §4.2; ADR-0012): a função da IA executa a PRÓPRIA rota da tela.
 *
 * Não há regra de negócio aqui. O servidor monta o pedido da ficha, entrega um bilhete em memória (`dispatch-context.ts`) e chama a rota por
 * dentro (`app.inject`). `plugins/delegated-auth.ts` confere o bilhete e lê a pessoa, o vínculo e o perfil NA HORA; dali em diante valem as
 * barreiras da tela: perfil, "só os seus", unidade, módulo, validação e trilha.
 *
 * Ordem: a ficha é a do catálogo e a rota pode ser despachada → há vaga → entrada só com os campos da ficha → a conexão pode esta função agora →
 * (ação) reserva o limite → a rota roda → (ação) grava o resultado; (consulta) confere a conexão de novo antes de entregar.
 *
 * Resultado da ação: 2xx/3xx = concluída; 4xx = a tela recusou, nada aconteceu, o limite volta; 5xx, queda, cancelamento ou tempo esgotado =
 * incerta: o limite fica gasto e ninguém repete sozinho.
 *
 * `outcome` responde pela OPERAÇÃO desta conexão, e não por esta chamada (SEG2-1): é lido do que está gravado para o número dela, depois de tudo. Uma repetição
 * recusada (conteúdo diferente, conexão pausada, sem vaga, 4xx) continua dizendo `aconteceu` se a primeira vez aconteceu.
 *
 * Consulta não grava (SEG2-2): o banco fica somente leitura enquanto ela roda. Arquivo sai por link do DZ23, que confere a conexão a cada
 * download (`private-links.ts`).
 *
 * Fora do `index.ts` de propósito: a permissão da conexão importa o catálogo, e daqui para lá daria volta.
 * Não chamar com transação aberta: a rota abre a dela.
 */
import { createHash } from 'node:crypto';

import { ROUTE_ACCESS_INVENTORY } from '../access-control/route-access-inventory.js';
import { ConnectionUsageError, needsTouch } from '../connection-permissions/types.js';
import { checkConnection, readOperationState, reserveUsage, settleUsage } from '../connection-permissions/usage.js';
import { runReadOnly } from '../database/read-only.js';
import { guardedStatus } from '../database/record-guard.js';
import { recordDownloads } from '../storage/signed-url/download-recorder.js';
import { AUDITED_READS } from './audited-reads.js';
import { withDispatchTicket } from './dispatch-context.js';
import { answerSource, foreignSource, recordRead, rowsIn } from './external-text-guard.js';
import { fieldIsList, fieldNamesOf, isRecord, toContractSchema } from './json-schema.js';
import { KEYED_ROUTES } from './keyed-routes.js';
import { fileSourceOf, withPrivateLinks } from './private-links.js';
import { isRead } from './registry.js';
import { temporaryFiles } from './temporary-files.js';

import type { FastifyInstance } from 'fastify';
import type { ZodType } from 'zod';
import type { RouteAccessDecision } from '../access-control/route-access-inventory.js';
import type { ConnectionRef, OperationState, Reservation, ReservationInput, UsageOutcome } from '../connection-permissions/usage.js';
import type { UseCheck } from '../connection-permissions/types.js';
import type { DelegatedPrincipal } from '../oauth-server/delegated-principal.js';
import type { PrivateLinkContext, PrivateLinkProblem } from './private-links.js';
import type { RecordGuard } from '../database/record-guard.js';
import type { FunctionCard, OutcomeVerdict } from './types.js';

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
  /** Ação confirmada: os registros que a pessoa conferiu. Se mudarem antes de a rota gravar, ela não grava (F7-FIX-K4). */
  guard?: RecordGuard | undefined;
  /** Quem conta os itens é a ficha (`card.countItems`). Quem chama só pode dizer que são mais. */
  items?: number | undefined;
}

/** `aconteceu`, `nao_aconteceu`, `em_andamento` ou `incerto`. Só `nao_aconteceu` permite pedir de novo, com outro número. */
export type DispatchOutcome = OperationState;

export interface DispatchResult {
  status: number;
  /** Só em ação: o que houve com ESTA operação, mesmo que `status` seja uma recusa. */
  outcome?: DispatchOutcome;
  /** Só em ação que respondeu bem: o que a ficha leu na resposta inteira, mesmo que ela não possa ser entregue. */
  verdict?: OutcomeVerdict;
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
  FUNCTION_OPERATION_RUNNING: [409, 'Esta operação ainda está em andamento. Espere o resultado antes de pedir de novo.'],
  FUNCTION_OPERATION_CLOSED: [409, 'Esta operação já terminou sem fazer nada. Para tentar de novo, use outro número.'],
  FUNCTION_KEY_REUSED: [409, 'Este número de operação já foi usado com outro pedido. Para um pedido novo, use outro número.'],
  FUNCTION_NEEDS_SCREEN: [409, 'Esta consulta precisa preparar dados que ainda não existem. Abra a tela do DZ23 uma vez e peça de novo.'],
  FUNCTION_ACCESS_UNAVAILABLE: [503, 'Não foi possível conferir o acesso agora. Tente de novo em instantes.'],
  FUNCTION_BUSY: [429, 'Há pedidos demais em andamento. Espere um terminar e tente de novo.'],
  FUNCTION_CANCELED: [499, 'O pedido foi cancelado.'],
  FUNCTION_TIMEOUT: [504, 'A resposta demorou demais.'],
  FUNCTION_UNFINISHED: [502, 'A função não terminou.'],
} as const satisfies Record<string, readonly [number, string]>;
export type DispatchFailureCode = keyof typeof FAILURES;

/** O despacho não chegou a uma resposta da tela. Recusa da própria tela NÃO é erro: volta em `status` e `data`. */
export class DispatchError extends Error {
  readonly statusCode: number;
  readonly expose = true;
  /** O que está gravado para a operação. Vale mais que o código do erro. Em consulta é sempre `nao_aconteceu`. */
  readonly outcome: DispatchOutcome;
  /** O motivo da conexão (`conexao_pausada`, `limite_do_dia`…). */
  readonly reason: string | undefined;

  constructor(readonly code: DispatchFailureCode, detail: { message?: string; reason?: string | undefined; outcome?: DispatchOutcome; cause?: unknown } = {}) {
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
  /** `items`: quantos a ação mexeu de verdade. */
  settle(connection: ConnectionRef, operationId: string, outcome: UsageOutcome, items?: number): Promise<void>;
  /** O que está gravado para a operação; `null` = nunca foi reservada. */
  state(connection: ConnectionRef, operationId: string): Promise<OperationState | null>;
  /** Consulta: conta as linhas e marca o texto de fora ANTES de a resposta sair (F7-K4, T7 e T9). `false` = passou do teto do dia. */
  read?(connection: ConnectionRef, read: { rows: number; source: string | null }): Promise<boolean>;
}

export interface DispatchFile { tenantId: string; companyId: string; name: string; type: string; body: Buffer }
/** Guarda o arquivo por pouco tempo e devolve o link assinado. */
export type DispatchFileStore = (file: DispatchFile) => Promise<{ link: string; expiresInSeconds: number }>;

export interface FunctionDispatcherOptions {
  /** `(key) => app.getFunctionCatalog().get(key)`. */
  cardOf(key: string): FunctionCard | undefined;
  inventory?: Readonly<Record<string, RouteAccessDecision>>;
  /** Rota de ação → onde vai a chave de repetição. Só teste troca. */
  keyedRoutes?: Readonly<Record<string, string>>;
  usage?: DispatchUsagePort;
  storeFile?: DispatchFileStore;
  timeoutMs?: number;
  maxRows?: number;
  maxBytes?: number;
  /** Funções rodando ao mesmo tempo, neste processo. */
  maxPerConnection?: number;
  maxPerCompany?: number;
  /** Rota que nunca termina não segura a vaga para sempre (SEG2-4). */
  maxHoldMs?: number;
}

export interface FunctionDispatcher { dispatch(request: DispatchRequest): Promise<DispatchResult> }

/** Quem decide é o perfil da pessoa. Rota que decide por papel, da plataforma, interna, pública ou de chave não é despachada. */
const DISPATCHABLE_KINDS: ReadonlySet<string> = new Set(['profile', 'member']);
/** Nem com ficha: entrada na conta, sessão, senha, token, chave, aviso para outro sistema, conexão e plataforma. */
const BLOCKED_SEGMENTS = /\/(?:auth|oauth|integration-oauth|sessions?|passwords?|passkeys?|totp|otp|tokens?|credentials?|api-keys?|developer|webhooks?|connections|platform|internal|public|claims|invitations|mcp)(?:\/|$)/u;
/**
 * Ação que só a pessoa faz, na tela, mesmo que alguém erre a marcação da ficha (SEG-K3-6). O teste confere que toda rota que o catálogo marca
 * como "tela" cai aqui.
 */
const BLOCKED_ACTIONS: readonly RegExp[] = [
  // Acesso, conta, certificado, regra de aprovação, operador e aparelho do caixa.
  /\/(?:access|users|members|membership|certificates?|integration-connections|billing|modules|(?:nfce-)?csc|approval-rule|approval-policies|operators|devices|tef)(?:\/|$)/u,
  // Aprovar, e o que muda o destino de um pagamento.
  /\/(?:approve|accept-divergence|execute)$/u,
  / \/api\/(?:finance\/payment-batches|purchases\/orders)\/:\w+\/(?:reject|send|items\/:\w+\/(?:resolve|cancel-scheduled))$/u,
  // Ligar banco, canal, loja ou outro serviço. Atualizar o extrato de um banco já ligado pode.
  / \/api\/finance\/bank-connections(?!\/:\w+\/sync$)(?:\/|$)/u,
  / \/api\/(?:whatsapp\/(?:evolution|meta)|integrations\/providers|marketplaces\/stores(?:$|\/:\w+\/activate$))/u,
  /^(?:POST|DELETE) \/api\/companies(?:\/|$)/u,
  // O que manda nas próprias IAs, e a parte técnica do sistema.
  / \/api\/(?:agent-tool-[\w-]+|agents\/:\w+\/tools|sofia\/extractions|inbox\/(?:channels|outbox)|automation\/events|observability|demo-data|admin[\w-]*)(?:\/|$)/u,
];
const ROUTE = /^(GET|POST|PUT|PATCH|DELETE) (\/api(?:\/(?::\w+|[\w.-]+))+)$/u;

/** Por que esta ficha não pode ser despachada; `null` = pode. */
export function dispatchProblem(
  card: Pick<FunctionCard, 'route' | 'risk' | 'exception' | 'retry'>, inventory: Readonly<Record<string, RouteAccessDecision>> = ROUTE_ACCESS_INVENTORY,
  keyedRoutes: Readonly<Record<string, string>> = KEYED_ROUTES,
): string | null {
  const [, method, path = ''] = ROUTE.exec(card.route) ?? [];
  if (!method) return 'rota fora do padrão.';
  const decision = Object.hasOwn(inventory, card.route) ? inventory[card.route] : undefined;
  if (!decision) return 'rota sem decisão de acesso no inventário.';
  // Dado da própria pessoa (self): ela pode perguntar; mudar é só na tela.
  if (!DISPATCHABLE_KINDS.has(decision.kind) && !(decision.kind === 'self' && isRead(card))) return `quem decide o acesso da rota não é o perfil (${decision.kind}).`;
  if (BLOCKED_SEGMENTS.test(path)) return 'rota de sessão, senha, token, chave, webhook, conexão ou plataforma.';
  if (card.risk === 'tela' || card.exception !== undefined) return 'só termina com a pessoa na tela.';
  if (isRead(card)) return method === 'GET' || method === 'POST' ? null : 'consulta em rota que altera.';
  if (BLOCKED_ACTIONS.some((pattern) => pattern.test(card.route))) return 'rota de administração ou de aprovação.';
  const field = Object.hasOwn(keyedRoutes, card.route) ? keyedRoutes[card.route] : undefined;
  return field !== undefined && card.retry.kind === 'chave' && card.retry.field === field ? null : 'a rota não provou que usa a chave de repetição.';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Um pedaço do caminho: sem barra, sem código, sem controle. `.` e `..` sobem de pasta. */
const PATH_VALUE = /^(?!\.{1,2}$)[^\p{C}/\\%?#]{1,200}$/u;
const PAUSED_ON_THE_WAY = 'A ação terminou, mas a conexão foi pausada ou desligada enquanto ela rodava. Confira no DZ23.';

const OPERATION_EXISTS = 'Já existe uma operação com este número: vale o resultado dela. Para um pedido novo, use outro número.';
const SHORT_LINK = 'Os links de arquivo desta resposta valem no máximo 5 minutos.';

const invalid = (detail: string): DispatchError => new DispatchError('FUNCTION_INPUT_INVALID', { message: `${FAILURES.FUNCTION_INPUT_INVALID[1]} ${detail}` });

interface Answer { status: number; headers: Record<string, unknown>; body: Buffer; /** Consulta: o que ela tentou gravar. */ blocked?: readonly string[] }
export interface ScreenCall { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; url: string; headers: Record<string, string>; payload?: string }

export function createFunctionDispatcher(app: FastifyInstance, options: FunctionDispatcherOptions): FunctionDispatcher {
  const { inventory = ROUTE_ACCESS_INVENTORY, keyedRoutes = KEYED_ROUTES, maxPerConnection = 10, maxPerCompany = 40, maxHoldMs = 5 * 60_000, timeoutMs = 30_000, maxRows = 100, maxBytes = 256 * 1024 } = options;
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

  const settle = async (connection: ConnectionRef, card: FunctionCard, operationId: string, outcome: UsageOutcome, items?: number): Promise<void> => {
    try {
      await usage.settle(connection, operationId, outcome, items);
    } catch (error) {
      // A rota já respondeu: o resultado verdadeiro vale mais. A primeira vez sem resultado gravado continua contando. Numa repetição que deu
      // certo depois de outra dizer que não, o gasto fica de fora até alguém gravar de novo: por isso o erro vai para o registro.
      app.log.error({ event: 'function_dispatch_settle_failed', functionKey: card.key, operationId, outcome, err: error }, 'o resultado da ação não foi gravado no limite da conexão');
    }
  };

  const callScreen = (call: ScreenCall, card: FunctionCard, principal: DispatchPrincipal, connection: ConnectionRef, gate: Promise<string | undefined>, operationId?: string, guard?: RecordGuard): Promise<Answer> => {
    const address = addressOf(connection.connectionId);
    const { method, path, url, headers, payload } = call;
    const identity = { tenantId: connection.tenantId, companyId: connection.companyId, userId: principal.actor.id, connectionId: principal.grantId, clientId: principal.clientId, tokenId: principal.tokenId, scopes: principal.scopes, resource: principal.resource, expiresAt: principal.expiresAt };
    return withDispatchTicket({ functionKey: card.key, method, path, url, address, gate, operationId, guard, identity }, async () => {
      const answer = await app.inject({ method, url, headers, remoteAddress: address, ...(payload === undefined ? {} : { payload }) });
      const refused = guardedStatus(guard, answer.statusCode);
      if (refused) return { status: refused.status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(refused.body)) };
      return { status: answer.statusCode, headers: answer.headers, body: answer.rawPayload };
    });
  };

  const readScreen: typeof callScreen = (call, card, ...rest) => runReadOnly(AUDITED_READS.has(card.route) ? 'trilha' : 'estrito', async (report) => ({ ...await callScreen(call, card, ...rest), blocked: report.blocked }));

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

  /** Uma vaga por função em curso. Consulta abandonada continua no banco: a vaga só volta quando a rota termina de verdade (SEG-K3-9). */
  const running = new Map<string, number>();
  const enter = ({ tenantId, companyId, connectionId }: ConnectionRef, functionKey: string): (() => void) => {
    const places = [[`conexao:${connectionId}`, maxPerConnection], [`empresa:${tenantId}:${companyId}`, maxPerCompany]] as const;
    if (places.some(([place, max]) => (running.get(place) ?? 0) >= max)) throw new DispatchError('FUNCTION_BUSY');
    const move = (by: number) => { for (const [place] of places) { const count = (running.get(place) ?? 0) + by; if (count > 0) running.set(place, count); else running.delete(place); } };
    move(1);
    let inside = true;
    const leave = () => { if (inside) { inside = false; clearTimeout(timer); move(-1); } };
    const timer = setTimeout(() => {
      app.log.warn({ event: 'function_dispatch_place_expired', functionKey, connectionId }, 'a função não terminou no prazo máximo; a vaga dela foi liberada');
      leave();
    }, maxHoldMs);
    timer.unref();
    return leave;
  };

  /** Ações em curso neste processo: antes de a reserva valer, só ele sabe que a operação já começou. */
  const acting = new Map<string, number>();

  /** O que está gravado para a operação, lido agora. Não conseguir ler nunca vira "não aconteceu". */
  const stateOf = async (connection: ConnectionRef, operationId: string, place: string): Promise<{ stored: OperationState | null; outcome: DispatchOutcome }> => {
    const others = () => (acting.get(place) ?? 0) > 1;
    const before = others();
    try {
      const stored = await usage.state(connection, operationId);
      return { stored, outcome: stored ?? (before || others() ? 'em_andamento' : 'nao_aconteceu') };
    } catch (error) {
      app.log.error({ event: 'function_dispatch_state_unavailable', operationId, connectionId: connection.connectionId, err: error }, 'não foi possível ler o resultado gravado da operação');
      return { stored: null, outcome: 'incerto' };
    }
  };

  const dispatch = async (request: DispatchRequest): Promise<DispatchResult> => {
    const { principal, card, idempotencyKey = '' } = request;
    const { tenantId, companyId } = principal.membershipContext;
    if (isRead(card) || !companyId || !UUID.test(idempotencyKey)) return attempt(request);

    const connection: ConnectionRef = { tenantId, companyId, connectionId: principal.grantId, tokenScopes: principal.scopes };
    const place = `${tenantId}:${companyId}:${principal.grantId}:${idempotencyKey.toLowerCase()}`;
    acting.set(place, (acting.get(place) ?? 0) + 1);
    try {
      const result = await attempt(request);
      return { ...result, outcome: result.status < 400 ? 'aconteceu' : (await stateOf(connection, idempotencyKey, place)).outcome };
    } catch (cause) {
      const failure = cause instanceof DispatchError ? cause : new DispatchError('FUNCTION_UNFINISHED', { cause });
      const { stored, outcome } = await stateOf(connection, idempotencyKey, place);
      // Entrada errada num número já usado: a pessoa precisa saber do campo E que a operação já existe (FIX-SEG-3, B5).
      const message = stored !== null && failure.code === 'FUNCTION_INPUT_INVALID' ? `${failure.message} ${OPERATION_EXISTS}` : failure.message;
      throw new DispatchError(failure.code, { message, reason: failure.reason, outcome, cause: failure.cause ?? failure });
    } finally {
      const left = acting.get(place)! - 1;
      if (left > 0) acting.set(place, left); else acting.delete(place);
    }
  };

  const attempt = async (request: DispatchRequest): Promise<DispatchResult> => {
    const { principal, card, signal } = request;
    if (options.cardOf(card.key) !== card || dispatchProblem(card, inventory, keyedRoutes) !== null) throw new DispatchError('FUNCTION_NOT_DISPATCHABLE');
    const { tenantId, companyId } = principal.membershipContext;
    if (!companyId) throw new DispatchError('FUNCTION_NOT_DISPATCHABLE');
    const connection: ConnectionRef = { tenantId, companyId, connectionId: principal.grantId, tokenScopes: principal.scopes };
    if (signal.aborted) throw new DispatchError('FUNCTION_CANCELED');
    const leave = enter(connection, card.key);
    let screen: Promise<Answer> | undefined;
    try {
      return await recordDownloads(async (downloads) => {
        const result = await perform(request, connection, (work) => { screen = work; return work; });
        const problems: PrivateLinkProblem[] = [];
        const source = fileSourceOf(card.route, request.input);
        const data = withPrivateLinks(result.data, downloads, () => ({
          tenantId, companyId, userId: principal.actor.id, connectionId: principal.grantId, scopes: [...principal.scopes], functionKey: card.key, ...(source === undefined ? {} : { source }),
          baseUrl: app.config.get('API_PUBLIC_URL'), secret: app.config.get('JWT_SECRET'), now: new Date(), storage: storagePlace(app),
        }), (problem) => { problems.push(problem); });
        // A causa é a função que devolveu o endereço (FIX-SEG-3, M2): o registro diz qual, nunca o endereço.
        if (problems.includes('endereco_direto')) app.log.error({ event: 'function_dispatch_direct_address_removed', functionKey: card.key, count: problems.filter((problem) => problem === 'endereco_direto').length }, 'a resposta trazia endereço direto do armazenamento; ele foi retirado');
        if (problems.includes('chave_direta')) app.log.error({ event: 'function_dispatch_storage_key_removed', functionKey: card.key, count: problems.filter((problem) => problem === 'chave_direta').length }, 'a resposta trazia a chave de um arquivo no armazenamento; ela foi retirada');
        if (problems.includes('link_grande')) app.log.error({ event: 'function_dispatch_link_too_long', functionKey: card.key }, 'o link do arquivo não coube no limite; saiu um aviso no lugar');
        return { ...result, data, ...(problems.includes('prazo_menor') ? { notice: [result.notice, SHORT_LINK].filter(Boolean).join(' ') } : {}) };
      });
    } finally {
      if (screen) void screen.then(leave, leave);
      else leave();
    }
  };

  const perform = async ({ principal, card, input, idempotencyKey, signal, before, items, guard }: DispatchRequest, connection: ConnectionRef, track: (work: Promise<Answer>) => Promise<Answer>): Promise<DispatchResult> => {
    const read = isRead(card);
    if (!read && !UUID.test(idempotencyKey ?? '')) throw new DispatchError('FUNCTION_KEY_REQUIRED');
    const call = read ? screenCall(card, input, undefined) : actionCall(card, input, idempotencyKey!);
    const gate = allowed(connection, card).then((answer) => { assertAllowed(answer); return answer.status === 'ok' ? answer.connectionName : undefined; });
    // Quem espera por ela é a rota ou a linha seguinte; se o pedido for cancelado antes, a recusa não fica solta.
    gate.catch(() => undefined);

    if (read) {
      const answer = await within(track(readScreen(call, card, principal, connection, gate)), signal, timeoutMs);
      await gate;
      if (answer.blocked && answer.blocked.length > 0) {
        app.log.error({ event: 'function_dispatch_read_tried_to_write', functionKey: card.key, status: answer.status, statements: answer.blocked }, 'uma consulta tentou gravar; o banco recusou');
        if (answer.status >= 500) throw new DispatchError('FUNCTION_NEEDS_SCREEN');
      }
      // Pausada enquanto a consulta rodava: o que ela leu não sai.
      assertAllowed(await allowed(connection, card));
      const result = await present(answer, card, connection);
      if (answer.status < 400) await countRead(connection, card, input, answer, result);
      return result;
    }

    await gate;
    const operationId = idempotencyKey!;
    const planned = countOf(card, input, before, items);
    const replayed = await reserve({ ...connection, operationId, card, amountCents: amountOf(card, input, before), items: planned, requestHash: hashOf(call) });
    if (signal.aborted) {
      if (!replayed) await settle(connection, card, operationId, 'falhou');
      throw new DispatchError('FUNCTION_CANCELED');
    }
    let answer: Answer;
    try {
      answer = await within(track(callScreen(call, card, principal, connection, gate, operationId, guard)), signal, timeoutMs);
    } catch (error) {
      // Desistiu antes de qualquer gravação ou saída: a rota que ficou para trás já não grava nem fala com ninguém, e o limite volta uma vez.
      const nothing = guard?.abandon() === true;
      if (!replayed) await settle(connection, card, operationId, nothing ? 'falhou' : 'incerta');
      if (nothing && error instanceof DispatchError) throw new DispatchError(error.code, { message: `${error.message} Nada foi feito. Prepare de novo.`, cause: error });
      throw error;
    }
    const outcome: UsageOutcome = answer.status < 400 ? 'concluida' : answer.status < 500 && answer.status !== 408 ? 'falhou' : 'incerta';
    // Repetição: a primeira vez já disse o que aconteceu. Só a confirmação de que deu certo acrescenta algo.
    const touched = outcome === 'concluida' ? touchedBy(card, answer, planned) : planned;
    if (!replayed || outcome === 'concluida') await settle(connection, card, operationId, outcome, touched);
    if (touched > planned) app.log.warn({ event: 'function_dispatch_more_items_than_planned', functionKey: card.key, operationId, planned, touched }, 'a ação mexeu em mais itens do que a ficha previa');
    const verdict = answer.status < 400 ? { verdict: verdictOf(card, bodyOf(answer)) } : {};
    // Pausar não desfaz o que já aconteceu, mas a conexão pausada não recebe mais nada.
    const still = await allowed(connection, card).catch(() => null);
    if (still === null || still.status === 'recusado') return { ...verdict, status: answer.status, data: null, foreignText: false, notice: answer.status < 400 ? PAUSED_ON_THE_WAY : 'A conexão foi pausada ou desligada. Confira no DZ23.' };
    const result = { ...await countAnswer(connection, card, input, await present(answer, card, connection)), ...verdict };
    if (touched <= planned) return result;
    return { ...result, notice: [`A ação mexeu em ${touched} itens, e o previsto era ${planned}. O limite do dia contou ${touched}.`, result.notice].filter(Boolean).join(' ') };
  };

  /**
   * F7-FIX-K4 (T7 e T9): a resposta da ação também é leitura. A ação já aconteceu, então isto nunca vira erro: sem contar, ou acima do teto, a
   * conexão recebe só que terminou.
   */
  const countAnswer = async (connection: ConnectionRef, card: FunctionCard, input: unknown, result: DispatchResult): Promise<DispatchResult> => {
    if (!usage.read || result.status >= 400) return result;
    const hide = (notice: string): DispatchResult => ({ ...result, data: null, foreignText: false, notice });
    try {
      if (await usage.read(connection, { rows: rowsIn(result.data), source: answerSource(card, input) })) return result;
      return hide('A ação terminou, mas esta conexão já leu o máximo de linhas de hoje. Veja o resultado no DZ23.');
    } catch (error) {
      app.log.error({ event: 'function_dispatch_answer_not_counted', functionKey: card.key, connectionId: connection.connectionId, err: error }, 'a resposta da ação não foi registrada como leitura; ela não saiu');
      return hide('A ação terminou, mas não deu para entregar a resposta. Veja o resultado no DZ23.');
    }
  };

  /** Sem conseguir registrar, a resposta não sai: a trava do texto de fora não pode depender de sorte. */
  const countRead = async (connection: ConnectionRef, card: FunctionCard, input: unknown, answer: Answer, result: DispatchResult): Promise<void> => {
    if (!usage.read) return;
    const file = isRecord(result.data) && isRecord(result.data.arquivo) && result.data.arquivo.tamanho === answer.body.length;
    // Planilha em texto conta por linha; arquivo que não dá para contar (PDF, Excel), uma linha por KB.
    const text = /^text\//iu.test(String(answer.headers['content-type'] ?? ''));
    const rows = file ? Math.max(1, text ? answer.body.toString('latin1').replace(/\n$/u, '').split('\n').length : Math.ceil(answer.body.length / 1024)) : rowsIn(result.data);
    let inside: boolean;
    try {
      inside = await usage.read(connection, { rows, source: foreignSource(card, input) });
    } catch (cause) {
      app.log.error({ event: 'function_dispatch_read_not_counted', functionKey: card.key, connectionId: connection.connectionId, err: cause }, 'a leitura da conexão não foi registrada; a resposta não saiu');
      throw new DispatchError('FUNCTION_ACCESS_UNAVAILABLE', { cause });
    }
    if (!inside) throw new DispatchError('FUNCTION_CONNECTION_REFUSED', { message: 'Esta conexão já leu o máximo de linhas de hoje. Use a tela do DZ23 ou espere até amanhã.', reason: 'leituras_do_dia' });
  };

  const reserve = async (request: ReservationInput): Promise<boolean> => {
    let answer: Reservation;
    try {
      answer = await usage.reserve(request);
    } catch (cause) {
      const code = cause instanceof ConnectionUsageError ? RESERVE_FAILURES[cause.code] : undefined;
      if (code) throw new DispatchError(code, { cause });
      app.log.error({ event: 'function_dispatch_reserve_failed', functionKey: request.card.key, operationId: request.operationId, err: cause }, 'não foi possível reservar o limite da conexão');
      throw new DispatchError('FUNCTION_ACCESS_UNAVAILABLE', { cause });
    }
    assertAllowed(answer);
    return answer.status === 'ok' && answer.replayed;
  };

  return { dispatch };
}

const RESERVE_FAILURES: Partial<Record<ConnectionUsageError['code'], DispatchFailureCode>> = {
  CONNECTION_USAGE_CONFLICT: 'FUNCTION_KEY_REUSED', CONNECTION_USAGE_CLOSED: 'FUNCTION_OPERATION_CLOSED', CONNECTION_USAGE_RUNNING: 'FUNCTION_OPERATION_RUNNING',
};

function assertAllowed(answer: UseCheck | Reservation): void {
  if (answer.status === 'recusado') throw new DispatchError('FUNCTION_CONNECTION_REFUSED', { message: answer.message, reason: answer.reason });
  if (answer.status === 'precisa_toque') throw new DispatchError('FUNCTION_NEEDS_TOUCH', { message: answer.message, reason: answer.reason });
}

/** Por onde o nosso armazenamento responde. Processo sem armazenamento (teste) não tem o que reconhecer. */
function storagePlace(app: FastifyInstance): PrivateLinkContext['storage'] {
  if (!app.hasDecorator('storage')) return undefined;
  const { bucket, signedUrlEndpoint, endpoint, internalUrl } = app.storage.getConfig();
  return { bucket, endpoints: [signedUrlEndpoint, endpoint, internalUrl] };
}

/** O pedido da tela, só com o que a ficha declara. O método e o molde vêm da ficha; a IA só preenche valores. */
export function screenCall(card: FunctionCard, input: unknown, operationId: string | undefined): ScreenCall {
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
  const filters = card.input.query ? toContractSchema(card.input.query) : undefined;
  for (const [name, value] of Object.entries(fieldsOf(input.query, namesOf(card.input.query)))) {
    if (Array.isArray(value) && !fieldIsList(filters, name)) throw invalid(`O campo ${name} aceita um valor só.`);
    for (const item of [value].flat()) {
      if (item === undefined || item === null) continue;
      if (typeof item === 'object') throw invalid(`Confira o campo ${name}.`);
      search.append(name, String(item));
    }
  }

  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'dz23-funcao' };
  let body = input.body;
  if (body !== undefined) {
    if (!card.input.body) throw invalid('Esta função não recebe corpo.');
    const names = namesOf(card.input.body);
    if (names.length === 0) throw invalid('A função não descreve os campos do corpo. Use a tela do DZ23.');
    body = fieldsOf(body, names);
  }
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
  const found = known.get(schema) ?? fieldNamesOf(toContractSchema(schema));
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

/** O pedido inteiro, como a rota vai receber. A mesma operação com outro conteúdo não é repetição. */
function hashOf({ method, url, headers, payload }: ScreenCall): string {
  return createHash('sha256').update(JSON.stringify([method, url, headers['idempotency-key'] ?? null, payload ?? null])).digest('hex');
}

/** O valor vem da ficha, com o registro relido. Ficha que não sabe dizer: `null`, e a pessoa confirma na tela. */
export function amountOf(card: FunctionCard, input: unknown, before: unknown): number | 'sem_valor' | null {
  if (card.amountCents === 'sem_valor') return 'sem_valor';
  try {
    const cents = card.amountCents?.(input, before);
    return cents !== undefined && Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
  } catch {
    return null;
  }
}

/** O pedido de uma ação. O preparo também o monta: o que o despacho recusaria não chega a ser oferecido à pessoa. */
export function actionCall(card: FunctionCard, input: unknown, operationId: string): ScreenCall {
  const call = screenCall(card, input, operationId);
  if (card.countItems === 'um' && hasLongList(input, -1)) throw invalid('Esta função mexe em um registro por vez: não envie lista.');
  return call;
}

/** Ficha que não sabe contar não vira "um item": a pessoa confirma na tela. */
export function countOf(card: FunctionCard, input: unknown, before: unknown, atLeast = 1): number {
  let count: number | undefined;
  try {
    count = card.countItems === 'um' ? 1 : card.countItems?.(input, before);
  } catch { /* cai na recusa abaixo */ }
  if (count === undefined || !Number.isSafeInteger(count) || count < 0) {
    const { message, reason } = needsTouch('itens_demais');
    throw new DispatchError('FUNCTION_NEEDS_TOUCH', { message, reason });
  }
  return Math.max(1, count, atLeast);
}

/** O que uma resposta 2xx quer dizer. Ficha que falha ao ler a resposta não vira "deu certo". */
export function verdictOf(card: Pick<FunctionCard, 'outcome'>, body: unknown): OutcomeVerdict {
  if (!card.outcome?.answered) return 'aconteceu';
  try { return card.outcome.answered(isRecord(body) && 'data' in body ? body.data : body); } catch { return 'incerto'; }
}

function bodyOf({ body }: Answer): unknown {
  try { return body.length === 0 ? null : JSON.parse(body.toString('utf8')); } catch { return null; }
}

/** O número real de itens, pela resposta da rota. Só aumenta a conta: menos itens que o previsto não devolve limite. */
function touchedBy(card: FunctionCard, answer: Answer, planned: number): number {
  let count: number;
  try {
    const text = answer.body.toString('utf8');
    const body: unknown = text === '' ? null : JSON.parse(text);
    const list = isRecord(body) && Array.isArray(body.data) ? body.data.length : 1;
    count = card.resultItems ? card.resultItems(body) : list;
  } catch {
    // Resposta que não é JSON (arquivo): a conta da resposta só faz falta quando a ficha diz que sabe tirá-la dali.
    count = card.resultItems ? Number.NaN : 1;
  }
  // A ficha não soube ler a resposta: vale o máximo que ela declara.
  return Math.max(planned, Number.isSafeInteger(count) && count >= 0 ? count : card.maxItems ?? planned);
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

export function databaseUsage(app: FastifyInstance): Required<DispatchUsagePort> {
  const scopeOf = ({ tenantId, companyId }: ConnectionRef) => ({ tenantId, companyId });
  return {
    check: (connection, card) => app.database.withTenantScope(scopeOf(connection), (tx) => checkConnection(tx, connection, card)),
    reserve: (input) => app.database.withTenantScope(scopeOf(input), (tx) => reserveUsage(tx, input)),
    settle: async (connection, operationId, outcome, items) => { await app.database.withTenantScope(scopeOf(connection), (tx) => settleUsage(tx, { ...scopeOf(connection), operationId, outcome, ...(items === undefined ? {} : { items }) })); },
    state: (connection, operationId) => app.database.withTenantScope(scopeOf(connection), (tx) => readOperationState(tx, { ...scopeOf(connection), connectionId: connection.connectionId, operationId })),
    read: (connection, read) => recordRead((work) => app.database.withTenantScope(scopeOf(connection), work), connection, read),
  };
}
