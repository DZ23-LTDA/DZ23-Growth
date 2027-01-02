import { expect, it } from 'vitest';

import { InventoryLedgerError } from '../api/src/inventory/ledger/index.js';
import { contractStock } from '../api/src/recurring-contracts/contract-stock.js';

import type { SalesDocument } from '../shared/src/sales.js';

/* PEND-328: a cobrança do contrato sai mesmo sem depósito padrão de venda, e o aviso diz o que fazer. */
it('sem depósito padrão de venda, a venda do contrato fica sem a baixa e o texto diz onde marcar o depósito', async () => {
  const inventory = { completeOutput: async () => { throw new InventoryLedgerError('INVENTORY_DEFAULT_LOCATION_MISSING', 'texto interno do razão'); }, shortagesOf: async () => [] };
  const stock = contractStock<undefined>(inventory, (tx, work) => work(tx));
  expect(await stock.deliver(undefined, { id: 'venda-1', number: 7 } as SalesDocument, 3)).toBe('A empresa ainda não tem depósito padrão de venda. Marque um depósito em Estoque → Depósitos.');
});
