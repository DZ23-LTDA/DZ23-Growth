import type { FiscalActorContext, FiscalProviderCredential } from './fiscal-focus.types.js';

export interface FiscalImportedProduct {
  itemNumber: number;
  sku: string;
  name: string;
  quantity: number;
  unitPrice: number;
  ncm?: string;
  cfop?: string;
  unit?: string;
  barcode?: string;
}

export interface FiscalProductImportResult {
  accessKey: string;
  businessUnitId?: string;
  created: number;
  updated: number;
  products: Array<{ id: string; sku: string; name: string }>;
  replayed: boolean;
  /**
   * F5-L1 (R-F5-01): a importação NÃO dá entrada no estoque (`entered: false`); `next` é a tela da entrada por XML (Compras →
   * Notas para dar entrada). Vem do serviço; o registro gravado da importação não o guarda.
   */
  stockEntry?: { entered: false; message: string; next: string };
}

export interface FiscalProductImportRepository {
  import(
    context: FiscalActorContext,
    accessKey: string,
    products: FiscalImportedProduct[],
    businessUnitId?: string,
  ): Promise<FiscalProductImportResult>;
}

export interface FiscalReceivedInvoiceClient {
  getReceivedInvoice(
    credential: FiscalProviderCredential,
    accessKey: string,
    cnpj: string,
  ): Promise<{ providerStatus: string; providerHttpStatus: number; payload: Record<string, unknown> }>;
}
