import { InMemoryCatalogRepository } from '../../api/src/catalog/index.js';
import { InMemoryPartiesRepository } from '../../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../../api/src/pricing/index.js';
import { inMemorySalesStore } from '../../api/src/sales/sales.service.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './sales-test-ports.js';

import type { SalesPluginDependencies } from '../../api/src/plugins/sales.js';

/**
 * F2-F2: domínio de vendas em memória para os testes do PDV que mexem em orçamentos. Passe
 * `salesOption` em `buildTestApp({}, { sales })`: a API de vendas e a fachada dos orçamentos do PDV
 * (`app.posQuotes`) usam este armazenamento. Já vem com um produto do catálogo (`PRODUCT_ID`).
 */
export const POS_QUOTE_PRODUCT_ID = '7dabba9b-10ab-4be7-9eaa-f2cfa88a7262';

export async function posQuotesDomain(scope: { tenantId: string; companyId: string }, today = '2026-12-02') {
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const store = inMemorySalesStore();
  const receivables = new RecordingReceivablesPort(scope);
  const commissions = new RecordingCommissionsPort();
  await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'produto', format: 'simples', name: 'Produto', sku: 'PROD-1', unit: 'UN', salePriceCents: 1000,
  }, 'user-dono', { id: POS_QUOTE_PRODUCT_ID }));
  const salesOption: Partial<SalesPluginDependencies> = {
    receivables, commissions, inventory: new RecordingInventoryPort(), store, lookups: { parties, catalog, pricing }, today: () => today,
  };
  return { parties, catalog, pricing, store, receivables, commissions, salesOption };
}
