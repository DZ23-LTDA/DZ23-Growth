import { DEFAULT_BUSINESS_TIME_ZONE } from '../../../shared/src/business-date.js';

import type { CardPaymentRow, CardReconRepository, CardTransactionRef, MatchListQuery, NewFileRow } from './card-reconciliation.repository.js';
import type {
  AcquirerFileRow,
  AcquirerLineRow,
  CardReconScope,
  MatchPatch,
  MatchRow,
  MatchView,
  NewMatchRow,
  ParsedAcquirerLine,
} from './card-reconciliation.types.js';

/**
 * F5-D5: a conciliação de cartões em memória (testes do serviço e app de teste), com as MESMAS regras do banco: chave e
 * conteúdo únicos por empresa, linha natural única, um casamento ativo por linha e por parcela, unidade pela venda e
 * visibilidade pela lista de unidades (vazia = só o que não tem unidade). `snapshot`/`restore` desfazem a transação.
 */
type Store = {
  files: AcquirerFileRow[];
  lines: AcquirerLineRow[];
  matches: MatchRow[];
  payments: CardPaymentRow[];
  transactions: CardTransactionRef[];
  units: string[];
  timeZone: string;
  feeConfig: unknown;
};

const keyOf = (scope: CardReconScope) => `${scope.tenantId}\u0000${scope.companyId}`;
const visible = (scope: CardReconScope, unit: string | null) => unit === null || (scope.businessUnitIds ?? []).includes(unit);

export class InMemoryCardReconRepository implements CardReconRepository<unknown> {
  private stores = new Map<string, Store>();
  private clock: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.clock = options.now ?? (() => new Date());
  }

  private store(scope: CardReconScope): Store {
    const key = keyOf(scope);
    let store = this.stores.get(key);
    if (!store) {
      store = { files: [], lines: [], matches: [], payments: [], transactions: [], units: [], timeZone: DEFAULT_BUSINESS_TIME_ZONE as string, feeConfig: null };
      this.stores.set(key, store);
    }
    return store;
  }

  /* ---------------------------------------- semeadura (testes) ---------------------------------- */

  seedUnits(scope: CardReconScope, units: string[]): void {
    this.store(scope).units = [...units].sort();
  }

  seedFeeConfig(scope: CardReconScope, config: unknown): void {
    this.store(scope).feeConfig = config;
  }

  seedPayment(scope: CardReconScope, payment: CardPaymentRow): void {
    this.store(scope).payments.push({ ...payment, saleId: payment.saleId.toLowerCase() });
  }

  seedCardTransaction(scope: CardReconScope, transaction: CardTransactionRef): void {
    this.store(scope).transactions.push({ ...transaction, saleId: transaction.saleId.toLowerCase() });
  }

  setSaleStatus(scope: CardReconScope, saleId: string, status: 'concluida' | 'cancelada'): void {
    for (const payment of this.store(scope).payments) if (payment.saleId === saleId.toLowerCase()) payment.status = status;
  }

  rows(scope: CardReconScope): { files: AcquirerFileRow[]; lines: AcquirerLineRow[]; matches: MatchRow[] } {
    const store = this.store(scope);
    return { files: store.files.map((row) => ({ ...row })), lines: store.lines.map((row) => ({ ...row })), matches: store.matches.map((row) => ({ ...row })) };
  }

  snapshot(): Map<string, Store> {
    return new Map([...this.stores].map(([key, store]) => [key, structuredClone(store)]));
  }

  restore(snapshot: Map<string, Store>): void {
    this.stores = snapshot;
  }

  /* ---------------------------------------- porta ----------------------------------------------- */

  async companyUnitIds(_tx: unknown, scope: CardReconScope) {
    return [...this.store(scope).units];
  }

  async timeZone(_tx: unknown, scope: CardReconScope) {
    return this.store(scope).timeZone;
  }

  async feeConfig(_tx: unknown, scope: CardReconScope) {
    return this.store(scope).feeConfig;
  }

  async fileByKey(_tx: unknown, scope: CardReconScope, key: string) {
    return this.store(scope).files.find((row) => row.idempotencyKey === key) ?? null;
  }

  async fileBySha(_tx: unknown, scope: CardReconScope, sha256: string) {
    return this.store(scope).files.find((row) => row.contentSha256 === sha256) ?? null;
  }

  async file(_tx: unknown, scope: CardReconScope, id: string) {
    return this.store(scope).files.find((row) => row.id === id.toLowerCase()) ?? null;
  }

  async insertFile(_tx: unknown, scope: CardReconScope, row: NewFileRow) {
    const store = this.store(scope);
    if (store.files.some((file) => file.id === row.id || file.idempotencyKey === row.idempotencyKey || file.contentSha256 === row.contentSha256)) return false;
    store.files.push({ ...row, createdAt: this.clock().toISOString() });
    return true;
  }

  async insertLines(_tx: unknown, scope: CardReconScope, fileId: string, lines: readonly (ParsedAcquirerLine & { id: string })[]) {
    const store = this.store(scope);
    let inserted = 0;
    for (const line of lines) {
      const natural = (row: ParsedAcquirerLine) => `${row.acquirerDocument}|${row.kind}|${row.nsu}|${row.authorizationCode}|${row.installmentNumber}`;
      if (store.lines.some((existing) => natural(existing) === natural(line))) continue;
      store.lines.push({ ...line, fileId });
      inserted += 1;
    }
    return inserted;
  }

  async listFiles(_tx: unknown, scope: CardReconScope, limit: number) {
    return [...this.store(scope).files].sort((left, right) => (right.createdAt.localeCompare(left.createdAt)) || (right.id < left.id ? -1 : 1)).slice(0, limit);
  }

  async fileLines(_tx: unknown, scope: CardReconScope, fileId: string) {
    const store = this.store(scope);
    return store.lines.filter((line) => line.fileId === fileId).sort((left, right) => left.lineNumber - right.lineNumber || (left.id < right.id ? -1 : 1))
      .map((line) => ({ line: { ...line }, active: store.matches.find((match) => match.lineId === line.id && match.undoneAt === null && visible(scope, match.businessUnitId)) ?? null }));
  }

  async undonePairs(_tx: unknown, scope: CardReconScope, lineIds: readonly string[]) {
    const map = new Map<string, Set<string>>();
    for (const match of this.store(scope).matches) {
      if (match.undoneAt === null || match.saleId === null || !lineIds.includes(match.lineId)) continue;
      const set = map.get(match.lineId) ?? new Set<string>();
      set.add(`${match.saleId}:${match.paymentIndex}`);
      map.set(match.lineId, set);
    }
    return map;
  }

  async takenParcels(_tx: unknown, scope: CardReconScope, saleIds: readonly string[]) {
    const wanted = new Set(saleIds.map((id) => id.toLowerCase()));
    return new Set(this.store(scope).matches.filter((match) => match.undoneAt === null && match.saleId !== null && wanted.has(match.saleId))
      .map((match) => `${match.saleId}:${match.paymentIndex}:${match.kind}:${match.installmentNumber}`));
  }

  async cardPayments(_tx: unknown, scope: CardReconScope, range: { from: string; to: string }, limit: number) {
    return this.store(scope).payments.filter((row) => visible(scope, row.businessUnitId) && row.createdAt >= range.from && row.createdAt < range.to)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || (left.saleId < right.saleId ? -1 : left.saleId > right.saleId ? 1 : left.paymentIndex - right.paymentIndex))
      .slice(0, limit).map((row) => ({ ...row }));
  }

  async cardTransactions(_tx: unknown, scope: CardReconScope, saleIds: readonly string[]) {
    const wanted = new Set(saleIds.map((id) => id.toLowerCase()));
    return this.store(scope).transactions.filter((row) => wanted.has(row.saleId)).map((row) => ({ ...row }));
  }

  async insertMatch(_tx: unknown, scope: CardReconScope, row: NewMatchRow) {
    const store = this.store(scope);
    const active = store.matches.filter((match) => match.undoneAt === null);
    if (active.some((match) => match.lineId === row.lineId)) return false;
    if (row.saleId !== null && active.some((match) => match.saleId === row.saleId!.toLowerCase() && match.paymentIndex === row.paymentIndex
      && match.kind === row.kind && match.installmentNumber === row.installmentNumber)) return false;
    const payment = row.saleId === null ? null : store.payments.find((item) => item.saleId === row.saleId!.toLowerCase());
    if (row.saleId !== null && !payment) throw Object.assign(new Error('CARD_RECONCILIATION_SALE_NOT_FOUND'), { code: '42501' });
    const unit = payment?.businessUnitId ?? null;
    if (!visible(scope, unit)) throw Object.assign(new Error('new row violates row-level security policy'), { code: '42501' });
    const now = this.clock().toISOString();
    store.matches.push({
      ...row, saleId: row.saleId?.toLowerCase() ?? null, businessUnitId: unit, confirmedAt: null, confirmedBy: null, cardAccountId: null, bankAccountId: null,
      expenseCents: null, feeDocumentId: null, feeSettlementId: null, transferId: null, undoneAt: null, undoneBy: null, undoReason: null, version: 1, createdAt: now,
    });
    return true;
  }

  async matches(_tx: unknown, scope: CardReconScope, ids: readonly string[]): Promise<MatchView[]> {
    const store = this.store(scope);
    const wanted = new Set(ids.map((id) => id.toLowerCase()));
    return store.matches.filter((match) => wanted.has(match.id) && visible(scope, match.businessUnitId)).sort((left, right) => (left.id < right.id ? -1 : 1))
      .map((match) => ({ ...match, reasons: [...match.reasons], line: { ...store.lines.find((line) => line.id === match.lineId)! } }));
  }

  async updateMatch(_tx: unknown, scope: CardReconScope, id: string, version: number, patch: MatchPatch, _actorId: string) {
    const match = this.store(scope).matches.find((row) => row.id === id.toLowerCase() && visible(scope, row.businessUnitId));
    if (!match || match.version !== version) return false;
    if (match.undoneAt !== null) throw Object.assign(new Error('CARD_RECONCILIATION_IMMUTABLE'), { code: '42501', hint: 'DZ23_CARD_RECONCILIATION_IMMUTABLE' });
    Object.assign(match, Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)), { version: match.version + 1 });
    return true;
  }

  async listMatches(_tx: unknown, scope: CardReconScope, query: MatchListQuery) {
    const store = this.store(scope);
    return store.matches
      .filter((match) => match.undoneAt === null && visible(scope, match.businessUnitId))
      .map((match) => ({ ...match, reasons: [...match.reasons], line: { ...store.lines.find((line) => line.id === match.lineId)! } }))
      .filter((view) => (!query.fileId || view.line.fileId === query.fileId) && (!query.state || view.state === query.state) && (!query.kind || view.kind === query.kind))
      .filter((view) => !query.cursor || view.createdAt < query.cursor.createdAt || (view.createdAt === query.cursor.createdAt && view.id < query.cursor.id))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || (right.id < left.id ? -1 : 1))
      .slice(0, query.limit);
  }

  async paymentsWithoutSaleLine(_tx: unknown, scope: CardReconScope, range: { from: string; to: string }, limit: number) {
    const store = this.store(scope);
    const taken = new Set(store.matches.filter((match) => match.undoneAt === null && match.kind === 'venda' && match.saleId !== null)
      .map((match) => `${match.saleId}:${match.paymentIndex}`));
    return (await this.cardPayments(undefined, scope, range, Number.MAX_SAFE_INTEGER))
      .filter((row) => row.status === 'concluida' && !taken.has(`${row.saleId}:${row.paymentIndex}`)).slice(0, limit);
  }
}
