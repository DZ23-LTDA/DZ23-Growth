/**
 * F5-B2 (ADR-0007 §2.13): fato contábil do estoque. O razão chama `record` na MESMA transação (T7), uma vez por operação
 * (`origin.kind/id`), com os movimentos gravados nela (os repetidos não entram). A F5-H1 implementa (domínio `inventory`
 * do `AccountingEvent`, uma linha por movimento, sem conta contábil: `InventoryAccountingRecorder`), ligado como padrão do
 * `StockLedgerService` na junção da onda 6. O `NoopInventoryAccountingPort` continua exportado para quem quiser desligar num teste.
 */
import type { InventoryScope, PostedMovement } from './stock-ledger.types.js';

export interface InventoryAccountingPort<Tx> {
  record(tx: Tx, scope: InventoryScope, movements: PostedMovement[], origin: { kind: string; id: string }): Promise<void>;
}

export class NoopInventoryAccountingPort<Tx = unknown> implements InventoryAccountingPort<Tx> {
  async record(_tx: Tx, _scope: InventoryScope, _movements: PostedMovement[], _origin: { kind: string; id: string }): Promise<void> {
    // Desliga o fato contábil do estoque (o padrão do razão, desde a junção da onda 6, é o InventoryAccountingRecorder da F5-H1).
  }
}
