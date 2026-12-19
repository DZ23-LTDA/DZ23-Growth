/*
 * F5-E4: faturamento da OS em memória para os testes de unidade e de rota — a OS e a execução da E3 em memória
 * (`createExecucaoMemoria`: razão REAL da B2, agenda REAL da E2), o `SalesService` REAL da F2 sobre o armazenamento em
 * memória, o adaptador REAL de estoque da venda da B8 (`createInMemorySalesInventoryAdapter`, sobre o MESMO razão em
 * memória) e portas de recebíveis e comissões que só registram (`sales-test-ports`). Tudo SINTETICO.
 *
 * A transação da venda em memória é só uma marca (o `SalesService` não abre transação no faturamento: grava na transação de
 * quem chama). As recusas do faturamento acontecem antes de a venda nascer; a venda gravada antes de uma recusa da OS não
 * é desfeita em memória (no Postgres é a MESMA transação — `f5-venda-origem-os.integration.test.ts`).
 */
import { randomUUID } from 'node:crypto';

import { InMemoryCatalogRepository } from '../../api/src/catalog/index.js';
import { createInMemorySalesInventoryAdapter } from '../../api/src/inventory/sales-inventory.adapter.js';
import { InMemoryPartiesRepository } from '../../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../../api/src/pricing/index.js';
import { InMemorySalesRepository } from '../../api/src/sales/index.js';
import { SalesService, inMemorySalesStore } from '../../api/src/sales/sales.service.js';
import { createServiceOrderBillingService, salesServiceBillingPort } from '../../api/src/service-orders/billing/index.js';
import { createExecucaoMemoria } from './service-order-execucao-memoria.js';
import { RecordingCommissionsPort, RecordingReceivablesPort } from './sales-test-ports.js';

import type { InventoryScope } from '../../api/src/inventory/ledger/index.js';
import type { InMemorySalesTransaction } from '../../api/src/sales/in-memory-sales.repository.js';

export type FaturamentoMemoria = Awaited<ReturnType<typeof createFaturamentoMemoria>>;

const SALES_TX: InMemorySalesTransaction = Object.freeze({ id: 0 });

/** OS + execução + venda + faturamento em memória para uma empresa (escopo fixo). Data de negócio: 14/12/2026. */
export async function createFaturamentoMemoria(scope: InventoryScope) {
  const env = createExecucaoMemoria(scope);
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesRepository = new InMemorySalesRepository();
  const store = inMemorySalesStore(salesRepository);
  const receivables = new RecordingReceivablesPort<InMemorySalesTransaction>(scope);
  const commissions = new RecordingCommissionsPort<InMemorySalesTransaction>();
  const inventory = createInMemorySalesInventoryAdapter(env.ledgerRepository, { scope, today: () => '2026-12-14' });
  const sales = new SalesService<InMemorySalesTransaction>({
    store,
    lookups: { parties, catalog, pricing },
    receivables,
    commissions,
    inventory,
    today: () => '2026-12-14',
  });
  const port = salesServiceBillingPort<unknown, InMemorySalesTransaction>(sales, { salesTx: () => SALES_TX });
  const billing = createServiceOrderBillingService<unknown>({ module: env.module, sales: port, clock: env.clock });
  const location = randomUUID();
  env.addLocation({ id: location, code: 'PRINCIPAL', isDefaultForSales: true });

  /** Cliente da venda (pessoa com o papel de cliente) e da OS, com o MESMO id. */
  async function customer(name = 'Cliente SINTETICO'): Promise<string> {
    const party = await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name }, 'dono-1');
    env.addCustomer(party.id);
    return party.id;
  }

  /** Item do catálogo (vendas) com o MESMO id na OS (e no razão, se for produto). */
  async function catalogItem(type: 'produto' | 'servico', name: string, salePriceCents: number): Promise<string> {
    const item = await catalog.transaction((tx) => catalog.create(tx, scope, {
      type, format: 'simples', name: `${name} SINTETICO`, sku: `SKU-${randomUUID().slice(0, 8)}`, unit: type === 'produto' ? 'UN' : 'H', salePriceCents,
    }, 'dono-1'));
    if (type === 'produto') env.addProduct({ productId: item.id, name: item.name });
    else {
      env.backend.repository.addProduct(scope, item.id);
      env.repository.services.set(item.id, { name: item.name, salePriceCents });
    }
    return item.id;
  }

  return { ...env, parties, catalog, pricing, salesRepository, store, receivables, commissions, inventory, sales, port, billing, location, customer, catalogItem };
}
