/**
 * F7-K4 (REQ-F7-052, 075 e 077; adendo da DEC-70, §6): preparar. Lê o registro como a pessoa o vê agora, monta a prévia e guarda o pedido por
 * 10 minutos. Nada muda na empresa.
 *
 * A prévia é refeita na confirmação por este mesmo código (`OperationDrafts.build`): o que a pessoa leu e o que o servidor executa saem do mesmo
 * lugar, e qualquer diferença muda o `previewHash`.
 */
import { randomUUID } from 'node:crypto';

import { ROUTE_ACCESS_INVENTORY } from '../access-control/route-access-inventory.js';
import { profileReaches, profileReachesEveryRecord } from '../access-control/route-check-mode.js';
import { canonicalJson, sha256 } from '../agent-executions/action-preview.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { isCompanyStopped, readCompanySettings, readConnection, readDayUsage } from '../connection-permissions/connection-permissions.repository.js';
import { limitReason, usageOf } from '../connection-permissions/policy.js';
import { needsTouch } from '../connection-permissions/types.js';
import { checkConnection, databaseNow } from '../connection-permissions/usage.js';
import { businessDateOf } from '../../../shared/src/business-date.js';
import { PUBLIC_SCOPE_KEYS } from '../../../shared/src/public-scopes.js';
import { runReadOnly } from '../database/read-only.js';
import { MAX_LINKED, RecordGuard, RecordSourceError, TooManyLinkedError, isRecordRef, readRecords } from '../database/record-guard.js';
import { describeFields, fieldProblems, isReadVersion, paramsOf, readNames, sentFields, unmeasuredField } from './action-fields.js';
import { AUDITED_READS } from './audited-reads.js';
import { CardIncidents } from './card-incidents.js';
import { TooManyPendingError, isOpen } from './connection-operation.repository.js';
import { DispatchError, actionCall, amountOf, countOf, createFunctionDispatcher, databaseUsage, dispatchProblem, screenCall } from './dispatcher.js';
import { outsideGuarantee } from './external-effects.js';
import { GUARD_TOUCH, cleanText, guardReason, inputProblem, quoted, recipientsHaveRecord } from './external-text-guard.js';
import { fingerprintOf } from './fingerprint.js';
import { isRecord } from './json-schema.js';
import { OperationError, messageIn } from './outcome.service.js';
import { isRead } from './registry.js';
import { likenessTo, normalizedInput } from './same-request.js';

import type { FastifyInstance } from 'fastify';
import type { ZodType } from 'zod';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { RouteAccessDecision } from '../access-control/route-access-inventory.js';
import type { TouchReason, UseCheck } from '../connection-permissions/types.js';
import type { ConnectionRef } from '../connection-permissions/usage.js';
import type { ConnectionScope } from '../connection-permissions/types.js';
import type { RecordRef, RecordVersion } from '../database/record-guard.js';
import type { ConnectionOperation, ConnectionOperationRepository, OperationPreview, SameOperation, SameQuery } from './connection-operation.repository.js';
import type { DispatchPrincipal, FunctionDispatcher } from './dispatcher.js';
import type { GuardTouchReason } from './external-text-guard.js';
import type { FunctionCard } from './types.js';

export interface OperationCaller {
  /** O número do envio que trouxe o pedido: preparar e confirmar no mesmo envio são recusados (T4). */
  requestId: string;
  signal?: AbortSignal | undefined;
}

/** Quem pede e com que acesso lê: a conexão, ou a pessoa com a sessão dela. */
export interface OperationActor {
  connection: ConnectionRef;
  userId: string;
  accessNow(): Promise<EffectiveAccess>;
  /** Uma rota de consulta, com as barreiras da tela. */
  read(card: FunctionCard, use: 'previa' | 'resultado', source: ReadSource, input: unknown): Promise<{ status: number; body: unknown }>;
}
export interface ReadSource { route: string; query?: ZodType | undefined; body?: ZodType | undefined }

export interface OperationSources {
  cardOf(key: string): FunctionCard | undefined;
  inventory?: Readonly<Record<string, RouteAccessDecision>> | undefined;
  /** Rota de ação → onde vai a chave de repetição. Só teste troca. */
  keyedRoutes?: Readonly<Record<string, string>> | undefined;
}

/** A pessoa na tela, com a sessão que ela já tem. */
export interface OperationPerson { tenantId: string; companyId: string; userId: string; access: EffectiveAccess; authorization: string; address: string; recentSession: boolean; requestId: string }

export type AnyTouchReason = TouchReason | GuardTouchReason;

export interface Draft {
  before: unknown;
  /** A entrada da IA com o que o servidor preenche do registro. É o que vai para a rota. */
  input: unknown;
  payloadHash: string;
  preview: OperationPreview;
  previewHash: string;
  fingerprint: string;
  touch: AnyTouchReason | null;
  /** Os registros conferidos, na versão lida ANTES da prévia. A execução só vale sobre eles. */
  records: RecordVersion[];
  /** O pedido igual, ou parecido, que o resumo avisa, e como procurá-lo de novo. */
  same: SameOperation | undefined;
  query: SameQuery;
}

const ONLY_ON_SCREEN = 'Esta função só pode ser usada na tela do DZ23.';
const isGuardReason = (reason: string): reason is GuardTouchReason => Object.hasOwn(GUARD_TOUCH, reason);
export const touchMessage = (reason: string | null): string | undefined => (reason === null ? undefined : isGuardReason(reason) ? GUARD_TOUCH[reason] : needsTouch(reason as TouchReason).message);

export const connectionOf = ({ membershipContext, grantId, scopes }: DispatchPrincipal): ConnectionRef => {
  const { tenantId, companyId } = membershipContext;
  if (!companyId) throw new OperationError('OPERATION_CONNECTION_REFUSED');
  return { tenantId, companyId, connectionId: grantId, tokenScopes: scopes };
};

/** A prévia de um pedido, com os dados de agora. */
export class OperationDrafts {
  private readonly reader: FunctionDispatcher;
  private readonly inventory: Readonly<Record<string, RouteAccessDecision>>;
  /** A ficha de consulta derivada de cada ação, e a ação de cada uma. */
  private readonly readers = new WeakMap<FunctionCard, Map<string, FunctionCard>>();
  private readonly actionOf = new Map<string, { card: FunctionCard; action: FunctionCard }>();
  private readonly described = new WeakMap<FunctionCard, readonly string[]>();
  private readonly incidents: CardIncidents;

  constructor(private readonly app: FastifyInstance, private readonly repository: ConnectionOperationRepository, private readonly sources: OperationSources) {
    this.incidents = new CardIncidents(app);
    this.inventory = sources.inventory ?? ROUTE_ACCESS_INVENTORY;
    const usage = databaseUsage(app);
    this.reader = createFunctionDispatcher(app, {
      cardOf: (key) => this.actionOf.get(key)?.card, inventory: this.inventory, maxRows: 10_000, maxBytes: 8 * 1024 * 1024,
      usage: {
        reserve: usage.reserve, settle: usage.settle, state: usage.state,
        // A prévia e a consulta do resultado são leituras da conexão como as outras (T7 e T9).
        ...(usage.read ? { read: usage.read } : {}),
        // Quem libera a leitura da prévia é a AÇÃO estar ligada; só na tela também tem prévia.
        check: async (connection, card) => {
          const answer = await usage.check(connection, this.actionOf.get(card.key)!.action);
          return answer.status === 'precisa_toque' ? { status: 'ok' } : answer;
        },
      },
    });
  }

  /** O caminho novo só atende o que está no catálogo, é ação e pode mesmo ser feito por ali (ou na tela). */
  actionCard(key: string): FunctionCard {
    const card = this.sources.cardOf(key);
    if (!card) throw new OperationError('OPERATION_FUNCTION_UNKNOWN');
    if (isRead(card)) throw new OperationError('OPERATION_NOT_ACTION');
    if (!card.preview || !card.describe || (card.risk !== 'tela' && card.exception === undefined && dispatchProblem(card, this.inventory, this.sources.keyedRoutes) !== null)) throw new OperationError('OPERATION_FUNCTION_UNKNOWN', { message: ONLY_ON_SCREEN });
    this.assertDescribed(card);
    return card;
  }

  /** Ficha que deixa um campo da rota fora da vista da pessoa não é usada, venha de onde vier. */
  private assertDescribed(card: FunctionCard): void {
    const problems = this.described.get(card) ?? fieldProblems(card);
    this.described.set(card, problems);
    if (problems.length === 0) return;
    this.app.log.error({ event: 'connection_operation_card_incomplete', functionKey: card.key, problems }, 'a ficha não mostra tudo o que a ação aceita; ela foi recusada');
    throw new OperationError('OPERATION_FUNCTION_UNKNOWN', { message: ONLY_ON_SCREEN });
  }

  /** A ficha está errada, e só rodando se viu. A pessoa usa a tela; quem cuida do sistema vê o registro. */
  private broken(card: FunctionCard, problem: string, cause?: unknown): OperationError {
    this.app.log.error({ event: 'connection_operation_card_wrong', functionKey: card.key, problem, ...(cause === undefined ? {} : { err: cause }) }, 'a ficha diz o que não é verdade; a ação foi recusada');
    return new OperationError('OPERATION_FUNCTION_UNKNOWN', { message: ONLY_ON_SCREEN });
  }

  /**
   * O que a pessoa conferiu é o que a rota tem de encontrar, e só isso ela pode mudar. `reported`: espera a ficha errada ficar registrada, para que o
   * pedido seguinte, em qualquer processo, já não a encontre.
   */
  guardOf(card: FunctionCard, { id, tenantId, companyId }: ConnectionScope & { id: string }, { records }: Draft): { guard: RecordGuard; reported: () => Promise<void> } {
    let saving = Promise.resolve();
    const guard = new RecordGuard({ tenantId, companyId }, records, {
      untilWrite: card.releaseAfterWrite !== undefined, sendsOut: card.sendsOut !== undefined, outside: outsideGuarantee(card.route), links: card.alsoUpdates ?? [], claim: () => this.repository.leave({ tenantId, companyId }, id),
      onProblem: (problem, detail) => { saving = saving.then(() => this.incidents.report({ tenantId, companyId }, card, problem, detail, id)); },
    });
    return { guard, reported: () => saving };
  }
  /** A conexão pode esta função agora? Recusa vira erro com o motivo; `precisa_toque` volta. */
  async assertConnection(connection: ConnectionRef, card: FunctionCard): Promise<Exclude<UseCheck, { status: 'recusado' }>> {
    const answer = await this.app.database.withTenantScope(connection, (tx) => checkConnection(tx, connection, card));
    if (answer.status === 'recusado') throw new OperationError('OPERATION_CONNECTION_REFUSED', { message: answer.message, details: { motivo: answer.reason } });
    return answer;
  }

  /** O pedido como fica guardado: sem a chave de repetição, que é do servidor. */
  payloadOf(card: FunctionCard, input: unknown): Record<string, unknown> {
    if (!isRecord(input)) throw new OperationError('OPERATION_INPUT_INVALID', { message: 'Envie um objeto com os campos da função.' });
    const unknown = Object.keys(input).find((name) => !['params', 'query', 'body'].includes(name));
    if (unknown !== undefined) throw new OperationError('OPERATION_INPUT_INVALID', { message: `Campo desconhecido: ${cleanText(unknown, 40)}.` });
    if (Buffer.byteLength(canonicalJson(input)) > 256 * 1024) throw new OperationError('OPERATION_INPUT_INVALID', { message: 'O pedido é grande demais.' });
    const problem = inputProblem(card, input);
    if (problem) throw new OperationError('OPERATION_INPUT_INVALID', { message: problem });
    if (card.retry.kind !== 'chave' || !isRecord(input.body)) return { ...input };
    const { [card.retry.field]: _key, ...body } = input.body;
    return { ...input, body };
  }

  payloadHash(card: FunctionCard, payload: unknown): string {
    return sha256(canonicalJson({ v: 2, functionKey: card.key, input: isRecord(payload) ? normalizedInput(card, payload) : payload }));
  }

  /** Como achar o pedido igual. Dinheiro e quem está de fora não esquecem: a dúvida deles não perde a força com o tempo (F7-FIX-K4E). */
  queryOf(card: FunctionCard, payload: Record<string, unknown>): SameQuery {
    return { functionKey: card.key, payloadHash: this.payloadHash(card, payload), likeness: likenessTo(card, payload), expires: card.amountCents === 'sem_valor' && card.sendsOut === undefined && card.exception !== 'dinheiro' };
  }

  /** Lê em nome da conexão: a pessoa, o perfil e a conexão são conferidos em cada leitura. */
  byConnection(principal: DispatchPrincipal, signal: AbortSignal): OperationActor {
    const connection = connectionOf(principal);
    return {
      connection, userId: principal.actor.id,
      accessNow: async () => {
        const found = await this.app.oauthServer.principals.personNow({ tenantId: connection.tenantId, companyId: connection.companyId, userId: principal.actor.id, scopes: principal.scopes, expiresAt: principal.expiresAt, connectionId: connection.connectionId }, { companyUnits: async () => [] });
        if (!found.ok) throw new OperationError('OPERATION_CONNECTION_REFUSED');
        return found.person.access;
      },
      read: async (action, use, source, input) => {
        const { status, data } = await this.reader.dispatch({ principal, card: this.readerOf(action, use, source), input, signal });
        return { status, body: data };
      },
    };
  }

  /** Lê com a sessão da pessoa, como a tela faria. O banco também fica somente leitura. */
  bySession(person: OperationPerson, connectionId: string): OperationActor {
    const { tenantId, companyId, userId, access, authorization, address } = person;
    return {
      connection: { tenantId, companyId, connectionId, tokenScopes: PUBLIC_SCOPE_KEYS }, userId,
      accessNow: async () => access,
      read: async (action, use, source, input) => {
        const { method, url, headers, payload } = screenCall(this.readerOf(action, use, source), input, undefined);
        const answer = await runReadOnly(AUDITED_READS.has(source.route) ? 'trilha' : 'estrito', () => this.app.inject({ method, url, headers: { ...headers, authorization }, remoteAddress: address, ...(payload === undefined ? {} : { payload }) }));
        return { status: answer.statusCode, body: answer.body === '' ? null : JSON.parse(answer.body) as unknown };
      },
    };
  }

  private readerOf(action: FunctionCard, use: string, { route, query, body }: ReadSource): FunctionCard {
    const mine = this.readers.get(action) ?? new Map<string, FunctionCard>();
    this.readers.set(action, mine);
    const known = mine.get(use);
    if (known) return known;
    const { exception: _exception, preview: _preview, describe: _describe, outcome: _outcome, noBody: _noBody, ...rest } = action;
    const card: FunctionCard = { ...rest, key: `${action.key}_${use}`, route: route as FunctionCard['route'], risk: 'leitura', input: { ...(query ? { query } : {}), ...(body ? { body } : {}) } };
    mine.set(use, card);
    this.actionOf.set(card.key, { card, action });
    return card;
  }

  private async before(actor: OperationActor, card: FunctionCard, payload: Record<string, unknown>): Promise<unknown> {
    const { preview } = card;
    if (!preview || preview.kind === 'entrada') return null;
    const asked = preview.input ? preview.input(payload) : { ...(payload.params === undefined ? {} : { params: payload.params }) };
    const { status, body } = await actor.read(card, 'previa', preview, asked);
    if (status >= 400) throw new OperationError('OPERATION_PREVIEW_REFUSED', { statusCode: status < 500 ? status : 503, message: status < 500 ? messageIn(body) ?? undefined : undefined, details: { codigo: isRecord(body) && isRecord(body.error) ? body.error.code : null } });
    return isRecord(body) && 'data' in body ? body.data : body;
  }

  /** O perfil da pessoa alcança a rota? Quem decide de verdade é a rota, na execução; aqui é para recusar cedo. */
  async assertProfile(actor: OperationActor, card: FunctionCard): Promise<void> {
    const decision = this.inventory[card.route];
    const access = await actor.accessNow();
    if (decision && !profileReaches(card.route, decision, actor.userId, access)) throw new OperationError('OPERATION_ACCESS_DENIED');
  }

  /**
   * Antes de devolver um resumo ou um resultado guardado: a pessoa ainda alcança ISTO? Perfil com recorte ("basta uma", "só os seus", conta, centro
   * de custo) não se decide de fora: a rota da prévia é lida de novo, com o acesso de agora. `false` = não deu para saber, e o conteúdo não sai.
   */
  async seesContent(actor: OperationActor, card: FunctionCard, operation: ConnectionOperation): Promise<boolean> {
    await this.assertProfile(actor, card);
    const { preview } = card;
    const decisions = [this.inventory[card.route], ...(!preview || preview.kind === 'entrada' ? [] : [this.inventory[preview.route]])];
    const everyRecord = async (): Promise<boolean> => { const access = await actor.accessNow(); return decisions.every((decision) => profileReachesEveryRecord(decision, actor.userId, access)); };
    // O conteúdo já foi apagado: não há entrada para perguntar de qual registro era. Sobrou o valor: para quem não pediu, só com alcance em todos.
    if (operation.purged) return operation.requestedBy === actor.userId || everyRecord();
    if (!preview || !isRecord(operation.input) || await everyRecord()) return true;
    // Sem rota de prévia não há a quem perguntar. Enquanto espera, o pedido só diz o que a própria pessoa enviou; depois, traz a resposta da rota.
    if (preview.kind === 'entrada') return operation.status === 'pending_approval';
    try {
      await this.before(actor, card, operation.input);
      return true;
    } catch (error) {
      if (error instanceof OperationError && [401, 403, 404].includes(error.statusCode)) throw new OperationError('OPERATION_ACCESS_DENIED', { cause: error });
      this.app.log.warn({ event: 'connection_operation_content_hidden', operationId: operation.id, functionKey: card.key, err: error }, 'não deu para conferir se a pessoa ainda alcança o registro; o conteúdo do pedido não saiu');
      return false;
    }
  }

  /** Os registros que a ficha diz mudar. Vazio só para quem escreveu que não muda nenhum. */
  private refsOf(card: FunctionCard, payload: Record<string, unknown>): RecordRef[] {
    if (!card.records) return [];
    let refs: unknown;
    try { refs = card.records(payload); } catch (error) { throw this.broken(card, 'records quebrou com uma entrada válida', error); }
    if (!Array.isArray(refs) || refs.length === 0 || !refs.every(isRecordRef)) throw this.broken(card, 'records não disse nenhum registro, ou disse um código ou uma tabela que não existe');
    const found = new Set(refs.map(({ id }) => id.toLowerCase()));
    const params = isRecord(payload.params) ? payload.params : {};
    // O endereço da rota diz qual registro ela muda: a ficha que fala de outro protege o registro errado.
    const names = paramsOf(card.route);
    if (names.length > 0 && !names.some((name) => found.has(String(params[name]).toLowerCase()))) throw this.broken(card, 'records não fala do registro do endereço da rota');
    return refs;
  }

  private filled(card: FunctionCard, payload: Record<string, unknown>, before: unknown): Record<string, unknown> {
    const added = card.fromBefore?.(payload, before);
    // Campo do servidor que a IA mandou e o servidor não trocou: ninguém o veria no resumo.
    const forged = Object.keys(isRecord(payload.body) ? payload.body : {}).find((name) => card.fields?.[name] === 'servidor' && !(added !== undefined && Object.hasOwn(added, name)));
    if (forged !== undefined) throw new OperationError('OPERATION_INPUT_INVALID', { message: `O campo ${cleanText(forged, 40)} é preenchido pelo DZ23: não o envie.` });
    // Sem a versão, a rota gravaria por cima do que outra pessoa salvou (PEND-179).
    const unread = Object.keys(card.fields ?? {}).find((name) => isReadVersion(name) && (added?.[name] === undefined || added[name] === null || added[name] === ''));
    if (unread !== undefined) throw this.broken(card, `fromBefore não trouxe da prévia o campo ${unread}`);
    return added === undefined ? payload : { ...payload, body: { ...(isRecord(payload.body) ? payload.body : {}), ...added } };
  }

  /** O mesmo esquema que a rota da tela confere, com a chave que o servidor vai pôr. `early`: sem cobrar o que o servidor ainda vai preencher. */
  private assertInput(card: FunctionCard, input: Record<string, unknown>, operationId: string, early = false): void {
    const inBody = card.retry.kind === 'chave' && !/^idempotency-key$/iu.test(card.retry.field) ? { [card.retry.field]: operationId } : {};
    for (const part of ['params', 'query', 'body'] as const) {
      const schema = card.input[part];
      const value = part === 'body' && schema ? { ...(isRecord(input.body) ? input.body : {}), ...inBody } : input[part];
      if (!schema) {
        if (part === 'body' && value !== undefined) throw new OperationError('OPERATION_INPUT_INVALID', { message: 'Esta função não recebe corpo.' });
        continue;
      }
      const parsed = schema.safeParse(value ?? {});
      const wrong = parsed.success ? [] : parsed.error.issues.filter(({ path }) => !(early && part === 'body' && card.fields?.[String(path[0])] === 'servidor'));
      if (wrong.length > 0) {
        const issues = wrong.slice(0, 10).map(({ path, message }) => ({ campo: cleanText(path.join('.'), 80), problema: cleanText(message, 200) }));
        throw new OperationError('OPERATION_INPUT_INVALID', { message: `Os dados enviados não servem para esta função. ${issues.map(({ campo, problema }) => (campo ? `${campo}: ${problema}` : problema)).join(' ')}`.slice(0, 500), details: { campos: issues } });
      }
    }
  }

  /** `id`: o número do pedido entra na conta do `previewHash`, então a prévia de um não confirma outro. */
  async build(actor: OperationActor, card: FunctionCard, payload: Record<string, unknown>, id: string): Promise<Draft> {
    const { connection } = actor;
    await this.assertProfile(actor, card);
    // Entrada errada é recusada antes de qualquer leitura.
    this.assertInput(card, payload, id, true);
    const refs = this.refsOf(card, payload);
    // Lidos antes da prévia: o que mudar daqui em diante, a execução percebe.
    const records = await this.app.database.withTenantScope(connection, async (tx) => {
      if (await this.incidents.isOff(tx, connection, card)) throw new OperationError('OPERATION_FUNCTION_UNKNOWN', { message: ONLY_ON_SCREEN });
      return readRecords(tx, connection, refs, card.alsoUpdates);
    }).catch((error: unknown) => {
      if (error instanceof TooManyLinkedError) throw new OperationError('OPERATION_INPUT_INVALID', { message: `Esta ação mexe em mais de ${MAX_LINKED} registros ligados. Faça na tela do DZ23.`, cause: error });
      throw error instanceof RecordSourceError ? this.broken(card, 'records ou alsoUpdates fala de uma tabela ou de uma coluna que não serve para conferir', error) : error;
    });
    const missing = records.some(({ version }) => version === null);
    if (missing && (!card.preview || card.preview.kind === 'entrada')) throw new OperationError('OPERATION_INPUT_INVALID', { message: 'Registro não encontrado. Confira o código enviado.' });
    let before: unknown;
    try {
      before = await this.before(actor, card, payload);
    } catch (error) {
      if (!(error instanceof DispatchError)) throw error;
      throw new OperationError(error.code === 'FUNCTION_CONNECTION_REFUSED' ? 'OPERATION_CONNECTION_REFUSED' : error.code === 'FUNCTION_INPUT_INVALID' ? 'OPERATION_INPUT_INVALID' : 'OPERATION_PREVIEW_REFUSED', { message: error.message, statusCode: error.statusCode, details: error.reason ? { motivo: error.reason } : {}, cause: error });
    }
    // A prévia achou o registro, e a ficha não: ela aponta para a tabela errada, e a trava não protegeria nada.
    if (missing) throw this.broken(card, 'records aponta para um registro que não existe, e a prévia leu outro');
    const input = this.filled(card, payload, before);
    this.assertInput(card, input, id);
    try {
      actionCall(card, input, id);
    } catch (error) {
      throw error instanceof DispatchError ? new OperationError('OPERATION_INPUT_INVALID', { message: error.message, cause: error }) : error;
    }

    const { sent, undeclared } = sentFields(card, input);
    if (undeclared !== undefined) throw new OperationError('OPERATION_INPUT_INVALID', { message: `Campo desconhecido: ${cleanText(undeclared, 80)}.` });
    const unmeasured = unmeasuredField(card, input, sent, (changed) => amountOf(card, changed, before));
    if (unmeasured !== undefined) {
      this.app.log.error({ event: 'connection_operation_amount_incomplete', functionKey: card.key, field: unmeasured }, 'a conta do valor da ficha ignora um campo enviado; a ação foi recusada');
      throw new OperationError('OPERATION_FUNCTION_UNKNOWN', { message: ONLY_ON_SCREEN });
    }

    const told = card.describe!(input, before);
    const amount = amountOf(card, input, before);
    const amountCents = amount === 'sem_valor' ? null : amount;
    // O valor da ficha e o do resumo saem do mesmo registro. Se não batem, a ficha está errada: melhor não oferecer.
    if (told.amountCents !== undefined && told.amountCents !== amountCents) throw new Error(`FUNCTION_AMOUNT_MISMATCH: ${card.key}`);
    const recipients = card.recipients?.(input, before) ?? [];
    if (!recipientsHaveRecord(recipients)) throw new OperationError('OPERATION_INPUT_INVALID', { message: 'O destinatário precisa ter cadastro no DZ23.' });

    const query = this.queryOf(card, payload);
    const { payloadHash } = query;
    const same = await this.repository.lastSame(connection, query, id);
    const { warning, limit, names } = await this.app.database.withTenantScope(connection, async (tx) => {
      const zone = await readCompanyTimeZone(tx, connection);
      const state = await readConnection(tx, connection, connection.connectionId, false);
      if (!state) throw new OperationError('OPERATION_CONNECTION_REFUSED');
      let reason: AnyTouchReason | null = card.risk === 'tela' || card.exception !== undefined ? 'sempre_na_tela' : null;
      try {
        const usage = usageOf(card, amount, countOf(card, input, before));
        const day = businessDateOf(await databaseNow(tx), zone);
        reason ??= limitReason(usage, await readDayUsage(tx, connection, connection.connectionId, day), state.limits, (await readCompanySettings(tx, connection, false)).dayCents);
      } catch (error) {
        if (!(error instanceof DispatchError)) throw error;
        reason ??= 'itens_demais';
      }
      reason ??= await guardReason(tx, connection, { card, input, before, recipients, records });
      if (same !== undefined && isOpen(same)) reason ??= 'pedido_igual';
      return { limit: reason, warning: warningOf(same, zone), names: await readNames(tx, connection, sent) };
    });
    const details = describeFields(sent, names);
    if (details === null) throw new OperationError('OPERATION_INPUT_INVALID', { message: 'O pedido tem dados demais para a pessoa conferir num resumo. Faça na tela do DZ23, ou divida em pedidos menores.' });

    // O que a rota faz além do registro principal é dito aqui, e não pode ser cortado por uma ficha que escreveu efeitos demais.
    const beyond = [...(card.alsoUpdates ?? []).map(({ why }) => `Também muda: ${why}`), ...(card.sendsOut === undefined ? [] : [`Sai do DZ23: ${card.sendsOut}`])];
    const preview: OperationPreview = {
      summary: `${cleanText(`${warning}${told.summary}`, 400)}${details === '' ? '' : ` Dados enviados: ${details}.`}`, amountCents, effects: [...told.effects.slice(0, 20 - beyond.length), ...beyond].map((effect) => cleanText(effect, 300)), reversible: told.reversible,
      undoNote: told.undoNote === undefined ? null : cleanText(told.undoNote, 300), recipients: recipients.slice(0, 50).map(({ name, channel }) => `${quoted(name)} (${channel})`),
    };
    const fingerprint = fingerprintOf(before);
    return { before, input, payloadHash, preview, fingerprint, records, same, query, touch: limit, previewHash: this.hash({ id, connectionId: connection.connectionId, functionKey: card.key, payloadHash, fingerprint, preview }) };
  }

  hash(parts: { id: string; connectionId: string; functionKey: string; payloadHash: string; fingerprint: string; preview: OperationPreview }): string {
    return sha256(canonicalJson({ v: 2, ...parts }));
  }

  /** As ações automáticas da empresa estão desligadas, ou a conexão parou? Lido na transação que começa a execução. */
  async assertStillOpen(tx: Parameters<Parameters<FastifyInstance['database']['withTenantScope']>[1]>[0], connection: ConnectionRef, card: FunctionCard): Promise<void> {
    if (await this.incidents.isOff(tx, connection, card)) throw new OperationError('OPERATION_FUNCTION_UNKNOWN', { message: ONLY_ON_SCREEN });
    const answer = await checkConnection(tx, connection, card);
    if (answer.status === 'recusado' || await isCompanyStopped(tx, connection)) {
      throw new OperationError('OPERATION_CONNECTION_REFUSED', answer.status === 'recusado' ? { message: answer.message, details: { motivo: answer.reason } } : {});
    }
  }
}

/** O começo do resumo quando já existe um pedido igual ou parecido. */
function warningOf(same: SameOperation | undefined, timeZone: string): string {
  if (same === undefined) return '';
  const time = same.at.toLocaleTimeString('pt-BR', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false });
  if (same.state === 'concluido') return `Atenção: ${same.likeness} ao que foi feito às ${time}. `;
  const day = same.at.toLocaleDateString('pt-BR', { timeZone, day: '2-digit', month: '2-digit' });
  return `Atenção: um pedido ${same.likeness} de ${day} às ${time} ${same.state !== 'em_andamento' ? 'ficou sem resposta, e não se sabe se aconteceu' : 'ainda está em andamento'}. `;
}

const KEY = /^[A-Za-z0-9._-]{8,128}$/u;

export class PrepareService {
  constructor(private readonly drafts: OperationDrafts, private readonly repository: ConnectionOperationRepository) {}

  async prepare(principal: DispatchPrincipal, key: string, input: unknown, idempotencyKey: string, { requestId, signal = new AbortController().signal }: OperationCaller): Promise<{ operation: ConnectionOperation; /** A pessoa ainda alcança o conteúdo dele. */ visible: boolean }> {
    const connection = connectionOf(principal);
    const card = this.drafts.actionCard(key);
    if (!KEY.test(idempotencyKey)) throw new OperationError('OPERATION_KEY_INVALID');
    await this.drafts.assertConnection(connection, card);
    const payload = this.drafts.payloadOf(card, input);
    const stored = `conexao:${connection.connectionId}:${idempotencyKey}`;
    const same = (operation: ConnectionOperation): ConnectionOperation => {
      if (operation.functionKey !== key || operation.requestedBy !== principal.actor.id || operation.payloadHash !== this.drafts.payloadHash(card, payload)) throw new OperationError('OPERATION_KEY_REUSED');
      return operation;
    };
    const actor = this.drafts.byConnection(principal, signal);
    const known = await this.repository.findByKey(connection, stored);
    // Repetir a chave devolve o pedido guardado: vale o acesso de agora, como nas outras portas.
    if (known) return { operation: same(known), visible: await this.drafts.seesContent(actor, card, known) };

    const id = randomUUID();
    const { preview, previewHash, payloadHash, fingerprint, touch } = await this.drafts.build(actor, card, payload, id);
    const operation = same(await this.repository.insert({
      ...connection, id, functionKey: key, requestedBy: principal.actor.id, requestId, idempotencyKey: stored, payloadHash, input: payload, previewHash, preview, fingerprint, touchReason: touch,
    }, { action: 'connection.operation.prepare', outcome: 'success', actorId: principal.actor.id, requestId }).catch((error: unknown) => { throw error instanceof TooManyPendingError ? new OperationError('OPERATION_TOO_MANY_PENDING', { cause: error }) : error; }));
    return { operation, visible: true };
  }
}
