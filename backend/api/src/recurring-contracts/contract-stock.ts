/**
 * PEND-328 (ADR-0007): o estoque da venda gerada pelo contrato recorrente. A mercadoria sai pela mesma porta da venda comum, na transação da
 * competência; serviço não mexe no estoque. A diferença é uma só: o que impede a baixa não impede a cobrança do mês. A baixa inteira volta (nunca
 * baixa parcial), a venda fica na lista "Vendas sem baixa de estoque" e quem cuida do contrato recebe o aviso com o item e a falta.
 */
import { formatQuantityBR } from '../../../shared/src/quantity.js';
import { InventoryLedgerError } from '../inventory/ledger/index.js';
import { SalesInventoryError } from '../inventory/sales-inventory.adapter.js';
import { createSalesInventoryWithReservations } from '../inventory/sales-inventory.wiring.js';
import { RECURRING_BILLING_ACTOR } from './contracts.types.js';

import type { SalesDocument } from '../../../shared/src/sales.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { SalesInventoryAdapter } from '../inventory/sales-inventory.adapter.js';
import type { BillingAuditWriter } from './billing.job.js';

export interface ContractStockPort<Tx> {
  /** Baixa o estoque da venda. `null`: saiu tudo, ou não havia mercadoria; texto: por que a venda ficou sem a baixa. */
  deliver(tx: Tx, sale: SalesDocument, contractNumber: number): Promise<string | null>;
}

type Inventory<Tx> = Pick<SalesInventoryAdapter<Tx>, 'completeOutput' | 'shortagesOf'>;

/** "2,000" → "2"; "0,500" → "0,5". */
const plain = (qtyMilli: number) => formatQuantityBR(qtyMilli).replace(/,?0+$/u, '');

/** Falta de saldo e lote vencido viram a lista de itens; o vencido não conta no que há. */
const SHORTAGES: ReadonlySet<string> = new Set(['INVENTORY_INSUFFICIENT_STOCK', 'INVENTORY_LOT_EXPIRED']);

/** Outra operação mexia no mesmo saldo: a competência volta inteira e a próxima execução tenta de novo. */
const isTransient = (error: unknown) => error instanceof InventoryLedgerError && error.code === 'INVENTORY_CONCURRENT_UPDATE';

export function contractStock<Tx>(inventory: Inventory<Tx>, savepoint: <T>(tx: Tx, work: (inner: Tx) => Promise<T>) => Promise<T>): ContractStockPort<Tx> {
  return {
    async deliver(tx, sale, contractNumber) {
      try {
        await savepoint(tx, (inner) => inventory.completeOutput(inner, sale, {
          actorId: RECURRING_BILLING_ACTOR, skip: new Set(), reason: `Venda nº ${sale.number}, do contrato nº ${contractNumber}`,
        }));
        return null;
      } catch (error) {
        if (!(error instanceof InventoryLedgerError || error instanceof SalesInventoryError) || isTransient(error)) throw error;
        const short = SHORTAGES.has(error.code) ? await savepoint(tx, (inner) => inventory.shortagesOf(inner, sale)) : [];
        if (error.code === 'INVENTORY_DEFAULT_LOCATION_MISSING') return 'A empresa ainda não tem depósito padrão de venda. Marque um depósito em Estoque → Depósitos.';
        if (short.length === 0) return error.message;
        return `${short.map((line) => `${line.productName}: precisa de ${plain(line.qtyMilli)}, há ${plain(line.availableMilli)}, `
          + `faltam ${plain(line.qtyMilli - line.availableMilli)}`).join('; ')}.${error.code === 'INVENTORY_LOT_EXPIRED' ? ' Lote vencido não conta.' : ''}`;
      }
    },
  };
}

export function postgresContractStock(audit: BillingAuditWriter): ContractStockPort<DatabaseTransaction> {
  const inventory = createSalesInventoryWithReservations({
    audit: (event, tx, { scope }) => audit({ ...event, scope, actorKind: 'system', actorId: RECURRING_BILLING_ACTOR }, tx),
  });
  return contractStock(inventory, (tx, work) => tx.transaction(work));
}
