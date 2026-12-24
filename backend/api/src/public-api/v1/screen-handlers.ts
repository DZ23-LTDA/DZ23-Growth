/**
 * F7-C2 (ADR-0011 §3.10): a API v1 lê e grava pelos MESMOS manipuladores das telas. Cada plugin de tela, ao subir, deixa aqui os dela, já
 * ligados ao banco, à trilha e às regras; a v1 não monta serviço nenhum e não recalcula nada. Tela que não subiu impede a v1 de subir.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { CatalogRouteDependencies } from '../../routes/catalog/catalog.handlers.js';
import type { PartiesRouteDependencies } from '../../routes/parties/parties.handlers.js';
import type { DocumentDetail, TitleListResult } from '../../finance/ledger/titles.service.js';
import type { FiscalDocumentV2 } from '../../fiscal/issuance/fiscal-document.types.js';
import type { ReportResult } from '../../reports/types.js';
import type { SalesRouteDependencies } from '../../routes/sales/sales.handlers.js';

/** Um manipulador de leitura da tela: devolve o envelope `{ success, data }`. */
export type ScreenReader<T> = (request: FastifyRequest) => Promise<{ data: T }>;
export type ScreenGuard = (request: FastifyRequest) => Promise<unknown>;

export interface ScreenHandlers {
  contacts: PartiesRouteDependencies;
  products: CatalogRouteDependencies;
  sales: SalesRouteDependencies;
  receivables: { list: ScreenReader<TitleListResult>; get: ScreenReader<{ document: DocumentDetail }> };
  inventory: { balances: ScreenReader<{ items: object[]; total: number }> };
  fiscalDocuments: { list: ScreenReader<{ items: FiscalDocumentV2[]; total: number }>; get: ScreenReader<{ document: FiscalDocumentV2 }> };
  reports: { guard: ScreenGuard; list: ScreenReader<{ items: object[] }>; run: ScreenReader<{ report: ReportResult<unknown> }>; metricUnit: (key: string) => string | undefined };
  webhooks: { list: ScreenReader<object[]> };
}

/** A chave é o servidor HTTP: contextos encapsulados do Fastify dividem o mesmo. */
const shared = new WeakMap<object, Partial<ScreenHandlers>>();

export function shareScreenHandlers(app: FastifyInstance, handlers: Partial<ScreenHandlers>): void {
  shared.set(app.server, { ...shared.get(app.server), ...handlers });
}

export function screenHandlersOf(app: FastifyInstance): ScreenHandlers {
  const found = shared.get(app.server) ?? {};
  const { contacts, products, sales, receivables, inventory, fiscalDocuments, reports, webhooks } = found;
  if (!contacts || !products || !sales || !receivables || !inventory || !fiscalDocuments || !reports || !webhooks) {
    const names = ['contacts', 'products', 'sales', 'receivables', 'inventory', 'fiscalDocuments', 'reports', 'webhooks'] as const;
    throw new Error(`PUBLIC_API_SCREEN_MISSING: ${names.filter((name) => !found[name]).join(', ')}`);
  }
  return { contacts, products, sales, receivables, inventory, fiscalDocuments, reports, webhooks };
}
