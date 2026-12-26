/**
 * F7-K4 (REQ-F7-058, 075, 076 e 077; adendo da DEC-70, §6 e §6.1): confirmar e executar, uma vez só.
 *
 *   achar o pedido (mesma pessoa, empresa e conexão; senão, não encontrado) → a conexão pode agora → resumo, valor e código exatos → já
 *   terminou: devolve o resultado gravado → venceu, ou veio no mesmo envio do preparo: recusa → refaz a prévia com os dados de agora: mudou,
 *   o pedido morre e volta um novo → passou de um limite ou de uma trava: vai para a tela → `start` (uma ganha) → a rota da tela → resultado.
 *
 * Quem perde a corrida não executa: espera e devolve o resultado de quem ganhou. Depois de `start` ninguém repete: queda, tempo esgotado e 5xx
 * viram `uncertain`, e dali só se consulta. O limite é do despacho (K3), que reserva e acerta; o toque na tela não gasta limite.
 */
import { randomUUID } from 'node:crypto';

import { runWithAuditOrigin } from '../audit-trail/audit-origin.js';
import { readConnection } from '../connection-permissions/connection-permissions.repository.js';
import { readOperationState } from '../connection-permissions/usage.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { guardedStatus } from '../database/record-guard.js';
import { ConnectionOperationRepository, NO_FACTS } from './connection-operation.repository.js';
import { DispatchError, actionCall, createFunctionDispatcher, databaseUsage, fit, verdictOf } from './dispatcher.js';
import { answerSource, quoted, rowsIn } from './external-text-guard.js';
import { isRecord } from './json-schema.js';
import { OperationError, changesBetween, emptyOutput, messageIn, viewOf } from './outcome.service.js';
import { OperationDrafts, PrepareService, connectionOf, touchMessage } from './prepare.service.js';
import { withoutAddresses } from './private-links.js';
import { screenOf } from './search.js';

import type { FastifyInstance } from 'fastify';
import type { ConnectionScope } from '../connection-permissions/types.js';
import type { ConnectionOperation, ListCursor, NewOperation, OperationEvent, OperationList, OperationOutput, ScreenFacts } from './connection-operation.repository.js';
import type { DispatchPrincipal, FunctionDispatcher } from './dispatcher.js';
import type { OperationScreenView, OperationView } from './outcome.service.js';
import type { Draft, OperationActor, OperationCaller, OperationPerson, OperationSources } from './prepare.service.js';
import type { FunctionCard, OutcomeVerdict } from './types.js';

/** O que a pessoa leu, devolvido letra por letra. */
export interface Confirmation { pedido: string; resumo: string; valorCents: number | null; previewHash: string }

export interface ConnectionOperationsOptions extends OperationSources {
  /** Quanto a segunda confirmação espera pela primeira. */
  waitMs?: number;
  /** Tempo da rota. Só teste troca. */
  timeoutMs?: number;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const POLL_MS = 200;
/** Quantos pedidos da lista são conferidos, um a um, em cada consulta. */
const MAX_LISTED = 100;
type Finished = { to: 'completed' | 'failed' | 'uncertain'; output: OperationOutput; errorCode?: string | undefined };

/** As quatro portas do plano (preparar, confirmar, andamento e cancelar) e as quatro da tela. */
export class ConnectionOperations {
  private readonly repository: ConnectionOperationRepository;
  private readonly drafts: OperationDrafts;
  private readonly preparing: PrepareService;
  private readonly dispatcher: FunctionDispatcher;

  constructor(private readonly app: FastifyInstance, private readonly options: ConnectionOperationsOptions) {
    this.repository = new ConnectionOperationRepository(app.database, app.config.get('JWT_SECRET'));
    this.drafts = new OperationDrafts(app, this.repository, options);
    this.preparing = new PrepareService(this.drafts, this.repository);
    this.dispatcher = createFunctionDispatcher(app, {
      cardOf: options.cardOf, ...(options.inventory ? { inventory: options.inventory } : {}), ...(options.keyedRoutes ? { keyedRoutes: options.keyedRoutes } : {}), ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  }

  async prepare(principal: DispatchPrincipal, key: string, input: unknown, idempotencyKey: string, caller: OperationCaller): Promise<OperationView> {
    const { operation, visible } = await this.preparing.prepare(principal, key, input, idempotencyKey, caller);
    return this.view(operation, !visible);
  }

  async confirm(principal: DispatchPrincipal, confirmation: Confirmation, { requestId, signal = new AbortController().signal }: OperationCaller): Promise<OperationView> {
    const { operation, card } = await this.own(principal, confirmation.pedido);
    const actor = this.drafts.byConnection(principal, signal);
    return this.settle(operation, confirmation, { actor, card }, async (current) => {
      if (current.needsScreen) return this.view(current, !await this.drafts.seesContent(actor, card, current));
      if (current.requestId === requestId) throw new OperationError('OPERATION_SAME_REQUEST');
      const draft = await this.drafts.build(actor, card, current.input as Record<string, unknown>, current.id);
      if (draft.previewHash !== current.previewHash) return this.changed(actor, card, current, draft, requestId);
      const event = this.event(principal.actor.id, requestId);
      if (draft.touch !== null) {
        await this.repository.sendToScreen(current, 'pending_approval', draft.touch, { ...event('needs_screen', 'rejected'), errorCode: 'OPERATION_NEEDS_SCREEN' });
        return undefined;
      }
      if (!await this.repository.start(current, event('confirm', 'success'), (tx) => this.drafts.assertStillOpen(tx, actor.connection, card), { same: draft.same, query: draft.query })) return undefined;
      return this.run(principal, card, current, draft, event);
    });
  }

  async status(principal: DispatchPrincipal, id: string): Promise<OperationView> {
    const { operation, card } = await this.own(principal, id);
    const actor = this.drafts.byConnection(principal, new AbortController().signal);
    const visible = await this.drafts.seesContent(actor, card, operation);
    return this.view(await this.reconcile(operation, card, actor, this.event(principal.actor.id, `consulta-${randomUUID()}`)), !visible);
  }

  async cancel(principal: DispatchPrincipal, id: string, { requestId }: OperationCaller): Promise<OperationView> {
    const { operation, card } = await this.own(principal, id);
    const actor = this.drafts.byConnection(principal, new AbortController().signal);
    // Desistir de um pedido que espera é sempre livre. Ver um que já terminou, não.
    if (operation.status !== 'pending_approval') return this.view(operation, !await this.drafts.seesContent(actor, card, operation));
    await this.repository.close(operation, operation.expired ? 'expired' : 'cancelled', this.event(principal.actor.id, requestId)(operation.expired ? 'expire' : 'cancel', 'success'));
    // Já desistiu. Se não der para conferir o acesso, só o conteúdo fica de fora.
    const visible = await this.drafts.seesContent(actor, card, operation).catch(() => false);
    return this.view(await this.again(operation), !visible);
  }

  /* -------------------------------------------------------------- a pessoa na tela do DZ23 */

  /** A pessoa que pediu, na mesma empresa. O pedido sem resultado, ou que alguém já resolveu, também quem alcança a ação. Para todas as outras ele não existe. */
  async show(person: OperationPerson, id: string): Promise<OperationScreenView> {
    const { operation, card, actor, visible } = await this.reachable(person, id);
    const current = card ? await this.reconcile(operation, card, actor, this.event(person.userId, person.requestId)) : operation;
    const view = await this.onScreen(person, current, card, visible);
    if (card && visible && view.situacao === 'precisa_toque' && current.touchReason === 'pedido_igual') {
      const same = await this.repository.lastSame(current, this.drafts.queryOf(card, current.input as Record<string, unknown>), current.id);
      if (same?.state === 'incerto') view.pedidoEmDuvida = same.id;
    }
    return view;
  }

  /**
   * F7-FIX-K4F: o que esta pessoa pode resolver, ou o que já foi resolvido, sem nada dos outros. Nada é consultado fora daqui: abrir o pedido é que confere.
   * `proxima` continua do último pedido examinado, mostrado ou não: uma página curta, ou vazia, não esconde as seguintes (F7-FIX-K4G).
   */
  async list(person: OperationPerson, which: OperationList, limit: number, after?: string): Promise<OperationPage> {
    const reaches = async (key: string): Promise<boolean> => {
      const card = this.options.cardOf(key);
      return card !== undefined && this.drafts.assertProfile(this.drafts.bySession(person, ''), card).then(() => true, (error: unknown) => { if (error instanceof OperationError) return false; throw error; });
    };
    const rows = await this.repository.list(person, which, person.userId, reaches, MAX_LISTED, after === undefined ? undefined : cursorIn(after));
    const itens: OperationScreenView[] = [];
    let last: ListCursor | undefined;
    for (const row of rows) {
      if (itens.length === limit) return { itens, haMais: true, proxima: cursorOut(last!) };
      last = row;
      const found = await this.reachable(person, row.id).catch((error: unknown) => { if (error instanceof OperationError && error.code === 'OPERATION_NOT_FOUND') return undefined; throw error; });
      if (!found || (which === 'duvida' && !isDoubtful(found.operation))) continue;
      itens.push(await this.onScreen(person, found.operation, found.card, found.visible));
    }
    return rows.length === MAX_LISTED ? { itens, haMais: true, proxima: cursorOut(last!) } : { itens, haMais: false, proxima: null };
  }

  private async onScreen(person: OperationPerson, operation: ConnectionOperation, card: FunctionCard | undefined, visible: boolean): Promise<OperationScreenView> {
    const { startedAt, runningUntil, effectAt, answered }: ScreenFacts = (await this.repository.screenFacts(operation, [operation.id])).get(operation.id) ?? NO_FACTS;
    return {
      ...this.view(operation, !visible, true), conexao: await this.nameOf(person, operation.connectionId), quando: startedAt?.toISOString() ?? null,
      conferir: card && visible && isDoubtful(operation) ? { deFora: card.sendsOut ?? null, tela: screenOf({ route: card.route, area: card.area, group: card.groups[0]! }) } : null,
      naoAconteceuApos: runningUntil?.toISOString() ?? null, efeitoGravadoEm: effectAt?.toISOString() ?? null,
      conferencia: answered && { quando: answered.at.toISOString(), quem: answered.by, aconteceu: answered.happened },
    };
  }

  /**
   * F7-FIX-K4E: uma pessoa conferiu por fora e diz o que houve com o pedido sem resultado. A prova que o servidor ainda conseguir vale mais do que ela; nada
   * é executado, e o limite que o pedido gastou não volta. Fica na trilha quem disse, e o motivo no próprio pedido. A conexão não tem esta porta.
   * F7-FIX-K4F: "não aconteceu" libera um pedido igual, então só vale depois que a ação não pode mais estar rodando.
   * F7-FIX-K4G: e nunca com a gravação da ação na trilha. Depois da resposta, a ação que ainda estivesse viva encontra o pedido fechado e desfaz tudo.
   */
  async resolve(person: OperationPerson, id: string, { aconteceu, motivo }: { aconteceu: boolean; motivo: string }): Promise<OperationScreenView> {
    const { operation, card, actor, visible } = await this.reachable(person, id);
    if (!card || !visible) throw new OperationError('OPERATION_ACCESS_DENIED');
    const event = this.event(person.userId, person.requestId);
    const current = await this.reconcile(operation, card, actor, event);
    if (!isDoubtful(current)) {
      if (isDoubtful(operation)) return this.onScreen(person, current, card, visible);
      throw new OperationError('OPERATION_NOT_IN_DOUBT');
    }
    const message = `Uma pessoa conferiu e disse que ${aconteceu ? 'aconteceu' : 'não aconteceu'}. Motivo: ${quoted(motivo, 500)}.`;
    const said = event(aconteceu ? 'resolve_done' : 'resolve_not_done', 'success', aconteceu ? undefined : 'OPERATION_UNFINISHED');
    const saved = await this.repository.resolve(current, aconteceu, { ...(current.output ?? emptyOutput(null)), message, byPerson: true }, said);
    if (saved instanceof Date) {
      throw new OperationError('OPERATION_STILL_RUNNING', {
        message: `A ação ainda pode estar rodando. "Não aconteceu" só é aceito depois das ${await this.clockOf(person, saved)}. Confira de novo depois dessa hora.`, details: { liberaEm: saved.toISOString() },
      });
    }
    if (saved === 'ocupado') throw new OperationError('OPERATION_STILL_RUNNING', { message: 'A ação está gravando agora. Espere alguns segundos e confira de novo.' });
    if (saved === 'efeito') throw new OperationError('OPERATION_EFFECT_RECORDED');
    if (saved !== 'gravada') throw new OperationError('OPERATION_NOT_IN_DOUBT');
    return this.onScreen(person, await this.again(current), card, visible);
  }

  /** A hora como a empresa lê. */
  private clockOf({ tenantId, companyId }: OperationPerson, at: Date): Promise<string> {
    return this.app.database.withTenantScope({ tenantId, companyId }, async (tx) => at.toLocaleTimeString('pt-BR', { timeZone: await readCompanyTimeZone(tx, { tenantId, companyId }), hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  }

  private async reachable(person: OperationPerson, id: string): Promise<{ operation: ConnectionOperation; card: FunctionCard | undefined; actor: OperationActor; visible: boolean }> {
    const operation = await this.find(person, id, () => true);
    if (operation.requestedBy !== person.userId && !isDoubtful(operation) && !(await this.repository.screenFacts(operation, [id])).get(operation.id)?.answered) throw new OperationError('OPERATION_NOT_FOUND');
    const card = this.options.cardOf(operation.functionKey);
    const actor = this.drafts.bySession(person, operation.connectionId);
    const mine = operation.requestedBy === person.userId;
    // Função que saiu do catálogo: não há por onde conferir o acesso.
    const visible = card !== undefined && await this.drafts.seesContent(actor, card, operation).catch((error: unknown) => {
      if (mine || !(error instanceof OperationError)) throw error;
      return false;
    });
    if (!mine && !visible) throw new OperationError('OPERATION_NOT_FOUND');
    return { operation, card, actor, visible };
  }

  /** O toque. A rota roda com a sessão da pessoa, e não gasta o limite da conexão. */
  async touch(person: OperationPerson, confirmation: Confirmation): Promise<OperationView> {
    const operation = await this.find(person, confirmation.pedido, (found) => found.requestedBy === person.userId);
    const card = this.drafts.actionCard(operation.functionKey);
    const actor = this.drafts.bySession(person, operation.connectionId);
    const event = this.event(person.userId, person.requestId);
    return this.settle(operation, confirmation, { actor, card }, async (current) => {
      await this.drafts.assertConnection(actor.connection, card);
      if (card.exception === 'acesso' && !person.recentSession) throw new OperationError('OPERATION_SESSION_NOT_RECENT');
      const draft = await this.drafts.build(actor, card, current.input as Record<string, unknown>, current.id);
      if (draft.previewHash !== current.previewHash) return this.changed(actor, card, current, draft, person.requestId);
      const clientName = await this.nameOf(person, current.connectionId);
      // Montado antes de marcar o início: um erro aqui não pode deixar o pedido "em andamento" sem nada ter rodado.
      const { method, url, headers, payload } = actionCall(card, draft.input, current.id);
      if (!await this.repository.start(current, event('touch', 'success'), (tx) => this.drafts.assertStillOpen(tx, actor.connection, card), { approvedBy: person.userId, same: draft.same, query: draft.query })) return undefined;

      let answer: { status: number; body: unknown };
      const { guard, reported } = this.drafts.guardOf(card, current, draft);
      try {
        answer = await runWithAuditOrigin(async (mark) => {
          mark({ connectionId: current.connectionId, clientName, functionKey: card.key, operationId: current.id }, guard);
          const response = await this.app.inject({ method, url, headers: { ...headers, authorization: person.authorization }, remoteAddress: person.address, ...(payload === undefined ? {} : { payload }) });
          return guardedStatus(guard, response.statusCode) ?? { status: response.statusCode, body: jsonOf(response.body) };
        });
      } catch (error) {
        this.app.log.error({ event: 'connection_operation_touch_unfinished', operationId: current.id, functionKey: card.key, err: error }, 'a ação confirmada na tela não terminou');
        await reported();
        return this.finished(current, { to: 'uncertain', output: emptyOutput(null), errorCode: 'OPERATION_UNFINISHED' }, event);
      }
      await reported();
      const { status, body } = answer;
      const to = status < 400 ? stateOf(verdictOf(card, body)) : status < 500 && status !== 408 ? 'failed' : 'uncertain';
      // A conexão lê o que fica guardado: nada de resposta de acesso (pode ter segredo), nem de endereço assinado do armazenamento.
      const kept = card.exception === undefined ? fit(withoutAddresses(body), JSON.stringify(body ?? null).length, 100, 256 * 1024).data : null;
      const notice = kept === null || status >= 400 ? null : await this.countKept(actor.connection, card, draft.input, kept);
      const view = await this.finished(current, { to, output: { status, data: notice === null ? kept : null, foreignText: card.foreignText, notice, message: status < 400 ? null : messageIn(body) }, ...(to === 'completed' ? {} : { errorCode: 'OPERATION_SCREEN_REFUSED' }) }, event);
      return view.resultado ? { ...view, resultado: { ...view.resultado, dados: body } } : view;
    });
  }

  /* -------------------------------------------------------------- por dentro */

  /** O que fica guardado do toque é entregue à conexão: conta como leitura dela. Texto de volta = não pode ser entregue. */
  private async countKept(connection: Parameters<OperationDrafts['assertConnection']>[0], card: FunctionCard, input: unknown, kept: unknown): Promise<string | null> {
    try {
      const inside = await databaseUsage(this.app).read?.(connection, { rows: rowsIn(kept), source: answerSource(card, input) });
      return inside === false ? 'A conexão já leu o máximo de linhas de hoje. Veja o resultado no DZ23.' : null;
    } catch (error) {
      this.app.log.error({ event: 'connection_operation_answer_not_counted', functionKey: card.key, connectionId: connection.connectionId, err: error }, 'a resposta do toque não foi registrada como leitura; a conexão não a recebe');
      return 'Veja o resultado no DZ23.';
    }
  }

  private event(actorId: string, requestId: string) {
    return (action: string, outcome: OperationEvent['outcome'], errorCode?: string): OperationEvent => ({ action: `connection.operation.${action}`, outcome, actorId, requestId, ...(errorCode === undefined ? {} : { errorCode }) });
  }

  private view(operation: ConnectionOperation, hidden = false, person = false): OperationView {
    return viewOf(operation, this.options.cardOf(operation.functionKey), { base: this.app.config.get('APP_PUBLIC_URL'), touchMessage: touchMessage(operation.touchReason), hidden, person });
  }

  private async find(scope: ConnectionScope, id: string, mine: (operation: ConnectionOperation) => boolean): Promise<ConnectionOperation> {
    const operation = UUID.test(id) ? await this.repository.find({ tenantId: scope.tenantId, companyId: scope.companyId }, id) : undefined;
    if (!operation || !mine(operation)) throw new OperationError('OPERATION_NOT_FOUND');
    return operation;
  }

  /** O pedido desta conexão e desta pessoa, com a conexão conferida agora: pausada ou desligada, ela não recebe nem o resultado. */
  private async own(principal: DispatchPrincipal, id: string): Promise<{ operation: ConnectionOperation; card: FunctionCard }> {
    const connection = connectionOf(principal);
    const operation = await this.find(connection, id, (found) => found.connectionId === connection.connectionId && found.requestedBy === principal.actor.id);
    const card = this.drafts.actionCard(operation.functionKey);
    await this.drafts.assertConnection(connection, card);
    return { operation, card };
  }

  private async again(operation: ConnectionOperation): Promise<ConnectionOperation> {
    const found = await this.repository.find(operation, operation.id);
    if (!found) throw new OperationError('OPERATION_UNAVAILABLE');
    return found;
  }

  private nameOf(scope: ConnectionScope, connectionId: string): Promise<string> {
    const { tenantId, companyId } = scope;
    return this.app.database.withTenantScope({ tenantId, companyId }, async (tx) => (await readConnection(tx, { tenantId, companyId }, connectionId, false))?.name ?? 'Conexão');
  }

  /**
   * Leva o pedido até um resultado. `act` só roda com o pedido esperando confirmação; `undefined` = o estado mudou, olhe de novo. Um erro de `act`
   * quando outra confirmação já entrou não é resposta: vale o resultado dela. Tudo o que volta daqui sem passar por `act` é conteúdo guardado: antes,
   * confere se a pessoa ainda o alcança (F7-FIX-K4B, N2).
   */
  private async settle(first: ConnectionOperation, { resumo, valorCents, previewHash }: Confirmation, { actor, card }: { actor: OperationActor; card: FunctionCard }, act: (current: ConnectionOperation) => Promise<OperationView | undefined>): Promise<OperationView> {
    if (resumo !== first.preview.summary || valorCents !== first.preview.amountCents || previewHash !== first.previewHash) {
      await this.repository.note(first, this.event(first.requestedBy, first.requestId)('confirm', 'rejected', 'OPERATION_CONFIRMATION_MISMATCH'));
      throw new OperationError('OPERATION_CONFIRMATION_MISMATCH');
    }
    const kept = async (operation: ConnectionOperation): Promise<OperationView> => this.view(operation, !await this.drafts.seesContent(actor, card, operation));
    const deadline = Date.now() + (this.options.waitMs ?? 25_000);
    let operation = first;
    for (;;) {
      if (operation.status === 'pending_approval') {
        if (operation.expired) {
          await this.repository.close(operation, 'expired', this.event(operation.requestedBy, operation.requestId)('expire', 'rejected', 'OPERATION_EXPIRED'));
          return kept(await this.again(operation));
        }
        try {
          const view = await act(operation);
          if (view) return view;
        } catch (error) {
          const now = await this.again(operation).catch(() => undefined);
          if (!now || now.status === 'pending_approval') throw error;
        }
      } else if (operation.status !== 'running' || operation.abandoned) return kept(operation);
      else await new Promise((resolve) => { setTimeout(resolve, POLL_MS); });
      operation = await this.again(operation);
      if (Date.now() > deadline) return kept(operation);
    }
  }

  private async changed(actor: OperationActor, card: FunctionCard, old: ConnectionOperation, draft: Draft, requestId: string): Promise<OperationView | undefined> {
    const { connection: { tenantId, companyId, connectionId }, userId } = actor;
    const id = randomUUID();
    const { payloadHash, preview, fingerprint, touch } = draft;
    const next: NewOperation = {
      tenantId, companyId, id, connectionId, functionKey: card.key, requestedBy: userId, requestId, idempotencyKey: `conexao:${connectionId}:refeita:${old.id}`, payloadHash, input: old.input,
      previewHash: this.drafts.hash({ id, connectionId, functionKey: card.key, payloadHash, fingerprint, preview }), preview, fingerprint, touchReason: touch ?? old.touchReason,
    };
    const created = await this.repository.replace(old, next, this.event(userId, requestId)('prepare', 'success'));
    if (!created) return undefined;
    const before = this.view(old);
    delete before.link;
    return { ...before, situacao: 'mudou', mensagem: 'O registro mudou depois da prévia. Nada foi feito. Mostre a nova prévia para a pessoa.', mudancas: changesBetween(old.preview, preview), novoPedido: this.view(created) };
  }

  /** Só depois de `start` dizer sim. Quem pediu pode ter desistido de esperar: a ação termina e o resultado fica gravado do mesmo jeito. */
  private async run(principal: DispatchPrincipal, card: FunctionCard, operation: ConnectionOperation, draft: Draft, event: ReturnType<ConnectionOperations['event']>): Promise<OperationView> {
    const { guard, reported } = this.drafts.guardOf(card, operation, draft);
    const answer = await this.dispatcher.dispatch({ principal, card, input: draft.input, idempotencyKey: operation.id, before: draft.before, guard, signal: new AbortController().signal }).catch((error: unknown) => {
      if (error instanceof DispatchError) return error;
      return new DispatchError('FUNCTION_UNFINISHED', { outcome: 'incerto', cause: error });
    });
    await reported();
    const failure = answer instanceof DispatchError ? answer : undefined;
    // O limite acabou entre a conferência e a reserva: nada rodou, e quem termina é a pessoa.
    if (failure?.code === 'FUNCTION_NEEDS_TOUCH' && failure.outcome === 'nao_aconteceu') {
      await this.repository.sendToScreen(operation, 'running', failure.reason ?? 'valor_desconhecido', event('needs_screen', 'rejected', 'OPERATION_NEEDS_SCREEN'));
      return this.view(await this.again(operation));
    }
    const { outcome } = answer;
    if (outcome === 'em_andamento') return this.view(await this.again(operation));
    const to = stateOf(outcome ?? 'incerto');
    if (answer instanceof DispatchError) {
      const message = to === 'failed' ? `${answer.message}${answer.code === 'FUNCTION_BUSY' ? ' Prepare de novo em instantes.' : ''}` : to === 'uncertain' ? null : 'A ação terminou, mas a resposta não chegou inteira. Confira no DZ23.';
      return this.finished(operation, { to, output: emptyOutput(message), errorCode: answer.code }, event);
    }
    const { status, data, foreignText, notice = null } = answer;
    const real = to === 'completed' && status < 400 ? stateOf(answer.verdict ?? verdictOf(card, data)) : to;
    return this.finished(operation, { to: real, output: { status, data, foreignText, notice, message: to === 'failed' ? messageIn(data) : null }, ...(real === 'completed' ? {} : { errorCode: 'OPERATION_SCREEN_REFUSED' }) }, event);
  }

  /** O resultado verdadeiro vale mais que conseguir gravá-lo: sem gravar, fica "em andamento" e `andamento` descobre depois. */
  private async finished(operation: ConnectionOperation, { to, output, errorCode }: Finished, event: ReturnType<ConnectionOperations['event']>): Promise<OperationView> {
    try {
      const result = event('result', to === 'completed' ? 'success' : 'failed', errorCode);
      const saved = await this.repository.finish(operation, 'running', to, output, result) || (to !== 'uncertain' && await this.repository.finish(operation, 'uncertain', to, output, result));
      const now = await this.again(operation);
      if (!saved && to !== 'uncertain' && now.status !== to) {
        // Uma pessoa já tinha dito o contrário. A resposta dela não se troca, mas a trilha guarda o que a ação respondeu, e quem espera recebe a verdade.
        this.app.log.error({ event: 'connection_operation_late_result', operationId: operation.id, functionKey: operation.functionKey, result: to, recorded: now.status }, 'a ação terminou depois de uma pessoa ter dito o contrário');
        await this.repository.note(operation, event('late_result', to === 'completed' ? 'success' : 'failed', 'OPERATION_LATE_RESULT'));
        return this.view({ ...operation, status: to, output });
      }
      return this.view(now);
    } catch (error) {
      this.app.log.error({ event: 'connection_operation_result_not_saved', operationId: operation.id, result: to, err: error }, 'o resultado da ação não foi gravado no pedido');
      return this.view({ ...operation, status: to, output });
    }
  }

  /**
   * Descobre o que houve sem executar nada. "Não aconteceu" pela rota de consulta só vale depois que ninguém mais pode estar rodando; antes disso,
   * a primeira vez ainda pode chegar lá. F7-FIX-K4G: e só é gravado como a resposta de uma pessoa seria, com o pedido travado, sem a marca do efeito e
   * fora do prazo da ação; se ela ainda estiver viva, encontra o pedido fechado e desfaz tudo.
   */
  private async reconcile(operation: ConnectionOperation, card: FunctionCard, actor: OperationActor, event: ReturnType<ConnectionOperations['event']>): Promise<ConnectionOperation> {
    let from: 'running' | 'uncertain';
    if (operation.status === 'uncertain') from = 'uncertain';
    else if (operation.status === 'running' && operation.abandoned) from = 'running';
    else return operation;
    // Passou do prazo de guarda: não há mais entrada para perguntar.
    if (operation.purged) return operation;

    // O toque não passa pelo limite: ali não há o que ler.
    const stored = operation.approvedBy === null ? await this.app.database.withTenantScope({ tenantId: operation.tenantId, companyId: operation.companyId }, (tx) => readOperationState(tx, { tenantId: operation.tenantId, companyId: operation.companyId, connectionId: operation.connectionId, operationId: operation.id })) : null;
    if (stored === 'em_andamento') return operation;
    // O limite diz que a rota respondeu bem. Se o fim depende de fora, isso ainda não é o resultado.
    let verdict: OutcomeVerdict = stored === 'aconteceu' && card.outcome?.answered ? 'incerto' : stored ?? 'incerto';
    if (verdict === 'incerto' && card.outcome?.judge) {
      const params = isRecord(operation.input) && operation.input.params !== undefined ? { params: operation.input.params } : {};
      try {
        const { status, body } = await actor.read(card, 'resultado', { route: card.outcome.route }, params);
        const touched = await this.repository.touchedBy(operation, operation.id);
        if (status < 400) verdict = card.outcome.judge(isRecord(body) && 'data' in body ? body.data : body, { input: operation.input, operationId: operation.id, touched });
        // O registro mostra que alguém fez. Sem a marca desta operação na trilha, pode ter sido outra pessoa.
        if (verdict === 'aconteceu' && touched.length === 0) verdict = 'incerto';
        if (verdict === 'nao_aconteceu' && !operation.abandoned) verdict = 'incerto';
        // O nosso registro diz que não, mas a ação fala com alguém de fora, e ele pode ter recebido o pedido. Só vale se a consulta lê a resposta dele.
        if (verdict === 'nao_aconteceu' && card.sendsOut !== undefined && card.outcome.outsideProof === undefined) verdict = 'incerto';
      } catch (error) {
        this.app.log.warn({ event: 'connection_operation_outcome_unavailable', operationId: operation.id, functionKey: card.key, err: error }, 'a consulta do resultado não respondeu; o pedido continua incerto');
      }
    }
    const to = stateOf(verdict);
    if (to === from) return operation;
    const message = to === 'completed' ? 'O resultado foi conferido depois.' : to === 'failed' ? 'Conferido depois: nada foi feito.' : null;
    const output = { ...(operation.output ?? emptyOutput(null)), message };
    const said = event('reconcile', to === 'completed' ? 'success' : 'failed', to === 'completed' ? undefined : 'OPERATION_UNFINISHED');
    if (to === 'failed') await this.repository.resolve(operation, false, output, said, {
      ended: stored === 'nao_aconteceu', registered: card.outcome?.outsideProof === undefined ? undefined : { ...output, message: 'Quem recebe fora do DZ23 respondeu que não fez. A tentativa ficou gravada aqui: confira antes de pedir de novo.' },
    });
    else await this.repository.finish(operation, from, to, output, said, { looking: true });
    return this.again(operation);
  }
}

/** Uma página da lista. `proxima`: o que mandar para receber a seguinte. */
export interface OperationPage { itens: OperationScreenView[]; haMais: boolean; proxima: string | null }
/** `1~2027-01-01T00:00:00.000000Z~código`: a ordem da lista, sem nada que a pessoa já não veja. */
export const CURSOR = /^([01])~(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)~([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/u;
const cursorOut = ({ mine, at, id }: ListCursor): string => `${mine ? 1 : 0}~${at}~${id}`;
function cursorIn(text: string): ListCursor {
  const [, mine, at, id] = CURSOR.exec(text) ?? [];
  if (at === undefined || id === undefined || Number.isNaN(Date.parse(at))) throw new OperationError('OPERATION_INPUT_INVALID', { message: 'A continuação da lista não serve. Abra a lista de novo.' });
  return { mine: mine === '1', at, id };
}

/** Sem resultado, também o que já teve o conteúdo apagado: um pedido igual ainda espera por ele. */
const isDoubtful = ({ status, abandoned }: ConnectionOperation): boolean => status === 'uncertain' || (status === 'running' && abandoned);

const stateOf = (verdict: OutcomeVerdict) => (verdict === 'aconteceu' ? 'completed' : verdict === 'nao_aconteceu' ? 'failed' : 'uncertain');

function jsonOf(text: string): unknown {
  try { return text === '' ? null : JSON.parse(text); } catch { return null; }
}
