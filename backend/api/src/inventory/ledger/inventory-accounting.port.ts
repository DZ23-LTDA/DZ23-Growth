/**
 * F5-B2 (ADR-0007 §2.13): fato contábil do estoque. O razão chama `record` na MESMA transação (T7), uma vez por operação
 * (`origin.kind/id`), com os movimentos gravados nela (os repetidos não entram). A F5-H1 implementa (domínio `inventory`
 * do `AccountingEvent`, uma linha por movimento, sem conta contábil); até lá vale o `NoopInventoryAccountingPort`.
 */
import type { InventoryScope, PostedMovement } from './stock-ledger.types.js';

export interface InventoryAccountingPort<Tx> {
  record(tx: Tx, scope: InventoryScope, movements: PostedMovement[], origin: { kind: string; id: string }): Promise<void>;
}

export class NoopInventoryAccountingPort<Tx = unknown> implements InventoryAccountingPort<Tx> {
  async record(_tx: Tx, _scope: InventoryScope, _movements: PostedMovement[], _origin: { kind: string; id: string }): Promise<void> {
    // F5-H1 liga o AccountingEvent do estoque; até lá o razão não emite fato contábil.
  }
}
