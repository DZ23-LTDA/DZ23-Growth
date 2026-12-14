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
   * FIX-F5-O4b (B2): produtos da nota que entraram no estoque com custo desconhecido (valor 0; algum valor da nota fora do
   * formato, total que não fecha ou item descartado). Vem do serviço; o registro gravado da importação não o guarda.
   */
  costUnknownItems?: number;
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
