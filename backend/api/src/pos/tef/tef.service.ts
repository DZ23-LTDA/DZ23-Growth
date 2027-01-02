import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { MAX_MONEY_CENTS } from '../../../../shared/src/money.js';
import { cardFee } from './card-fee.js';
import { CARD_MAX_INSTALLMENTS, CARD_METHODS, CardTerminalError, LONG_DIGIT_RUN, containsCardNumber } from './card-terminal.port.js';
import { InMemoryTefRepository, PostgresTefRepository, isTefId, translateTefError } from './tef.repository.js';
import { CARD_TRANSACTION_STATUSES, TefError } from './tef.types.js';
import { hiddenRecord } from '../../access-control/record-access.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { CardAuthorization, CardMethod, CardTerminalProvider } from './card-terminal.port.js';
import type { InMemoryTefOptions, TefRepository } from './tef.repository.js';
import type {
  CardTransaction,
  CardTransactionPatch,
  CardTransactionRow,
  CardTransactionStatus,
  ShiftCardSummary,
  TefScope,
} from './tef.types.js';

/**
 * F5-D4 (ADR-0008 §2.3, decisão 12; plano: Tarefa D4): cobrança na maquininha pelo PDV, sem HTTP. Quem pode o quê é
 * decidido na rota (`plugins/pos-tef.ts`); aqui ficam as regras de dinheiro.
 *
 * "Preparar fora, conferir dentro" com a chamada ao provedor SEMPRE fora de transação de banco:
 *   1. transação 1 — reivindica a chave (`INSERT … ON CONFLICT (id) DO NOTHING`, a linha nasce `pendente` e fica GRAVADA
 *      antes de falar com a maquininha: nunca há cobrança sem registro) → turno com `FOR SHARE` (sempre a última trava) →
 *      trilha; COMMIT;
 *   2. maquininha (`authorize`), fora de qualquer transação, com a chave idempotente derivada do id (`dz23-tef:<id>`);
 *   3. transação 2 — grava o resultado só se a versão ainda é a da reivindicação (senão quem chegou antes vence).
 * Se o DZ23 cair entre 2 e 3, a linha fica `pendente` e a consulta (tela ou rotina `reconsulta-tef`) pergunta à maquininha
 * PELA CHAVE e grava o que ela aprovou — nunca duas cobranças nem cobrança sem registro. Sem resposta depois de enviar →
 * `incerta`: nada de nova tentativa no mesmo carrinho (índice único parcial no banco) até a consulta resolver.
 *
 * Idempotência: mesma chave + mesmo corpo → a mesma transação (`replayed`), sem falar de novo com a maquininha; outro corpo →
 * 409 POS_TEF_IDEMPOTENCY_CONFLICT. Desfazer/estornar é idempotente pela chave do cancelamento (e pela própria linha: já
 * desfeita → devolve a desfeita). Taxa contratada por bandeira (ppm) calculada aqui, nunca no navegador.
 */
export interface TefBackend<Tx = unknown> {
  readonly repository: TefRepository<Tx>;
  transaction<T>(scope: TefScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export function postgresTefBackend(database: DatabaseService): TefBackend<DatabaseTransaction> {
  return {
    repository: new PostgresTefRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryTefBackend = TefBackend<unknown> & {
  readonly memory: InMemoryTefRepository;
  /** O banco "cai" na transação de número `after + 1` a partir de agora (`after = 1`: deixa a reivindicação passar). */
  failTransaction(error: Error, after?: number): void;
  readonly transactionsOpened: number;
};

/** Memória (app de teste e testes do serviço). `failTransaction` simula o banco caindo numa transação. */
export function inMemoryTefBackend(options: InMemoryTefOptions = {}): InMemoryTefBackend {
  const repository = new InMemoryTefRepository(options);
  let failure: { error: Error; after: number } | null = null;
  let opened = 0;
  return {
    repository,
    transaction: async (_scope, work) => {
      opened += 1;
      if (failure) {
        if (failure.after > 0) {
          failure.after -= 1;
        } else {
          const { error } = failure;
          failure = null;
          throw error;
        }
      }
      // Desfaz tudo se a transação falhar (como o banco): a linha reivindicada some junto.
      const snapshot = repository.snapshot();
      try {
        return await work(undefined);
      } catch (error) {
        repository.restore(snapshot);
        throw error;
      }
    },
    auditTransaction: () => undefined,
    memory: repository,
    failTransaction(error: Error, after = 0) {
      failure = { error, after };
    },
    get transactionsOpened() {
      return opened;
    },
  };
}

export type TefAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;
/** `ownOnly`: a ação vale só no turno que a pessoa abriu ("só os seus" pelo dono do turno, ADR-0008 H13). */
export type TefActorContext = { scope: TefScope; actorId: string; ownOnly: boolean; audit: TefAuditWriter };

export interface StartCardChargeInput {
  terminalId: string;
  shiftId: string;
  /** Carrinho da tela (uma cobrança em andamento ou incerta por carrinho). */
  cartRef: string;
  method: CardMethod;
  installments: number;
  amountCents: number;
}

export type TefResult = { transaction: CardTransaction; replayed: boolean };
export type TefCheckResult = { transaction: CardTransaction; checked: boolean; message: string | null };
export type RecheckReport = { checked: number; resolved: number; stillOpen: number; alerted: number; overdue: number; errors: string[] };

export type TefServiceOptions<Tx> = {
  backend: TefBackend<Tx>;
  /** `null` = nenhum provedor ligado ("pronto, aguardando credencial"). */
  provider: CardTerminalProvider | null;
  now?: () => Date;
  /** Janela em que a maquininha ainda pode aprovar o que recebeu (passou dela sem conhecer a chave → nada foi cobrado). */
  authorizationWindowMs?: number;
};

const ID_INFO = 'dz23:f5:pos-tef-transaction:v1';
const CANCEL_INFO = 'dz23:f5:pos-tef-cancel:v1';
export const TEF_AUTHORIZATION_WINDOW_MS = 2 * 60_000;
/** Consultas depois da incerteza: 1, 2 e 5 min, depois a cada 5 min; aos 30 min, alerta; depois, a cada 30 min. */
export const TEF_RECHECK_DELAYS_MIN = Object.freeze([1, 2, 5, 5, 5, 5, 5, 5]);
export const TEF_ALERT_AFTER_MS = 30 * 60_000;
const AFTER_ALERT_DELAY_MS = 30 * 60_000;
export const TEF_SYSTEM_ACTOR = 'sistema:reconsulta-tef';
const CART_REF = /^[A-Za-z0-9._:-]{8,100}$/u;

/** Id da transação: mesma empresa + pessoa + chave → mesmo id (a chave do cliente nunca sai para o provedor). */
export function tefTransactionId(scope: TefScope, actorId: string, idempotencyKey: string): string {
  return deterministicUuid(ID_INFO, [scope.tenantId, scope.companyId, actorId, idempotencyKey]);
}

/** Chave que a MAQUININHA recebe na autorização (global, sem revelar a chave do cliente). */
export const providerAuthorizationKey = (transactionId: string) => `dz23-tef:${transactionId}`;
/** Chave do cancelamento no provedor: a mesma chave de cancelamento do cliente → a mesma (estorno nunca duplica). */
export const providerCancelKey = (transactionId: string, cancelIdempotencyKey: string) =>
  `dz23-tef-cancel:${deterministicUuid(CANCEL_INFO, [transactionId, cancelIdempotencyKey])}`;

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((field) => `${JSON.stringify(field)}:${canonical((value as Record<string, unknown>)[field])}`).join(',')}}`;
}

const sha256 = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

export function toCardTransaction(row: CardTransactionRow): CardTransaction {
  return {
    id: row.id, companyId: row.companyId, businessUnitId: row.businessUnitId, terminalId: row.terminalId, shiftId: row.shiftId, cartRef: row.cartRef,
    provider: row.provider, method: row.method, installments: row.installments, amountCents: row.amountCents, status: row.status,
    pendingOperation: row.pendingOperation, brand: row.brand, nsu: row.nsu, authorizationCode: row.authorizationCode, cardLast4: row.cardLast4,
    declineReason: row.declineReason, feePpm: row.feePpm, feeCents: row.feeCents, saleId: row.saleId, confirmedAt: row.confirmedAt,
    uncertainSince: row.uncertainSince, nextCheckAt: row.nextCheckAt, checkAttempts: row.checkAttempts, alertedAt: row.alertedAt, createdAt: row.createdAt,
    updatedAt: row.updatedAt, createdBy: row.createdBy,
  };
}

/** O que a trilha guarda: nunca chave, impressão do pedido nem dado de cartão além do comprovante. */
function auditView(row: CardTransactionRow): Record<string, unknown> {
  return {
    status: row.status, pendingOperation: row.pendingOperation, method: row.method, installments: row.installments, amountCents: row.amountCents,
    terminalId: row.terminalId, shiftId: row.shiftId, brand: row.brand, nsu: row.nsu, authorizationCode: row.authorizationCode, cardLast4: row.cardLast4,
    feeCents: row.feeCents, saleId: row.saleId,
  };
}

const brl = (cents: number) => `R$ ${(cents / 100).toFixed(2).replace('.', ',')}`;
const invalid = (message: string) => new TefError('POS_TEF_INVALID', message);

function idOf(value: unknown, label: string): string {
  if (!isTefId(value)) throw invalid(`${label}: use um id no formato UUID.`);
  return value.toLowerCase();
}

function keyOf(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length < 16 || value.trim().length > 128) throw invalid('Chave de envio: use de 16 a 128 caracteres.');
  return value.trim();
}

function normalizeStart(input: StartCardChargeInput): StartCardChargeInput {
  const method = input.method;
  if (!CARD_METHODS.includes(method)) throw invalid('Forma: use débito ou crédito.');
  const installments = input.installments;
  if (!Number.isInteger(installments) || installments < 1 || installments > CARD_MAX_INSTALLMENTS) throw invalid('Parcelas: de 1 a 12.');
  if (method === 'debito' && installments !== 1) throw invalid('Débito é sempre à vista (1 parcela).');
  const amountCents = input.amountCents;
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > MAX_MONEY_CENTS) throw invalid('Valor: informe centavos inteiros maiores que zero.');
  const cartRef = typeof input.cartRef === 'string' ? input.cartRef.trim() : '';
  if (!CART_REF.test(cartRef) || LONG_DIGIT_RUN.test(cartRef) || containsCardNumber(cartRef)) throw invalid('Carrinho: identificador de 8 a 100 letras, números, ponto, hífen ou dois-pontos.');
  return { terminalId: idOf(input.terminalId, 'Terminal'), shiftId: idOf(input.shiftId, 'Turno'), cartRef, method, installments, amountCents };
}

function reasonOf(value: unknown): string {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (reason.length < 10 || reason.length > 500) throw invalid('Motivo: escreva de 10 a 500 caracteres.');
  if (LONG_DIGIT_RUN.test(reason) || containsCardNumber(reason)) throw invalid('Motivo: não escreva números longos (nunca anote número de cartão).');
  return reason;
}

type Outcome = { kind: 'result'; authorization: CardAuthorization } | { kind: 'missing' } | { kind: 'error'; error: CardTerminalError };
type Answer = Exclude<Outcome, { kind: 'missing' }>;
/** Sem resposta onde a resposta era obrigatória (autorizar, desfazer): pode ter acontecido. */
const NO_ANSWER = new CardTerminalError('incerto', 'TEF_PROVIDER_EMPTY_ANSWER', 'A maquininha não devolveu a cobrança. Ela fica incerta até a consulta.');

/** 23505 num índice único da PRÓPRIA linha (chave primária ou a chave composta da empresa): corrida da mesma chave. */
function isSameKeyRace(error: unknown): boolean {
  let current = error as { code?: string; constraint?: string; cause?: unknown } | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (current.code === '23505') return current.constraint === 'pos_card_transactions_pkey' || current.constraint === 'pos_card_transactions_tenant_company_id_key';
    current = current.cause as typeof current;
  }
  return false;
}

export class TefService<Tx = unknown> {
  private readonly backend: TefBackend<Tx>;
  private readonly provider: CardTerminalProvider | null;
  private readonly now: () => Date;
  private readonly windowMs: number;

  constructor(options: TefServiceOptions<Tx>) {
    this.backend = options.backend;
    this.provider = options.provider;
    this.now = options.now ?? (() => new Date());
    this.windowMs = options.authorizationWindowMs ?? TEF_AUTHORIZATION_WINDOW_MS;
  }

  /** Estado honesto da integração para a tela ("pronto, aguardando credencial" sem provedor). */
  connection(): { provider: string; connected: boolean; simulator: boolean; message: string } {
    if (!this.provider) {
      return { provider: 'nenhum', connected: false, simulator: false, message: 'Pronto, aguardando credencial: configure a maquininha (provedor de TEF) para cobrar no cartão pelo caixa.' };
    }
    return {
      provider: this.provider.id, connected: true, simulator: this.provider.isSimulator,
      message: this.provider.isSimulator ? 'Simulador local da maquininha, só para teste.' : 'Maquininha conectada.',
    };
  }

  async get(scope: TefScope, id: string, ownerId: string | null): Promise<CardTransaction> {
    return this.run(scope, async (tx) => toCardTransaction(await this.visibleRow(tx, scope, id, ownerId)));
  }

  async list(scope: TefScope, query: { shiftId?: string; status?: string; ownerId: string | null; limit?: number }): Promise<CardTransaction[]> {
    const shiftId = query.shiftId === undefined ? undefined : idOf(query.shiftId, 'Turno');
    const status = query.status as CardTransactionStatus | undefined;
    if (status !== undefined && !CARD_TRANSACTION_STATUSES.includes(status)) throw invalid('Estado: use pendente, aprovada, negada, cancelada ou incerta.');
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    return this.run(scope, async (tx) => (await this.backend.repository.list(tx, scope, {
      ...(shiftId ? { shiftId } : {}), ...(status ? { status } : {}), ownerId: query.ownerId, limit,
    })).map(toCardTransaction));
  }

  /** Resumo do turno para o fechamento (D2) e a tela (D7), dentro da transação de quem chama. */
  shiftSummary(tx: Tx, scope: TefScope, shiftId: string): Promise<ShiftCardSummary> {
    return this.backend.repository.shiftSummary(tx, scope, shiftId);
  }

  /**
   * Correção O8 (P-D7-b): o mesmo resumo, só leitura, para a rota da tela (transação própria, sem trava). Turno inexistente, de
   * outra empresa ou unidade (RLS) e, para "só os seus" (`ownerId`), turno aberto por outra pessoa → 404 POS_TEF_SHIFT_NOT_FOUND,
   * a mesma resposta (não revela que existe).
   */
  async shiftSummaryFor(scope: TefScope, shiftId: string, ownerId: string | null): Promise<ShiftCardSummary> {
    const id = idOf(shiftId, 'Turno');
    return this.run(scope, async (tx) => {
      const owner = await this.backend.repository.shiftOwner(tx, scope, id);
      if (owner === null || (ownerId !== null && owner !== ownerId)) throw new TefError('POS_TEF_SHIFT_NOT_FOUND');
      return this.backend.repository.shiftSummary(tx, scope, id);
    });
  }

  /** Inicia a cobrança. Sem provedor → 409 POS_TEF_NOT_CONNECTED (nada é gravado). */
  async start(ctx: TefActorContext, rawInput: StartCardChargeInput, rawKey: string): Promise<TefResult> {
    if (!this.provider) throw new TefError('POS_TEF_NOT_CONNECTED');
    const provider = this.provider;
    const input = normalizeStart(rawInput);
    const idempotencyKey = keyOf(rawKey);
    const id = tefTransactionId(ctx.scope, ctx.actorId, idempotencyKey);
    const requestFingerprint = sha256({ op: 'pos-tef-start', ...input });

    // Transação 1: reivindica a chave e grava a linha `pendente` ANTES de falar com a maquininha.
    const claimOnce = () => this.run(ctx.scope, async (tx) => {
      const repository = this.backend.repository;
      const existing = await repository.find(tx, ctx.scope, id);
      if (existing) return { row: await this.replayStart(tx, ctx, existing, requestFingerprint), terminalCode: null };
      const inserted = await repository.insertPending(tx, ctx.scope, {
        id, terminalId: input.terminalId, shiftId: input.shiftId, cartRef: input.cartRef, provider: provider.id, method: input.method,
        installments: input.installments, amountCents: input.amountCents, idempotencyKey, requestFingerprint,
        nextCheckAt: new Date(this.now().getTime() + this.windowMs).toISOString(),
      }, ctx.actorId);
      if (!inserted) {
        const winner = await repository.find(tx, ctx.scope, id);
        if (!winner) throw new TefError('POS_TEF_CONCURRENT_UPDATE');
        return { row: await this.replayStart(tx, ctx, winner, requestFingerprint), terminalCode: null };
      }
      // Turno por último (T6), com FOR SHARE: o fechamento (FOR UPDATE) espera ou é esperado, sem impasse.
      const shift = await repository.shiftForShare(tx, ctx.scope, input.shiftId);
      if (!shift) throw new TefError('POS_TEF_SHIFT_NOT_FOUND');
      this.requireOwner(ctx, shift.createdBy, 'create', 'POS_TEF_SHIFT_NOT_FOUND');
      if (shift.terminalId !== input.terminalId) throw new TefError('POS_TEF_TERMINAL_MISMATCH');
      if (shift.status === 'fechando') throw new TefError('POS_SHIFT_CLOSING');
      if (shift.status !== 'aberto') throw new TefError('POS_SHIFT_CLOSED');
      const terminal = await repository.terminal(tx, ctx.scope, input.terminalId);
      if (!terminal) throw new TefError('POS_TEF_TERMINAL_MISMATCH');
      if (!terminal.active) throw new TefError('POS_TEF_TERMINAL_INACTIVE');
      const row = await repository.find(tx, ctx.scope, id);
      if (!row) throw new Error('POS_TEF_INSERT_NOT_VISIBLE');
      await ctx.audit({
        action: 'pos.tef.iniciada', resource: 'pos_card_transactions', recordId: row.id, scope: ctx.scope,
        summary: `Cobrança no cartão enviada à maquininha: ${row.method === 'debito' ? 'débito' : `crédito em ${row.installments}x`}, ${brl(row.amountCents)}`,
        after: auditView(row),
      }, this.backend.auditTransaction(tx));
      return { row, terminalCode: terminal.code };
    });
    // Junção F5 onda 2: duas conexões com a MESMA chave ao mesmo tempo. O `ON CONFLICT (id)` só arbitra a chave primária;
    // o segundo pode esbarrar antes num índice único que não é o árbitro (a chave composta da empresa ou a da chave de
    // idempotência) e o banco recusa com 23505. O vencedor já gravou: relê numa transação nova e devolve a MESMA cobrança
    // (ou 409 se o corpo for outro), nunca 500 nem "chave reusada" com o mesmo corpo.
    const claim = await claimOnce().catch(async (error: unknown) => {
      if (!(error instanceof TefError && error.code === 'POS_TEF_IDEMPOTENCY_CONFLICT') && !isSameKeyRace(error)) throw error;
      return this.run(ctx.scope, async (tx) => {
        const winner = await this.backend.repository.find(tx, ctx.scope, id);
        if (!winner) throw error;
        return { row: await this.replayStart(tx, ctx, winner, requestFingerprint), terminalCode: null as string | null };
      });
    });
    if (claim.terminalCode === null) return { transaction: toCardTransaction(claim.row), replayed: true };

    // Maquininha, FORA de transação de banco.
    const outcome = await this.callProvider(() => provider.authorize({
      terminalRef: claim.terminalCode!, amountCents: claim.row.amountCents, method: claim.row.method, installments: claim.row.installments,
      idempotencyKey: providerAuthorizationKey(claim.row.id),
    }));

    // Transação 2: grava o resultado só se ninguém resolveu antes (versão da reivindicação).
    const applied = await this.run(ctx.scope, async (tx) => {
      const current = await this.backend.repository.lock(tx, ctx.scope, claim.row.id);
      if (!current) throw new TefError('POS_TEF_TRANSACTION_NOT_FOUND');
      if (current.version !== claim.row.version) return current;
      return this.applyAuthorizationOutcome(tx, ctx, current, outcome);
    });
    return { transaction: toCardTransaction(applied), replayed: false };
  }

  /** Consulta a maquininha (pela chave do DZ23) e grava o resultado de uma cobrança pendente ou incerta. */
  async check(ctx: TefActorContext, id: string): Promise<TefCheckResult> {
    const provider = this.provider;
    const before = await this.run(ctx.scope, async (tx) => this.visibleRow(tx, ctx.scope, id, ctx.ownOnly ? ctx.actorId : null));
    if (!isOpen(before)) return { transaction: toCardTransaction(before), checked: false, message: null };
    if (!provider) throw new TefError('POS_TEF_NOT_CONNECTED');
    const outcome = await this.callProvider(() => provider.status({ idempotencyKey: providerAuthorizationKey(before.id), transactionRef: before.providerRef }));
    return this.run(ctx.scope, async (tx) => {
      const current = await this.backend.repository.lock(tx, ctx.scope, before.id);
      if (!current) throw new TefError('POS_TEF_TRANSACTION_NOT_FOUND');
      if (current.version !== before.version || !isOpen(current)) return { transaction: toCardTransaction(current), checked: false, message: null };
      // Recém-criada, ainda na janela da autorização, e a maquininha não respondeu ou não conhece a chave: pode ser a
      // própria autorização em voo — nada é gravado (quem enviou grava a resposta).
      if (outcome.kind !== 'result' && current.status === 'pendente' && !current.providerRef && !this.windowPassed(current.createdAt)) {
        return { transaction: toCardTransaction(current), checked: true, message: outcome.kind === 'error' ? outcome.error.message : null };
      }
      const after = await this.applyStatusOutcome(tx, ctx, current, outcome);
      const message = outcome.kind === 'error' ? outcome.error.message : null;
      return { transaction: toCardTransaction(after), checked: true, message };
    });
  }

  /**
   * Desfaz uma cobrança que NÃO está numa venda (o cliente desistiu depois de aprovar, ou a maquininha ainda espera o cartão).
   * Cobrança de venda gravada só volta pelo cancelamento da venda (D3, `pos.delete` + prévia). Idempotente.
   */
  async cancel(ctx: TefActorContext, id: string, input: { reason: string; idempotencyKey: string }): Promise<TefResult> {
    const provider = this.provider;
    if (!provider) throw new TefError('POS_TEF_NOT_CONNECTED');
    const reason = reasonOf(input.reason);
    const cancelKey = keyOf(input.idempotencyKey);
    const fingerprint = sha256({ op: 'pos-tef-cancel', id: id.toLowerCase() });

    const claim = await this.run(ctx.scope, async (tx) => {
      const row = await this.backend.repository.lock(tx, ctx.scope, idOf(id, 'Cobrança'));
      if (!row) throw new TefError('POS_TEF_TRANSACTION_NOT_FOUND');
      await this.requireRowOwner(tx, ctx, row, 'create');
      if (row.status === 'cancelada') return { row, replayed: true };
      if (row.cancelIdempotencyKey === cancelKey && row.pendingOperation === 'cancelamento') return { row, replayed: true };
      if (row.saleId) throw new TefError('POS_TEF_LINKED_TO_SALE');
      if (row.status === 'incerta' || row.pendingOperation === 'cancelamento') throw new TefError('POS_TEF_UNCERTAIN');
      if (row.status === 'pendente' && !row.providerRef) throw new TefError('POS_TEF_UNCERTAIN');
      if (row.status !== 'aprovada' && row.status !== 'pendente') throw new TefError('POS_TEF_NOT_CANCELLABLE');
      const updated = await this.backend.repository.update(tx, ctx.scope, row.id, row.version, {
        pendingOperation: 'cancelamento', cancelIdempotencyKey: cancelKey, cancelFingerprint: fingerprint, cancelReason: reason,
      }, ctx.actorId);
      if (!updated) throw new TefError('POS_TEF_CONCURRENT_UPDATE');
      await ctx.audit({
        action: 'pos.tef.cancelamento_solicitado', resource: 'pos_card_transactions', recordId: row.id, scope: ctx.scope,
        summary: `Pedido para desfazer a cobrança de ${brl(row.amountCents)} no cartão. Motivo: ${reason}`, before: auditView(row), after: auditView(updated),
      }, this.backend.auditTransaction(tx));
      return { row: updated, replayed: false };
    });
    if (claim.replayed) return { transaction: toCardTransaction(claim.row), replayed: true };

    const outcome = await this.callProvider(() => provider.cancel({
      transactionRef: claim.row.providerRef!, amountCents: claim.row.amountCents, idempotencyKey: providerCancelKey(claim.row.id, cancelKey),
    }));
    const applied = await this.run(ctx.scope, async (tx) => {
      const current = await this.backend.repository.lock(tx, ctx.scope, claim.row.id);
      if (!current) throw new TefError('POS_TEF_TRANSACTION_NOT_FOUND');
      if (current.version !== claim.row.version) return { row: current, refused: null };
      return this.applyCancelOutcome(tx, ctx, current, outcome);
    });
    if (applied.refused) throw new TefError('POS_TEF_CANCEL_REFUSED', applied.refused);
    return { transaction: toCardTransaction(applied.row), replayed: false };
  }

  /**
   * F5-D3: desfaz na maquininha a cobrança de uma venda CANCELADA. O cancelamento da venda (transação da D3) já gravou o pedido de
   * desfazimento na cobrança (`pending_operation = cancelamento`, chave e motivo); aqui, DEPOIS do COMMIT e fora de transação de
   * banco, a maquininha é chamada e o resultado é gravado numa transação que só trava a cobrança. Idempotente: cobrança já
   * cancelada, sem pedido de desfazimento ou sem maquininha ligada → devolve como está (a rotina `reconsulta-tef` e a tela mostram o
   * desfazimento em andamento). Resposta incerta → `incerta` (consulta antes de qualquer nova tentativa).
   */
  async completeSaleCancellation(ctx: TefActorContext, id: string): Promise<CardTransaction> {
    const provider = this.provider;
    const before = await this.run(ctx.scope, async (tx) => {
      const found = await this.backend.repository.find(tx, ctx.scope, idOf(id, 'Cobrança'));
      if (!found) throw new TefError('POS_TEF_TRANSACTION_NOT_FOUND');
      return found;
    });
    if (!provider || before.status !== 'aprovada' || before.pendingOperation !== 'cancelamento' || !before.saleId || !before.cancelIdempotencyKey || !before.providerRef) {
      return toCardTransaction(before);
    }
    const outcome = await this.callProvider(() => provider.cancel({
      transactionRef: before.providerRef!, amountCents: before.amountCents, idempotencyKey: providerCancelKey(before.id, before.cancelIdempotencyKey!),
    }));
    return toCardTransaction(await this.run(ctx.scope, async (tx) => {
      const current = await this.backend.repository.lock(tx, ctx.scope, before.id);
      if (!current) throw new TefError('POS_TEF_TRANSACTION_NOT_FOUND');
      if (current.version !== before.version) return current;
      return (await this.applyCancelOutcome(tx, ctx, current, outcome)).row;
    }));
  }

  /**
   * Avisa a maquininha que o DZ23 gravou a venda (D3 chama DEPOIS do COMMIT da venda, fora de transação). Idempotente: já
   * confirmada → devolve como está. Falha do provedor não desfaz nada: a confirmação pode ser repetida.
   */
  async confirm(scope: TefScope, id: string, actorId: string, audit: TefAuditWriter): Promise<CardTransaction> {
    const provider = this.provider;
    if (!provider) throw new TefError('POS_TEF_NOT_CONNECTED');
    const row = await this.run(scope, async (tx) => {
      const found = await this.backend.repository.find(tx, scope, idOf(id, 'Cobrança'));
      if (!found) throw new TefError('POS_TEF_TRANSACTION_NOT_FOUND');
      return found;
    });
    if (row.confirmedAt || row.status !== 'aprovada' || !row.providerRef) return toCardTransaction(row);
    const outcome = await this.callProvider(() => provider.confirm({ transactionRef: row.providerRef!, idempotencyKey: `${providerAuthorizationKey(row.id)}:confirmacao` }));
    if (outcome.kind !== 'result' || !outcome.authorization.confirmed) return toCardTransaction(row);
    return toCardTransaction(await this.run(scope, async (tx) => {
      const current = await this.backend.repository.lock(tx, scope, row.id);
      if (!current || current.confirmedAt || current.version !== row.version) return current ?? row;
      const updated = await this.backend.repository.update(tx, scope, row.id, row.version, { confirmedAt: this.now().toISOString() }, actorId);
      if (!updated) return current;
      await audit({
        action: 'pos.tef.confirmada', resource: 'pos_card_transactions', recordId: row.id, scope, summary: `Venda confirmada na maquininha (${brl(row.amountCents)})`,
        after: auditView(updated),
      }, this.backend.auditTransaction(tx));
      return updated;
    }));
  }

  /**
   * Rotina `reconsulta-tef`: consulta as pendentes/incertas vencidas da empresa (todas as unidades), erro isolado por item,
   * no máximo `limit` por rodada. `overdue` = abertas há mais de 30 min (a rotina degrada a saúde).
   */
  async recheckDue(scope: TefScope, options: { audit: TefAuditWriter; checkpoint?: () => Promise<void>; limit?: number }): Promise<RecheckReport> {
    const report: RecheckReport = { checked: 0, resolved: 0, stillOpen: 0, alerted: 0, overdue: 0, errors: [] };
    if (!this.provider) return report;
    const units = await this.run(scope, (tx) => this.backend.repository.businessUnitIds(tx, scope));
    const jobScope: TefScope = { tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds: units };
    const nowIso = this.now().toISOString();
    const rows = await this.run(jobScope, (tx) => this.backend.repository.due(tx, jobScope, nowIso, options.limit ?? 50));
    const ctx: TefActorContext = { scope: jobScope, actorId: TEF_SYSTEM_ACTOR, ownOnly: false, audit: options.audit };
    for (const row of rows) {
      await options.checkpoint?.();
      try {
        const result = await this.check(ctx, row.id);
        report.checked += 1;
        if (result.transaction.alertedAt && !row.alertedAt) report.alerted += 1;
        if (isOpen(result.transaction)) {
          report.stillOpen += 1;
        } else {
          report.resolved += 1;
        }
      } catch (error) {
        report.errors.push(error instanceof TefError || error instanceof CardTerminalError ? error.code : 'POS_TEF_RECHECK_FAILED');
      }
    }
    // Abertas há mais de 30 min (consultadas agora ou não): a saúde fica degradada até resolver.
    const overdueBefore = new Date(this.now().getTime() - TEF_ALERT_AFTER_MS).toISOString();
    report.overdue = await this.run(jobScope, (tx) => this.backend.repository.countOpenSince(tx, jobScope, overdueBefore));
    return report;
  }

  /* ---------------------------------------- aplicação dos resultados -------------------------- */

  private async applyAuthorizationOutcome(tx: Tx, ctx: TefActorContext, row: CardTransactionRow, received: Outcome): Promise<CardTransactionRow> {
    const outcome: Answer = received.kind === 'missing' ? { kind: 'error', error: NO_ANSWER } : received;
    if (outcome.kind === 'error') {
      if (outcome.error.failure === 'incerto') return this.markUncertain(tx, ctx, row, 'autorizacao', outcome.error.message);
      // `nao_enviado` ou `recusado`: com certeza nada foi cobrado.
      return this.write(tx, ctx, row, {
        status: 'negada', pendingOperation: null, declineReason: outcome.error.message, nextCheckAt: null, resolvedAt: this.now().toISOString(),
      }, 'pos.tef.negada', `Cobrança no cartão não feita: ${outcome.error.message}`);
    }
    return this.applyProviderState(tx, ctx, row, outcome.authorization);
  }

  private async applyStatusOutcome(tx: Tx, ctx: TefActorContext, row: CardTransactionRow, outcome: Outcome): Promise<CardTransactionRow> {
    if (outcome.kind === 'error') return this.reschedule(tx, ctx, row);
    if (outcome.kind === 'missing') {
      if (row.pendingOperation === 'autorizacao' && this.windowPassed(row.createdAt)) {
        return this.write(tx, ctx, row, {
          status: 'negada', pendingOperation: null, nextCheckAt: null, resolvedAt: this.now().toISOString(),
          declineReason: 'A cobrança não chegou à maquininha; nada foi cobrado. Faça uma nova cobrança.',
        }, 'pos.tef.negada', 'Cobrança no cartão não chegou à maquininha (consulta pela chave): nada foi cobrado');
      }
      return this.reschedule(tx, ctx, row);
    }
    const authorization = outcome.authorization;
    if (authorization.amountCents !== row.amountCents) return this.reschedule(tx, ctx, row);
    if (row.pendingOperation === 'cancelamento') {
      if (authorization.status === 'cancelada') {
        return this.write(tx, ctx, row, { status: 'cancelada', pendingOperation: null, nextCheckAt: null, resolvedAt: this.now().toISOString() },
          'pos.tef.cancelada', `Cobrança de ${brl(row.amountCents)} desfeita na maquininha (confirmado pela consulta)`);
      }
      if (authorization.status === 'aprovada' && this.windowPassed(row.uncertainSince ?? row.updatedAt)) {
        // O cancelamento não aconteceu: a cobrança continua valendo e pode ser desfeita de novo.
        return this.write(tx, ctx, row, { status: 'aprovada', pendingOperation: null, nextCheckAt: null, uncertainSince: null },
          'pos.tef.cancelamento_nao_efetivado', `O pedido para desfazer a cobrança de ${brl(row.amountCents)} não chegou à maquininha; ela continua aprovada`);
      }
      return this.reschedule(tx, ctx, row);
    }
    return this.applyProviderState(tx, ctx, row, authorization);
  }

  private async applyCancelOutcome(tx: Tx, ctx: TefActorContext, row: CardTransactionRow, received: Outcome): Promise<{ row: CardTransactionRow; refused: string | null }> {
    const outcome: Answer = received.kind === 'missing' ? { kind: 'error', error: NO_ANSWER } : received;
    if (outcome.kind === 'result' && outcome.authorization.status === 'cancelada') {
      const after = await this.write(tx, ctx, row, { status: 'cancelada', pendingOperation: null, nextCheckAt: null, resolvedAt: this.now().toISOString() },
        'pos.tef.cancelada', `Cobrança de ${brl(row.amountCents)} desfeita na maquininha`);
      return { row: after, refused: null };
    }
    if (outcome.kind === 'error' && outcome.error.failure === 'incerto') {
      return { row: await this.markUncertain(tx, ctx, row, 'cancelamento', outcome.error.message), refused: null };
    }
    // Recusado (ou a maquininha disse outro estado): nada foi desfeito; a cobrança volta ao estado de antes.
    const message = outcome.kind === 'error' ? outcome.error.message : 'A maquininha não desfez a cobrança.';
    const after = await this.write(tx, ctx, row, { pendingOperation: null }, 'pos.tef.cancelamento_recusado',
      `A maquininha recusou desfazer a cobrança de ${brl(row.amountCents)}: ${message}`);
    return { row: after, refused: `A maquininha recusou desfazer a cobrança: ${message}` };
  }

  private async applyProviderState(tx: Tx, ctx: TefActorContext, row: CardTransactionRow, authorization: CardAuthorization): Promise<CardTransactionRow> {
    const base: CardTransactionPatch = { providerRef: row.providerRef ?? authorization.transactionRef };
    const resolvedAt = this.now().toISOString();
    if (authorization.status === 'aprovada') {
      const fee = cardFee(await this.backend.repository.feeConfig(tx, ctx.scope), {
        method: row.method, installments: row.installments, brand: authorization.brand, amountCents: row.amountCents,
      });
      return this.write(tx, ctx, row, {
        ...base, status: 'aprovada', pendingOperation: null, nsu: authorization.nsu, authorizationCode: authorization.authorizationCode,
        brand: authorization.brand, cardLast4: authorization.cardLast4, acquirerCnpj: authorization.acquirerCnpj ?? null, feePpm: fee?.ppm ?? null, feeCents: fee?.cents ?? null, nextCheckAt: null,
        uncertainSince: null, resolvedAt, ...(authorization.confirmed ? { confirmedAt: resolvedAt } : {}),
      }, 'pos.tef.aprovada', `Cobrança no cartão aprovada: ${brl(row.amountCents)}, ${authorization.brand ?? 'bandeira não informada'}, NSU ${authorization.nsu}`);
    }
    if (authorization.status === 'negada') {
      return this.write(tx, ctx, row, { ...base, status: 'negada', pendingOperation: null, declineReason: authorization.declineReason, nextCheckAt: null, resolvedAt },
        'pos.tef.negada', `Cobrança no cartão recusada: ${authorization.declineReason ?? 'sem motivo informado'}`);
    }
    if (authorization.status === 'cancelada') {
      return this.write(tx, ctx, row, { ...base, status: 'cancelada', pendingOperation: null, nextCheckAt: null, resolvedAt },
        'pos.tef.cancelada', `Cobrança de ${brl(row.amountCents)} aparece desfeita na maquininha`);
    }
    // Pendente: a maquininha conhece a cobrança e ainda espera (o cliente com o cartão). Consulta em seguida.
    const since = row.uncertainSince ?? row.createdAt;
    // Primeiro aviso de pendente (logo depois de enviar): 1ª consulta em 1 min, como a incerta; depois, a escala normal.
    const firstAcknowledgment = row.providerRef === null && row.checkAttempts === 0;
    const next: CardTransactionPatch = firstAcknowledgment
      ? { checkAttempts: 0, nextCheckAt: new Date(this.now().getTime() + TEF_RECHECK_DELAYS_MIN[0]! * 60_000).toISOString() }
      : this.schedule(row, since);
    return this.write(tx, ctx, row, { ...base, status: 'pendente', pendingOperation: 'autorizacao', uncertainSince: since, ...next },
      row.status === 'pendente' && row.providerRef ? null : 'pos.tef.pendente', 'Cobrança no cartão aguardando o cliente na maquininha');
  }

  private async markUncertain(tx: Tx, ctx: TefActorContext, row: CardTransactionRow, operation: 'autorizacao' | 'cancelamento', why: string): Promise<CardTransactionRow> {
    const now = this.now();
    return this.write(tx, ctx, row, {
      status: 'incerta', pendingOperation: operation, uncertainSince: now.toISOString(), checkAttempts: 0,
      nextCheckAt: new Date(now.getTime() + TEF_RECHECK_DELAYS_MIN[0]! * 60_000).toISOString(),
    }, 'pos.tef.incerta', `${operation === 'autorizacao' ? 'Cobrança' : 'Desfazimento'} no cartão sem resposta da maquininha (${brl(row.amountCents)}): ${why} Nova tentativa só depois da consulta.`);
  }

  private async reschedule(tx: Tx, ctx: TefActorContext, row: CardTransactionRow): Promise<CardTransactionRow> {
    const since = row.uncertainSince ?? row.createdAt;
    const next = this.schedule(row, since);
    const alerting = next.alertedAt !== undefined;
    return this.write(tx, ctx, row, next, alerting ? 'pos.tef.alerta' : null,
      `Cobrança no cartão de ${brl(row.amountCents)} continua sem resultado há mais de 30 minutos: confira na maquininha e no extrato da adquirente.`);
  }

  /** Próxima consulta (1, 2, 5, 5… min; depois do alerta, a cada 30 min) e o alerta aos 30 min. */
  private schedule(row: CardTransactionRow, since: string): CardTransactionPatch {
    const now = this.now().getTime();
    const attempts = row.checkAttempts + 1;
    const overdue = now - Date.parse(since) >= TEF_ALERT_AFTER_MS;
    const delay = overdue ? AFTER_ALERT_DELAY_MS : (TEF_RECHECK_DELAYS_MIN[Math.min(attempts, TEF_RECHECK_DELAYS_MIN.length - 1)]! * 60_000);
    return {
      checkAttempts: attempts,
      nextCheckAt: new Date(now + delay).toISOString(),
      ...(overdue && !row.alertedAt ? { alertedAt: new Date(now).toISOString() } : {}),
    };
  }

  private windowPassed(since: string): boolean {
    return this.now().getTime() - Date.parse(since) >= this.windowMs;
  }


  private async write(tx: Tx, ctx: TefActorContext, row: CardTransactionRow, patch: CardTransactionPatch, action: string | null, summary: string): Promise<CardTransactionRow> {
    const updated = await this.backend.repository.update(tx, ctx.scope, row.id, row.version, patch, ctx.actorId);
    if (!updated) throw new TefError('POS_TEF_CONCURRENT_UPDATE');
    if (action) {
      await ctx.audit({
        action, resource: 'pos_card_transactions', recordId: row.id, scope: { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId }, summary,
        before: auditView(row), after: auditView(updated),
      }, this.backend.auditTransaction(tx));
    }
    return updated;
  }

  /* ---------------------------------------- apoio --------------------------------------------- */

  private async callProvider(call: () => Promise<CardAuthorization | null>): Promise<Outcome> {
    try {
      const authorization = await call();
      return authorization === null ? { kind: 'missing' } : { kind: 'result', authorization };
    } catch (error) {
      if (error instanceof CardTerminalError) return { kind: 'error', error };
      // Erro inesperado do adaptador: falha fechada como incerto (pode ter cobrado).
      return { kind: 'error', error: new CardTerminalError('incerto', 'TEF_PROVIDER_UNEXPECTED', 'Erro inesperado ao falar com a maquininha. A cobrança fica incerta até a consulta.') };
    }
  }

  private async replayStart(tx: Tx, ctx: TefActorContext, existing: CardTransactionRow, fingerprint: string): Promise<CardTransactionRow> {
    if (existing.requestFingerprint !== fingerprint) throw new TefError('POS_TEF_IDEMPOTENCY_CONFLICT');
    await this.requireRowOwner(tx, ctx, existing, 'create');
    return existing;
  }

  private async visibleRow(tx: Tx, scope: TefScope, id: string, ownerId: string | null): Promise<CardTransactionRow> {
    const row = await this.backend.repository.find(tx, scope, idOf(id, 'Cobrança'));
    if (!row) throw new TefError('POS_TEF_TRANSACTION_NOT_FOUND');
    if (ownerId !== null && (await this.backend.repository.shiftOwner(tx, scope, row.shiftId)) !== ownerId) {
      throw hiddenRecord(new TefError('POS_TEF_TRANSACTION_NOT_FOUND'), { code: 'ACCESS_OWN_ONLY', resource: 'pos', action: 'view' });
    }
    return row;
  }

  private async requireRowOwner(tx: Tx, ctx: TefActorContext, row: CardTransactionRow, action: 'create'): Promise<void> {
    if (!ctx.ownOnly) return;
    this.requireOwner(ctx, await this.backend.repository.shiftOwner(tx, ctx.scope, row.shiftId), action, 'POS_TEF_TRANSACTION_NOT_FOUND');
  }

  /** "Só os seus" (ADR-0008 §2.2, H13): turno alheio responde como o inexistente. */
  private requireOwner(ctx: TefActorContext, ownerId: string | null, action: 'create', notFound: 'POS_TEF_SHIFT_NOT_FOUND' | 'POS_TEF_TRANSACTION_NOT_FOUND'): void {
    if (!ctx.ownOnly || ownerId === ctx.actorId) return;
    throw hiddenRecord(new TefError(notFound), { code: 'ACCESS_OWN_ONLY', resource: 'pos', action });
  }

  private async run<T>(scope: TefScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      throw translateTefError(error);
    }
  }
}

function isOpen(row: Pick<CardTransaction, 'status' | 'pendingOperation'>): boolean {
  return row.status === 'pendente' || row.status === 'incerta' || (row.status === 'aprovada' && row.pendingOperation === 'cancelamento');
}

/* ------------------------------------------------------------------------------------------------
 * Para a venda v2 (D3): conferir e ligar a cobrança aprovada DENTRO da transação da venda.
 * ---------------------------------------------------------------------------------------------- */

/**
 * D3 chama na ordem T1 (logo depois da reivindicação da venda, antes do estoque): trava a cobrança (`FOR UPDATE`) e confere
 * que está aprovada, sem desfazimento em curso, sem venda, no MESMO turno, com a mesma forma, parcelas e valor. Qualquer
 * diferença → 422 POS_TEF_TRANSACTION_REQUIRED (ADR-0008 §8).
 */
export async function lockApprovedTefForSale<Tx>(repository: TefRepository<Tx>, tx: Tx, scope: TefScope,
  input: { transactionId: string; shiftId: string; method: CardMethod; installments: number; amountCents: number }): Promise<CardTransactionRow> {
  const row = isTefId(input.transactionId) ? await repository.lock(tx, scope, input.transactionId) : null;
  if (!row || row.status !== 'aprovada' || row.pendingOperation !== null || row.saleId !== null || row.shiftId !== input.shiftId.toLowerCase()
      || row.method !== input.method || row.installments !== input.installments || row.amountCents !== input.amountCents) {
    throw new TefSaleLinkError();
  }
  return row;
}

/** Liga a cobrança à venda (T7 da venda). A coluna `sale_id` só é gravada uma vez (o banco recusa trocar). */
export async function linkTefToSale<Tx>(repository: TefRepository<Tx>, tx: Tx, scope: TefScope, row: CardTransactionRow, saleId: string, actorId: string): Promise<CardTransactionRow> {
  const updated = await repository.update(tx, scope, row.id, row.version, { saleId: idOf(saleId, 'Venda') }, actorId);
  if (!updated) throw new TefError('POS_TEF_CONCURRENT_UPDATE');
  return updated;
}

/** Cartão sem cobrança aprovada correspondente (código da ADR-0008 §8, usado pela venda v2). */
export class TefSaleLinkError extends Error {
  readonly expose = true;
  readonly statusCode = 422;
  readonly code = 'POS_TEF_TRANSACTION_REQUIRED';

  constructor() {
    super('O pagamento em cartão precisa de uma cobrança aprovada na maquininha, deste turno, com a mesma forma, parcelas e valor. Cobre na maquininha e tente de novo.');
    this.name = 'TefSaleLinkError';
  }
}
