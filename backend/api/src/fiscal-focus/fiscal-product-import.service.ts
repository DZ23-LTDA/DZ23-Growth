import { FiscalFocusError } from './fiscal-focus.errors.js';

import type {
  FiscalImportedProduct,
  FiscalProductImportRepository,
  FiscalProductImportResult,
  FiscalReceivedInvoiceClient,
} from './fiscal-product-import.types.js';
import type { FiscalActorContext, FiscalProviderCredential } from './fiscal-focus.types.js';

export class FiscalProductImportService {
  constructor(
    private readonly repository: FiscalProductImportRepository,
    private readonly client: FiscalReceivedInvoiceClient,
  ) {}

  async importByAccessKey(
    context: FiscalActorContext,
    credential: FiscalProviderCredential,
    input: { accessKey: string; cnpj: string; businessUnitId?: string },
  ): Promise<FiscalProductImportResult> {
    const invoice = await this.client.getReceivedInvoice(
      credential,
      input.accessKey,
      input.cnpj,
    );
    const products = parseReceivedInvoiceProducts(invoice.payload);
    if (products.length === 0) {
      throw new FiscalFocusError(
        'FISCAL_RECEIVED_INVOICE_ITEMS_UNAVAILABLE',
        'The received invoice does not contain complete product data yet. Confirm the operation at the provider and try again.',
        409,
      );
    }
    return this.repository.import(context, input.accessKey, products, input.businessUnitId);
  }
}

export function parseReceivedInvoiceProducts(payload: Record<string, unknown>): FiscalImportedProduct[] {
  const candidates = findProductItems(payload);
  const products = candidates.map((candidate, index) => normalizeItem(candidate, index + 1)).filter(isProduct);
  const consolidated = new Map<string, FiscalImportedProduct>();
  for (const product of products) {
    const key = product.sku.toLocaleLowerCase('pt-BR');
    const current = consolidated.get(key);
    consolidated.set(key, current ? { ...current, quantity: current.quantity + product.quantity } : product);
  }
  return [...consolidated.values()];
}

function findProductItems(payload: Record<string, unknown>): Record<string, unknown>[] {
  for (const key of ['items', 'itens', 'det']) {
    const value = payload[key];
    if (Array.isArray(value)) return value.map(record);
  }
  const nested = nestedRecord(payload, ['nfeProc', 'NFe', 'infNFe'])
    ?? nestedRecord(payload, ['NFe', 'infNFe'])
    ?? nestedRecord(payload, ['nfe', 'infNFe']);
  const details = nested?.det;
  return Array.isArray(details) ? details.map(record) : [];
}

function normalizeItem(value: Record<string, unknown>, fallbackNumber: number): FiscalImportedProduct | undefined {
  const product = record(value.prod ?? value.produto ?? value);
  const sku = text(product.cProd ?? product.codigo_produto ?? product.codigo ?? product.sku);
  const name = text(product.xProd ?? product.descricao ?? product.nome);
  const quantity = number(product.qCom ?? product.quantidade_comercial ?? product.quantidade);
  const unitPrice = number(product.vUnCom ?? product.valor_unitario_comercial ?? product.valor_unitario ?? product.preco);
  if (!sku || !name || quantity < 0 || unitPrice < 0) return undefined;
  return {
    itemNumber: positiveInteger(value.nItem ?? value.numero_item) ?? fallbackNumber,
    sku: sku.slice(0, 160),
    name: name.slice(0, 300),
    quantity,
    unitPrice,
    ...optional('ncm', digits(product.NCM ?? product.codigo_ncm), 8),
    ...optional('cfop', digits(product.CFOP ?? product.cfop), 4),
    ...optional('unit', text(product.uCom ?? product.unidade_comercial ?? product.unidade), 12),
    ...optional('barcode', digits(product.cEAN ?? product.codigo_ean_comercial ?? product.ean), 14),
  };
}

function isProduct(value: FiscalImportedProduct | undefined): value is FiscalImportedProduct {
  return value !== undefined;
}

function nestedRecord(value: Record<string, unknown>, path: string[]): Record<string, unknown> | undefined {
  let current: unknown = value;
  for (const key of path) current = record(current)[key];
  const result = record(current);
  return Object.keys(result).length ? result : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

function number(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(String(value ?? '').replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : -1;
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function digits(value: unknown): string {
  return text(value).replace(/\D/gu, '');
}

function optional<K extends string>(key: K, value: string, maxLength: number): { [P in K]?: string } {
  return value ? { [key]: value.slice(0, maxLength) } as { [P in K]?: string } : {};
}
