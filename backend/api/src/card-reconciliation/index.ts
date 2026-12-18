import { postgresCardFinance } from './card-finance.js';
import { PostgresCardReconRepository } from './card-reconciliation.repository.js';
import { CardReconError } from './card-reconciliation.types.js';
import { InMemoryCardReconRepository } from './in-memory-card-reconciliation.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { CardEffects, CardEffectsInput, CardFinancePort } from './card-finance.js';
import type { CardReconBackend } from './card-reconciliation.service.js';

export { ACQUIRER_FILE_HEADER, ACQUIRER_FILE_MAX_BYTES, ACQUIRER_FILE_MAX_LINES, assertAcquirerFileName, moneyTextToCents, parseAcquirerFile } from './acquirer-file.parser.js';
export { CARD_FEE_CATEGORY_KEY, ledgerCardFinance, postgresCardFinance } from './card-finance.js';
export type { CardEffects, CardEffectsInput, CardFinancePort } from './card-finance.js';
export { PostgresCardReconRepository, isCardReconId, translateCardReconError } from './card-reconciliation.repository.js';
export type { CardPaymentRow, CardReconRepository, CardTransactionRef } from './card-reconciliation.repository.js';
export { CardReconciliationService, MAX_CONFIRM_ITEMS, SYSTEM_ACTOR, buildCandidates, decodeCursor, encodeCursor } from './card-reconciliation.service.js';
export type { CardReconBackend, ConfirmItem, ConfirmPreview, FileSummary, FileView, ImportResult } from './card-reconciliation.service.js';
export { ACQUIRER_LINE_KINDS, CARD_RECON_ERROR_CODES, CardReconError, MATCH_REASONS, MATCH_RULES, MATCH_STATES, cardReconErrorStatus } from './card-reconciliation.types.js';
export type * from './card-reconciliation.types.js';
export { InMemoryCardReconRepository } from './in-memory-card-reconciliation.repository.js';
export { expectedParcelCents, matchLine, pairKey, parcelKey } from './matching.js';

/** Postgres: dz23_app no escopo da empresa (e das unidades da lista), o razão da F3 na mesma transação. */
export function postgresCardReconBackend(database: DatabaseService): CardReconBackend<DatabaseTransaction> {
  return {
    repository: new PostgresCardReconRepository(),
    finance: postgresCardFinance(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

/**
 * Financeiro em memória (testes do serviço e app de teste): a conta de cartões, as contas ativas e o que foi lançado e
 * estornado, com as mesmas chaves (um lançamento por casamento; repetir devolve o mesmo).
 */
export class InMemoryCardFinance implements CardFinancePort<unknown> {
  readonly applied = new Map<string, CardEffectsInput & CardEffects>();
  readonly reversed: Array<{ matchId: string; reason: string }> = [];
  /** Baixas da taxa ligadas ao extrato (o estorno recusa, como a F3). */
  readonly reconciledSettlements = new Set<string>();

  constructor(public cardAccount: string, public readonly accounts: Set<string>) {}

  async cardAccountId() {
    return this.cardAccount;
  }

  async bankAccountUsable(_tx: unknown, _scope: unknown, id: string) {
    return this.accounts.has(id.toLowerCase());
  }

  async apply(_tx: unknown, _scope: unknown, input: CardEffectsInput): Promise<CardEffects> {
    const existing = this.applied.get(input.matchId);
    if (existing) return { feeDocumentId: existing.feeDocumentId, feeSettlementId: existing.feeSettlementId, transferId: existing.transferId };
    const id = (prefix: string) => `${prefix}${input.matchId.slice(prefix.length)}`;
    const effects: CardEffects = {
      feeDocumentId: input.expenseCents > 0 ? id('d0') : null, feeSettlementId: input.expenseCents > 0 ? id('5e') : null,
      transferId: input.netCents > 0 && input.bankAccountId !== input.cardAccountId ? id('7f') : null,
    };
    this.applied.set(input.matchId, { ...input, ...effects });
    return effects;
  }

  async reverse(_tx: unknown, _scope: unknown, input: CardEffects & { matchId: string; reason: string }) {
    if (input.feeSettlementId && this.reconciledSettlements.has(input.feeSettlementId)) throw new CardReconError('CARD_RECONCILIATION_BANK_RECONCILED');
    this.reversed.push({ matchId: input.matchId, reason: input.reason });
  }

  /** Cópia do que foi lançado, estornado e ligado ao extrato (a transação em memória desfaz com `restore`). */
  snapshot(): InMemoryCardFinanceSnapshot {
    return {
      applied: new Map([...this.applied].map(([matchId, effect]) => [matchId, { ...effect }])),
      reversed: this.reversed.map((item) => ({ ...item })),
      reconciledSettlements: new Set(this.reconciledSettlements),
    };
  }

  /** Volta ao `snapshot` NAS MESMAS coleções (quem guardou a referência vê o estado desfeito). */
  restore(snapshot: InMemoryCardFinanceSnapshot): void {
    this.applied.clear();
    for (const [matchId, effect] of snapshot.applied) this.applied.set(matchId, effect);
    this.reversed.splice(0, this.reversed.length, ...snapshot.reversed);
    this.reconciledSettlements.clear();
    for (const id of snapshot.reconciledSettlements) this.reconciledSettlements.add(id);
  }
}

export type InMemoryCardFinanceSnapshot = {
  applied: Map<string, CardEffectsInput & CardEffects>;
  reversed: Array<{ matchId: string; reason: string }>;
  reconciledSettlements: Set<string>;
};

export type InMemoryCardReconBackend = CardReconBackend<unknown> & { readonly memory: InMemoryCardReconRepository; readonly money: InMemoryCardFinance };

/** Memória: desfaz o que a transação gravou — no repositório E no financeiro — se ela falhar (como o banco). */
export function inMemoryCardReconBackend(options: { now?: () => Date; cardAccountId?: string; accounts?: string[] } = {}): InMemoryCardReconBackend {
  const repository = new InMemoryCardReconRepository(options.now ? { now: options.now } : {});
  const cardAccount = (options.cardAccountId ?? 'c0000000-0000-4000-8000-000000000001').toLowerCase();
  const money = new InMemoryCardFinance(cardAccount, new Set([cardAccount, ...(options.accounts ?? []).map((id) => id.toLowerCase())]));
  // Uma transação por vez (como as travas e os índices únicos do banco serializam quem disputa a mesma linha).
  let queue: Promise<unknown> = Promise.resolve();
  return {
    repository,
    finance: money,
    memory: repository,
    money,
    transaction: (_scope, work) => {
      const run = queue.then(async () => {
        const snapshot = repository.snapshot();
        const moneySnapshot = money.snapshot();
        try {
          return await work(undefined);
        } catch (error) {
          repository.restore(snapshot);
          money.restore(moneySnapshot);
          throw error;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
    auditTransaction: () => undefined,
  };
}
