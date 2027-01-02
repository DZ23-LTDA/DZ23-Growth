import { assertSafeCents, formatBRL } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { bestEffort } from '../best-effort.js';
import { postgresShiftCloseGuard } from '../offline-sync/shift-close-guard.js';
import {
  approvalPreviewHash,
  availableCashCents,
  buildClosingLines,
  closingPreviewHash,
  expectedByMethod,
  forceClosePreviewHash,
  requireReason,
  shiftRequestFingerprint,
} from './closing.js';
import { InMemoryShiftRepository } from './in-memory-shift.repository.js';
import { PostgresShiftRepository, isEventKeyConflict, translateShiftError } from './shift.repository.js';
import { SHIFT_CLOSING_METHODS, ShiftError } from './shift.types.js';

import type { AccessAction } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { SaleFiscalBlock } from '../../sales/sale-price.port.js';
import type { InMemoryShiftOptions } from './in-memory-shift.repository.js';
import type { ShiftRepository } from './shift.repository.js';
import type {
  CashMovement,
  ClosingFacts,
  ClosingLine,
  ClosingLineRow,
  ExpectedLine,
  InformedLine,
  PosActorContext,
  Shift,
  ShiftCashMovementType,
  ShiftClosingMethod,
  ShiftEventRow,
  ShiftGuardReport,
  ShiftRow,
  ShiftSalesSummary,
  ShiftScope,
  ShiftStatus,
} from './shift.types.js';

/**
 * F5-D2 (ADR-0008 §2.2–§2.4 e §2.9): regras do turno do PDV que não dependem de HTTP. Quem pode o quê é decidido na rota
 * (`plugins/pos-v2.ts` e, no caminho antigo, `routes/pos/pos.handlers.ts`); aqui ficam estados, travas, "só os seus"
 * dentro da trava, idempotência, fechamento por forma, prévias e histórico.
 *
 * Cada operação é UMA transação da empresa (preparar fora, conferir dentro; nenhuma segunda conexão):
 *   1. `SELECT … FOR UPDATE` no turno — T6 da ADR-0007 §2.9, o único registro travado; nada de estoque;
 *   2. "só os seus": o dono do turno (quem abriu) é conferido AQUI, sob a trava (não há janela entre conferir e gravar);
 *   3. idempotência: a mesma chave com o mesmo pedido devolve o mesmo resultado (`replayed`); com outro pedido, 409;
 *   4. reconferência do estado e do `previewHash` (mudou → 409 POS_SHIFT_PREVIEW_STALE);
 *   5. só inserções (T7): movimento, evento (só-inserção), linhas do fechamento (só-inserção, `closing_seq` novo) e a
 *      trilha na MESMA transação; por fim o estado do turno (`version + 1`).
 * Nenhuma venda mexe na linha do turno (a venda da D3 trava o turno com `FOR SHARE`, por último).
 */
export interface ShiftBackend<Tx = unknown> {
  readonly repository: ShiftRepository<Tx>;
  transaction<T>(scope: ShiftScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** F5-D6: a guarda real do fechamento que acompanha o backend (Postgres); a opção `guard` do serviço tem prioridade. */
  readonly closeGuard?: ShiftCloseGuard<Tx>;
}

export function postgresShiftBackend(database: DatabaseService): ShiftBackend<DatabaseTransaction> {
  return {
    repository: new PostgresShiftRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
    // F5-D6 (ADR-0008 §2.9): aparelhos do terminal com venda na fila ou sem notícia há mais de 5 min recusam o fechamento.
    closeGuard: postgresShiftCloseGuard,
  };
}

export type InMemoryShiftBackend = ShiftBackend<unknown> & { readonly memory: InMemoryShiftRepository };

export function inMemoryShiftBackend(options: InMemoryShiftOptions = {}): InMemoryShiftBackend {
  const memory = new InMemoryShiftRepository(options);
  let queue: Promise<unknown> = Promise.resolve();
  return {
    repository: memory,
    // Uma transação por vez (como a trava do turno) e desfeita se a operação falhar.
    transaction: <T>(_scope: ShiftScope, work: (tx: unknown) => Promise<T>): Promise<T> => {
      const run = queue.then(async () => {
        const before = memory.snapshot();
        try {
          return await work(undefined);
        } catch (error) {
          memory.restore(before);
          throw error;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
    auditTransaction: () => undefined,
    memory,
  };
}

/**
 * Guarda do fechamento (ADR-0008 §2.9): aparelhos do terminal com venda offline na fila ou sem notícia há mais de 5 min
 * recusam o fechamento (409 POS_SHIFT_HAS_PENDING_SYNC); forçar exige `pos.approve`. A D2 entrega a porta com a
 * implementação que sempre libera; a D6 liga a real (lê `pos_devices` na mesma transação).
 */
export interface ShiftCloseGuard<Tx = unknown> {
  check(tx: Tx, scope: ShiftScope, shift: ShiftRow): Promise<ShiftGuardReport>;
}

export const allowAllShiftCloseGuard: ShiftCloseGuard<unknown> = { check: async () => ({ allowed: true, devices: [] }) };

/** FIX-O10B (1B-B-02): cobrança de cartão em aberto tem o seu próprio 409 (a lista vai junto); senão, a pendência offline. */
function guardRefusal(guard: ShiftGuardReport): ShiftError {
  if (guard.cards) return new ShiftError('POS_SHIFT_HAS_OPEN_CARD_CHARGES', undefined, { cards: guard.cards, devices: guard.devices });
  return new ShiftError('POS_SHIFT_HAS_PENDING_SYNC', undefined, { devices: guard.devices });
}

export type ShiftServiceOptions<Tx> = {
  guard?: ShiftCloseGuard<Tx>;
  now?: () => Date;
  /** R27: o que impede a nota do caixa hoje (`null` = nada). Falha ou demora não seguram a abertura. */
  fiscalReadiness?: (scope: ShiftScope) => Promise<SaleFiscalBlock | null>;
};

export type ShiftResult = { shift: Shift; replayed: boolean };
export type CashMovementResult = { movement: CashMovement; shift: Shift; replayed: boolean };
export type ClosingResult = { shift: Shift; closing: { closingSeq: number; lines: ClosingLine[] }; replayed: boolean };

export interface ClosingPreview {
  shift: Shift;
  /** Fechamento cego (`pos_settings.blind_closing`): o esperado só aparece depois que a contagem é gravada. */
  blind: boolean;
  lines: Array<{ method: ShiftClosingMethod; expectedCents: number | null }>;
  previewHash: string;
  /** Prévia de forçar fechamento (`pos.approve`): o hash inclui o que a guarda acusou. */
  guard: ShiftGuardReport;
  forceClosePreviewHash: string;
}

export interface ShiftDetail {
  shift: Shift;
  /** Fechamento vigente (o último `closing_seq`); nulo se nunca fechado. */
  closing: { closingSeq: number; lines: ClosingLine[] } | null;
  divergenceAccepted: boolean;
  /** Prévia de reabrir (turno fechado ou divergente) e de aceitar divergência (turno divergente). */
  reopenPreviewHash: string | null;
  acceptDivergencePreviewHash: string | null;
}

export interface ShiftHistory {
  shift: Shift;
  events: ShiftEventRow[];
  closings: Array<{ closingSeq: number; lines: ClosingLine[] }>;
}

export interface CloseInput { informed: InformedLine[]; previewHash: string; idempotencyKey: string }
export interface ApprovalInput { reason: string; previewHash: string; idempotencyKey: string }

const OPEN_STATES: readonly ShiftStatus[] = ['aberto', 'fechando'];
const CLOSED_STATES: readonly ShiftStatus[] = ['fechado', 'divergente'];

const methodOrder = (method: ShiftClosingMethod) => SHIFT_CLOSING_METHODS.indexOf(method);

export function toShift(row: ShiftRow, closingSeq: number): Shift {
  return {
    id: row.id, terminalId: row.terminalId, businessUnitId: row.businessUnitId, operator: row.operator, ownerId: row.createdBy, status: row.status,
    initialAmountCents: row.initialAmountCents, expectedAmountCents: row.expectedAmountCents, informedAmountCents: row.informedAmountCents,
    differenceCents: row.differenceCents, version: row.version, openedAt: row.openedAt, closedAt: row.closedAt, closingSeq,
  };
}

function groupClosings(rows: readonly ClosingLineRow[]): Array<{ closingSeq: number; lines: ClosingLine[] }> {
  const bySeq = new Map<number, ClosingLine[]>();
  for (const row of rows) {
    const { closingSeq, createdAt: _at, createdBy: _by, ...line } = row;
    bySeq.set(closingSeq, [...(bySeq.get(closingSeq) ?? []), line]);
  }
  return [...bySeq.entries()].sort(([a], [b]) => a - b)
    .map(([closingSeq, lines]) => ({ closingSeq, lines: lines.sort((a, b) => methodOrder(a.method) - methodOrder(b.method)) }));
}

function requireKey(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (key.length < 16 || key.length > 128) throw new ShiftError('POS_SHIFT_INVALID', 'Chave de envio (idempotencyKey): use de 16 a 128 caracteres.');
  return key;
}

function requireCents(value: unknown, field: string, { positive }: { positive: boolean }): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || (positive && value === 0)) {
    throw new ShiftError('POS_SHIFT_INVALID', `${field}: use um valor em centavos inteiro${positive ? ' maior que zero' : ', zero ou positivo'}.`);
  }
  return assertSafeCents(value, field);
}

export class ShiftService<Tx = unknown> {
  private readonly guard: ShiftCloseGuard<Tx>;
  private readonly now: () => Date;
  private readonly fiscalReadiness: ShiftServiceOptions<Tx>['fiscalReadiness'];

  constructor(private readonly backend: ShiftBackend<Tx>, options: ShiftServiceOptions<Tx> = {}) {
    this.guard = options.guard ?? backend.closeGuard ?? (allowAllShiftCloseGuard as ShiftCloseGuard<Tx>);
    this.fiscalReadiness = options.fiscalReadiness;
    this.now = options.now ?? (() => new Date());
  }

  private get repo(): ShiftRepository<Tx> {
    return this.backend.repository;
  }

  /* ------------------------------------------------------------------------------------------
   * Abrir
   * ---------------------------------------------------------------------------------------- */

  /**
   * Abre turno no terminal (`pos.create`). Terminal com turno aberto ou em fechamento → 409 POS_SHIFT_ALREADY_OPEN.
   * R27: com a nota do caixa travada, a pessoa confirma uma vez, aqui (409 POS_SHIFT_FISCAL_NOT_READY com os motivos e o `readinessHash`);
   * nenhuma venda do turno pergunta de novo.
   */
  async open(ctx: PosActorContext, input: { terminalId: string; initialAmountCents: number; operator: string; acknowledgeFiscalBlock?: { readinessHash: string } | undefined },
    idempotencyKey: string): Promise<ShiftResult> {
    const key = requireKey(idempotencyKey);
    const initialAmountCents = requireCents(input.initialAmountCents, 'Dinheiro inicial', { positive: false });
    const operator = typeof input.operator === 'string' ? input.operator.trim() : '';
    if (operator.length === 0 || operator.length > 160) throw new ShiftError('POS_SHIFT_INVALID', 'Operador: informe o nome de quem abre o caixa (até 160 caracteres).');
    const terminalId = String(input.terminalId ?? '').toLowerCase();
    const fingerprint = shiftRequestFingerprint('abrir', { terminalId, initialAmountCents, operator });
    const { fiscalReadiness } = this;
    const block = fiscalReadiness ? await bestEffort(() => fiscalReadiness(ctx.scope)) : null;
    try {
      return await this.run(ctx.scope, async (tx) => {
        const prior = await this.priorEvent(tx, ctx, key, fingerprint);
        if (prior) return { shift: await this.shiftView(tx, ctx, prior.registerId), replayed: true };
        const terminal = await this.repo.findTerminal(tx, ctx.scope, terminalId);
        if (!terminal) throw new ShiftError('POS_TERMINAL_NOT_FOUND');
        if (!terminal.active) throw new ShiftError('POS_TERMINAL_INACTIVE');
        if (await this.repo.openShiftOfTerminal(tx, ctx.scope, terminal.id)) throw new ShiftError('POS_SHIFT_ALREADY_OPEN');
        if (block && input.acknowledgeFiscalBlock?.readinessHash !== block.readinessHash) {
          throw new ShiftError('POS_SHIFT_FISCAL_NOT_READY', undefined, { readinessHash: block.readinessHash, reasons: block.reasons });
        }
        const row = await this.repo.insertShift(tx, ctx.scope, { terminalId: terminal.id, businessUnitId: terminal.businessUnitId, operator, initialAmountCents, actorId: ctx.actorId });
        await this.repo.insertEvent(tx, ctx.scope, {
          registerId: row.id, eventType: 'aberto', amountCents: initialAmountCents, payload: { terminalId: terminal.id, operador: operator },
          idempotencyKey: key, requestFingerprint: fingerprint, createdBy: ctx.actorId,
        });
        await this.audit(ctx, tx, { action: 'pos.shift.opened', resource: 'pos_shift_events', recordId: row.id,
          summary: `Turno aberto no caixa com ${formatBRL(initialAmountCents)} em dinheiro${block ? '; quem abriu está ciente de que as notas não estão saindo pelo DZ23' : ''}`,
          after: { terminalId: terminal.id, initialAmountCents, operator, ...(block ? { notasTravadas: block.reasons.map((reason) => reason.code) } : {}) } });
        return { shift: toShift(row, 0), replayed: false };
      });
    } catch (error) {
      // Corrida com a mesma chave: o segundo esbarra no índice do terminal (ou no da chave) e devolve o do primeiro.
      if (!(error instanceof ShiftError) || !['POS_SHIFT_ALREADY_OPEN', 'POS_SHIFT_IDEMPOTENCY_CONFLICT'].includes(error.code)) throw error;
      const replay = await this.run(ctx.scope, async (tx) => {
        const prior = await this.priorEvent(tx, ctx, key, fingerprint);
        return prior ? { shift: await this.shiftView(tx, ctx, prior.registerId), replayed: true } : null;
      });
      if (!replay) throw error;
      return replay;
    }
  }

  /* ------------------------------------------------------------------------------------------
   * Sangria e suprimento
   * ---------------------------------------------------------------------------------------- */

  /**
   * Sangria/suprimento (`pos.create`, só no próprio turno), idempotente no servidor (ADR-0008 H10). Turno em fechamento →
   * 409 POS_SHIFT_CLOSING; fechado → 409 POS_SHIFT_CLOSED; sangria maior que o dinheiro esperado (calculado SOB a trava) →
   * 409 POS_CASH_INSUFFICIENT com o disponível.
   */
  async cashMovement(ctx: PosActorContext, shiftId: string, input: { type: ShiftCashMovementType; amountCents: number; reason: string }, idempotencyKey: string): Promise<CashMovementResult> {
    const key = requireKey(idempotencyKey);
    return this.run(ctx.scope, (tx) => this.cashMovementIn(tx, ctx, shiftId, input, key));
  }

  private async cashMovementIn(tx: Tx, ctx: PosActorContext, shiftId: string, input: { type: ShiftCashMovementType; amountCents: number; reason: string; operator?: string },
    key: string | null): Promise<CashMovementResult> {
    if (input.type !== 'sangria' && input.type !== 'suprimento') throw new ShiftError('POS_SHIFT_INVALID', 'Tipo do movimento: use sangria ou suprimento.');
    const amountCents = requireCents(input.amountCents, 'Valor', { positive: true });
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length === 0 || reason.length > 500) throw new ShiftError('POS_SHIFT_INVALID', 'Motivo do movimento: informe o motivo (até 500 caracteres).');
    const fingerprint = shiftRequestFingerprint(input.type, { shiftId: shiftId.toLowerCase(), amountCents, reason });
    const shift = await this.lockOwned(tx, ctx, shiftId, 'create');
    const prior = key ? await this.priorEvent(tx, ctx, key, fingerprint) : null;
    if (prior) {
      const movement = prior.cashMovementId ? await this.repo.findCashMovement(tx, ctx.scope, prior.cashMovementId) : null;
      if (!movement) throw new ShiftError('POS_SHIFT_IDEMPOTENCY_CONFLICT');
      return { movement, shift: await this.shiftView(tx, ctx, shift.id), replayed: true };
    }
    this.requireOpenForOperation(shift);
    if (input.type === 'sangria') {
      const available = availableCashCents(await this.facts(tx, ctx.scope, shift));
      if (amountCents > available) {
        throw new ShiftError('POS_CASH_INSUFFICIENT',
          `A sangria de ${formatBRL(amountCents)} é maior que o dinheiro esperado no caixa (${formatBRL(Math.max(0, available))}). Confira o valor e tente de novo.`,
          { availableCents: available, requestedCents: amountCents });
      }
    }
    const movement = await this.repo.insertCashMovement(tx, ctx.scope, {
      shiftId: shift.id, businessUnitId: shift.businessUnitId, type: input.type, amountCents, reason, operator: input.operator ?? shift.operator, actorId: ctx.actorId,
    });
    await this.repo.insertEvent(tx, ctx.scope, {
      registerId: shift.id, eventType: input.type, amountCents, cashMovementId: movement.id, payload: { motivo: reason },
      idempotencyKey: key, requestFingerprint: key ? fingerprint : null, createdBy: ctx.actorId,
    });
    const updated = await this.repo.updateShift(tx, ctx.scope, shift.id, shift.version, { status: shift.status, actorId: ctx.actorId });
    await this.audit(ctx, tx, { action: `pos.cash.${input.type}`, resource: 'pos_shift_events', recordId: shift.id,
      summary: `${input.type === 'sangria' ? 'Sangria' : 'Suprimento'} de ${formatBRL(amountCents)} no caixa`, after: { movementId: movement.id, amountCents, reason } });
    return { movement, shift: toShift(updated, await this.repo.closingSeq(tx, ctx.scope, shift.id)), replayed: false };
  }

  /* ------------------------------------------------------------------------------------------
   * Iniciar / cancelar fechamento
   * ---------------------------------------------------------------------------------------- */

  /** `pos.edit`, só o próprio turno: aberto → fechando (evento `fechamento_iniciado`). */
  async startClosing(ctx: PosActorContext, shiftId: string, idempotencyKey: string): Promise<ShiftResult> {
    return this.transition(ctx, shiftId, idempotencyKey, {
      operation: 'iniciar_fechamento', from: 'aberto', to: 'fechando', event: 'fechamento_iniciado', audit: 'pos.shift.closing_started',
      summary: 'Fechamento do caixa iniciado', wrongState: (status) => (status === 'fechando' ? 'POS_SHIFT_CLOSING' : 'POS_SHIFT_CLOSED'),
    });
  }

  /** `pos.edit`, só o próprio turno: fechando → aberto (evento `fechamento_cancelado`). */
  async cancelClosing(ctx: PosActorContext, shiftId: string, idempotencyKey: string): Promise<ShiftResult> {
    return this.transition(ctx, shiftId, idempotencyKey, {
      operation: 'cancelar_fechamento', from: 'fechando', to: 'aberto', event: 'fechamento_cancelado', audit: 'pos.shift.closing_canceled',
      summary: 'Fechamento do caixa cancelado; o caixa voltou a vender', wrongState: (status) => (status === 'aberto' ? 'POS_SHIFT_NOT_CLOSING' : 'POS_SHIFT_CLOSED'),
    });
  }

  private async transition(ctx: PosActorContext, shiftId: string, idempotencyKey: string, spec: {
    operation: string; from: ShiftStatus; to: ShiftStatus; event: 'fechamento_iniciado' | 'fechamento_cancelado'; audit: string; summary: string;
    wrongState: (status: ShiftStatus) => 'POS_SHIFT_CLOSING' | 'POS_SHIFT_CLOSED' | 'POS_SHIFT_NOT_CLOSING';
  }): Promise<ShiftResult> {
    const key = requireKey(idempotencyKey);
    const fingerprint = shiftRequestFingerprint(spec.operation, { shiftId: shiftId.toLowerCase() });
    return this.run(ctx.scope, async (tx) => {
      const shift = await this.lockOwned(tx, ctx, shiftId, 'edit');
      const prior = await this.priorEvent(tx, ctx, key, fingerprint);
      if (prior) return { shift: await this.shiftView(tx, ctx, shift.id), replayed: true };
      if (shift.status !== spec.from) throw new ShiftError(spec.wrongState(shift.status));
      await this.repo.insertEvent(tx, ctx.scope, { registerId: shift.id, eventType: spec.event, idempotencyKey: key, requestFingerprint: fingerprint, createdBy: ctx.actorId });
      const updated = await this.repo.updateShift(tx, ctx.scope, shift.id, shift.version, { status: spec.to, actorId: ctx.actorId });
      await this.audit(ctx, tx, { action: spec.audit, resource: 'pos_shift_events', recordId: shift.id, summary: spec.summary,
        before: { status: shift.status }, after: { status: spec.to } });
      return { shift: toShift(updated, await this.repo.closingSeq(tx, ctx.scope, shift.id)), replayed: false };
    });
  }

  /* ------------------------------------------------------------------------------------------
   * Prévia e fechamento
   * ---------------------------------------------------------------------------------------- */

  /** Prévia do fechamento (turno aberto ou em fechamento). Fechamento cego: as linhas vêm sem o esperado. */
  async closingPreview(ctx: PosActorContext, shiftId: string): Promise<ClosingPreview> {
    return this.run(ctx.scope, async (tx) => {
      const shift = await this.readOwned(tx, ctx, shiftId, 'edit');
      if (!OPEN_STATES.includes(shift.status)) throw new ShiftError('POS_SHIFT_CLOSED');
      const facts = await this.facts(tx, ctx.scope, shift);
      const expected = expectedByMethod(facts);
      const previewHash = closingPreviewHash({ shiftId: shift.id, version: shift.version, status: shift.status, lines: expected, facts });
      const { blindClosing } = await this.repo.settings(tx, ctx.scope);
      const guard = await this.guard.check(tx, ctx.scope, shift);
      return {
        shift: toShift(shift, await this.repo.closingSeq(tx, ctx.scope, shift.id)),
        blind: blindClosing,
        lines: expected.map((line) => ({ method: line.method, expectedCents: blindClosing ? null : line.expectedCents })),
        previewHash,
        guard,
        forceClosePreviewHash: forceClosePreviewHash(previewHash, guard),
      };
    });
  }

  /**
   * Fechar (`pos.edit`, só o próprio turno). Aceito de aberto (a passagem por fechando acontece nesta transação) ou de
   * fechando; com fechamento cego, só de fechando. Reconfere o `previewHash` sob a trava, chama a guarda de pendência
   * offline ANTES de gravar, grava `closing_seq + 1` (linhas só-inserção), o evento `fechamento` e o estado
   * (fechado | divergente). Diferença ≠ 0 sem justificativa → 422.
   */
  async close(ctx: PosActorContext, shiftId: string, input: CloseInput): Promise<ClosingResult> {
    const key = requireKey(input.idempotencyKey);
    const fingerprint = shiftRequestFingerprint('fechar', { shiftId: shiftId.toLowerCase(), informed: this.informedForHash(input.informed), previewHash: input.previewHash });
    return this.run(ctx.scope, async (tx) => {
      const shift = await this.lockOwned(tx, ctx, shiftId, 'edit');
      const prior = await this.priorEvent(tx, ctx, key, fingerprint);
      if (prior) return this.closingReplay(tx, ctx, shift.id, prior);
      if (CLOSED_STATES.includes(shift.status)) throw new ShiftError('POS_SHIFT_CLOSED');
      const { blindClosing } = await this.repo.settings(tx, ctx.scope);
      if (blindClosing && shift.status !== 'fechando') {
        throw new ShiftError('POS_SHIFT_NOT_CLOSING', 'Esta empresa usa fechamento cego: inicie o fechamento, conte o caixa e depois informe a contagem.');
      }
      const facts = await this.facts(tx, ctx.scope, shift);
      const expected = expectedByMethod(facts);
      this.requireFreshPreview(input.previewHash, closingPreviewHash({ shiftId: shift.id, version: shift.version, status: shift.status, lines: expected, facts }));
      const guard = await this.guard.check(tx, ctx.scope, shift);
      if (!guard.allowed) throw guardRefusal(guard);
      return this.writeClosing(tx, ctx, shift, expected, input.informed, { key, fingerprint, eventType: 'fechamento', guard, reason: null });
    });
  }

  /**
   * Forçar fechamento (`pos.approve`, motivo e prévia com o que a guarda acusou): aberto|fechando → fechado|divergente
   * mesmo com aparelho pendente; evento `fechamento_forcado` com aparelhos e pendências (a perda fica registrada).
   */
  async forceClose(ctx: PosActorContext, shiftId: string, input: ApprovalInput & { informed: InformedLine[] }): Promise<ClosingResult> {
    const key = requireKey(input.idempotencyKey);
    const reason = requireReason(input.reason);
    const fingerprint = shiftRequestFingerprint('forcar_fechamento', {
      shiftId: shiftId.toLowerCase(), informed: this.informedForHash(input.informed), previewHash: input.previewHash, reason,
    });
    return this.run(ctx.scope, async (tx) => {
      const shift = await this.lockOwned(tx, ctx, shiftId, 'approve');
      const prior = await this.priorEvent(tx, ctx, key, fingerprint);
      if (prior) return this.closingReplay(tx, ctx, shift.id, prior);
      if (CLOSED_STATES.includes(shift.status)) throw new ShiftError('POS_SHIFT_CLOSED');
      const facts = await this.facts(tx, ctx.scope, shift);
      const expected = expectedByMethod(facts);
      const guard = await this.guard.check(tx, ctx.scope, shift);
      const closingHash = closingPreviewHash({ shiftId: shift.id, version: shift.version, status: shift.status, lines: expected, facts });
      this.requireFreshPreview(input.previewHash, forceClosePreviewHash(closingHash, guard));
      return this.writeClosing(tx, ctx, shift, expected, input.informed, { key, fingerprint, eventType: 'fechamento_forcado', guard, reason });
    });
  }

  private async writeClosing(tx: Tx, ctx: PosActorContext, shift: ShiftRow, expected: ExpectedLine[], informed: InformedLine[], options: {
    key: string | null; fingerprint: string | null; eventType: 'fechamento' | 'fechamento_forcado'; guard: ShiftGuardReport; reason: string | null;
    payload?: Record<string, unknown>; notes?: string | null;
  }): Promise<ClosingResult> {
    const { lines, status } = buildClosingLines(expected, informed);
    const closingSeq = (await this.repo.closingSeq(tx, ctx.scope, shift.id)) + 1;
    await this.repo.insertClosingLines(tx, ctx.scope, shift.id, closingSeq, lines, ctx.actorId);
    const forced = options.eventType === 'fechamento_forcado';
    await this.repo.insertEvent(tx, ctx.scope, {
      registerId: shift.id, eventType: options.eventType, closingSeq,
      ...(forced ? { reason: options.reason, approvedBy: ctx.actorId } : {}),
      payload: {
        estado: status, deAberto: shift.status === 'aberto',
        linhas: lines.map((line) => ({ forma: line.method, esperado: line.expectedCents, informado: line.informedCents, diferenca: line.differenceCents })),
        ...(forced ? { aparelhos: options.guard.devices, ...(options.guard.cards ? { cartoes: options.guard.cards } : {}) } : {}),
        ...(options.payload ?? {}),
      },
      idempotencyKey: options.key, requestFingerprint: options.key ? options.fingerprint : null, createdBy: ctx.actorId,
    });
    const cash = lines.find((line) => line.method === 'dinheiro')!;
    const updated = await this.repo.updateShift(tx, ctx.scope, shift.id, shift.version, {
      status, expectedAmountCents: cash.expectedCents, informedAmountCents: cash.informedCents, differenceCents: cash.differenceCents,
      closedAt: this.now().toISOString(), ...(options.notes !== undefined ? { notes: options.notes } : {}), actorId: ctx.actorId,
    });
    const action = forced ? 'pos.shift.force_closed' : status === 'fechado' ? 'pos.shift.closed' : 'pos.shift.divergent';
    const summary = forced
      ? `Fechamento do caixa forçado com aprovação (fechamento nº ${closingSeq})`
      : status === 'fechado' ? `Caixa fechado sem diferença (fechamento nº ${closingSeq})` : `Caixa fechado com diferença justificada (fechamento nº ${closingSeq})`;
    await this.audit(ctx, tx, { action, resource: 'pos_shift_events', recordId: shift.id, summary, before: { status: shift.status },
      after: { status, closingSeq, linhas: lines.map((line) => ({ forma: line.method, diferenca: line.differenceCents })), ...(forced ? { motivo: options.reason } : {}) } });
    return { shift: toShift(updated, closingSeq), closing: { closingSeq, lines }, replayed: false };
  }

  private async closingReplay(tx: Tx, ctx: PosActorContext, shiftId: string, prior: ShiftEventRow): Promise<ClosingResult> {
    const seq = prior.closingSeq ?? 0;
    const closing = groupClosings(await this.repo.closingLines(tx, ctx.scope, shiftId)).find((item) => item.closingSeq === seq);
    return { shift: await this.shiftView(tx, ctx, shiftId), closing: closing ?? { closingSeq: seq, lines: [] }, replayed: true };
  }

  /* ------------------------------------------------------------------------------------------
   * Aceitar divergência e reabrir (pos.approve)
   * ---------------------------------------------------------------------------------------- */

  /** Evento `divergencia_aceita` sobre o fechamento vigente; estado e números não mudam. */
  async acceptDivergence(ctx: PosActorContext, shiftId: string, input: ApprovalInput): Promise<ShiftResult> {
    const key = requireKey(input.idempotencyKey);
    const reason = requireReason(input.reason);
    const fingerprint = shiftRequestFingerprint('aceitar_divergencia', { shiftId: shiftId.toLowerCase(), previewHash: input.previewHash, reason });
    return this.run(ctx.scope, async (tx) => {
      const shift = await this.lockOwned(tx, ctx, shiftId, 'approve');
      const prior = await this.priorEvent(tx, ctx, key, fingerprint);
      if (prior) return { shift: await this.shiftView(tx, ctx, shift.id), replayed: true };
      if (shift.status !== 'divergente') throw new ShiftError(OPEN_STATES.includes(shift.status) ? 'POS_SHIFT_NOT_CLOSED' : 'POS_SHIFT_NOT_DIVERGENT');
      const closingSeq = await this.repo.closingSeq(tx, ctx.scope, shift.id);
      if (await this.repo.divergenceAccepted(tx, ctx.scope, shift.id, closingSeq)) throw new ShiftError('POS_SHIFT_DIVERGENCE_ALREADY_ACCEPTED');
      this.requireFreshPreview(input.previewHash, approvalPreviewHash('aceitar_divergencia', { shiftId: shift.id, version: shift.version, status: shift.status, closingSeq }));
      await this.repo.insertEvent(tx, ctx.scope, {
        registerId: shift.id, eventType: 'divergencia_aceita', closingSeq, reason, approvedBy: ctx.actorId, payload: { fechamento: closingSeq },
        idempotencyKey: key, requestFingerprint: fingerprint, createdBy: ctx.actorId,
      });
      await this.audit(ctx, tx, { action: 'pos.shift.divergence_accepted', resource: 'pos_shift_events', recordId: shift.id,
        summary: `Divergência do fechamento nº ${closingSeq} aceita com aprovação`, after: { closingSeq, motivo: reason } });
      return { shift: toShift(shift, closingSeq), replayed: false };
    });
  }

  /**
   * Reabrir (`pos.approve`, motivo, prévia e `previewHash`): só o ÚLTIMO turno do terminal (409 POS_SHIFT_REOPEN_NOT_LATEST)
   * e só com o terminal sem outro turno aberto (409 POS_SHIFT_ALREADY_OPEN). Grava o evento `reabertura` (motivo, quem
   * aprovou, o `closing_seq` que deixa de valer) ANTES de limpar o espelho do turno; as linhas do fechamento ficam.
   */
  async reopen(ctx: PosActorContext, shiftId: string, input: ApprovalInput): Promise<ShiftResult> {
    const key = requireKey(input.idempotencyKey);
    const reason = requireReason(input.reason);
    const fingerprint = shiftRequestFingerprint('reabrir', { shiftId: shiftId.toLowerCase(), previewHash: input.previewHash, reason });
    return this.run(ctx.scope, async (tx) => {
      const shift = await this.lockOwned(tx, ctx, shiftId, 'approve');
      const prior = await this.priorEvent(tx, ctx, key, fingerprint);
      if (prior) return { shift: await this.shiftView(tx, ctx, shift.id), replayed: true };
      if (!CLOSED_STATES.includes(shift.status)) throw new ShiftError(shift.status === 'fechando' ? 'POS_SHIFT_CLOSING' : 'POS_SHIFT_NOT_CLOSED');
      const closingSeq = await this.repo.closingSeq(tx, ctx.scope, shift.id);
      this.requireFreshPreview(input.previewHash, approvalPreviewHash('reabrir', { shiftId: shift.id, version: shift.version, status: shift.status, closingSeq }));
      return { shift: await this.reopenIn(tx, ctx, shift, closingSeq, { reason, key, fingerprint }), replayed: false };
    });
  }

  private async reopenIn(tx: Tx, ctx: PosActorContext, shift: ShiftRow, closingSeq: number, options: { reason: string; key: string | null; fingerprint: string | null; payload?: Record<string, unknown> }): Promise<Shift> {
    if (!CLOSED_STATES.includes(shift.status)) throw new ShiftError(shift.status === 'fechando' ? 'POS_SHIFT_CLOSING' : 'POS_SHIFT_NOT_CLOSED');
    if (shift.terminalId) {
      if ((await this.repo.latestShiftIdOfTerminal(tx, ctx.scope, shift.terminalId)) !== shift.id) throw new ShiftError('POS_SHIFT_REOPEN_NOT_LATEST');
      if (await this.repo.openShiftOfTerminal(tx, ctx.scope, shift.terminalId)) throw new ShiftError('POS_SHIFT_ALREADY_OPEN');
    }
    await this.repo.insertEvent(tx, ctx.scope, {
      registerId: shift.id, eventType: 'reabertura', closingSeq, reason: options.reason, approvedBy: ctx.actorId,
      payload: {
        fechamentoQueDeixaDeValer: closingSeq, estadoAnterior: shift.status,
        espelhoAnterior: { esperado: shift.expectedAmountCents, informado: shift.informedAmountCents, diferenca: shift.differenceCents, fechadoEm: shift.closedAt },
        ...(options.payload ?? {}),
      },
      idempotencyKey: options.key, requestFingerprint: options.key ? options.fingerprint : null, createdBy: ctx.actorId,
    });
    const updated = await this.repo.updateShift(tx, ctx.scope, shift.id, shift.version, {
      status: 'aberto', expectedAmountCents: null, informedAmountCents: null, differenceCents: null, closedAt: null, actorId: ctx.actorId,
    });
    await this.audit(ctx, tx, { action: 'pos.shift.reopened', resource: 'pos_shift_events', recordId: shift.id,
      summary: `Turno reaberto com aprovação; o fechamento nº ${closingSeq} fica no histórico`, before: { status: shift.status, closingSeq }, after: { status: 'aberto', motivo: options.reason } });
    return toShift(updated, closingSeq);
  }

  /* ------------------------------------------------------------------------------------------
   * Leituras
   * ---------------------------------------------------------------------------------------- */

  /** Turno aberto ou em fechamento do terminal; "só os seus": o de outro operador volta como nenhum. */
  async current(ctx: PosActorContext, terminalId: string): Promise<Shift | null> {
    return this.run(ctx.scope, async (tx) => {
      const terminal = await this.repo.findTerminal(tx, ctx.scope, String(terminalId ?? ''));
      if (!terminal) throw new ShiftError('POS_TERMINAL_NOT_FOUND');
      const shift = await this.repo.openShiftOfTerminal(tx, ctx.scope, terminal.id);
      if (!shift || (ctx.ownerOnly && shift.createdBy !== ctx.actorId)) return null;
      return { ...toShift(shift, await this.repo.closingSeq(tx, ctx.scope, shift.id)), summary: await this.salesSummary(tx, ctx.scope, shift.id) };
    });
  }

  async get(ctx: PosActorContext, shiftId: string): Promise<ShiftDetail> {
    return this.run(ctx.scope, async (tx) => {
      const shift = await this.readOwned(tx, ctx, shiftId, 'view');
      const closings = groupClosings(await this.repo.closingLines(tx, ctx.scope, shift.id));
      const closingSeq = closings.at(-1)?.closingSeq ?? 0;
      const closed = CLOSED_STATES.includes(shift.status);
      const hashInput = { shiftId: shift.id, version: shift.version, status: shift.status, closingSeq };
      return {
        shift: { ...toShift(shift, closingSeq), summary: await this.salesSummary(tx, ctx.scope, shift.id) },
        closing: closed ? (closings.at(-1) ?? null) : null,
        divergenceAccepted: closingSeq > 0 && (await this.repo.divergenceAccepted(tx, ctx.scope, shift.id, closingSeq)),
        reopenPreviewHash: closed ? approvalPreviewHash('reabrir', hashInput) : null,
        acceptDivergencePreviewHash: shift.status === 'divergente' ? approvalPreviewHash('aceitar_divergencia', hashInput) : null,
      };
    });
  }

  /** Histórico do turno: eventos (`created_at, id`) e TODOS os fechamentos numerados, inclusive os que deixaram de valer. */
  async history(ctx: PosActorContext, shiftId: string): Promise<ShiftHistory> {
    return this.run(ctx.scope, async (tx) => {
      const shift = await this.readOwned(tx, ctx, shiftId, 'view');
      const closings = groupClosings(await this.repo.closingLines(tx, ctx.scope, shift.id));
      return { shift: toShift(shift, closings.at(-1)?.closingSeq ?? 0), events: await this.repo.events(tx, ctx.scope, shift.id), closings };
    });
  }

  /* ------------------------------------------------------------------------------------------
   * Caminho antigo (rotas /api/pos/registers*, até a L1): mesmas regras, sem chave e sem prévia
   * ---------------------------------------------------------------------------------------- */

  /**
   * Abre turno no "Caixa 1" da unidade. Desde o corte (F5-L1, 20261213001200) o gatilho de preenchimento da D1 saiu e
   * `terminal_id` é obrigatório: quem acha ou cria o "Caixa 1" da unidade é o repositório (`legacyTerminal`, shift.repository.ts).
   */
  async legacyOpen(ctx: PosActorContext, input: { businessUnitId: string | null; operator: string; initialAmountCents: number }): Promise<Shift> {
    const initialAmountCents = requireCents(input.initialAmountCents, 'Dinheiro inicial', { positive: false });
    return this.run(ctx.scope, async (tx) => {
      const terminal = await this.repo.legacyTerminal(tx, ctx.scope, input.businessUnitId);
      // Junção F5 onda 2 (FIX-F5-O1): o banco recusa turno em terminal desativado; aqui a mesma regra, com o código do domínio.
      if (terminal && !terminal.active) throw new ShiftError('POS_TERMINAL_INACTIVE');
      if (terminal && (await this.repo.openShiftOfTerminal(tx, ctx.scope, terminal.id))) throw new ShiftError('POS_SHIFT_ALREADY_OPEN');
      const row = await this.repo.insertShift(tx, ctx.scope, { terminalId: terminal?.id ?? null, businessUnitId: input.businessUnitId, operator: input.operator, initialAmountCents, actorId: ctx.actorId });
      await this.repo.insertEvent(tx, ctx.scope, {
        registerId: row.id, eventType: 'aberto', amountCents: initialAmountCents, payload: { terminalId: row.terminalId, operador: input.operator, origem: 'caminho_antigo' },
        createdBy: ctx.actorId,
      });
      return toShift(row, 0);
    });
  }

  /** Sangria/suprimento no turno do "Caixa 1" escolhido fora (conferido de novo aqui, sob a trava). */
  async legacyCashMovement(ctx: PosActorContext, shiftId: string, input: { type: ShiftCashMovementType; amountCents: number; reason?: string; operator: string }): Promise<CashMovement> {
    const reason = input.reason?.trim() || (input.type === 'sangria' ? 'Sangria' : 'Suprimento');
    return this.run(ctx.scope, async (tx) => (await this.cashMovementIn(tx, ctx, shiftId, { ...input, reason }, null)).movement);
  }

  /**
   * Fechamento do caminho antigo: conta só o dinheiro (é o que a tela antiga informa). A linha do dinheiro vai para o
   * fechamento numerado; as outras formas com movimento ficam listadas no evento como "não conferidas". Diferença sem
   * observação de 10 a 500 caracteres recebe a justificativa do sistema dizendo que nenhuma foi informada (a tela antiga
   * não exige justificativa; nada é inventado).
   */
  async legacyClose(ctx: PosActorContext, shiftId: string, input: { informedCashCents: number; notes?: string | undefined }): Promise<Shift> {
    const informedCashCents = requireCents(input.informedCashCents, 'Valor informado', { positive: false });
    const notes = input.notes?.trim() || undefined;
    return this.run(ctx.scope, async (tx) => {
      const shift = await this.lockOwned(tx, ctx, shiftId, 'edit');
      if (CLOSED_STATES.includes(shift.status)) throw new ShiftError('POS_SHIFT_CLOSED');
      const { blindClosing } = await this.repo.settings(tx, ctx.scope);
      if (blindClosing && shift.status !== 'fechando') {
        throw new ShiftError('POS_SHIFT_NOT_CLOSING', 'Esta empresa usa fechamento cego: inicie o fechamento, conte o caixa e depois informe a contagem.');
      }
      const facts = await this.facts(tx, ctx.scope, shift);
      const expected = expectedByMethod(facts);
      const cash = expected[0]!;
      const difference = informedCashCents - cash.expectedCents;
      const justification = difference === 0 ? undefined
        : notes && notes.length >= 10 && notes.length <= 500 ? notes
          : `Caixa antigo: diferença registrada sem justificativa informada${notes ? ` (observação: ${notes})` : ''}.`.slice(0, 500);
      const guard = await this.guard.check(tx, ctx.scope, shift);
      if (!guard.allowed) throw guardRefusal(guard);
      const result = await this.writeClosing(tx, ctx, shift, [cash], [{ method: 'dinheiro', informedCents: informedCashCents, justification }], {
        key: null, fingerprint: null, eventType: 'fechamento', guard, reason: null,
        payload: { origem: 'caminho_antigo', formasNaoConferidas: expected.slice(1).map((line) => ({ forma: line.method, esperado: line.expectedCents })) },
        ...(notes ? { notes } : {}),
      });
      return result.shift;
    });
  }

  /**
   * Devolução em dinheiro ao cancelar venda (ADR-0008 §2.2 e §2.3; corrige H8): o dinheiro sai da gaveta do turno ATUAL do
   * terminal da venda — nunca do turno original já fechado (o fechamento gravado não muda). Roda NA transação de quem
   * cancela (mesma conexão): trava o turno atual (`FOR UPDATE`), confere o dinheiro disponível SOB a trava e grava o
   * movimento `cancelamento` (com a venda) e a versão nova do turno. Sem turno aberto no terminal → 409
   * POS_SHIFT_REQUIRED; turno em fechamento → 409 POS_SHIFT_CLOSING; acima do disponível → 409 POS_CASH_INSUFFICIENT.
   */
  async refundCashForCancellationIn(tx: Tx, ctx: PosActorContext, input: {
    originalShiftId: string; saleId: string; amountCents: number; reason: string; operator: string;
  }): Promise<{ shiftId: string; movement: CashMovement }> {
    const amountCents = requireCents(input.amountCents, 'Valor devolvido', { positive: true });
    // R-F5-10: uma chave por venda (cancelar de novo não duplica nem o dinheiro nem o evento); outro valor → 409.
    const key = `pos-estorno-venda:${input.saleId}`;
    const fingerprint = shiftRequestFingerprint('estorno_venda', { saleId: input.saleId, amountCents });
    const prior = await this.priorEvent(tx, ctx, key, fingerprint);
    if (prior) {
      const existing = prior.cashMovementId ? await this.repo.findCashMovement(tx, ctx.scope, prior.cashMovementId) : null;
      if (!existing) throw new ShiftError('POS_SHIFT_IDEMPOTENCY_CONFLICT');
      return { shiftId: prior.registerId, movement: existing };
    }
    const original = await this.repo.findShift(tx, ctx.scope, input.originalShiftId, 'none');
    if (!original?.terminalId) throw new ShiftError('POS_SHIFT_REQUIRED');
    const open = await this.repo.openShiftOfTerminal(tx, ctx.scope, original.terminalId);
    if (!open) throw new ShiftError('POS_SHIFT_REQUIRED');
    const shift = await this.repo.findShift(tx, ctx.scope, open.id, 'update');
    if (!shift || CLOSED_STATES.includes(shift.status)) throw new ShiftError('POS_SHIFT_REQUIRED');
    if (shift.status === 'fechando') throw new ShiftError('POS_SHIFT_CLOSING');
    const available = availableCashCents(await this.facts(tx, ctx.scope, shift));
    if (amountCents > available) {
      throw new ShiftError('POS_CASH_INSUFFICIENT',
        `A devolução de ${formatBRL(amountCents)} é maior que o dinheiro esperado no caixa (${formatBRL(Math.max(0, available))}). Faça um suprimento e cancele de novo.`,
        { availableCents: available, requestedCents: amountCents });
    }
    const reason = input.reason.trim().slice(0, 500) || 'Cancelamento de venda';
    const movement = await this.repo.insertCashMovement(tx, ctx.scope, {
      shiftId: shift.id, businessUnitId: shift.businessUnitId, type: 'cancelamento', saleId: input.saleId, amountCents, reason, operator: input.operator, actorId: ctx.actorId,
    });
    // R-F5-10: o dinheiro que saiu do caixa fica na linha do tempo do turno (mesma transação do estorno).
    await this.repo.insertEvent(tx, ctx.scope, {
      registerId: shift.id, eventType: 'estorno_venda', amountCents, cashMovementId: movement.id,
      payload: { saleId: input.saleId, turnoOriginal: original.id, canceladoPor: ctx.actorId, motivo: reason },
      idempotencyKey: key, requestFingerprint: fingerprint, createdBy: ctx.actorId,
    });
    await this.repo.updateShift(tx, ctx.scope, shift.id, shift.version, { status: shift.status, actorId: ctx.actorId });
    return { shiftId: shift.id, movement };
  }

  /** Reabertura do caminho antigo (a rota já exige `pos.approve`): mesmas regras, com o motivo do sistema. */
  async legacyReopen(ctx: PosActorContext, shiftId: string): Promise<Shift> {
    return this.run(ctx.scope, async (tx) => {
      const shift = await this.lockOwned(tx, ctx, shiftId, 'approve');
      const closingSeq = await this.repo.closingSeq(tx, ctx.scope, shift.id);
      if (shift.status === 'aberto') return toShift(shift, closingSeq);
      return this.reopenIn(tx, ctx, shift, closingSeq, {
        reason: 'Reaberto pelo caixa antigo, sem motivo informado (rota anterior à F5).', key: null, fingerprint: null, payload: { origem: 'caminho_antigo' },
      });
    });
  }

  /* ------------------------------------------------------------------------------------------
   * Apoio
   * ---------------------------------------------------------------------------------------- */

  /** Trava o turno (T6, `FOR UPDATE`) e confere "só os seus" SOB a trava. */
  private async lockOwned(tx: Tx, ctx: PosActorContext, shiftId: string, action: AccessAction): Promise<ShiftRow> {
    const shift = await this.repo.findShift(tx, ctx.scope, String(shiftId ?? ''), 'update');
    if (!shift) throw new ShiftError('POS_SHIFT_NOT_FOUND');
    this.requireOwner(ctx, shift, action);
    return shift;
  }

  private async readOwned(tx: Tx, ctx: PosActorContext, shiftId: string, action: AccessAction): Promise<ShiftRow> {
    const shift = await this.repo.findShift(tx, ctx.scope, String(shiftId ?? ''), 'none');
    if (!shift) throw new ShiftError('POS_SHIFT_NOT_FOUND');
    this.requireOwner(ctx, shift, action);
    return shift;
  }

  private requireOwner(ctx: PosActorContext, shift: ShiftRow, action: AccessAction): void {
    if (!ctx.ownerOnly || (shift.createdBy !== null && shift.createdBy === ctx.actorId)) return;
    if (ctx.foreignShift === 'forbidden') {
      throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'pos', action }));
    }
    throw new ShiftError('POS_SHIFT_NOT_FOUND');
  }

  private requireOpenForOperation(shift: ShiftRow): void {
    if (shift.status === 'fechando') throw new ShiftError('POS_SHIFT_CLOSING');
    if (shift.status !== 'aberto') throw new ShiftError('POS_SHIFT_CLOSED');
  }

  private requireFreshPreview(received: unknown, current: string): void {
    if (typeof received !== 'string' || received !== current) throw new ShiftError('POS_SHIFT_PREVIEW_STALE');
  }

  private async priorEvent(tx: Tx, ctx: PosActorContext, key: string, fingerprint: string): Promise<ShiftEventRow | null> {
    const prior = await this.repo.findEventByKey(tx, ctx.scope, key);
    if (!prior) return null;
    if (prior.requestFingerprint !== fingerprint) throw new ShiftError('POS_SHIFT_IDEMPOTENCY_CONFLICT');
    return prior;
  }

  private async shiftView(tx: Tx, ctx: PosActorContext, shiftId: string): Promise<Shift> {
    const shift = await this.readOwned(tx, ctx, shiftId, 'view');
    return toShift(shift, await this.repo.closingSeq(tx, ctx.scope, shift.id));
  }

  /** Correção O8 (P-D7-a): resumo das vendas do turno (já conferido "só os seus" por quem chama); ticket médio meio-par. */
  private async salesSummary(tx: Tx, scope: ShiftScope, shiftId: string): Promise<ShiftSalesSummary> {
    const totals = await this.repo.salesTotals(tx, scope, shiftId);
    const averageTicketCents = totals.salesCount > 0
      ? Number(divideRoundHalfEven(BigInt(totals.totalSoldCents), BigInt(totals.salesCount)))
      : 0;
    return { ...totals, averageTicketCents };
  }

  private async facts(tx: Tx, scope: ShiftScope, shift: ShiftRow): Promise<ClosingFacts> {
    return { initialCents: shift.initialAmountCents, ...(await this.repo.closingFacts(tx, scope, shift.id)) };
  }

  private informedForHash(informed: unknown): unknown {
    if (!Array.isArray(informed)) return informed;
    return informed.map((line: Partial<InformedLine>) => ({ method: line.method, informedCents: line.informedCents, justification: line.justification?.trim() ?? null }));
  }

  private async audit(ctx: PosActorContext, tx: Tx, event: AuditEvent): Promise<void> {
    if (ctx.audit) await ctx.audit(event, this.backend.auditTransaction(tx));
  }

  private async run<T>(scope: ShiftScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      if (isEventKeyConflict(error)) throw new ShiftError('POS_SHIFT_IDEMPOTENCY_CONFLICT');
      throw translateShiftError(error);
    }
  }
}
