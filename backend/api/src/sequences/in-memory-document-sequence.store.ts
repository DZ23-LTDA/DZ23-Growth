import type { DocumentSequenceRepository, DocumentSequenceScope } from './document-sequence.repository.js';
import type { DocumentSequenceKind } from './document-sequence.schema.js';

/** Transação em memória: só vale enquanto `InMemoryDocumentSequenceStore.transaction` roda. */
export type InMemorySequenceTransaction = { readonly id: number };

/**
 * F2-A3: numeração em memória (app de teste e desenvolvimento sem banco), com o mesmo contrato do
 * Postgres: transações em série (como a trava da linha), e a que falha desfaz o que emitiu.
 */
export class InMemoryDocumentSequenceStore implements DocumentSequenceRepository<InMemorySequenceTransaction> {
  private readonly values = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();
  private openTransaction: InMemorySequenceTransaction | null = null;
  private transactionCount = 0;

  transaction<T>(work: (tx: InMemorySequenceTransaction) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.transactionCount += 1;
      const tx: InMemorySequenceTransaction = Object.freeze({ id: this.transactionCount });
      const snapshot = new Map(this.values);
      this.openTransaction = tx;
      try {
        return await work(tx);
      } catch (error) {
        this.values.clear();
        for (const [key, value] of snapshot) this.values.set(key, value);
        throw error;
      } finally {
        this.openTransaction = null;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async claimNext(tx: InMemorySequenceTransaction, scope: DocumentSequenceScope, kind: DocumentSequenceKind): Promise<number> {
    this.assertOpen(tx);
    const key = keyOf(scope, kind);
    const issued = this.values.get(key) ?? 1;
    this.values.set(key, issued + 1);
    return issued;
  }

  async lockNext(tx: InMemorySequenceTransaction, scope: DocumentSequenceScope, kind: DocumentSequenceKind): Promise<number | null> {
    this.assertOpen(tx);
    return this.values.get(keyOf(scope, kind)) ?? null;
  }

  async peekNext(tx: InMemorySequenceTransaction, scope: DocumentSequenceScope, kind: DocumentSequenceKind): Promise<number | null> {
    this.assertOpen(tx);
    return this.values.get(keyOf(scope, kind)) ?? null;
  }

  async storeNext(tx: InMemorySequenceTransaction, scope: DocumentSequenceScope, kind: DocumentSequenceKind, nextValue: number): Promise<void> {
    this.assertOpen(tx);
    const key = keyOf(scope, kind);
    const current = this.values.get(key);
    // Mesma defesa do gatilho do banco.
    if (current !== undefined && nextValue < current) throw new Error('SEQUENCE_CANNOT_GO_BACK');
    this.values.set(key, nextValue);
  }

  private assertOpen(tx: InMemorySequenceTransaction): void {
    if (this.openTransaction !== tx) throw new Error('SEQUENCE_TRANSACTION_CLOSED');
  }
}

function keyOf(scope: DocumentSequenceScope, kind: DocumentSequenceKind): string {
  return JSON.stringify([scope.tenantId, scope.companyId, kind]);
}
