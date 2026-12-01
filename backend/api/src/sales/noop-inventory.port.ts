import type { SalesDocument } from '../../../shared/src/sales.js';
import type { InventoryPort } from './sales.ports.js';

/**
 * F2-C2: estoque pela venda entra na F5. Até lá a venda confirmada ou cancelada não movimenta
 * estoque: esta porta aceita a chamada e não faz nada (nem lê nem grava). A F5 troca por um
 * adaptador real em `app.ts`, sem tocar em vendas.
 */
export class NoopInventoryPort<Tx = unknown> implements InventoryPort<Tx> {
  async onSaleConfirmed(_tx: Tx, _sale: SalesDocument): Promise<void> {
    // Sem efeito até a F5 (movimento de estoque pela venda).
  }

  async onSaleCancelled(_tx: Tx, _saleId: string): Promise<void> {
    // Sem efeito até a F5 (estorno do movimento de estoque).
  }
}
