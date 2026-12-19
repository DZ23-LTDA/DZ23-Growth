import { randomUUID } from 'node:crypto';

import { SHIFT_CLOSING_METHODS, ShiftError } from './shift.types.js';

import type { NewCashMovement, NewShiftRow, ShiftPatch, ShiftRepository } from './shift.repository.js';
import type {
  CashMovement,
  ClosingFacts,
  ClosingLine,
  ClosingLineRow,
  NewShiftEvent,
  ShiftClosingMethod,
  ShiftEventRow,
  ShiftRow,
  ShiftScope,
  ShiftTerminalRow,
} from './shift.types.js';

/**
 * F5-D2: turno do PDV em memória (app de teste e testes do serviço). Repete as recusas do banco com os mesmos códigos:
 * um turno aberto ou em fechamento por terminal (índice da D1), unidade do turno = unidade do terminal, chave de
 * idempotência única por empresa, eventos e fechamentos só de inserção, e a visibilidade por unidade da sessão (RLS).
 * As vendas do turno (D3) entram pelo preparo de teste `addSale`.
 */
export type InMemoryShiftOptions = { now?: () => Date };

type MemorySale = {
  id: string; tenantId: string; companyId: string; shiftId: string; status: 'concluida' | 'cancelada'; changeCents: number; totalCents: number; createdAt: string;
  payments: Array<{ method: ShiftClosingMethod; amountCents: number }>;
};
type MemoryMovement = Omit<CashMovement, 'type'> & { tenantId: string; companyId: string; type: CashMovement['type'] | 'venda' | 'cancelamento' };
type MemoryEvent = ShiftEventRow & { tenantId: string; companyId: string; businessUnitId: string | null };
type MemoryLine = ClosingLineRow & { tenantId: string; companyId: string; shiftId: string };
type MemoryTerminal = ShiftTerminalRow & { tenantId: string; companyId: string };

type State = {
  shifts: Map<string, ShiftRow>;
  terminals: Map<string, MemoryTerminal>;
  events: MemoryEvent[];
  lines: MemoryLine[];
  movements: MemoryMovement[];
  sales: MemorySale[];
  blind: Set<string>;
};

const companyKey = (scope: Pick<ShiftScope, 'tenantId' | 'companyId'>) => `${scope.tenantId}\u0000${scope.companyId}`;
const sameCompany = (row: { tenantId: string; companyId: string }, scope: ShiftScope) => companyKey(row) === companyKey(scope);
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export class InMemoryShiftRepository implements ShiftRepository<unknown> {
  private state: State = { shifts: new Map(), terminals: new Map(), events: [], lines: [], movements: [], sales: [], blind: new Set() };
  private readonly now: () => Date;
  private tick = 0;

  constructor(options: InMemoryShiftOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /** Instante estritamente crescente (desempate estável de `created_at` nos testes). */
  private stamp(): string {
    const base = this.now().getTime();
    this.tick = Math.max(this.tick + 1, base);
    return new Date(this.tick).toISOString();
  }

  private visible(unit: string | null, scope: ShiftScope): boolean {
    return unit === null || scope.businessUnitIds === undefined || scope.businessUnitIds.includes(unit);
  }

  async findShift(_tx: unknown, scope: ShiftScope, id: string): Promise<ShiftRow | null> {
    const row = this.state.shifts.get(id.toLowerCase());
    return row && sameCompany(row, scope) && this.visible(row.businessUnitId, scope) ? { ...row } : null;
  }

  async findTerminal(_tx: unknown, scope: ShiftScope, terminalId: string): Promise<ShiftTerminalRow | null> {
    const row = this.state.terminals.get(terminalId.toLowerCase());
    if (!row || !sameCompany(row, scope) || !this.visible(row.businessUnitId, scope)) return null;
    return { id: row.id, businessUnitId: row.businessUnitId, active: row.active, isLegacyDefault: row.isLegacyDefault };
  }

  async legacyTerminal(_tx: unknown, scope: ShiftScope, businessUnitId: string | null): Promise<ShiftTerminalRow | null> {
    const row = [...this.state.terminals.values()].find((terminal) => sameCompany(terminal, scope) && terminal.isLegacyDefault && terminal.businessUnitId === businessUnitId);
    return row && this.visible(row.businessUnitId, scope) ? { id: row.id, businessUnitId: row.businessUnitId, active: row.active, isLegacyDefault: true } : null;
  }

  async openShiftOfTerminal(_tx: unknown, scope: ShiftScope, terminalId: string): Promise<ShiftRow | null> {
    const row = this.shiftsOf(scope, terminalId).find((shift) => shift.status === 'aberto' || shift.status === 'fechando');
    return row ? { ...row } : null;
  }

  async latestShiftIdOfTerminal(_tx: unknown, scope: ShiftScope, terminalId: string): Promise<string | null> {
    return this.shiftsOf(scope, terminalId)[0]?.id ?? null;
  }

  async insertShift(_tx: unknown, scope: ShiftScope, values: NewShiftRow): Promise<ShiftRow> {
    let terminalId = values.terminalId;
    if (terminalId === null) {
      // Como o gatilho da D1: o caminho antigo ganha (ou cria) o "Caixa 1" da unidade.
      const legacy = [...this.state.terminals.values()].find((terminal) => sameCompany(terminal, scope) && terminal.isLegacyDefault && terminal.businessUnitId === values.businessUnitId);
      terminalId = legacy?.id ?? this.seedTerminal(scope, { businessUnitId: values.businessUnitId, isLegacyDefault: true }).id;
    }
    const terminal = this.state.terminals.get(terminalId);
    if (!terminal || !sameCompany(terminal, scope)) throw new ShiftError('POS_TERMINAL_NOT_FOUND');
    if (terminal.businessUnitId !== values.businessUnitId) throw new ShiftError('POS_SHIFT_INVALID', 'O turno precisa ser da mesma unidade de negócio do terminal.');
    if (this.shiftsOf(scope, terminalId).some((shift) => shift.status === 'aberto' || shift.status === 'fechando')) {
      throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'uq_pos_cash_registers_one_open_per_terminal' });
    }
    const at = this.stamp();
    const row: ShiftRow = {
      id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, businessUnitId: values.businessUnitId, terminalId, operator: values.operator,
      status: 'aberto', initialAmountCents: values.initialAmountCents, expectedAmountCents: null, informedAmountCents: null, differenceCents: null,
      version: 1, notes: null, openedAt: at, closedAt: null, createdBy: values.actorId,
    };
    this.state.shifts.set(row.id, row);
    return { ...row };
  }

  async updateShift(_tx: unknown, scope: ShiftScope, id: string, expectedVersion: number, patch: ShiftPatch): Promise<ShiftRow> {
    const current = await this.findShift(undefined, scope, id);
    if (!current || current.version !== expectedVersion) throw new ShiftError('POS_SHIFT_CONCURRENT_UPDATE');
    const next: ShiftRow = {
      ...current,
      status: patch.status,
      version: current.version + 1,
      ...(patch.expectedAmountCents !== undefined ? { expectedAmountCents: patch.expectedAmountCents } : {}),
      ...(patch.informedAmountCents !== undefined ? { informedAmountCents: patch.informedAmountCents } : {}),
      ...(patch.differenceCents !== undefined ? { differenceCents: patch.differenceCents } : {}),
      ...(patch.closedAt !== undefined ? { closedAt: patch.closedAt } : {}),
      ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
    };
    this.state.shifts.set(id, next);
    return { ...next };
  }

  async closingFacts(_tx: unknown, scope: ShiftScope, shiftId: string): Promise<Omit<ClosingFacts, 'initialCents'>> {
    const sales = this.state.sales.filter((sale) => sameCompany(sale, scope) && sale.shiftId === shiftId)
      .sort((a, b) => compareText(b.createdAt, a.createdAt) || compareText(b.id, a.id));
    const paymentsByMethod: Partial<Record<ShiftClosingMethod, number>> = {};
    const refundsByMethod: Partial<Record<ShiftClosingMethod, number>> = {};
    for (const sale of sales) {
      for (const payment of sale.payments) {
        paymentsByMethod[payment.method] = (paymentsByMethod[payment.method] ?? 0) + payment.amountCents;
        if (sale.status === 'cancelada' && payment.method !== 'dinheiro') refundsByMethod[payment.method] = (refundsByMethod[payment.method] ?? 0) + payment.amountCents;
      }
    }
    const movements = this.state.movements.filter((movement) => sameCompany(movement, scope) && movement.shiftId === shiftId);
    const sum = (type: MemoryMovement['type']) => movements.filter((movement) => movement.type === type).reduce((total, movement) => total + movement.amountCents, 0);
    return {
      paymentsByMethod,
      changeCents: sales.reduce((total, sale) => total + sale.changeCents, 0),
      suprimentoCents: sum('suprimento'),
      sangriaCents: sum('sangria'),
      cashRefundCents: sum('cancelamento'),
      refundsByMethod,
      salesCount: sales.length,
      lastSale: sales[0] ? { createdAt: sales[0].createdAt, id: sales[0].id } : null,
      movementsCount: movements.length,
    };
  }

  async salesTotals(_tx: unknown, scope: ShiftScope, shiftId: string): Promise<{ salesCount: number; canceledCount: number; totalSoldCents: number }> {
    const sales = this.state.sales.filter((sale) => sameCompany(sale, scope) && sale.shiftId === shiftId);
    const sold = sales.filter((sale) => sale.status !== 'cancelada');
    return { salesCount: sold.length, canceledCount: sales.length - sold.length, totalSoldCents: sold.reduce((total, sale) => total + sale.totalCents, 0) };
  }

  async insertCashMovement(_tx: unknown, scope: ShiftScope, values: NewCashMovement): Promise<CashMovement> {
    const movement: MemoryMovement = {
      id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, shiftId: values.shiftId, type: values.type, amountCents: values.amountCents,
      reason: values.reason, createdAt: this.stamp(),
    };
    this.state.movements.push(movement);
    return this.publicMovement(movement);
  }

  async findCashMovement(_tx: unknown, scope: ShiftScope, id: string): Promise<CashMovement | null> {
    const movement = this.state.movements.find((row) => row.id === id && sameCompany(row, scope));
    return movement ? this.publicMovement(movement) : null;
  }

  async insertEvent(_tx: unknown, scope: ShiftScope, event: NewShiftEvent): Promise<ShiftEventRow> {
    const shift = await this.findShift(undefined, scope, event.registerId);
    if (!shift) throw new ShiftError('POS_SHIFT_NOT_FOUND');
    if (event.idempotencyKey && this.state.events.some((row) => sameCompany(row, scope) && row.idempotencyKey === event.idempotencyKey)) {
      throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'pos_shift_events_idempotency_key' });
    }
    const row: MemoryEvent = {
      id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, businessUnitId: shift.businessUnitId, registerId: event.registerId,
      eventType: event.eventType, closingSeq: event.closingSeq ?? null, amountCents: event.amountCents ?? null, cashMovementId: event.cashMovementId ?? null,
      reason: event.reason ?? null, approvedBy: event.approvedBy ?? null, payload: structuredClone(event.payload ?? {}), idempotencyKey: event.idempotencyKey ?? null,
      requestFingerprint: event.requestFingerprint ?? null, createdAt: this.stamp(), createdBy: event.createdBy,
    };
    this.state.events.push(row);
    return this.publicEvent(row);
  }

  async findEventByKey(_tx: unknown, scope: ShiftScope, idempotencyKey: string): Promise<ShiftEventRow | null> {
    const row = this.state.events.find((event) => sameCompany(event, scope) && event.idempotencyKey === idempotencyKey);
    return row ? this.publicEvent(row) : null;
  }

  async events(_tx: unknown, scope: ShiftScope, shiftId: string): Promise<ShiftEventRow[]> {
    return this.state.events.filter((event) => sameCompany(event, scope) && event.registerId === shiftId && this.visible(event.businessUnitId, scope))
      .sort((a, b) => compareText(a.createdAt, b.createdAt) || compareText(a.id, b.id))
      .map((event) => this.publicEvent(event));
  }

  async closingSeq(_tx: unknown, scope: ShiftScope, shiftId: string): Promise<number> {
    return this.state.lines.filter((line) => sameCompany(line, scope) && line.shiftId === shiftId).reduce((max, line) => Math.max(max, line.closingSeq), 0);
  }

  async insertClosingLines(_tx: unknown, scope: ShiftScope, shiftId: string, closingSeq: number, lines: readonly ClosingLine[], actorId: string): Promise<void> {
    for (const line of lines) {
      if (this.state.lines.some((row) => sameCompany(row, scope) && row.shiftId === shiftId && row.closingSeq === closingSeq && row.method === line.method)) {
        throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'pos_shift_closing_lines_seq_method_key' });
      }
      this.state.lines.push({ ...line, tenantId: scope.tenantId, companyId: scope.companyId, shiftId, closingSeq, createdAt: this.stamp(), createdBy: actorId });
    }
  }

  async closingLines(_tx: unknown, scope: ShiftScope, shiftId: string): Promise<ClosingLineRow[]> {
    return this.state.lines.filter((line) => sameCompany(line, scope) && line.shiftId === shiftId)
      .sort((a, b) => a.closingSeq - b.closingSeq || compareText(a.method, b.method))
      .map(({ tenantId: _tenant, companyId: _company, shiftId: _shift, ...line }) => ({ ...line }));
  }

  async divergenceAccepted(_tx: unknown, scope: ShiftScope, shiftId: string, closingSeq: number): Promise<boolean> {
    return this.state.events.some((event) => sameCompany(event, scope) && event.registerId === shiftId && event.eventType === 'divergencia_aceita' && event.closingSeq === closingSeq);
  }

  async settings(_tx: unknown, scope: ShiftScope): Promise<{ blindClosing: boolean }> {
    return { blindClosing: this.state.blind.has(companyKey(scope)) };
  }

  /* ---------------------------------------- transação em memória ---------------------------- */

  /** Cópia do estado (a transação em memória volta a ela se a operação falhar). */
  snapshot(): State {
    return {
      shifts: new Map([...this.state.shifts].map(([id, row]) => [id, { ...row }])),
      terminals: new Map([...this.state.terminals].map(([id, row]) => [id, { ...row }])),
      events: this.state.events.map((row) => ({ ...row, payload: structuredClone(row.payload) })),
      lines: this.state.lines.map((row) => ({ ...row })),
      movements: this.state.movements.map((row) => ({ ...row })),
      sales: this.state.sales.map((row) => ({ ...row, payments: row.payments.map((payment) => ({ ...payment })) })),
      blind: new Set(this.state.blind),
    };
  }

  restore(state: State): void {
    this.state = state;
  }

  /* ---------------------------------------- preparo de teste --------------------------------- */

  seedTerminal(scope: ShiftScope, seed: { id?: string; businessUnitId?: string | null; active?: boolean; isLegacyDefault?: boolean } = {}): ShiftTerminalRow {
    const row: MemoryTerminal = {
      id: (seed.id ?? randomUUID()).toLowerCase(), tenantId: scope.tenantId, companyId: scope.companyId, businessUnitId: seed.businessUnitId ?? null,
      active: seed.active ?? true, isLegacyDefault: seed.isLegacyDefault ?? false,
    };
    this.state.terminals.set(row.id, row);
    return { id: row.id, businessUnitId: row.businessUnitId, active: row.active, isLegacyDefault: row.isLegacyDefault };
  }

  /**
   * Venda do turno (a D3 grava de verdade): pagamentos por forma, troco e estado. `totalCents` (correção O8) padrão: pagamentos
   * menos o troco.
   */
  addSale(scope: ShiftScope, sale: {
    shiftId: string; payments: Array<{ method: ShiftClosingMethod; amountCents: number }>; changeCents?: number; totalCents?: number; status?: 'concluida' | 'cancelada'; id?: string;
  }): string {
    for (const payment of sale.payments) {
      if (!(SHIFT_CLOSING_METHODS as readonly string[]).includes(payment.method)) throw new Error(`forma desconhecida: ${payment.method}`);
    }
    const id = sale.id ?? randomUUID();
    const changeCents = sale.changeCents ?? 0;
    this.state.sales.push({
      id, tenantId: scope.tenantId, companyId: scope.companyId, shiftId: sale.shiftId, status: sale.status ?? 'concluida', changeCents,
      totalCents: sale.totalCents ?? sale.payments.reduce((total, payment) => total + payment.amountCents, 0) - changeCents,
      createdAt: this.stamp(), payments: sale.payments.map((payment) => ({ ...payment })),
    });
    return id;
  }

  /** Cancelamento do caminho antigo: venda cancelada e, se havia dinheiro, o movimento `cancelamento` no turno. */
  cancelSale(scope: ShiftScope, saleId: string, shiftId: string): void {
    const sale = this.state.sales.find((row) => row.id === saleId && sameCompany(row, scope));
    if (!sale) throw new Error('venda não encontrada');
    sale.status = 'cancelada';
    const cash = sale.payments.filter((payment) => payment.method === 'dinheiro').reduce((total, payment) => total + payment.amountCents, 0);
    if (cash > 0) {
      this.state.movements.push({ id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, shiftId, type: 'cancelamento', amountCents: cash, reason: 'Cancelamento', createdAt: this.stamp() });
    }
  }

  setBlindClosing(scope: ShiftScope, enabled: boolean): void {
    if (enabled) this.state.blind.add(companyKey(scope));
    else this.state.blind.delete(companyKey(scope));
  }

  /** Leitura crua para as asserções dos testes. */
  rawShift(id: string): ShiftRow | undefined {
    const row = this.state.shifts.get(id);
    return row ? { ...row } : undefined;
  }

  rawEvents(): ShiftEventRow[] {
    return this.state.events.map((event) => this.publicEvent(event));
  }

  rawLines(): Array<ClosingLineRow & { shiftId: string }> {
    return this.state.lines.map(({ tenantId: _tenant, companyId: _company, ...line }) => ({ ...line }));
  }

  rawMovements(): CashMovement[] {
    return this.state.movements.map((movement) => this.publicMovement(movement));
  }

  private shiftsOf(scope: ShiftScope, terminalId: string): ShiftRow[] {
    return [...this.state.shifts.values()]
      .filter((shift) => sameCompany(shift, scope) && shift.terminalId === terminalId.toLowerCase())
      .sort((a, b) => compareText(b.openedAt, a.openedAt) || compareText(b.id, a.id));
  }

  private publicEvent(row: MemoryEvent): ShiftEventRow {
    const { tenantId: _tenant, companyId: _company, businessUnitId: _unit, ...event } = row;
    return { ...event, payload: structuredClone(event.payload) };
  }

  private publicMovement(row: MemoryMovement): CashMovement {
    return { id: row.id, shiftId: row.shiftId, type: row.type as CashMovement['type'], amountCents: row.amountCents, reason: row.reason, createdAt: row.createdAt };
  }
}
